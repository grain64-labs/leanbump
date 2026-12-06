#!/usr/bin/env node
// leanbump-scan: list every deprecated or removed Mathlib name a Lean project uses, file and line.
// Runs on your checkout; only the rename-map slice for your two versions is downloaded. No code leaves your machine.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { buildIndex, declaredNames, inSpan, markDeclared, scanFile, tagIdx, totals, totalsLine } from "../src/matcher.mjs";

const DEFAULT_HOST = "https://leanbump.grain64.com";
const USAGE = `usage: leanbump-scan [dir] [--from v4.N.0] [--to v4.M.0] [--json] [--map slice.json]

  dir         the Lean project (default: current directory)
  --from      Mathlib release you are on (default: read from lake-manifest.json, then lean-toolchain)
  --to        Mathlib release you are moving to (default: newest in the rename map)
  --json      print the hits as JSON
  --map FILE  use a rename-map slice saved from ${DEFAULT_HOST}/api/rename-map (works offline)
  --host URL  rename-map server (default ${DEFAULT_HOST})

exit code 1 when at least one name is gone at the target release, 0 otherwise.`;

function parseArgs(argv) {
  const o = { dir: ".", from: null, to: null, json: false, map: null, host: DEFAULT_HOST };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--from") o.from = argv[++i];
    else if (a === "--to") o.to = argv[++i];
    else if (a === "--map") o.map = argv[++i];
    else if (a === "--host") o.host = argv[++i];
    else if (a === "--json") o.json = true;
    else if (a === "-h" || a === "--help") { console.log(USAGE); process.exit(0); }
    else if (a.startsWith("-")) { console.error(`unknown option ${a}\n${USAGE}`); process.exit(2); }
    else o.dir = a;
  }
  return o;
}

function detectPin(dir) {
  try {
    const m = JSON.parse(readFileSync(join(dir, "lake-manifest.json"), "utf8"));
    const pk = (m.packages || []).find((p) => p.name === "mathlib");
    if (pk && tagIdx(pk.inputRev) !== null) return pk.inputRev;
  } catch {}
  try {
    const tc = readFileSync(join(dir, "lean-toolchain"), "utf8").trim();
    const v = /:(v4\.\d+\.0)\b/.exec(tc);
    if (v) return v[1];
  } catch {}
  return null;
}

function leanFiles(root) {
  const out = [];
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      if (name === ".lake" || name === ".git" || name === "node_modules") continue;
      const p = join(d, name);
      const s = statSync(p);
      if (s.isDirectory()) walk(p);
      else if (name.endsWith(".lean")) out.push(p);
    }
  };
  walk(root);
  return out.sort();
}

const o = parseArgs(process.argv.slice(2));
const root = resolve(o.dir);
const from = o.from || detectPin(root);
if (!from || tagIdx(from) === null) {
  console.error("Could not tell which Mathlib release this project is on. Pass --from v4.N.0.");
  process.exit(2);
}
let slice;
if (o.map) slice = JSON.parse(readFileSync(o.map, "utf8"));
else {
  const url = `${o.host}/api/rename-map?from=${encodeURIComponent(from)}${o.to ? `&to=${encodeURIComponent(o.to)}` : ""}`;
  const res = await fetch(url, { headers: { "user-agent": "leanbump-scan" } });
  if (!res.ok) { console.error(`rename map: ${res.status} ${await res.text()}`); process.exit(1); }
  slice = await res.json();
}
const p = tagIdx(from), t = tagIdx(slice.to);
const rows = slice.rows.map(([old, nw, conf, module, since, first_idx, last_idx, removed]) => ({ old, new: nw, conf, module, since, first_idx, last_idx, removed: removed === 1 }));
const index = buildIndex(rows.filter((r) => inSpan(r, p, t)));
const files = leanFiles(root);
const sources = files.map((f) => [relative(root, f), readFileSync(f, "utf8")]);
const declared = declaredNames(sources.map(([, s]) => s));
const hits = sources.flatMap(([f, s]) => markDeclared(scanFile(f, s, index, t), declared));
const tot = totals(hits);
if (o.json) console.log(JSON.stringify({ from, to: slice.to, totals: tot, hits }, null, 2));
else {
  console.log(`${from} -> ${slice.to}: ${totalsLine(tot)} (${files.length} .lean files; name-level scan, \`lake build\` is the judge)`);
  for (const h of hits.filter((x) => x.certainty === "exact" || x.certainty === "by-open")) {
    console.log(`${h.file}:${h.line}:${h.col}  ${h.old} -> ${h.new ?? "(no replacement named)"}  [${h.breaks ? "gone at target" : "deprecated"}${h.confidence < 0.8 ? ", check" : ""}]`);
  }
  if (tot.possible) console.log(`${tot.possible} more possible matches (suffix-only); re-run with --json to see them.`);
}
process.exit(tot.will_break > 0 ? 1 : 0);
