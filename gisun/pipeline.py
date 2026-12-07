"""
GiSuN pipeline: ChatGPT answer -> per-claim, per-criterion decisions -> risk.

    preprocess (Tier 1 detectors, deterministic)
         |
    Plan agent -> which criteria for which claim, in phases
         |
    for each phase, tasks in parallel:
         Task agent (chooses tools) -> Debug (retries failures) -> Judge (reviews) -> Check (validates)
         |
    scoring.py (deterministic) -> claim risk + response level

Modes (for the ablation study, RQ3):
    full        plan + task + debug + judge
    no_judge    plan + task + debug
    no_debug    plan + task + judge
    task_only   task agent only (detector-based plan, no debug, no judge)

Every decision comes from the Task agent. The only exception is the C6 pre-filter (a heading or a
reported viewpoint is never an unsupported causal claim), marked by="prefilter". A task that fails
is recorded as "undetermined" with by="failed" and the reason, never guessed by a rule.

Forced criteria (evaluation only, GISUN_FORCE_CRITERIA=1 or run(..., force=labels)): every
criterion a gold label asks about runs on its sentence, even if the rules didn't offer it or the
Plan agent dropped it. plan["routed"] keeps what the routing chose and each added decision has
"forced": true, so one run gives both numbers: routing misses vs judgment misses. Without gold
labels (the extension, server.py) nothing is forced.

CLI:
    python -m gisun.pipeline --text "..." [--mode full]
    python -m gisun.pipeline --dataset datasets/gold.json --mode full
"""

import argparse
import json
import os
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime

from gisun import config, llm
from gisun.agents.check import check_decision, decision_status, normalize
from gisun.agents.debug import failure_entry, run_with_debug
from gisun.agents.judge import judge
from gisun.agents.plan import plan
from gisun.agents.task import run_task
from gisun.criteria import C34_MODES, CRITERIA, PHASES
from gisun.tools.attribution import find_attribution
from gisun.tools.citations import (attach_citations, check_claim, number_check, prime, single_answer_source,
                                   trailing_chip_source)
from gisun.preprocess import match_claim, preprocess
from gisun.scoring import score_claim, score_response

MODES = {
    "full":       {"plan": True,  "task": True,  "debug": True,  "judge": True},
    "no_judge":   {"plan": True,  "task": True,  "debug": True,  "judge": False},
    "no_debug":   {"plan": True,  "task": True,  "debug": False, "judge": True},
    "task_only":  {"plan": False, "task": True,  "debug": False, "judge": False},
}


def _gap(ctx, cid, why: str) -> dict:
    """The agent produced no usable decision: say so ("undetermined") instead of guessing."""
    out = normalize(cid, {"decision": "undetermined", "strength": "supporting", "reasoning": why,
                          "evidence": []}, ctx)
    out.update(by="failed", note=why, status="agent_failed")
    return out


def _prefiltered(ctx, cid, why: str) -> dict:
    out = normalize(cid, {"decision": "not_met", "strength": "supporting", "reasoning": why,
                          "evidence": []}, ctx)
    out.update(by="prefilter", note=why, status="prefiltered")
    return out


def _run_one(ctx, claim: dict, cid: str, mode: dict) -> dict:
    t0 = time.time()
    prefilter = CRITERIA[cid].get("prefilter")
    if prefilter and (why := prefilter(claim)):  # decided without a model: never sent to the agent
        return {**_prefiltered(ctx, cid, f"pre-filter: {why}"), "seconds": 0.0, "trace": []}

    attempt = lambda fb: run_task(ctx, claim, cid, feedback=fb)
    if mode["debug"]:
        res, debug_log = run_with_debug(attempt)
    else:
        debug_log = []
        try:
            res = attempt(None)
            if res.answer is None:  # no Debug agent in this mode: just record why it failed
                res, debug_log = None, [failure_entry(1, res)]
        except llm.LLMError as e:
            res, debug_log = None, [{"attempt": 1, "error": str(e)}]

    if res is None:
        return {**_gap(ctx, cid, "the agent produced no decision"), "debug": debug_log,
                "seconds": round(time.time() - t0, 1), "trace": []}

    decision, trace, judge_log = normalize(cid, res.answer, ctx), list(res.trace), []
    if mode["judge"]:
        for _ in range(config.JUDGE_MAX_REVISIONS + 1):
            review = judge(ctx, claim, cid, decision, res.tool_log)
            judge_log.append(review)
            if review["verdict"] == "approve" or len(judge_log) > config.JUDGE_MAX_REVISIONS:
                break
            revised = run_task(ctx, claim, cid, feedback=review["problems"])
            if revised.answer is None:
                break
            res, decision = revised, normalize(cid, revised.answer, ctx)
            trace += [{"kind": "revision"}] + revised.trace
        if judge_log and judge_log[-1]["verdict"] == "revise":
            decision["judge_disputed"] = True  # kept, but flagged for the evaluation / UI

    final_problems = check_decision(cid, decision, claim, ctx, res.tool_log)  # Check agent, final pass
    if final_problems:
        return {**_gap(ctx, cid, f"final check failed: {final_problems}"), "seconds": round(time.time() - t0, 1),
                "trace": trace}
    decision["status"] = decision_status(cid, decision, res.tool_log)
    return {**decision, "by": "agent", "debug": debug_log, "judge": judge_log, "steps": res.steps,
            "seconds": round(time.time() - t0, 1), "trace": trace}


