# Boski's Personal Agent Benchmark, checked

The code and data behind our post on Boski's "Personal Agent Benchmark 2026" (outofplace.space, 18 December 2026):

- English: https://www.outofplace.space/blog/boski-personal-agent-benchmark
- Polish: https://www.outofplace.space/pl/blog/boski-przegral-benchmark-trzyma-cvv

Three parts. We re-read the numbers Boski published, we ran seven tasks of our own on Boski, Muse, Grok Bot and the bare Claude models, and we put the agents on 34 public BrowseComp and BrowseComp-ZH questions. The published files are the ones the post links, byte for byte.

## Check our numbers

You need Node 24 or later and nothing else: there are no dependencies to install and no keys.

```sh
# 1. Every number in the post, recomputed from the published files with its own arithmetic.
node reproduce/verify.mjs

# 2. Boski's seven pages from the Internet Archive, each checked against the SHA-256 we recorded.
node reproduce/fetch-archive.mjs

# 3. Boski's table parsed again from the archived page; the diff should be empty.
RESEARCH_RAW_DIR=raw node scripts/research/boski-benchmark/02-extract.mjs --snapshot 2026-12-17
git diff --stat raw/

# 4. Run 1 again: it now also checks every quote against the archived pages.
node reproduce/verify.mjs

# 5. The pipeline's unit tests (sign test, decomposition, Wilson, Polish PIT arithmetic).
node --test "scripts/research/boski-benchmark/**/*.test.mjs"

# 6. The independent test's sample, drawn again from the benchmarks' public files with our seed.
#    Decrypted questions go to raw/boski-benchmark/independent/, which git ignores; keep them offline.
RESEARCH_RAW_DIR=raw node scripts/research/boski-benchmark/independent/sample.mjs
git diff --stat scripts/
```

Step 6 downloads the public datasets of BrowseComp, BrowseComp-ZH and INCLUDE. INCLUDE was in the first sample and dropped for the agents by amendment a2. The step then decrypts the data and redraws the sample. When the draw matches, `protocol.json` stays as it is: the same 49 ids, the same question hashes, and the 34 browsing items among them.

`verify.mjs` checks, among other things:

- **The files.** Each file's SHA-256 matches `summary.json` and `datapackage.json`.
- **Boski's own table.** It matches the numbers parsed from Boski's archived post. The Wilson intervals and the exact sign tests on Boski's head-to-head counts are recomputed.
- **Our 93 replication runs.** Every pass or fail matches its run log and the preregistered rubric: a run passes only when every required criterion holds.
- **The independent test.** It recounts every arm on the 34 items, the paired exact McNemar tests against Boski, and the 23 items that neither model without tools answered from memory.
- **The checklist.** Boski's post scores 2.5 of 14.
- **The quotes.** Every quote from Boski's privacy policy, terms and benchmark post appears verbatim in the archived pages. Quotes from posts on X are listed with their links, to be checked by hand.

The Internet Archive rate-limits by address. On a `429 Too Many Requests`, `fetch-archive.mjs` stops at once rather than retry. Wait an hour or so and run it again.

## What is here

| Path | What |
| --- | --- |
| `scripts/research/boski-benchmark/` | The pipeline as we ran it: snapshot, extraction, analysis, the replication protocol and fixtures, the independent test's protocol and runners. Its own [README](scripts/research/boski-benchmark/README.md) and [FINDINGS](scripts/research/boski-benchmark/FINDINGS.md). |
| `scripts/research/_lib/`, `lib/robots/` | The shared helpers it imports, copied from our site repository unchanged. |
| `public/data/blog/boski-personal-agent-benchmark/2026-12-17/` | The published files: CSVs, `summary.json`, `datapackage.json`. They are the same files as on outofplace.space under `/data/blog/boski-personal-agent-benchmark/2026-12-17/`. |
| `raw/boski-benchmark/2026-12-17/` | Boski's table as parsed from its post (`inputs.json`), the SHA-256 and Wayback URL of every page we saved (`pages.json`), and our replication's run logs with each rubric criterion graded (`runs/`). |
| `raw/boski-benchmark/agents/evidence/` | Two of Boski's task logs from our account, quoted in the post. The task ids are withheld. |
| `reproduce/` | `verify.mjs` and `fetch-archive.mjs`, written for this repository. |

