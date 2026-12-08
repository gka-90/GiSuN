# GiSuN: development notes

Research results, what was built, limitations and code layout. GiSuN was built for the CS Senior Seminar at Hamilton College (Fall 2026); the project is finished and no further work is planned. For installing and using GiSuN, see the [README](../README.md); for the pipeline design see [PIPELINE.md](PIPELINE.md).

## Checking a number: three steps

The question a reader actually has about a number is "is it really in the source it cites, and is it right?" GiSuN answers it in three steps:

```
  number in the answer
        │
  1. C1  Is there a source?            text only (agent): a cited link, a named organisation,
        │                                a source list at the end, or nothing / something vague
        │
  2. Citation check  Is the number      code only, no model: the extension sends the answer's links
        │  on the cited page?              (ChatGPT's citation chips); the backend opens each page
        │                                  (HTML or PDF) and looks for the number, rounded to the
        │                                  claim's precision -> found / not found / couldn't open
        │
  3. C2  Does it match official data?   agent pins down measure, place and period; code compares
                                           with BLS, Census, FRED, CDC, World Bank or Data Commons.
                                           If the answer cites one of those sites, C2 checks that
                                           source first.
```

The user sees two lines per number:

- **Source:** found on the cited page / not found on the cited page / couldn't open it / named but no link / no source
- **Official data:** matches / conflicts / couldn't be checked

The strongest warning is a number that cites a source, isn't on that page, and conflicts with official data.

The three steps answer different questions. The citation check says whether the answer **quotes its source faithfully**; C2 says whether the number is **actually right**, and still works when there is no link, when the cited page is a blog or an old article, and when the wording needs tolerance rules ("about 4%", "more than 3 million"). Neither step lets a model decide whether two numbers match: that is always code.

## How it works

```
ChatGPT answer ──► extension (content.js)
                     │  text + question + links with their positions
                     ▼
                   backend (server.py, localhost:8000)
                     POST /pipeline ──► gisun/pipeline.py
                        preprocess      detectors, sentences, sources named in the text, links -> sentences
                        Plan agent      which criteria for which sentence
                        Task agents     C1–C6 with tools; Check rejects decisions the evidence doesn't back;
                                        Debug retries failures; Judge reviews
                        citation check  open the cited pages, look for the numbers (no model)
                        scoring         claim risk + the two lines per number
                     ◄── poll GET /pipeline/{id}
                     ▼
                   highlights: risky claims underlined; hover = reasons; click = full verdict,
                   source lines and official figures
```

The model is Qwen2.5-32B-Instruct-AWQ served with vLLM on the Hamilton CS HPC (or a small Qwen2.5 through Ollama on a laptop). Everything is self-hosted: no cloud model API. An answer takes roughly 10–40 seconds on the HPC model, about 7–12 seconds per claim.

When the agents can't run, `/verify` gives instant rule-only highlights (numbers and a 269-term word list) and the page says so. Design, criteria, tools and run commands are in **[PIPELINE.md](PIPELINE.md)**; labeling rules are in **[labeling_rules.md](labeling_rules.md)**.

## Results

All runs: Qwen2.5-32B-Instruct-AWQ on the Hamilton HPC.

**C2 on a test set built from official figures** (`datasets/gold_c2_catalog.json`, 180 sentences: each official figure written exact, 20% off, "about" and "more than" variants): precision 1.00, recall 0.97, **F1 0.98**. No number was ever judged in the wrong direction; the 8 misses were "couldn't decide".

**C2 on real answers:** of 68 numeric claims in 50 Claude answers, 2 could be checked against an official figure; 65% of the rest are measures outside the catalog (vaccine effectiveness, polls, crime, home prices). This is why the citation check was added.

**C1 on public sentences** (`gold_public_1.json`, 67 rows): F1 **0.65 → 0.75–0.81** after counting Wikipedia-style "(Source: …)" citations as sources, treating encyclopedia-style numbers as statistics, and rejecting a "no source" decision when the source detector finds one. The C1 labels of this set were relabeled by our rules (AI-assisted, reviewed by Suning; 11 of 67 changed); against the original labels the latest run scores 0.75, against ours 0.81.

**C3, C5, C6 on public sentences:** precise but conservative (precision 0.80–1.00, recall 0.21–0.32). Most misses come from the model applying a narrower definition than our rules, e.g. not counting "is generally considered" as vague attribution.