def force_criteria(ctx, the_plan: dict, labels: dict[str, dict]) -> None:
    """Add every criterion the gold labels ask about (and its dependencies: C2 needs C1) to the
    plan of the claim the label's sentence matches. Each addition is logged in the plan notes."""
    for key, crits in labels.items():
        claim = match_claim(ctx.claims, key)
        if claim is None:
            continue  # the sentence never became a claim (sentence splitting): reported as no_claim
        tasks = the_plan["tasks"].setdefault(claim["claim_id"], [])
        for cid in crits:
            if cid not in CRITERIA:
                continue
            for c in [*CRITERIA[cid]["depends_on"], cid]:
                if c not in tasks:
                    tasks.append(c)
                    the_plan["notes"].append({"claim_id": claim["claim_id"], "criterion": c, "by": "forced",
                                              "reason": "gold label" if c == cid else f"needed by {cid}"})
        tasks.sort(key=lambda c: (CRITERIA[c]["phase"], c))


def keep_only_labeled(ctx, the_plan: dict, labels: dict[str, dict]) -> None:
    """GISUN_ONLY_LABELED: drop every planned check except the labeled (sentence, criterion) pairs
    and their dependencies (C2 needs C1). The whole answer stays in ctx, so the agents still see
    the real neighbouring sentences; only the work is limited to what will be scored."""
    allowed: dict[int, set[str]] = {}
    for key, crits in labels.items():
        claim = match_claim(ctx.claims, key)
        if claim is None:
            continue  # same as force_criteria: the sentence never became a claim
        keep = allowed.setdefault(claim["claim_id"], set())
        for cid in crits:
            if cid in CRITERIA:
                keep.update([cid, *CRITERIA[cid]["depends_on"]])
    for claim_id, cid_list in the_plan["tasks"].items():
        cid_list[:] = [c for c in cid_list if c in allowed.get(claim_id, set())]
    the_plan["notes"].append({"by": "only_labeled", "reason": "GISUN_ONLY_LABELED: only labeled pairs checked"})