## How it was run

- **Who drove the agents.** The agent runs were driven by Claude Code (Claude Opus 5.5) through a browser-control tool, in our own logged-in browser. Logins and captchas were done by a person.
  - Every message sent to an agent was a prompt or an answer-sheet reply from the protocol files, word for word. Once, two answer-sheet replies went together in one message. We checked every text typed into an agent against the protocol, using the session log.
  - The protocol's "a person plays the user" means this scripted user. No model wrote replies of its own.
- **The bare-model baseline.** Claude Sonnet 5.5 and Opus 5.5 ran through Vercel AI Gateway on the five document tasks.
- **The independent test.**
  - Claude Opus 5.5 was the judge, with each benchmark's official grader prompt, called through the gateway.
  - The search and no-tools arms of Sonnet 5.5 and Opus 5.5 called the Anthropic API directly, as amendment a7 records.

### Preregistration, as our git history records it

The commits in this repository are replayed from our site repository. Each one keeps its original author and dates, and names the commit it came from. Git dates are written by whoever commits, so this is our record, not proof.

| Protocol | Committed (UTC) | First run (UTC) |
| --- | --- | --- |
| `replication/tasks.json` (four tasks) | 17 Dec 18:08:49 | 18:11:39 |
| `replication/tasks-hard.json` (three hard tasks) | 18:45:16 | 18:47:59 |
| `replication/tasks-baseline.json` (bare models) | 19:15:29 | 19:16:40 |
| `independent/protocol.json` (sample of 34 items) | 20:01:47 | 20:05:29 |
| `independent/protocol.json`, amendment a7 | 23:28:35 | baselines from 18 Dec 03:13:10 |

Changes after a first run are written into the files as dated amendments, with the reason for each:

- the corrected invoice total in hard task h2, after Boski's first h2 run;
- Boski's and Grok Bot's runs sharing one conversation;
- the independent test's amendments a1 to a7. One Grok Bot item under a7 was sent a few minutes before a7 was committed, as a7 says.

## What is not here, and why

- **BrowseComp and BrowseComp-ZH questions and answers.** That includes every file that contains them: our agents' answers and the judge's transcripts.
  - The benchmarks ship encrypted with a canary and ask that they never appear online as plain text. So this repository holds only item ids and SHA-256 hashes of the question text.
  - To run the same 34 items, `independent/sample.mjs` downloads the public encrypted sets and decrypts them locally. It then draws the sample with the seed in `protocol.json`. The hashes there confirm you have the same questions.
- **Boski's pages.** They are Boski's. `fetch-archive.mjs` gets them from the Internet Archive, byte for byte as we saved them.
- **Screens and transcripts from our accounts on Boski, Muse and Grok Bot.** The run logs here keep every rubric grade, the replies we sent and our notes on each run.
- **Research notes.** The parts we published are `claims.csv`, `compliance.csv` and `stack.csv`, each row with its source.

So `03-analyze.mjs` can't run end to end from this repository. It is here as the code that wrote the published files, and `verify.mjs` recomputes from what is here every number those files publish.

Rerunning the agents needs your own accounts on Boski, Muse and Grok Bot. The baselines need an `AI_GATEWAY_API_KEY` (Vercel AI Gateway) or an `ANTHROPIC_API_KEY`.

## Licence

The code is under the MIT licence (`LICENSE`). The data in `public/data/` and `raw/` is under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Quotes from Boski's documents remain Boski's.

Questions and corrections: contact@outofplace.space.
