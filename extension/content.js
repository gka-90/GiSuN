console.info("[GiSuN] content script loaded: check-on-request mode");
// Flow: observe_dom_for_new_response() -> processResponse()
//   -> background.js (POST /pipeline, poll): the agents check every claim in the answer
//   -> render_claims(): underline the risky claim sentences and mark the words the agents quoted
//   -> handle_interaction_mode(): hover tooltip or blocking modal; click a highlight for details
// Only a "checking..." note is shown while the agents work. If they can't run (backend down,
// pipeline error), the instant rule highlights from POST /verify are shown instead.

// Old ChatGPT layout used data-message-author-role; the 2026 layout (chatgpt.com/uc/...) uses data-message-role.
// The Oct 2026 layout dropped both: an answer is a <div class="DilRenderer-… DilResponseRoot-HfQrEh …">.
// The part after the dash is a build hash that changes, so match on the stable "DilResponseRoot" prefix.
// Nov 2026 layout: one [data-response-body] per answer (the older attributes are kept for older layouts)
const RESPONSE_SELECTOR = '[data-response-body], [data-message-author-role="assistant"], [data-message-role="assistant"], [class*="DilResponseRoot"]';
// The user's messages, to send the question along with the answer
const USER_SELECTOR = '[data-message-author-role="user"], [data-message-role="user"], [data-markdown-text-style="user-message"], [data-content-search-unit-key$=":user"]';
const MARKDOWN_SELECTOR = '[data-markdown-text-style="assistant-message"], .markdown, [data-assistant-markdown]';
// ChatGPT's prompt box is a contenteditable div (#prompt-textarea); older layouts used a real <textarea>
const PROMPT_INPUT_SELECTOR = '#prompt-textarea, form textarea, form [contenteditable="true"]';
const SEND_BUTTON_SELECTOR = '[data-testid="send-button"], button[aria-label*="Send"]';
const STREAM_DONE_MS = 1500; // no changes for this long = response finished streaming
const SELF_TEST_MS = 15000; // warn if the page has conversation turns but none match our selectors
// Rule highlights only (fallback): bare years are context, not claims; highlighting every
// year trains users to ignore highlights.
const QUIET_TYPES = new Set(["year"]);
// Claims at these risk levels are highlighted; "low" means the agents found no problem
const HIGHLIGHT_RISKS = new Set(["medium", "high"]);
// Plain-language names for the pipeline criteria, shown in tooltips, the modal and the panel
const CRITERION_LABELS = {
  C1: "No source for the number",
  C2: "A source gives a different figure",
  C3: "Loaded wording",
  C4: "Sweeping generalization",
  C5: "Vague source (\"experts say\")",
  C6: "Cause and effect without evidence",
};
// The same checks said the positive way, for "Checked and fine: ..."
const FINE_LABELS = {
  C1: "the number has a source",
  C2: "matches official data",
  C3: "neutral wording",
  C4: "not a sweeping generalization",
  C5: "the source is specific",
  C6: "no unsupported cause",
};
// General C3/C4 mode (calibration.js: quiz skipped or answered differently from us): C3 and C4
// are one "worth checking" flag, not two named problems
const GENERAL_C34_LABEL = "Worth checking: this sentence may be slanted or too sweeping";
// The name shown for a criterion: in general mode C3 and C4 share one "worth checking" name
function criterionLabel(cid) {
  if (c34Mode === "general" && (cid === "C3" || cid === "C4")) return GENERAL_C34_LABEL;
  return CRITERION_LABELS[cid] ?? cid;
}
const BLOCK_TAGS = new Set([
  "P", "LI", "H1", "H2", "H3", "H4", "H5", "H6", "PRE", "BLOCKQUOTE", "TR", "TD", "TH", "DIV",
]);

let currentMode = "citation"; // "citation" | "in_your_face"
let deepMode = "no_judge"; // pipeline mode: full | no_judge | no_debug | task_only (all need a model)
let c34Mode = "strict"; // the user's C3/C4 mode from the quiz (calibration.js): "strict" | "general"
const pendingTimers = new Map();
const processedText = new WeakMap();

// The answer text to check. One ChatGPT message can hold several answer blocks (a follow-up such as
// "California vs Texas" is drawn into the same message as a second block), so use the newest one.
function answerBlock(response) {
  const blocks = [...response.querySelectorAll(MARKDOWN_SELECTOR)]
    .filter((b) => !b.parentElement?.closest(MARKDOWN_SELECTOR)); // outer blocks only
  return blocks.at(-1) ?? response;
}
const results = new WeakMap(); // response container -> pipeline result, for the click panel
const statusNotes = new WeakMap(); // response -> its "GiSuN is checking..." note
let offlineNoticeShown = false;
// One pipeline run at a time: answers already on the page wait their turn instead of
// all hitting the model at once
let pipelineQueue = Promise.resolve();

// Detect new responses