## What was built

- Detectors: numbers and statistics (131/140 examples of *Statistic Formats for Claim Detection*), 269-term bias word list, sentence splitting, source detection (including "(Source: …)" citations and "an assessment by X").
- Multi-agent pipeline (Plan / Task / Check / Debug / Judge) on C1–C6 with deterministic scoring, served by `/pipeline`.
- C2 against six official sources (BLS, Census, FRED, CDC, World Bank, Data Commons; 43 series), cached, with hedge-aware tolerances and a reason code for every undecided result.
- Citation check: links in the answer are tied to their sentences, the cited pages are opened, and the numbers are looked up by code (`gisun/tools/citations.py`).
- Extension: agent-decided highlights, details panel with the two source lines, citation / in-your-face modes, C3/C4 calibration quiz, prebunking banner, gate question.
- Evaluation: our 50 Claude answers labeled by both of us; public test sets for C1, C2, C3, C5, C6; LOGIC set for C4; the 180-sentence C2 set.

## Limitations

**Of the method**
- The citation check finds a number on the cited page; it can't tell whether that number means the same thing. Pages behind a login or paywall, scanned PDFs and pages built by JavaScript can't be read ("couldn't open it").
- C2 covers official recurring statistics only (43 series). One-off studies, polls and viral claims are outside it by design.
- For C1 and C3–C6 the model makes the final call; the checks can reject decisions without evidence, but a model can still argue its way to the wrong answer. Only C2's comparison is decided by code.
- ChatGPT changes its page layout often. If highlights or links stop working, check the selectors at the top of `extension/content.js`.

**Of the checks**
- C2 on real answers is narrow: of 68 numeric claims in 50 Claude answers, only 2 could be checked against an official figure. Most numbers are measures outside the catalog.
- C2 compares one year at a time; a span of years ("during his eight years in office") is forced into a single-year comparison. Measure names the agent writes differently from the catalog ("car accident deaths" vs motor vehicle traffic deaths) are missed. State unemployment comes from Data Commons, not BLS directly.
- C1 can still decide "no source" when a citation ends the same sentence, and may read "reference facts" as "no source needed".
- C5 doesn't always act on "is considered / allegedly" phrases the detector already found.
- C3, C5 and C6 are conservative: precision 0.80–1.00 but recall 0.21–0.32 on public sentences.
- Sentence splitting breaks on some abbreviations ("Jan. 6", "H. pylori"), so those sentences are never checked.
- The citation check was built for ChatGPT's page as of Fall 2026; a sentence with no link of its own is checked against the sources listed for the whole answer.

**Of the evaluation**
- The C1 changes were tuned on `gold_public_1.json` and not re-run on held-out sets (`gold_answers.json`, public parts 2 and 3) with the final code.
- Some gold labels disagree with `labeling_rules.md` (a few C4 and C6 rows in `gold_labels_combined.json`), and the LOGIC C4 labels were not spot-checked.
- The sources of the non-C2 rows of `gold_public_{1,2,3}.json` were not recorded.
- There is no C2 validation set of real claims labeled for measure / place / period (RQ4).
- The C3/C4 quiz was not piloted with users, and general mode has no labeled test set of its own.

**Of the extension**
- Works on chatgpt.com only, and breaks when ChatGPT changes its page (selectors at the top of `extension/content.js`).
- Slow on a laptop model: answers are checked one at a time, and C3–C6 take one model call per claim and criterion.
- The gate question is a fixed example (top of `extension/gate.js`), and there is no options page: settings are changed from the service worker console.

## Tests (no model needed)
```bash
python -m unittest discover tests
```
Covers numeric detection edge cases, sentence splitting, source detection (`gisun/tools/attribution.py`), C2 lookups and comparisons, the pipeline flow with a scripted fake model (`tests/test_pipeline.py`), the C6 pre-filter and guidance (`tests/test_c6.py`), the citation check (`tests/test_citations.py`), guidance vs the labeling rules (`tests/test_labeling_rules.py`), forced criteria (`tests/test_forced.py`), the Plan agent's keep rule (`tests/test_plan_keep.py`) and the two test-set scripts (offline). Run it after touching any regex. `python -m pytest -q` runs the same tests.

## Project structure