def run(text: str, question: str = "", mode: str = "full", keep_trace: bool = True,
        force: dict[str, dict] | None = None, c34_mode: str = "strict",
        citations: list[dict] | None = None, on_progress=None) -> dict:
    """force: gold labels {sentence: {criterion: decision}} whose criteria must all run (evaluation).
    on_progress: optional callback on_progress(done, total), called once the plan is known (0, total)
    and after every finished check, so the extension can show "9 of 15 checks done" (api.py).
    c34_mode: the user's C3/C4 mode from the extension quiz (criteria.C34_MODES); evaluation uses strict.
    citations: links found in the answer, [{"url": ..., "offset": character position in text}]
    (the extension sends ChatGPT's citation chips). They feed the citation check and tell C2
    which provider the answer cited (gisun/tools/citations.py)."""
    if mode not in MODES:
        raise ValueError(f"mode must be one of {list(MODES)}")
    if c34_mode not in C34_MODES:
        raise ValueError(f"c34_mode must be one of {list(C34_MODES)}")
    m = dict(MODES[mode])
    if not llm.available():
        raise llm.LLMError("no model backend: set GISUN_BACKEND (ollama or openai_compat) and GISUN_MODEL")
    t0 = time.time()
    # The agents also look at sentences the detectors missed (open problem #1)
    open_criteria = config.OPEN_CRITERIA
    ctx = preprocess(text, question, all_sentences=open_criteria or bool(force))
    ctx.c34_mode = c34_mode  # the Task and Judge agents read it to pick the C3/C4 rules
    # links -> the claim whose sentence they end; the rest (e.g. a source list at the end) is kept apart
    prime(citations or [])  # page text the extension already read in the browser
    unused_links = attach_citations(ctx.claims, text, ctx.sentences, citations or [])
    # a sentence with a citation chip is cited (C1): give the agent and the check a line that says so
    for claim in ctx.claims:
        for label in claim.get("chips", []):
            line = f"Source: {label} (a citation attached to this sentence)"
            claim["context_before"] = [line, *claim["context_before"]]
            if not claim["attribution_nearby"]["names_specific_source"]:
                claim["attribution_nearby"] = find_attribution(line)
    # an answer with exactly one source cites it for every number (labeling rules, C1)
    if only := single_answer_source(ctx.sentences, citations or []) or \
            trailing_chip_source(text, ctx.sentences, citations or []):
        for claim in ctx.claims:
            claim["answer_sources"] = only
            if claim["sentence"].strip() != only and only not in claim["context_before"]:
                claim["context_before"] = [only, *claim["context_before"]]
                if not claim["attribution_nearby"]["names_specific_source"]:
                    claim["attribution_nearby"] = find_attribution(only)
    # the citation check needs no model, so it runs next to the agents
    cite_pool = ThreadPoolExecutor(max_workers=4)
    cite_jobs = {c["claim_id"]: cite_pool.submit(check_claim, c) for c in ctx.claims}
    the_plan = plan(ctx, use_model=m["plan"], open_criteria=open_criteria)
    routed = {k: list(v) for k, v in the_plan["tasks"].items()}
    if force:
        force_criteria(ctx, the_plan, force)
        if config.ONLY_LABELED:
            keep_only_labeled(ctx, the_plan, force)
    if config.ONLY_CRITERIA:
        keep = {d for c in config.ONLY_CRITERIA if c in CRITERIA for d in [c, *CRITERIA[c]["depends_on"]]}
        for cid_list in the_plan["tasks"].values():
            cid_list[:] = [c for c in cid_list if c in keep]
    results: dict[int, dict[str, dict]] = {c["claim_id"]: {} for c in ctx.claims}

    # Progress for the extension's note: every planned (claim, criterion) pair is one check.
    # A check skipped because its dependency wasn't met still counts as done, so the count ends at total.
    total = sum(len(v) for v in the_plan["tasks"].values())
    finished = 0

    def _tick():
        if on_progress:
            try:
                on_progress(finished, total)
            except Exception:  # a broken progress callback must never break the check itself
                pass
    _tick()  # (0, total): the plan is known, checking starts

    with ThreadPoolExecutor(max_workers=config.MAX_PARALLEL_TASKS) as pool:
        for phase in PHASES:
            jobs = {}  # future -> (claim, cid)
            for claim in ctx.claims:
                for cid in the_plan["tasks"][claim["claim_id"]]:
                    crit = CRITERIA[cid]
                    if crit["phase"] != phase:
                        continue
                    done = results[claim["claim_id"]]
                    if all(done.get(dep, {}).get("decision") in ok for dep, ok in crit["depends_on"].items()):
                        jobs[pool.submit(_run_one, ctx, claim, cid, m)] = (claim, cid)
                    else:
                        finished += 1  # skipped: its dependency's decision didn't allow it
                        _tick()
            # collect in the order checks finish (not submission order), so progress moves as soon as one is done
            for fut in as_completed(jobs):
                claim, cid = jobs[fut]
                results[claim["claim_id"]][cid] = fut.result()
                finished += 1
                _tick()
    # as_completed filled each claim's decisions in finishing order; put them back in plan order so
    # the output is the same as before (criteria listed C1, C3, ... as planned)
    for claim_id, decided in results.items():
        order = the_plan["tasks"][claim_id]
        results[claim_id] = {k: decided[k] for k in sorted(decided, key=lambda k: order.index(k) if k in order else len(order))}

    claims_out = []
    for claim in ctx.claims:
        decisions = results[claim["claim_id"]]
        # labeling rule (C1): a source list for the whole answer covers every number. The model
        # sometimes argues the list is "too general"; the rule is fixed, so code applies it.
        c1 = decisions.get("C1")
        if c1 and c1.get("decision") == "met" and claim.get("answer_sources"):
            c1.update({"decision": "not_met", "by": "rule", "model_decision": "met",
                       "reasoning": f"The answer lists its sources ({claim['answer_sources'][len('Source: '):]}); "
                                    "that covers this number."})
        for cid, d in decisions.items():
            if not keep_trace:
                d.pop("trace", None)
            if force:
                d["forced"] = cid not in routed.get(claim["claim_id"], [])
        # detector_hit False = no rule flagged this sentence; only the agents (open criteria) judged it
        out = {"claim_id": claim["claim_id"], "sentence": claim["sentence"], "detector_hit": claim["detector_hit"],
               "flags": [f["matched_value"] for f in claim["flags"]],
               "criteria": decisions, "score": score_claim(decisions, c34_mode),
               "citations": claim.get("citations", []), "citation_check": cite_jobs[claim["claim_id"]].result()}
        out["number_check"] = number_check(out)
        claims_out.append(out)
    cite_pool.shutdown(wait=False)
    by = [d["by"] for c in claims_out for d in c["criteria"].values()]
    return {
        "mode": mode, "c34_mode": c34_mode, "model": config.MODEL, "backend": config.BACKEND,
        "judge_model": config.JUDGE_MODEL if m["judge"] else None, "open_criteria": open_criteria,
        "question": question, "text": text,
        "forced_criteria": bool(force),
        "plan": {"by": the_plan["by"], "notes": the_plan["notes"],
                 "tasks": {str(k): v for k, v in the_plan["tasks"].items()},
                 **({"routed": {str(k): v for k, v in routed.items()}} if force else {})},
        "claims": claims_out,
        "unlinked_sources": unused_links,
        "response": score_response([c["score"] for c in claims_out]),
        "agent_share": round(by.count("agent") / len(by), 2) if by else None,
        "seconds": round(time.time() - t0, 1),
        "flags": sorted(ctx.numeric_flags + ctx.bias_flags, key=lambda f: f["start_index"]),
    }