function observe_dom_for_new_response() {
  const observer = new MutationObserver((mutations) => {
    for (const m of mutations) {
      const target = m.target.nodeType === Node.ELEMENT_NODE ? m.target : m.target.parentElement;
      const response = outermostResponse(target);
      if (response) scheduleCheck(response);

      for (const node of m.addedNodes) {
        if (node.nodeType !== Node.ELEMENT_NODE) continue;
        if (node.matches(RESPONSE_SELECTOR)) scheduleCheck(outermostResponse(node));
        node.querySelectorAll(RESPONSE_SELECTOR).forEach((r) => scheduleCheck(outermostResponse(r)));
      }
    }
  });
  observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  // Responses already on the page when the script loads never trigger a mutation
  document.querySelectorAll(RESPONSE_SELECTOR).forEach((r) => scheduleCheck(outermostResponse(r)));
}

// The answer container around el. If one matching container sits inside another (a renderer
// nested in the answer), use the outer one, so an answer is checked once, as a whole.
function outermostResponse(el) {
  let response = el?.closest(RESPONSE_SELECTOR);
  for (let outer = response?.parentElement?.closest(RESPONSE_SELECTOR); outer; outer = outer.parentElement?.closest(RESPONSE_SELECTOR)) {
    response = outer;
  }
  return response;
}

// ChatGPT streams text in piece by piece, so wait until a response stops changing
function scheduleCheck(response) {
  if (!response) return;
  clearTimeout(pendingTimers.get(response));
  pendingTimers.set(response, setTimeout(() => {
    pendingTimers.delete(response);
    settle(response);
  }, STREAM_DONE_MS));
}

// GiSuN checks an answer only when the user asks: a button under every answer (or Option+Shift+G
// for the last one). Guessing which answer is "new" broke on ChatGPT's layouts (follow-ups drawn
// into an earlier message, ads, card answers), and checking on request never queues up old answers.
function settle(response) {
  const text = buildTextMap(answerBlock(response)).text;
  if (!text.trim()) return;
  if (resultsByText.has(text) || manualChecks.has(response)) {
    console.debug("[GiSuN] redraw / asked", text.slice(0, 40));
    processResponse(response); // checked before (redrawn by ChatGPT) or asked for: show it
  } else if (processedText.get(response) !== text) {
    offerCheck(response, text);
  }
}

const manualChecks = new WeakSet(); // answers the user asked GiSuN to check
const checkButtons = new WeakMap(); // response -> its "Check this answer" button
const buttonsByText = new Map(); // answer text -> its button, so one answer gets one button

// One button per answer. ChatGPT sometimes swaps in a new element for an answer it already drew
// (and the old button stays behind), and a layout can have two matching elements for one answer;
// keyed on the element alone, each of those got a button of its own. So reuse a button that already
// sits right after the answer, or that was made for the same answer text.
function offerCheck(response, text) {
  if (checkButtons.get(response)?.isConnected) return;
  const next = response.nextElementSibling;
  const existing = next?.classList.contains("gisun-check-btn") ? next : buttonsByText.get(text);
  if (existing?.isConnected) {
    checkButtons.set(response, existing);
    return;
  }
  const button = makeEl("button", "gisun-check-btn", "Check this answer with GiSuN");
  button.type = "button";
  // Look the answer up when clicked: ChatGPT may have redrawn it since the button was added
  button.addEventListener("click", () => {
    button.remove();
    checkNow(answerBefore(button) ?? response);
  });
  checkButtons.set(response, button);
  if (text) buttonsByText.set(text, button);
  response.parentNode?.insertBefore(button, response.nextSibling);
}

// The answer a button belongs to: the element right before it, if that is an answer
function answerBefore(button) {
  const prev = button.previousElementSibling;
  return prev?.matches(RESPONSE_SELECTOR) ? outermostResponse(prev) : null;
}

// A button with no answer right before it was left behind when ChatGPT redrew the answer
function removeStrayButtons() {
  document.querySelectorAll(".gisun-check-btn").forEach((b) => answerBefore(b) || b.remove());
}

function checkNow(response) {
  checkButtons.get(response)?.remove();
  checkButtons.delete(response);
  manualChecks.add(response);
  processResponse(response);
}

function allResponses() {
  return [...new Set([...document.querySelectorAll(RESPONSE_SELECTOR)].map(outermostResponse))]
    .filter((r) => r && r.textContent.trim());
}

// A safety net: answers whose changes the observer missed still get their button
// (and stray buttons from redrawn answers are cleared first)
setInterval(() => {
  removeStrayButtons();
  allResponses().forEach((r) => pendingTimers.has(r) || settle(r));
}, 3000);

// Option+Shift+G: check the last answer on the page
document.addEventListener("keydown", (e) => {
  if (e.altKey && e.shiftKey && e.code === "KeyG") {
    const last = allResponses().at(-1);
    if (last) checkNow(last);
  }
});

