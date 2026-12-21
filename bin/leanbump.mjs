#!/usr/bin/env node
// leanbump: move a Lean 4 project to a newer Mathlib release and repair it until `lake build` passes.
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { run } from "../src/run.mjs";

const USAGE = `usage: leanbump run [--to v4.N.0] [options]       bump and repair, one commit per green release
       leanbump run --resume                       continue after a handed-off model reply
       leanbump scan [dir] [--to v4.N.0] [--json]  list renamed or removed names only (no build)

run options:
  --to TAG          target Mathlib release (default: the latest v4.N.0 tag)
  --from TAG        current release (default: read from lake-manifest.json, then lean-toolchain)
  --dir DIR         the project checkout (default: current directory)
  --no-agent        deterministic fixes only, even if a model key is set
  --agent handoff   write each model request to .leanbump/ and stop; reply in a file, then --resume
  --model NAME      model id (default claude-sonnet-5-5 with ANTHROPIC_API_KEY, anthropic/claude-sonnet-5.5 with OPENROUTER_API_KEY)
  --max-iters N     model calls per release (default 8)
  --max-releases N  stop after N releases this run (green commits are kept; run again to continue)
  --time-budget MIN stop before the next release when it would likely overrun MIN minutes (default: no limit)
  --build-timeout S stop a single \`lake build\` after S seconds
  --pause-on-build-timeout  a build cut by --build-timeout pauses the run (exit 4) instead of failing the release;
                    \`leanbump run --resume\` continues it with the modules already compiled
  --no-clean-verify skip the final \`lake build\` in a fresh clone of the committed tree (the verdict then
                    comes from the working tree, and the report says so)
  --map FILE        rename-map slice saved from https://leanbump.grain64.com/api/rename-map (works offline)
  --allow-dirty     run on a tree with uncommitted changes (they end up in the first commit)

The model sees compiler errors and the lines around them, never more than the files it asks to read.
Model keys: ANTHROPIC_API_KEY or OPENROUTER_API_KEY, or LEANBUMP_AGENT_CMD (a program and its arguments, run without a shell, reading the request JSON on stdin).
Exit code 0 when the target is green, 1 when it stopped earlier (the tree is then green at the last good release), 3 on handoff, 4 when paused on a build timeout.`;

const argv = process.argv.slice(2);
const cmd = argv[0];
if (!cmd || cmd === "-h" || cmd === "--help") { console.log(USAGE); process.exit(cmd ? 0 : 2); }
if (cmd === "scan") {
  process.argv.splice(2, 1);
  await import(fileURLToPath(new URL("./leanbump-scan.mjs", import.meta.url)));
} else if (cmd === "run") {
  const o = { dir: ".", to: null, from: null, agent: "auto", model: null, maxIters: 8, buildTimeout: 0, map: null, allowDirty: false, resume: false };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--to") o.to = argv[++i];
    else if (a === "--from") o.from = argv[++i];
    else if (a === "--dir") o.dir = argv[++i];
    else if (a === "--no-agent") o.agent = "none";
    else if (a === "--agent") o.agent = argv[++i];
    else if (a === "--model") o.model = argv[++i];
    else if (a === "--max-iters") o.maxIters = +argv[++i];
    else if (a === "--max-releases") o.maxReleases = +argv[++i];
    else if (a === "--time-budget") o.timeBudget = +argv[++i];
    else if (a === "--build-timeout") o.buildTimeout = +argv[++i];
    else if (a === "--map") o.map = resolve(argv[++i]);
    else if (a === "--host") o.host = argv[++i];
    else if (a === "--pause-on-build-timeout") o.pauseOnTimeout = true;
    else if (a === "--no-clean-verify") o.noVerify = true;
    else if (a === "--skip-cache") o.skipCache = true;
    else if (a === "--allow-dirty") o.allowDirty = true;
    else if (a === "--resume") o.resume = true;
    else { console.error(`unknown option ${a}\n${USAGE}`); process.exit(2); }
  }
  o.dir = resolve(o.dir);
  try {
    process.exit(await run(o));
  } catch (e) {
    console.error(`leanbump: ${e.message}`);
    process.exit(2);
  }
} else {
  console.error(`unknown command ${cmd}\n${USAGE}`);
  process.exit(2);
}
