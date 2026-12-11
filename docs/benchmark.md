# Benchmark: token cost of lookups with and without KB v2

Phase 6 of [plan-kb-v2](plan-kb-v2.md). Run it with:

```sh
bun kb/scripts/bench.ts [--json] [--target 0.9]    # BENCH_WEB_REPO=/path/to/web-repo overrides ../web-builder
```

## What it measures

Ten lookup tasks, five on agent-kit and five on web-builder (404 files, a 4800-line `server.ts`): find a definition, find callers, get a file overview, find importers, find where a concept lives. Per task, three costs in tokens (chars / 4):

- **naive**: grep (capped at 250 lines like the Grep tool) plus whole-file Reads (capped at 2000 lines) of the files the agent must open.
- **ranged**: the same grep, but only line-range Reads (about 70 lines around the hits) instead of whole files. A disciplined agent without the KB, and the honest comparison.
- **v2**: the real `kb` tool output (default budgets) plus at most 70 lines of the target definition when the task needs the code.

A v2 answer that does not contain the expected facts is a failure and is charged baseline + v2. The exit code gates on the **aggregate (token-weighted) reduction against the ranged baseline** (`--target`, default 0.9).

## Result

```
kit-def-resolveChain           def       naive   1542  ranged   503  v2    92   94.0% /  81.7%
kit-callers-defaultProvider    callers   naive   8915  ranged  1806  v2   197   97.8% /  89.1%
kit-outline-work-run-lib       outline   naive   6822  ranged   493  v2   507   92.6% /  -2.8%
kit-importers-config           importers naive  11791  ranged   553  v2    82   99.3% /  85.2%
kit-concept-cooldown           concept   naive  14981  ranged  8094  v2   465   96.9% /  94.3%
web-def-parseCssColor          def       naive  10281  ranged  2521  v2   507   95.1% /  79.9%
web-callers-rgbToOklab         callers   naive  29869  ranged  2405  v2   546   98.2% /  77.3%
web-outline-server             outline   naive  21098  ranged   365  v2   448   97.9% / -22.7%
web-importers-guardrails-hash  importers naive  37076  ranged   301  v2   278   99.3% /   7.6%
web-concept-motion             concept   naive  70487  ranged 43299  v2   572   99.2% /  98.7%

vs naive agent (whole-file reads):   mean 97.0% · aggregate 98.3%
vs ranged agent (grep + ~70 lines):  mean 58.8% · aggregate 93.9%
0 failed of 10
proxy: chars/4 of tool output and file reads; model output and reasoning not counted
```

## How to read it

- Token-weighted, v2 cuts lookup tokens by about 94% against a ranged agent and about 98% against a naive one. That is what a token bill sees, and it is dominated by tasks where grep returns a lot (concept searches, callers of a common symbol).
- Per task (mean of ratios) it is weaker against a ranged agent: about 59%. Where a grep is already cheap (importers of a rarely imported file, a structure overview that `grep -n` of declarations answers), v2 is level with it or slightly more expensive. There is no 90% to win there.
- Before this phase the outline cost more than that grep (731 vs 493 tokens on work-run-lib.ts). It now drops function-local defs and no longer repeats kind and name next to the signature, which brought it to parity.

## Limits

- It is a deterministic proxy: tool output and file reads only. Model output, reasoning, and the tokens spent on prompts, tool schemas and re-read context are not counted. A real session spends most of its tokens there, so **a 90% cut in lookup tokens is not a 90% cut in total usage**. Showing that needs a paired run of real agents on the same tasks, which this does not do.
- The baselines are models of agent behaviour, fixed before the numbers came in but still assumptions.
- The index and KB notes must exist: a repo without `.kb/index.db` pays the first-run indexing cost, which is not counted.