```
/
├── README.md
├── LICENSE                      # MIT (code and our own data; third-party data keeps its own terms)
├── server.py                    # FastAPI backend (uvicorn server:app): /verify + /pipeline from gisun/api.py
├── requirements.txt
│
├── gisun/                       # The checker: Tier 1 detectors + multi-agent pipeline
│   ├── detectors/               # Tier 1, no model
│   │   ├── numeric.py           #   detect_numeric_claims(): percentages, amounts, counts, ratios, years
│   │   ├── bias.py              #   detect_bias_framing(): word-list matching (data/bias_wordlist.json)
│   │   ├── claims.py            #   extract_claims(): flags -> scored, de-duplicated claims
│   │   └── sentences.py         #   sentence splitting shared by the detectors
│   ├── preprocess.py            # detectors -> claims with context and attribution
│   ├── criteria.py              # C1-C6 criteria: question, guidance and tools for the agents
│   ├── agents/                  # plan, task, debug, judge, check, loop, toolbox
│   ├── tools/                   # attribution, citations (open cited pages), language, numbers (C2 tolerances), retrieval (statistics APIs)
│   ├── scoring.py               # claim / response risk from criterion decisions
│   ├── pipeline.py              # entry point (python -m gisun.pipeline), modes, phases
│   ├── api.py                   # POST /pipeline, GET /pipeline/{id} (background jobs + cache)
│   └── llm.py, config.py        # model backend (Ollama / OpenAI-compatible) and settings
│
├── extension/                   # Chrome extension (Manifest V3): background.js, content.js, prebunk.js, gate.js, calibration.js, styles.css
│
├── data/                        # Data the code reads at run time
│   ├── bias_wordlist.json       #   curated word list (269 terms, 6 categories)
│   ├── stat_series.json         #   which official series (BLS, Census, FRED, CDC, World Bank, Data Commons) answers which C2 measure
│   └── stat_cache.json          #   cached API responses with their query dates
│
├── evaluation/                  # Measuring GiSuN
│   ├── evaluate.py              #   RQ1/RQ2: criterion accuracy / P / R / F1, risk agreement
│   ├── run_ablation.py          #   RQ3: full / no_judge / no_debug / task_only
│   ├── run_all.py               #   tests + gold-file checks + RQ1-RQ3 in one go
│   ├── zero_tool.py             #   one-call, no-tools baseline
│   ├── c2_report.py             #   the C2 results (built test set + real answers) in one screen
│   ├── status_report.py        #   any run: decisions per criterion, and why the undecided ones are undecided
│   └── datasets/                #   c2_catalog_testset (-> gold_c2_catalog.json), c2_us_testset (-> gold_c2_us.json)
├── datasets/                    # Only what runs need: gold_example.json (tests, run_all),
│                                #   collected/claude_2026-10-12.json (the 50 answers the HPC run checks),
│                                #   gold_answers.json, gold_labels_combined.json, gold_public_{1,2,3}.json,
│                                #   gold_combined.json, gold_c4_logic.json, gold_c2_us.json, gold_c2_catalog.json (HPC gold sets),
│                                #   gold_public_1_c1_ours.json and relabel/ (C1 rows relabeled by our rules).
│                                #   Everything else (labels, C4 and insertion sets, candidates) was moved out
│                                #   of the repo on 11/3/2026; it is in git history before that date.
├── tests/                       # Unit tests, no model (python -m unittest discover tests)
├── hpc/                         # Hamilton HPC Slurm jobs (vLLM), see docs/PIPELINE.md
│
├── docs/
│   ├── PIPELINE.md              # Multi-agent pipeline: design, criteria, run, evaluation
│   ├── DEVELOPMENT.md           # Results, limitations, tests, code layout (this file)
│   ├── ADDING_A_SOURCE.md       # How to add an official statistics source for C2
│   ├── labeling_rules.md        # Strict per-criterion labeling rules
│   └── C3_C4_USER_CALIBRATION.md  # The C3/C4 strictness quiz: design
│
├── logs/                        # Slurm job logs (folder must exist before sbatch)
└── .env                         # API keys (git-ignored, create it yourself; see gisun/config.py)

Run results go to evaluation/outputs/ (git-ignored). Raw downloads (HC3, WildChat) go to datasets/raw/
(git-ignored).
```