// The agents decide what gets highlighted; until they finish, only a status note is shown
async function processResponse(response) {
  manualChecks.delete(response); // one request checks the answer as it is now; new text asks again
  checkButtons.get(response)?.remove();
  const container = answerBlock(response);
  const { text, segments } = buildTextMap(container);
  // Our own highlighting also triggers the observer; the text is unchanged, so skip it
  if (!text.trim() || processedText.get(response) === text) {
    console.debug("[GiSuN] skip", !text.trim() ? "empty" : "same text as last time", text.slice(0, 40));
    return;
  }
  processedText.set(response, text);
  container.dataset.gisunMode = currentMode;

  // ChatGPT re-renders earlier answers when a new question is sent; an answer already checked on
  // this page is redrawn from its result instead of going back into the queue
  const done = resultsByText.get(text);
  if (done) {
    console.debug("[GiSuN] redraw an answer already checked");
    results.set(container, done);
    const flagged = render_claims(container, done);
    setStatus(response, "done", summaryMessage(flagged, done));
    return;
  }
  console.debug("[GiSuN] checking an answer", text.slice(0, 60));
  setStatus(response, "checking", "GiSuN is checking the claims in this answer…");
  const citations = await collectCitations(response, container, segments, text);
  // while it runs, the note counts finished checks ("9 of 15 checks done"); highlights still come at the end
  const onProgress = ({ done, total }) => {
    if (buildTextMap(container).text !== text) return; // the answer changed: a new check will replace this one
    setStatus(response, "checking", progressMessage(done, total));
  };
  const res = await enqueue(() => requestPipeline(text, findQuestion(container), citations, onProgress));
  if (buildTextMap(container).text !== text) return; // the answer changed meanwhile; a new check is scheduled

  if (res.error) {
    await showRuleHighlights(response, container, text, res.error);
    return;
  }
  results.set(container, res.result);
  resultsByText.set(text, res.result);
  const flagged = render_claims(container, res.result);
  setStatus(response, "done", summaryMessage(flagged, res.result));
  handle_interaction_mode(currentMode, container, flagged.map(claimModalItem));
}

const resultsByText = new Map(); // answer text -> its result, for answers ChatGPT redraws

function enqueue(task) {
  const run = pipelineQueue.then(task, task);
  pipelineQueue = run.catch(() => {});
  return run;
}

// background.js does the POST and the polling; resolves with { result } or { error }.
// onProgress({done, total}) is called while it runs: background.js sends "progress" messages to this tab,
// tagged with this request's id so each note goes to the right answer.
const progressHandlers = new Map(); // requestId -> onProgress
let nextRequestId = 0;

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === "progress") progressHandlers.get(msg.requestId)?.(msg);
});

function requestPipeline(text, question, citations, onProgress) {
  const requestId = `${Date.now()}-${nextRequestId++}`;
  if (onProgress) progressHandlers.set(requestId, onProgress);
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ type: "pipeline", requestId, text, question, mode: deepMode, c34Mode, citations }, (res) => {
      progressHandlers.delete(requestId); // done (or failed): no more progress for this request
      resolve(chrome.runtime.lastError ? { error: chrome.runtime.lastError.message } : res ?? { error: "no reply" });
    });
  });
}

// The note while a check runs. done === null: the Plan agent is still choosing the checks.
function progressMessage(done, total) {
  if (done === null || total === null) return "GiSuN is planning the checks for this answer…";
  if (!total) return "GiSuN found nothing that needs checking; finishing up…";
  return `GiSuN is checking… ${done} of ${total} check${total === 1 ? "" : "s"} done`;
}

// The user's question is the closest user message before this response
function findQuestion(container) {
  const before = [...document.querySelectorAll(USER_SELECTOR)]
    .filter((u) => u.compareDocumentPosition(container) & Node.DOCUMENT_POSITION_FOLLOWING);
  return before.at(-1)?.innerText.trim() ?? "";
}

// Fallback when the agents can't run: the rule highlights from POST /verify (or, with the
// backend down, background.js's small built-in detectors), with a note saying so
async function showRuleHighlights(response, container, text, error) {
  const { flags: allFlags, source } = await requestFlags(text);
  if (buildTextMap(container).text !== text) return;
  if (source === "fallback") showOfflineNotice();
  const flags = allFlags.filter((f) => !QUIET_TYPES.has(f.type));
  render_highlights(container, flags);
  setStatus(response, "fallback", source === "server"
    ? `GiSuN's agents couldn't check this answer (${error}), so these are the basic rule highlights.`
    : "GiSuN's backend isn't running, so only a few basic patterns are highlighted.");
  handle_interaction_mode(currentMode, container, flags.map(flagModalItem));
}

function requestFlags(text) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ type: "verify", text }, (res) => {
      if (chrome.runtime.lastError) {
        console.warn("[GiSuN]", chrome.runtime.lastError.message);
        resolve({ flags: [], source: "error" });
      } else {
        resolve({ flags: res?.flags ?? [], source: res?.source });
      }
    });
  });
}

