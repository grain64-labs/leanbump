# leanbump

Move a Lean 4 project to a newer Mathlib release and repair it until `lake build` passes. One release at a time, one git commit per green release, and a report that labels every change.

Home page, docs and the public benchmark: https://grain64.com/leanbump/

## Quick start

Node 18+, git, and [elan](https://github.com/leanprover/elan). No npm dependencies. In your project's checkout, on a clean tree:

```sh
git clone https://github.com/grain64-labs/leanbump ~/leanbump
cd /path/to/your/lean/project
export ANTHROPIC_API_KEY=...          # or OPENROUTER_API_KEY; leave both unset for deterministic fixes only
node ~/leanbump/bin/leanbump.mjs run --to v4.36.0
```

Or without cloning: `npx github:grain64-labs/leanbump run --to v4.36.0`.

Then check it yourself:

```sh
lake build                 # exit 0 when the target is green
git log --oneline          # one "Bump Mathlib to v4.N.0" commit per green release
cat leanbump-report.md     # what changed and why, ready to paste into a PR
```

The release you are on is read from `lake-manifest.json` (then `lean-toolchain`); `--to` defaults to the latest `v4.N.0` tag.

**What it has done so far.** On 8 other public Lean projects, each bumped across 3 or 4 Mathlib releases between v4.28.0 and v4.35.0, 7 broke. The Action with no model key took none of those 7 to its target (each got 1 to 5 of its 5 to 8 releases green). A reference repair by a person steering an agent got 5 of the 7 green, 2 of them with a statement changed. These are a different set from the eight projects in the table below. Per-project diffs and the commands to re-run them: https://grain64.com/leanbump/benchmark/

## In CI: the bump arrives as a pull request

Add `.github/workflows/mathlib-bump.yml`:

```yaml
name: Mathlib bump
on:
  schedule:
    - cron: "0 6 * * 1"   # Mondays 06:00 UTC
  workflow_dispatch:
permissions:
  contents: write
  pull-requests: write
  issues: write
jobs:
  bump:
    runs-on: ubuntu-latest
    timeout-minutes: 300
    steps:
      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0
      - uses: grain64-labs/leanbump@v8
        with:
          anthropic-api-key: ${{ secrets.ANTHROPIC_API_KEY }}   # optional
```

**What the action uploads.** The `upload` input defaults to `"auto"`: for a public repository the action sends the report to leanbump.grain64.com and links its run page from the pull request. That report includes the before and after source text of every change it made. Set `upload: "false"` to keep the report inside GitHub; private repositories upload nothing unless you set `upload: "true"`.

Then tick **Allow GitHub Actions to create and approve pull requests** in Settings → Actions → General. Green at the target: a pull request with one commit per release and every change labelled. Part of the way: the releases that build, plus each error left at the next one with its goal state. None: an issue with that list. Many releases behind: each run stops at its `time-budget` (240 minutes) with the releases that build, and the next run continues the same branch and pull request. Inputs, outputs and what is uploaded: [grain64.com/leanbump/docs/ci/](https://grain64.com/leanbump/docs/ci/).

`v8` is the tag of this release (package version 0.8.0); v1 to v7 are the earlier releases of this repository. To run exactly the code you reviewed, pin the commit SHA the tag points to instead of the tag.

**Try it without write access.** With `dry-run: "true"` the action bumps and repairs as usual, but pushes nothing, uploads nothing and opens nothing. The pull request body goes to the job summary and to a file whose path is the `pr-body` output, so the job needs only `permissions: contents: read` and no secret. This repository runs exactly that at every push ([.github/workflows/verify.yml](.github/workflows/verify.yml)): on GitHub's own runner, the action moves a one-file project from Mathlib v4.35.0 to v4.36.0 with no model key, and keeps the report and the pull request body as an artifact. That check does not cover pushing the branch or opening the pull request. Those need the `contents: write` and `pull-requests: write` permissions above, in your own repository.

## What it does, per Mathlib release from your pin to the target

1. Moves `lean-toolchain` and the Mathlib entry of `lakefile.lean` / `lakefile.toml` / `lake-manifest.json`, runs `lake update mathlib`, `lake exe cache get` and `lake build`.
2. Deterministic fixes, no model: rewrites every name the compiler reports as deprecated to the replacement it names, then the names in Mathlib's rename map for that release. Each batch is kept only if `lake build` reports no more errors than before.
3. If a model key is set, an agent loop on what is left: the model sees each error with its goal state and the lines around it, may ask to read a file or grep Mathlib's sources, and answers with exact-match edits. An edit whose `old` text is not found exactly once is rejected; an iteration that makes the build worse is reverted. At most 8 model calls per release (`--max-iters`).
4. Green: one commit for that release, then the next release. Not green: the tree is reset to the last green release, the attempt is kept on a branch `leanbump/attempt-v4.N.0`, and the run stops.

A guard refuses any model edit a maintainer could not merge: one that adds `sorry` (or `sorryAx`, or the `stop` tactic), `admit`, an `axiom`, `native_decide` (also `decide +native`, `bv_decide`, `Lean.ofReduceBool` and `Lean.ofReduceNat`) or a new or raised `maxHeartbeats`, or that touches `.lake/`, `lake-packages/`, `lean-toolchain`, `lakefile.*` or `lake-manifest.json` at any depth (only the pin move changes those). The model is told why, and the PR body lists every refused edit.

## The report

`leanbump-report.md` and `leanbump-report.json`, per release:

- errors at the new pin, after the deterministic fixes, and at the end;
- every change, `file:line`, labelled `rename`, `signature` or `reproof`, with who made it (compiler deprecation, rename map, agent) and a one-line reason;
- every unresolved error with its goal state;
- wall-clock, model calls, iterations, and tokens in and out (the provider's count; an estimate, characters / 4, when it gives none, and the report says so).

On the terminal, the last lines say how many errors were fixed without a model and what the model did.

## Results on eight public projects (v4.35.0 to v4.36.0, December 2026)

| project | result | errors at new pin → after | edits: deprecation / agent | model calls |
|---|---|---|---|---|
| RemyDegenne/kolmogorov_extension4 | green | 5 → 0 | 0 / 1 | 1 |
| chenle02/neumann-cosine-lean | green, no model needed | 0 → 0 | 4 / 0 | 0 |
| girving/interval | green | 2 → 0 | 2 / 2 | 2 |
| girving/ray | green | 1 → 0 | 2 / 10 | 6 |
| mortarsanjaya/IMOSLLean4 | green | 54 → 0 | 22 / 32 | 2 |
| jaalonso/Calculemus2 | green | 2 → 0 | 0 / 2 | 1 |
| oOo0oOo/LeanSage (v4.34.1, two releases) | green | 1 → 0 | 0 / 2 | 4 |
| Lean-MoDS/StatsMLlib | green at v4.35.0; v4.36.0 left 24 errors, listed | 29 → 24 | 32 / 5 | 4 |

How to read this:
- The agent replies in these runs were written by a model in an interactive session through `--agent handoff` (below), not through an API key, and each reply was compiled file by file before leanbump rebuilt. leanbump built, measured, kept or reverted every reply exactly as it does with a key. So the table shows that the loop and its edits reach a green build; it is not a score for one API model running unattended.
- In this set the deterministic fixes cleared 0 errors at the new pin: the breakage was not plain renames. The 62 deprecation rewrites they kept fix warnings that become errors when Mathlib deletes the old names.
- Three projects first drawn for this set were replaced because they did not build at their own pin (a broken dependency, or a pin to a Mathlib fork). leanbump refuses a Mathlib fork pin up front.
- StatsMLlib was stopped at iteration 4 of 8 for time, not by the cap.
- Leanbump work took 4 to 60 minutes per project, most of it `lake build`.

## Options

```
leanbump run [--to v4.N.0] [options]       bump and repair, one commit per green release
leanbump run --resume                      continue after a handed-off model reply
leanbump scan [dir] [--to v4.N.0] [--json] list renamed or removed names only (no build)

--from TAG        current release (default: read from the project)
--dir DIR         the project checkout (default: current directory)
--no-agent        deterministic fixes only, even if a model key is set
--agent handoff   write each model request to .leanbump/ and stop; reply in a file, then --resume
--model NAME      default claude-sonnet-5-5 (Anthropic) or anthropic/claude-sonnet-5.5 (OpenRouter)
--max-iters N     model calls per release (default 8)
--max-releases N  stop after N releases this run; run again to continue
--time-budget MIN stop before a release that would likely overrun MIN minutes
--build-timeout S stop a single `lake build` after S seconds
--map FILE        a saved rename-map slice (works offline)
--allow-dirty     run on a tree with uncommitted changes
```

Exit code 0 when the target is green, 1 when it stopped earlier (the tree is then green at the last good release), 3 on handoff, 4 when paused on a build timeout (`--pause-on-build-timeout`).

**Bring any model.** `LEANBUMP_AGENT_CMD` names a program, with its arguments, that reads `{"system","prompt"}` JSON on stdin and prints the reply. It runs without a shell: the value is split on spaces (quotes group words), and pipes, redirects and `$VARS` are not interpreted, so put a pipeline in a script and name the script. `--agent handoff` writes each request to `.leanbump/request-<tag>-<n>.md`; put the reply in `.leanbump/response-<tag>-<n>.json` and run `leanbump run --resume`.

**What leaves your machine.** Without a key, only the rename-map slice for your two releases is downloaded from leanbump.grain64.com (the API host); your source stays local. (The GitHub Action is different: see "What the action uploads" above.) With a key, the error messages, goal states, the lines around each error and the files the model asks to read go to the provider you chose, with your key.

## Before a bump: the scan

`leanbump scan /path/to/project --to v4.36.0` lists every renamed or removed Mathlib name the project uses, `file:line:col`, with its replacement, without building anything. Exit code 1 when a name is gone at the target: usable as a CI check. It replaces the earlier `leanbump-scan` repository.

## Test

```sh
npm test
```

Unit tests, including the Anthropic and OpenRouter providers against a local mock server. No network, no Lean needed.

## More

[Leanbump](https://grain64.com/leanbump/): look up any old Mathlib name, scan a public repo in the browser, and the data behind the tool:

- [What a Mathlib bump breaks in 8 real Lean projects](https://grain64.com/leanbump/benchmark/)
- [How long a Mathlib deprecation warning lasts](https://grain64.com/leanbump/alias-lifespan/)
- [Mathlib update tools compared](https://grain64.com/leanbump/alternatives/)

Apache-2.0.