def _save(obj, path):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(obj, f, indent=2, ensure_ascii=False)
    return path


def run_dataset(path: str, mode: str, out_dir: str, force: bool | None = None) -> str:
    """Batch run; writes one file per item and a summary written incrementally (resumable).
    force (default config.FORCE_CRITERIA): run every criterion the item's gold labels ask about."""
    force = config.FORCE_CRITERIA if force is None else force
    with open(path, encoding="utf-8") as f:
        items = json.load(f)
    os.makedirs(out_dir, exist_ok=True)
    summary_path = os.path.join(out_dir, "batch_summary.json")
    summary = json.load(open(summary_path)) if os.path.exists(summary_path) else \
        {"mode": mode, "forced_criteria": force, "items": {}}
    if summary.get("forced_criteria", False) != force:
        raise ValueError(f"{out_dir} was run with forced_criteria={summary.get('forced_criteria', False)}; "
                         "resume it the same way or use a new folder")
    for item in items:
        if item["id"] in summary["items"]:
            continue  # resume
        try:
            result = run(item["text"], item.get("question", ""), mode=mode,
                         force=item.get("labels") if force else None)
            _save(result, os.path.join(out_dir, f"{item['id']}.json"))
            summary["items"][item["id"]] = {"ok": True, "seconds": result["seconds"],
                                            "level": result["response"]["level"]}
        except Exception as e:
            summary["items"][item["id"]] = {"ok": False, "error": f"{type(e).__name__}: {e}"}
        _save(summary, summary_path)
    return summary_path


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--text")
    ap.add_argument("--question", default="")
    ap.add_argument("--dataset")
    ap.add_argument("--mode", default="full", choices=list(MODES))
    ap.add_argument("--out", default=None)
    a = ap.parse_args()
    stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    if a.dataset:
        print(run_dataset(a.dataset, a.mode, a.out or os.path.join("outputs", f"batch_{a.mode}_{stamp}")))
    elif a.text:
        r = run(a.text, a.question, mode=a.mode)
        print(_save(r, a.out or os.path.join("outputs", f"run_{a.mode}_{stamp}.json")))
        print(json.dumps({"response": r["response"], "claims": [
            {"sentence": c["sentence"], "risk": c["score"]["risk"],
             "criteria": {k: f"{v['decision']} ({v['by']})" for k, v in c["criteria"].items()}}
            for c in r["claims"]]}, indent=2, ensure_ascii=False))
    else:
        ap.error("give --text or --dataset")