// Tell the user once instead of quietly showing the much weaker fallback highlights
function showOfflineNotice() {
  if (offlineNoticeShown) return;
  offlineNoticeShown = true;
  const note = makeEl("div", "gisun-offline",
    "GiSuN's backend isn't running, so only a few basic patterns are highlighted. " +
    "Start it with: uvicorn server:app --port 8000 (click to dismiss)");
  note.setAttribute("role", "status");
  note.addEventListener("click", () => note.remove());
  document.body.appendChild(note);
  setTimeout(() => note.remove(), 15000);
}

// A short note under the answer: "checking...", then the summary (or why the rules were used)
function setStatus(response, state, message) {
  let note = statusNotes.get(response);
  if (!note?.isConnected) {
    note = makeEl("div", "gisun-status");
    note.setAttribute("role", "status");
    response.parentNode?.insertBefore(note, response.nextSibling); // next to the answer, like the prebunk banner
    statusNotes.set(response, note);
  }
  note.className = `gisun-status gisun-status-${state}`;
  note.textContent = message;
}

function summaryMessage(flagged, result) {
  // agent_share 0 = every model call failed (no model running), so nothing was decided.
  // agent_share null = the model was reached but its Plan agent ran no checks (it judged every
  // criterion not to apply); that used to be reported as "no model was reachable" too.
  const how = !result.model || result.agent_share === 0 ? " (no model was reachable, so the claims could not be checked)"
    : result.agent_share === null ? " (the AI planner found nothing that needed checking)" : "";
  const sources = sourceSummary(result);
  const misses = flagged.filter((c) => c.score.risk === "low").length;
  const risky = flagged.length - misses;
  const missNote = misses ? " The dashed underline marks the number not found on its cited page; click it for details." : "";
  if (!risky) return `GiSuN checked this answer: no claims flagged${how}.${sources}${missNote}`;
  const high = flagged.filter((c) => c.score.risk === "high").length;
  return `GiSuN: ${risky} claim${risky > 1 ? "s" : ""} worth checking` +
    `${high ? ` (${high} high risk)` : ""}${how}. Hover a highlight for the reasons, click it for details.${sources}`;
}

// What the citation check found across the whole answer, so a clean answer still says why:
// " 2 numbers found on the cited sources ✓" / " 4 numbers name a source, but there was no link to open."
function sourceSummary(result) {
  const counts = { found: 0, not_found: 0, unreachable: 0, named: 0, none: 0 };
  const hosts = { found: new Set(), not_found: new Set() };  // which pages: where it was found / where we looked
  const host = (u) => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return u; } };
  for (const c of result.claims || []) {
    const s = c.number_check?.source;
    if (s in counts) counts[s] += 1;
    for (const p of c.citation_check?.pages ?? []) {
      if (s === "found" && p.found?.length) hosts.found.add(host(p.url));
      if (s === "not_found" && p.read) hosts.not_found.add(host(p.url));
    }
  }
  const on = (k) => (hosts[k].size ? ` (${[...hosts[k]].join(", ")})` : "");
  const subject = (k) => `${counts[k]} statement${counts[k] > 1 ? "s" : ""} with ${counts[k] > 1 ? "numbers" : "a number"}`;
  const parts = [];
  if (counts.found) parts.push(`${subject("found")}: found on the cited page${on("found")} ✓`);
  if (counts.not_found) parts.push(`${subject("not_found")}: not found on the cited pages${on("not_found")} ✗`);
  if (counts.unreachable) parts.push(`${subject("unreachable")}: the cited page couldn't be opened`);
  if (counts.named) parts.push(`${subject("named")}: cited by a ChatGPT source chip, whose link GiSuN can't open. Tip: ask ChatGPT to "include the full source URLs as plain text at the end" so GiSuN can check the numbers on those pages`);
  if (counts.none) parts.push(`${subject("none")}: no source`);
  return parts.length ? ` ${parts.join("; ")}.` : "";
}

// Builds the plain text sent to the backend, plus a map from text offsets back to DOM text nodes.

// ChatGPT's inline citation chips ("Department… +1"): a badge with the source's name and no link.
// Their text is left out of the answer text (it would be glued onto the sentence) and sent as a
// citation marker instead, see collectCitations().
const CHIP_SELECTOR = '[data-d-component="badge"][data-pill]';

function buildTextMap(root) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => (n.parentElement?.closest(CHIP_SELECTOR) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  const segments = [];
  let text = "";
  let lastBlock = null;

  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const block = closestBlock(node, root);
    if (lastBlock && block !== lastBlock && !/\s$/.test(text)) text += "\n";
    lastBlock = block;
    segments.push({ node, start: text.length });
    text += node.data;
  }
  return { text, segments };
}

