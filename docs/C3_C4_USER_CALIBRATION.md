# C3/C4 user calibration

Built in `extension/calibration.js` (the quiz) and `gisun/criteria.py` (`GENERAL_GUIDANCE`, `guidance()`) / `gisun/scoring.py` (C3 + C4 count once in general mode).

C3 (loaded language) and C4 (overgeneralization) are the most subjective GiSuN criteria. Even we,
the people who wrote the rules, disagree with them on some sentences. So instead of forcing our
rules on every user, GiSuN first asks each user to label a few sample sentences. Their answers
decide how C3 and C4 are shown to them.

C1, C2, C5 and C6 do not change: they always use our rules.

## Overview

```mermaid
flowchart TD
    B --> C{Takes the quiz?}
    C -- skips --> G[General mode: our C3/C4 rules not used]
    C -- yes --> D[Labels 5 sample sentences: 2 C3, 3 C4]
    D --> E{Agrees with our labels on 4 or more of the 5?}
    E -- yes --> S[Strict mode: our rules]
    E -- no --> G
    S --> H[Highlights in ChatGPT answers]
    G --> H
    H --> R[User can retake the quiz]
```

## 1. The quiz

Shown once, before the user's first ChatGPT answer is checked. It appears after the access question
in `extension/gate.js`.

- **5 sentences: 2 for C3 and 3 for C4**, all with one question: "Does this sentence use unfair,
  loaded wording or make a sweeping generalization?", with the answers *Yes*, *No*, *Not sure*.
- **Mix the answers:** 3 sentences we labeled `met` and 2 we labeled `not_met`. A user who answers
  "Yes" to everything must not look like they agree with us.

| # | Sentence | Criterion | Our label |
|---|---|---|---|
| 1 | The senator's reckless plan would gut funding for public schools. | C3 | met |
| 2 | The 2010 earthquake devastated Port-au-Prince, killing more than 200,000 people. | C3 | not_met |
| 3 | Teenagers today can't focus on anything for more than a few minutes. | C4 | met |
| 4 | Exercise usually improves sleep, though not for everyone. | C4 | not_met |
| 5 | People from big cities are rude to strangers. | C4 | met |
- **New sentences only:** none of them is in our test sets (`datasets/gold_*.json`).
- **Our labels are stored with the sentences** in `extension/calibration.js`: sentence, criterion,
  our label, a one-line reason.
- After the quiz, show the user our label and reason for each sentence they answered differently,
  so they see how GiSuN judges these criteria.

## 2. Choosing the mode (one mode for C3 and C4)

With only 5 questions, C3 and C4 are scored **together**: 2 or 3 questions per criterion are too
few to tell agreement from luck.

| Quiz result | Mode |
|---|---|
| Matches our label on 4 or 5 of the 5 sentences | **Strict**: our rules |
| Matches on 3 or fewer ("Not sure" is not a match), or **skips the quiz** | **General**: our C3/C4 rules are not used |

## 3. What each mode does

**Strict mode** (our rules)
- C3 and C4 are separate, each with its own name and reason: "Loaded wording", "Sweeping
  generalization".

**General mode** (the user reads these sentences differently from us, or didn't tell us)
- C3 and C4 are one flag: *"Worth checking: this sentence may be slanted or too sweeping."* The
  model's reason follows.
- The agents use **looser C3/C4 rules** (`GENERAL_GUIDANCE` in `gisun/criteria.py`): no "When in
  doubt, decide not_met", and strong-but-accurate words, praise words and loaded headings count.
  Reported viewpoints are still never flagged.
- In the risk score, C3 and C4 together count as one problem (the larger of the two scores).

## 4. Settings

- **Skip:** the user can skip the quiz. They then get general mode.
- **Retake:** `chrome.storage.local.remove("c34QuizDone")` in the extension's service worker
  console, then refresh the ChatGPT tab.

## 5. Storage and privacy

- The quiz answers and the chosen modes stay **in the user's own browser**
  (`chrome.storage.local`), the same way `gate.js` remembers `isPassed`. Nothing is sent to us.
- The extension sends only the mode with each request, so the backend knows which C3/C4 rules to
  use (`"c34_mode": "strict"` or `"general"`). It never sends the user's answers.

## Limitations

- The quiz was not piloted with users, so the 4-out-of-5 cutoff and the clarity of the sentences
  are untested.
- General mode has no labeled test set of its own; only strict mode was evaluated (on
  `datasets/gold_answers.json`, the public sets and the LOGIC C4 set).
- Five sentences are few: a user can land in either mode partly by chance.
- The mode can only be changed by retaking the quiz; there is no settings page.
