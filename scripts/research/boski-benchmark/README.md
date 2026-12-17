# Boski's Personal Agent Benchmark, reanalysed and replicated

Data behind the post "Boski: other people's models, a captcha bypass, a benchmark" (`content/blog/{en,pl}/boski-personal-agent-benchmark.mdx`). Three parts:

1. **Reanalysis.** Boski, Inc. published its results for four AI agents on 17 Dec 2026. We archive the post and Boski's legal pages, parse the numbers out of the saved HTML and test what they support.
2. **Replication.** Seven tasks with computed answers, run on Boski, Muse and Grok Bot (Instinct is invite-only), plus a bare-model baseline (Claude Sonnet 5.5 and Opus 5.5 through Vercel AI Gateway) on the five document tasks. Every protocol was committed before its first run.
3. **Paperwork.** What Boski's privacy policy and terms say the product is made of, its public statements, and a timeline, each row checked word for word against an archived source.

Raw files (saved pages, run logs, transcripts, audit evidence) stay outside the repo in `$RESEARCH_RAW_DIR/boski-benchmark/` (`_lib/env.mjs`; default `.raw/research`). The published snapshot goes to `public/data/blog/boski-personal-agent-benchmark/<snapshot>/`. Results are in `FINDINGS.md`.

## Files

| File                                 | Role                                                                                                                                                     |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pages.mjs`                          | The seven Boski pages we archive.                                                                                                                        |
| `01-snapshot.mjs`                    | Fetches them as OutofplaceResearchBot (robots.txt first), saves gzipped HTML, submits each to the Wayback Machine with `--archive` and records the URLs. |
| `02-extract.mjs`                     | Parses the results table and the counts in the text into `inputs.json`; every pattern must match exactly once.                                           |
| `analysis.mjs`                       | Exact binomial sign test, decomposition of head-to-head counts, Wilson intervals, the heatmap and claim helpers.                                         |
| `03-analyze.mjs`                     | CSVs, `summary.json`, `datapackage.json`; re-reads the CSVs and fails on drift; checks every quote in the tables below against its source.               |
| `checklist.json`                     | 14 things an agent benchmark should publish, scored on Boski's post with evidence quotes.                                                                |
| `stack.json`                         | "What Boski is made of": job, provider and the privacy policy's or terms' own words, with section locators.                                              |
| `claims-table.json`                  | Public statements by Boski and its founder, with what we checked them against.                                                                           |
| `timeline.json`                      | Dated events, each with a source.                                                                                                                        |
| `replication/tasks.json`             | The four first tasks: prompts, answer sheet, rubric, amendments.                                                                                         |
| `replication/tasks-hard.json`        | The three hard tasks, registered after the first four had run and before any hard run.                                                                   |
| `replication/tasks-baseline.json`    | The bare-model baseline.                                                                                                                                 |
| `replication/tax.mjs`                | Polish PIT for 2025 in grosze: payroll, single-parent and joint settlement, child relief.                                                                |
| `replication/make-fixtures.mjs`      | The first tasks' documents (statement, PIT-11) as CSV, HTML and PDF.                                                                                     |
| `replication/make-hard-fixtures.mjs` | The hard tasks' documents and their ground truth.                                                                                                        |
| `replication/baseline.mjs`           | Runs the baseline through the gateway (`AI_GATEWAY_API_KEY`).                                                                                            |

## Reproduce

```sh
export RESEARCH_RAW_DIR=$HOME/Documents/outofplace-raw-local/research   # wherever the raw cache lives
node scripts/research/boski-benchmark/01-snapshot.mjs --snapshot 2026-12-17 --archive
node scripts/research/boski-benchmark/02-extract.mjs --snapshot 2026-12-17
node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON scripts/research/boski-benchmark/03-analyze.mjs --snapshot 2026-12-17
node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --test "scripts/research/boski-benchmark/**/*.test.mjs"
```

The agent runs were done by hand in a browser, following the protocol files; their logs (`runs/runs.jsonl`, `runs-hard.jsonl`, `runs-baseline.jsonl`) and the price and flight checks are in the raw folder. Fixture documents are fictional: names, addresses and companies are invented, and the PESEL and NIP numbers pass their checksums but can't belong to anyone (a PESEL dated 30 February, NIPs prefixed 000).