// The links in an answer (ChatGPT's citation chips) with their position in `text`, so the backend
// can tie each link to the sentence it ends and open it for the citation check. A link outside the
// answer text (for example a source list rendered separately) gets the end of the text as its position.
async function collectCitations(response, container, segments, text) {
  const out = [];
  const seen = new Set();
  for (const a of response.querySelectorAll('a[href^="http"]')) {
    let offset = text.length;
    if (container.contains(a)) {
      // the first text at or after the link: inside it (the chip's label) or right after it
      const seg = segments.find(({ node }) => {
        const rel = a.compareDocumentPosition(node);
        return (rel & Node.DOCUMENT_POSITION_CONTAINED_BY) || (rel & Node.DOCUMENT_POSITION_FOLLOWING);
      });
      offset = seg ? seg.start : text.length;
    }
    const key = `${a.href}@${offset}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push({ url: a.href, offset });
    }
  }
  // Citation chips: no link, only the source's name; the position is where the chip sits in the text
  for (const chip of container.querySelectorAll(CHIP_SELECTOR)) {
    const label = chip.textContent.replace(/\s*\+\d+\s*$/, "").trim();
    if (!label) continue;
    const next = segments.find(({ node }) => chip.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING);
    out.push({ chip: label, offset: next ? next.start : text.length });
  }
  return out;
}


function closestBlock(node, root) {
  for (let el = node.parentElement; el && el !== root; el = el.parentElement) {
    if (BLOCK_TAGS.has(el.tagName)) return el;
  }
  return root;
}

// Agent highlights: the claims the agents flagged (medium/high risk). Returns those claims.
function render_claims(container, result) {
  clearHighlights(container);
  const { text, segments } = buildTextMap(container);
  const lower = text.toLowerCase();

  // Where each claim's sentence is in the page text (claims come in reading order)
  const placed = [];
  let cursor = 0;
  for (const claim of result.claims) {
    let start = text.indexOf(claim.sentence, cursor);
    if (start < 0) start = text.indexOf(claim.sentence);
    if (start < 0) continue;
    cursor = start + claim.sentence.length;
    // also underline a low-risk number the cited page doesn't contain, so the user can see which one it is
    const pageMiss = claim.number_check?.source === "not_found";
    if (HIGHLIGHT_RISKS.has(claim.score.risk) || pageMiss) placed.push({ claim, start, end: cursor });
  }

  // 1) Underline each flagged sentence. Last first, so splitting text nodes doesn't move
  //    the offsets of sentences still to come.
  for (const p of [...placed].reverse()) wrapSpan(segments, p.start, p.end, () => claimMark(p.claim));

  // 2) Inside those sentences, mark the exact words the agents quoted as evidence ("job-killing",
  //    "12%"). The Check agent guarantees the quotes are in the answer; match case-insensitively
  //    like it does, and skip a quote that overlaps one already marked.
  const keys = [];
  for (const p of placed) {
    for (const key of keyWords(p.claim)) {
      const at = lower.indexOf(key.quote.toLowerCase(), p.start);
      if (at >= 0 && at + key.quote.length <= p.end) keys.push({ ...key, claim: p.claim, start: at, end: at + key.quote.length });
    }
  }
  keys.sort((a, b) => a.start - b.start || b.end - a.end);
  const kept = keys.filter((k, i) => !keys.slice(0, i).some((o) => o.start < k.end && k.start < o.end));
  const fresh = buildTextMap(container).segments; // the text nodes changed in step 1
  for (const k of kept.reverse()) wrapSpan(fresh, k.start, k.end, () => keyMark(k));

  return placed.map((p) => p.claim);
}

// The words the agents quoted from the answer for each problem they found, merged per quote
function keyWords(claim) {
  const byQuote = new Map();
  for (const [cid, d] of Object.entries(claim.criteria)) {
    if (d.decision !== "met") continue;
    for (const e of d.evidence ?? []) {
      const quote = (e.quote ?? "").trim();
      if (e.source !== "response" || !quote) continue;
      const key = byQuote.get(quote.toLowerCase()) ?? { quote, reasons: [] };
      key.reasons.push(criterionLabel(cid));
      byQuote.set(quote.toLowerCase(), key);
    }
  }
  return [...byQuote.values()];
}

// Rule highlights (fallback only): one <mark> per flag
function render_highlights(container, flags) {
  clearHighlights(container);
  const { text, segments } = buildTextMap(container);

  // Work backwards so splitting text nodes doesn't shift the offsets of flags still to come
  const sorted = [...flags].sort((a, b) => b.start_index - a.start_index);
  let lastStart = Infinity;

  for (const flag of sorted) {
    if (flag.end_index > lastStart) continue;
    if (text.slice(flag.start_index, flag.end_index) !== flag.matched_value) {
      console.warn("[GiSuN] flag offsets don't match the page text, skipping:", flag);
      continue;
    }
    lastStart = flag.start_index;
    wrapSpan(segments, flag.start_index, flag.end_index, () => ruleMark(flag));
  }
}

// Wrap text[start:end] in marks. A span can cross several text nodes (e.g. "8.<b>5%</b>"),
// so each piece gets its own mark from makeMark().
function wrapSpan(segments, start, end, makeMark) {
  for (let i = segments.length - 1; i >= 0; i--) {
    const { node, start: nodeStart } = segments[i];
    const a = Math.max(start, nodeStart) - nodeStart;
    const b = Math.min(end, nodeStart + node.data.length) - nodeStart;
    if (a < b) wrapRange(node, a, b, makeMark());
  }
}

function wrapRange(node, a, b, mark) {
  if (b < node.data.length) node.splitText(b);
  const target = a > 0 ? node.splitText(a) : node;
  target.parentNode.insertBefore(mark, target);
  mark.appendChild(target);
}

function clearHighlights(container) {
  // (the text nodes the marks split stay split; their text, and so every offset, is unchanged)
  container.querySelectorAll("mark.gisun-flag, mark.gisun-claim").forEach((mark) => mark.replaceWith(...mark.childNodes));
}

// A flagged claim sentence (underlined in its risk colour)
function claimMark(claim) {
  const pageMiss = claim.score.risk === "low" && claim.number_check?.source === "not_found";
  const mark = makeEl("mark", `gisun-claim gisun-claim-${pageMiss ? "pagemiss" : claim.score.risk}`);
  mark.dataset.gisunClaim = claim.claim_id;
  mark.dataset.gisunLabel = claimLabel(claim);
  return mark;
}

// The words inside a flagged claim that the agents pointed to
function keyMark(key) {
  const mark = makeEl("mark", `gisun-flag gisun-key gisun-key-${key.claim.score.risk}`);
  mark.dataset.gisunClaim = key.claim.claim_id;
  // hover = the short name of the problem; the reasoning is in the click panel
  const risk = key.claim.score.risk;
  mark.dataset.gisunLabel = `${risk[0].toUpperCase()}${risk.slice(1)} risk: ${[...new Set(key.reasons)].join("; ")}.`;
  return mark;
}

// A rule flag (fallback only)
function ruleMark(flag) {
  const mark = makeEl("mark", `gisun-flag gisun-${flagKind(flag)}`);
  mark.dataset.gisunLabel = flagLabel(flag);
  return mark;
}

// "High risk: No source for the number; Loaded wording." -- for the tooltip and the modal
function claimLabel(claim) {
  const problems = Object.entries(claim.criteria)
    .filter(([, d]) => d.decision === "met")
    .map(([cid]) => criterionLabel(cid));
  const risk = claim.score.risk;
  if (risk === "low" && claim.number_check?.source === "not_found") {
    return "Number not found on the cited page: check it there yourself.";
  }
  // new Set: in general mode C3 and C4 have the same name, so it is listed once
  return `${risk[0].toUpperCase()}${risk.slice(1)} risk: ${[...new Set(problems)].join("; ")}.`;
}

// "risk" = loaded/biased phrasing, "citation" = number that needs a source
function flagKind(flag) {
  return flag.type === "bias_framing" ? "risk" : "citation";
}

// Warnings, not verdicts (open problem #14): the rules can't tell whether a claim is true,
// only that it is worth a second look. Only the agents' C2 can say a source disagrees.
function flagLabel(flag) {
  if (flag.type === "bias_framing") {
    if (flag.category === "vague_or_unsourced_attribution") {
      return "Vague source: who exactly says this? Worth checking before you rely on it.";
    }
    return `Possibly loaded wording (${(flag.category ?? "bias").replace(/_/g, " ")}): how else could this be put?`;
  }
  if (flag.type === "quantity") {
    return "A sweeping quantity with no number or source: worth checking how many, and according to whom.";
  }
  const kind = flag.type.replace(/_/g, " ");
  return `${kind[0].toUpperCase()}${kind.slice(1)} with no source given: worth checking before you rely on it.`;
}

//Interaction modes

// items: [{ quote, label, kind }] -- flagged claims, or rule flags in the fallback
function handle_interaction_mode(mode, container, items) {
  container.dataset.gisunMode = mode;
  if (mode === "in_your_face" && items.length > 0) showModal(items);
}

function claimModalItem(claim) {
  const quote = claim.sentence.length > 140 ? `${claim.sentence.slice(0, 137)}…` : claim.sentence;
  return { quote, label: claimLabel(claim), kind: claim.score.risk === "high" ? "risk" : "citation" };
}

function flagModalItem(flag) {
  return { quote: flag.matched_value, label: flagLabel(flag), kind: flagKind(flag) };
}

// Citation mode: hovering a highlight shows its reasons (the innermost mark: key words before sentences)
function setupTooltip() {
  const tip = makeEl("div", "gisun-tooltip");
  tip.hidden = true;
  document.body.appendChild(tip);

  document.addEventListener("mouseover", (e) => {
    const mark = e.target.closest?.("mark.gisun-flag, mark.gisun-claim");
    if (!mark || mark.closest("[data-gisun-mode]")?.dataset.gisunMode !== "citation") {
      tip.hidden = true;
      return;
    }
    const rect = mark.getBoundingClientRect();
    tip.textContent = mark.dataset.gisunClaim ? `${mark.dataset.gisunLabel} Click for details.` : mark.dataset.gisunLabel;
    tip.style.left = `${rect.left}px`;
    tip.style.top = `${rect.bottom + 6}px`;
    tip.hidden = false;
  });
  window.addEventListener("scroll", () => { tip.hidden = true; }, true);
}

// Blocking modal; if one is already open, new items are added to it instead of stacking modals
function showModal(items) {
  let overlay = document.querySelector(".gisun-overlay");
  if (!overlay) {
    overlay = makeEl("div", "gisun-overlay");
    const modal = makeEl("div", "gisun-modal");
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    const button = makeEl("button", "gisun-modal-ok", "I'll check these");
    button.type = "button";
    button.addEventListener("click", () => overlay.remove());

    modal.append(
      makeEl("h2", "", "Read this response critically"),
      makeEl("p", "", "This response contains claims worth checking before you rely on them:"),
      makeEl("ul", "gisun-modal-list"),
      button,
    );
    overlay.appendChild(modal);
    document.body.appendChild(overlay);
    button.focus();
  }

  const list = overlay.querySelector(".gisun-modal-list");
  for (const item of items) {
    list.appendChild(makeEl("li", `gisun-${item.kind}`, `"${item.quote}": ${item.label}`));
  }
}

// Clicking an agent highlight opens a panel with that claim's full verdict (no new model call:
// the result is already here)
function setupClaimDetails() {
  document.addEventListener("click", (e) => {
    const mark = e.target.closest?.("mark[data-gisun-claim]");
    const container = mark?.closest("[data-gisun-mode]");
    const result = container && results.get(container);
    const claim = result?.claims.find((c) => String(c.claim_id) === mark.dataset.gisunClaim);
    if (claim) renderDeepResult(showDeepPanel(mark), claim, result);
  });
  // The panel is fixed to the viewport, so close it when the conversation scrolls under it
  window.addEventListener("scroll", (e) => {
    if (!e.target.closest?.(".gisun-deep")) document.querySelector(".gisun-deep")?.remove();
  }, true);
}

// Risk level, the problems found (with any source quotes), what was fine and what couldn't be checked
function renderDeepResult(panel, claim, result) {
  const footer = makeEl("p", "gisun-deep-meta", result.model && result.agent_share
    ? `Checked by ${String(result.model).split("/").pop()}.`
    : "The agents didn't finish this check.");

  const { risk, unverified } = claim.score;
  const heading = makeEl("p", `gisun-deep-risk gisun-deep-${risk}`,
    `${risk[0].toUpperCase()}${risk.slice(1)} risk${unverified ? ": the number couldn't be verified" : ""}`);
  const entries = Object.entries(claim.criteria);
  // new Set: in general mode C3 and C4 have the same name, so it is listed once
  const labelsWhere = (decision) => [...new Set(entries.filter(([, d]) => d.decision === decision).map(([cid]) => criterionLabel(cid)))];
  const problems = entries.filter(([, d]) => d.decision === "met");
  const fine = [...new Set(entries.filter(([, d]) => d.decision === "not_met").map(([cid]) => FINE_LABELS[cid] ?? criterionLabel(cid)))];
  const unknown = labelsWhere("undetermined");

  const list = makeEl("ul", "gisun-deep-list");
  for (const [cid, d] of problems) {
    const item = makeEl("li", "", `${criterionLabel(cid)}: ${d.reasoning}`);
    for (const e of d.evidence ?? []) {
      const o = e.official;  // a C2 figure: the record fetched from the statistics API
      if (o) item.appendChild(makeEl("div", "gisun-deep-source",
        `Source: ${o.source}, series ${o.series_id}: ${o.value_text} for ${o.period} (looked up ${o.query_date})`));
      else if (e.source && e.source !== "response") item.appendChild(makeEl("div", "gisun-deep-source", `Source (${e.source}): "${e.quote}"`));
    }
    if (d.by === "failed") {
      item.appendChild(makeEl("div", "gisun-deep-meta", "The agent didn't finish this check."));
    }
    list.appendChild(item);
  }

  const children = [makeEl("p", "gisun-deep-claim", claim.sentence), heading];
  const numberLines = numberCheckLines(claim);
  if (numberLines) children.push(numberLines);
  children.push(problems.length ? list : makeEl("p", "", "No problems found in this sentence."));
  if (fine.length) children.push(makeEl("p", "gisun-deep-meta", `Checked and fine: ${fine.join(", ")}.`));
  if (unknown.length) children.push(makeEl("p", "gisun-deep-meta", `Couldn't check: ${unknown.join(", ")}.`));
  children.push(footer);
  setPanel(panel, children);
}

// The two lines shown for a number: is it on the cited page, and does it match official data
const SOURCE_TEXT = {
  found: "✓ found on the cited page",
  not_found: "✗ not found on the cited page",
  unreachable: "the cited page couldn't be opened",
  named: "cited by a ChatGPT source chip, whose link GiSuN can't open. Tip: ask ChatGPT to \"include the full source URLs as plain text at the end\", then check again",
  none: "no source given",
};
// No link on the sentence itself: the numbers were looked for on the sources the answer lists
const SOURCE_TEXT_LISTED = {
  found: "✓ found on a source the answer lists",
  not_found: "✗ not found on the sources the answer lists",
  unreachable: "the sources the answer lists couldn't be opened",
};
const OFFICIAL_TEXT = {
  matches: "✓ matches the official figure",
  conflicts: "✗ conflicts with the official figure",
  unverifiable: "couldn't be checked against official data",
  not_checked: "no single official figure to compare with",
};

function numberCheckLines(claim) {
  const nc = claim.number_check;
  if (!nc) return null;
  const box = makeEl("div", `gisun-number-check${nc.warn ? " gisun-number-warn" : ""}`);
  const listed = nc.scope === "answer";
  const sourceText = listed && SOURCE_TEXT_LISTED[nc.source] ? SOURCE_TEXT_LISTED[nc.source] : SOURCE_TEXT[nc.source] ?? nc.source;
  const source = makeEl("div", "", `Source: ${sourceText}`);
  let rows = 0;
  const pages = (claim.citation_check?.pages ?? []).map((p) => p.url);
  for (const url of pages.length ? pages : claim.citations ?? []) {
    const link = makeEl("a", "gisun-cite-link", new URL(url).hostname);
    link.href = url;
    link.target = "_blank";
    link.rel = "noopener";
    source.appendChild(document.createTextNode(" "));
    source.appendChild(link);
  }
  // "no source given" is already said in the reason below, and "no official figure" says nothing new
  if (nc.source !== "none") { box.appendChild(source); rows += 1; }
  const failed = (claim.citation_check?.pages ?? []).filter((p) => !p.read);
  if (failed.length && nc.source !== "found") {
    box.appendChild(makeEl("div", "gisun-deep-meta",
      failed.map((p) => `${new URL(p.url).hostname}: ${p.why ?? p.reason}`).join("; ")));
  }
  if (nc.official === "matches" || nc.official === "conflicts") {
    box.appendChild(makeEl("div", "", `Official data: ${OFFICIAL_TEXT[nc.official]}`));
    rows += 1;
  }
  if (nc.warn) { box.appendChild(makeEl("div", "gisun-deep-meta", "Check this number yourself before relying on it.")); rows += 1; }
  return rows ? box : null;
}

// One panel at a time, placed under the clicked highlight and kept inside the window
function showDeepPanel(mark) {
  document.querySelector(".gisun-deep")?.remove();
  const panel = makeEl("div", "gisun-deep");
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-label", "GiSuN claim details");
  const close = makeEl("button", "gisun-deep-close", "×");
  close.type = "button";
  close.setAttribute("aria-label", "Close");
  close.addEventListener("click", () => panel.remove());
  panel.append(close, makeEl("div", "gisun-deep-body"));

  const rect = mark.getBoundingClientRect();
  panel.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - 392))}px`;
  panel.style.top = `${Math.min(rect.bottom + 8, window.innerHeight - 200)}px`;
  document.body.appendChild(panel);
  return panel;
}

function setPanel(panel, children) {
  panel.querySelector(".gisun-deep-body").replaceChildren(...children);
}

// Open problem #18: ChatGPT changes its markup often; say so instead of failing silently
function selfTest() {
  setTimeout(() => {
    if (document.querySelector(RESPONSE_SELECTOR)) return;
    const turns = document.querySelectorAll('article, [data-testid^="conversation-turn"]');
    if (turns.length) {
      console.warn(`[GiSuN] ${turns.length} conversation turns on the page, but none match RESPONSE_SELECTOR. ` +
        "ChatGPT's layout has probably changed: update the selectors at the top of content.js.");
    }
  }, SELF_TEST_MS);
}

// Built with createElement/textContent instead of innerHTML: chatgpt.com blocks innerHTML
function makeEl(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text) el.textContent = text;
  return el;
}

//begin

// Set from the service-worker console, e.g. chrome.storage.sync.set({deepMode: "task_only"})
chrome.storage.sync.get({ mode: "citation", deepMode: "no_judge" }, (stored) => {
  currentMode = stored.mode;
  deepMode = stored.deepMode;
});
chrome.storage.onChanged.addListener((changes) => {
  if (changes.mode) currentMode = changes.mode.newValue;
  if (changes.deepMode) deepMode = changes.deepMode.newValue;
  if (changes.c34Mode) c34Mode = changes.c34Mode.newValue ?? "strict";
});
// The quiz result lives in chrome.storage.local (it stays on this computer), unlike the settings above
chrome.storage.local.get({ c34Mode: "strict" }, (stored) => {
  c34Mode = stored.c34Mode;
});

setupTooltip();
setupClaimDetails();
observe_dom_for_new_response();
selfTest();
