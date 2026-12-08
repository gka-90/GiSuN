# GiSuN

**GiSuN is a Chrome extension that helps you read ChatGPT answers critically.**
When ChatGPT finishes an answer, GiSuN checks every claim, opens the sources the answer cites to see whether its numbers are really there, compares numbers with official U.S. and international statistics, and underlines what is worth a second look.

Built by Gideon Kobea and Suning Hong for the CS Senior Seminar at Hamilton College, Fall 2026.

---

## Contents

1. [What GiSuN checks](#what-gisun-checks)
2. [What you need](#what-you-need)
3. [Install (one time, about 15 minutes)](#install-one-time-about-15-minutes)
4. [Start GiSuN (every time)](#start-gisun-every-time)
5. [Using GiSuN](#using-gisun)
6. [Settings](#settings)
7. [Troubleshooting](#troubleshooting)
8. [Privacy and limitations](#privacy-and-limitations)
9. [For developers](#for-developers)
10. [License](#license)

---

## What GiSuN checks

Every sentence is checked for six common problems:

| | Question | Example of a problem |
|---|---|---|
| **C1** | Does it say where the number came from? | "averaged 12%" with no source |
| **C2** | Is the number actually right? | official data says 8.1%, not 12% |
| **C3** | Does the wording take a side? | "job-killing" |
| **C4** | Does it claim "always" or "everyone" without support? | "everyone agrees" |
| **C5** | Does it hide behind "experts say"? | "studies show", "is widely considered" |
| **C6** | Does it claim cause and effect without evidence? | "the lockdowns caused it" |

For every number, you see two lines:

- **Source:** found on the cited page · not found on the cited page · couldn't open it · named but no link · no source
- **Official data:** matches · conflicts · couldn't be checked

The strongest warning is a number that cites a source, is **not** on that page, **and** conflicts with official data.

---

## What you need

- **Google Chrome** (or another Chromium browser: Edge, Brave, Arc).
- **macOS, Linux or Windows** with **Python 3.11**. The commands below are for macOS. On other systems, use the same steps with your package manager.
- **A language model** that runs on your own computer. GiSuN does not send your answers to any cloud AI service. Pick one:
  - **Laptop (simplest):** [Ollama](https://ollama.com) with a small Qwen model. You need 8 GB of RAM or more. Checks are much slower than on the HPC.
  - **Hamilton CS HPC (faster, 10–40 seconds an answer):** see [Use the HPC model](#option-b-hamilton-hpc-model-faster).

Without a model, GiSuN still works but shows only **basic highlights** (numbers and loaded words). The full checks need a model.

---

## Install (one time, about 15 minutes)

### Step 1: Download GiSuN
```bash
git clone https://github.com/gka-90/GiSuN.git
cd GiSuN
```
(Or download the ZIP from GitHub and unzip it.)

### Step 2: Set up Python
With [Miniconda](https://docs.conda.io/en/latest/miniconda.html):
```bash
conda create -n ai-guardrail python=3.11 -y
conda activate ai-guardrail
pip install -r requirements.txt
```

### Step 3: Install the model (Ollama)
```bash
brew install ollama
brew services start ollama
ollama pull qwen2.5:3b      # 16 GB of RAM or more
# or, on an 8 GB machine:
ollama pull qwen2.5:1.5b
```
If you pulled `qwen2.5:1.5b`, tell GiSuN which model to use (see [Step 4](#step-4-optional-api-keys-for-official-data)): put `GISUN_MODEL=qwen2.5:1.5b` in `.env`.

### Step 4 (optional): API keys for official data
GiSuN can compare numbers with official statistics. World Bank works without a key. For the other sources, get free keys and put them in a file called **`.env`** in the `GiSuN` folder:

```
GISUN_BLS_KEY=your-key          # https://data.bls.gov/registrationEngine/
GISUN_CENSUS_KEY=your-key       # https://api.census.gov/data/key_signup.html
GISUN_DATACOMMONS_KEY=your-key  # https://apikeys.datacommons.org
GISUN_FRED_KEY=your-key         # https://fredaccount.stlouisfed.org/apikeys
```
Without keys, GiSuN uses its saved copy of official figures and checks fewer numbers. Never share or commit `.env`.

### Step 5: Add the extension to Chrome
1. Go to **`chrome://extensions`**.
2. Turn on **Developer mode** (top-right switch).
3. Click **Load unpacked** and choose the **`extension`** folder inside `GiSuN`. Don't choose the `GiSuN` folder itself.
4. A **GiSuN** card appears. Pin it from the puzzle-piece menu if you like.

---

## Start GiSuN (every time)

1. Make sure Ollama is running (`brew services start ollama` keeps it on after a restart).
2. Open a terminal in the `GiSuN` folder and start the checker. **Keep this window open while you use ChatGPT:**
   ```bash
   conda activate ai-guardrail
   uvicorn server:app --port 8000
   ```
   When it says `Application startup complete`, it's ready. To check, open http://localhost:8000/docs.
3. Open (or refresh) [chatgpt.com](https://chatgpt.com).

To stop GiSuN, press **Ctrl+C** in that terminal.

### Option B: Hamilton HPC model (faster)
If you have a Hamilton CS HPC account:
1. On the HPC, start the model: `sbatch hpc/serve_model.slurm`. Wait until its log says `Application startup complete`.
2. On your laptop, open a tunnel and leave it running:
   ```bash
   ssh -N -L 8011:cs-hpc-node-6:8011 <your-username>@150.209.91.65
   ```
3. In a second terminal, start the checker with the HPC model:
   ```bash
   GISUN_BACKEND=openai_compat GISUN_BASE_URL=http://localhost:8011/v1 \
   GISUN_MODEL=Qwen/Qwen2.5-32B-Instruct-AWQ GISUN_PARALLEL=8 \
   uvicorn server:app --port 8000
   ```
4. When you are done, stop the job on the HPC with `scancel <job id>`. The GPUs are shared.

First-time HPC setup is in [docs/PIPELINE.md](docs/PIPELINE.md#on-the-hamilton-cs-hpc-vllm).

---

## Using GiSuN

**The first time** you open ChatGPT with GiSuN:
1. **A short question** about reading AI answers. Answer it correctly to unlock the chat box. You only do this once.
2. **A 5-question quiz** about how strict you want GiSuN to be about wording:
   - **Strict:** one-sided wording (C3) and sweeping claims (C4) are shown separately.
   - **General:** they are combined into one "worth checking" flag.

   You can skip the quiz. GiSuN then uses general rules.
3. **A one-time tip** on reading the highlights.

**Every answer:**
1. Ask ChatGPT a question. For example: *"Give me 3 statistics about US unemployment with years and percentages."*
2. When the answer finishes, a note under it says **"GiSuN is checking the claims in this answer…"**.
3. When the check is done, risky claims are **underlined**:
   - **Hover** over an underline to see why it was flagged.
   - **Click** it to see the full verdict, the **Source** and **Official data** lines, and the official figure.
4. A banner before you send a question reminds you what to watch for.

GiSuN is a second opinion, not a verdict. An underline means "check this yourself", not "this is false". No underline doesn't guarantee a claim is true.

---

## Settings

Change these in the extension's console. On `chrome://extensions`, click **service worker** on the GiSuN card, paste the command, press Enter, and refresh the ChatGPT tab.

| What | Command |
|---|---|
| Show flagged claims in a pop-up instead of underlines | `chrome.storage.sync.set({mode: "in_your_face"})` |
| Back to underlines (default) | `chrome.storage.sync.set({mode: "citation"})` |
| Faster, lighter check (fewer model calls) | `chrome.storage.sync.set({deepMode: "task_only"})` |
| Most thorough check (slower) | `chrome.storage.sync.set({deepMode: "full"})` |
| Back to the default check | `chrome.storage.sync.set({deepMode: "no_judge"})` |
| Take the strictness quiz again | `chrome.storage.local.remove("c34QuizDone")` |
| See the first-time question again | `chrome.storage.local.remove("isPassed")` |
| See the tip again | `chrome.storage.local.remove("tipsSeen")` |

Chrome may ask you to type `allow pasting` first.

---

## Troubleshooting

| What you see | What to do |
|---|---|
| **"The backend isn't running"**, or only a few words are highlighted | The checker isn't running. Start it ([Start GiSuN](#start-gisun-every-time), step 2) and refresh the ChatGPT tab. |
| **"Basic rule highlights" / "agents couldn't check this answer"** | The model isn't reachable. Run `ollama list` to check Ollama is running and the model is downloaded. On the HPC, check that the tunnel is still open. The note under the answer gives the error. |
| **"Checking…" for a long time** | Small laptop models are slow, and answers are checked one at a time. Switch to the faster check (see [Settings](#settings)) or use the HPC model. |
| **Nothing happens at all** | On `chrome://extensions`, check that GiSuN is on, then click **↻** on its card and refresh ChatGPT. If the card shows **Errors**, open them. |
| **The chat box stays locked, or the banner never appears** | ChatGPT may have changed its page layout. Please report it (see below). |
| **Highlights stop appearing after a ChatGPT update** | Same as above: ChatGPT's page changed and GiSuN needs an update. |
| **`pip install` fails** | Make sure the environment is active (`conda activate ai-guardrail`) and that you are using Python 3.11. |

**Reporting a problem:** open an issue on GitHub. Include what you asked ChatGPT, what GiSuN showed, and the error from the note under the answer or from the terminal.

---

## Privacy and limitations

**Privacy**
- Everything runs on your computer (or on the Hamilton HPC, if you use it). No answer is sent to a cloud AI service.
- The answer text goes only to the checker on your own machine (`localhost:8000`).
- GiSuN opens the web pages the answer cites, to look for its numbers. It also asks official statistics sites (BLS, Census, FRED, CDC, World Bank, Data Commons) for figures.
- Your quiz answers stay in your browser.

**Limitations**
- GiSuN works on **chatgpt.com** only.
- The citation check finds a number on the cited page. It can't tell whether that number means the same thing there. Pages behind a login or paywall, scanned PDFs and some JavaScript-heavy pages can't be read ("couldn't open it").
- Official-data checks cover recurring official statistics: unemployment, population, GDP, prices, health and similar figures (43 series). Polls, one-off studies and viral claims are outside them ("couldn't be checked").
- For wording, sources, sweeping claims and cause-and-effect (C1, C3–C6), the AI model makes the final call, so it can be wrong. Number comparisons (C2) are always done by code, never by the model.
- ChatGPT changes its page often. A ChatGPT update can break GiSuN until we release a fix.

---

## For developers

- **[docs/DEVELOPMENT.md](docs/DEVELOPMENT.md):** how the checks work, evaluation results, project status and TODO, tests, code layout
- **[docs/PIPELINE.md](docs/PIPELINE.md):** the multi-agent pipeline, all configuration variables, HPC runs, evaluation
- **[docs/labeling_rules.md](docs/labeling_rules.md):** the exact rule for each criterion
- **[docs/ADDING_A_SOURCE.md](docs/ADDING_A_SOURCE.md):** how to add an official statistics source
- Tests (no model needed): `python -m unittest discover tests`

---

## License

The code, the word list (`data/bias_wordlist.json`), the series catalog (`data/stat_series.json`), the labeling rules and our own labels are released under the MIT License: see [LICENSE](LICENSE).

**Third-party data is not covered by that license** and stays under its original terms. It is in the repository only to evaluate GiSuN:

| Files | From |
|---|---|
| `datasets/external/logic/edu_all.csv`, `datasets/gold_c4_logic.json` | LOGIC: Jin et al., "Logical Fallacy Detection", Findings of EMNLP 2022, https://github.com/causalNLP/logical-fallacy |
| the C2 rows of `datasets/gold_public_{1,2,3}.json` | QuanTemp: Venktesh et al., SIGIR 2024, https://doi.org/10.1145/3626772.3657874 |
| the other rows of `datasets/gold_public_{1,2,3}.json` | other public datasets (sources to be listed here) |
| `datasets/collected/claude_2026-10-12.json`, the answer texts in `datasets/gold_answers.json` | answers written by Claude and ChatGPT to our prompts |
| `data/stat_cache.json` | responses from the BLS, U.S. Census Bureau, FRED (Federal Reserve Bank of St. Louis), CDC (data.cdc.gov), World Bank and Data Commons APIs. This product uses the FRED® API but is not endorsed or certified by the Federal Reserve Bank of St. Louis |

The 67 C1 labels in `datasets/gold_public_1.json` were relabeled on 2026-11-18 by applying `docs/labeling_rules.md` (AI-assisted, reviewed by Suning); 11 of 67 changed. The original labels are kept in `datasets/relabel/c1_public1_original_gold.json`.
