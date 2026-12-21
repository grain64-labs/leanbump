// `leanbump run`: move a Lean project's Mathlib pin one release at a time and repair it until `lake build` passes.
// Per tag: lean-toolchain + lakefile + manifest, `lake exe cache get`, `lake build`, deterministic fixes (compiler
// deprecations, then the rename map; each pass kept only if it helps), then the agent loop when a model is configured.
// One commit per green tag. When a tag cannot be made green the tree is reset to the last green commit and the
// attempt is kept on branch leanbump/attempt-<tag>. leanbump-report.json and leanbump-report.md are written at the end.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { allowNonModules, bumpLakefile, cmpTag, detectPin, git, mathlibFork, mathlibReleases, parseBuild, sh, toolchainAt } from "./lean.mjs";
import { deprecationFacts, planEdits, renameFacts } from "./fix.mjs";
import { buildPrompt, callModel, estimateTokens, parseReply, pickProvider, runLookups, safePath, SYSTEM } from "./agent.mjs";
import { renderMarkdown } from "./report.mjs";
import { refuseEdit, refusedByRule } from "./guard.mjs";
import { verifyClean } from "./verify.mjs";

export const VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
const STATE_DIR = ".leanbump";
const log = (...a) => console.log("leanbump:", ...a);

export async function run(opt) {
  const dir = opt.dir;
  const statePath = join(dir, STATE_DIR, "state.json");
  let st;
  if (opt.resume) {
    if (!existsSync(statePath)) throw new Error("nothing to resume: no .leanbump/state.json");
    st = JSON.parse(readFileSync(statePath, "utf8"));
    log(`resuming at ${st.tags[st.cursor]} (phase ${st.current?.phase})`);
  } else {
    st = await start(opt);
    if (!st) return 0;
  }
  const save = () => writeFileSync(statePath, JSON.stringify(st, null, 1));
  const provider = pickProvider({ agent: st.opt.agent, model: st.opt.model });
  st.report.agent = provider ? { provider: provider.name, model: provider.model || null } : { provider: "none" };

  const runStart = Date.now();
  let doneThisRun = 0, longest = 0;
  while (st.cursor < st.tags.length) {
    const tag = st.tags[st.cursor];
    if (!st.current) {
      const why = stopReason(st.opt, doneThisRun, (Date.now() - runStart) / 1000, longest);
      if (why) { st.report.stopped = { reason: why, next: tag }; log(`stopping before ${tag}: ${why}`); break; }
    }
    const prev = st.cursor === 0 ? st.report.from : st.tags[st.cursor - 1];
    if (!st.current) st.current = newRecord(tag, prev);
    const rec = st.current;
    const t0 = Date.now();
    let out;
    try { out = await runTag(dir, st, rec, provider, save); } catch (e) {
      if (!e.buildPaused) throw e;
      rec.wall_clock_s = round(rec.wall_clock_s + (Date.now() - t0) / 1000);
      save();
      log(`[${tag}] ${e.message}; paused (compiled modules are kept). Run \`leanbump run --resume\` to continue the build.`);
      return 4;
    }
    rec.wall_clock_s = round(rec.wall_clock_s + (Date.now() - t0) / 1000);
    if (out === "handoff") { save(); return 3; }
    st.report.tags.push(finishRecord(rec));
    st.current = null;
    doneThisRun++; longest = Math.max(longest, (Date.now() - t0) / 1000);
    if (rec.status === "failed") break;
    st.cursor++;
    save();
  }
  return await finish(dir, st, statePath);
}

/** Why to stop before the next release, or null. A time budget stops when the longest release so far would overrun it,
 * so a project many releases behind arrives over several runs instead of being cancelled with nothing pushed. */
export function stopReason(opt, done, elapsedS, longestS) {
  if (opt.maxReleases && done >= opt.maxReleases) return `release cap reached (${opt.maxReleases} per run)`;
  if (opt.timeBudget && done > 0 && elapsedS + longestS > opt.timeBudget * 60)
    return `time budget: ${Math.round(elapsedS / 60)} of ${opt.timeBudget} min used, and the longest release took ${Math.round(longestS / 60)} min`;
  return null;
}

async function start(opt) {
  const dir = opt.dir;
  if (!existsSync(join(dir, ".git"))) throw new Error(`${dir} is not a git checkout (leanbump commits one change per Mathlib release)`);
  excludeLocal(dir);
  const dirty = (await git(dir, "status", "--porcelain")).out.trim();
  if (dirty && !opt.allowDirty) throw new Error(`the working tree has uncommitted changes; commit or stash them first:\n${dirty.slice(0, 600)}`);
  const from = opt.from || detectPin(dir);
  const fork = mathlibFork(dir);
  if (fork) throw new Error(`this project builds on a Mathlib fork (${fork}), not on leanprover-community/mathlib4. leanbump moves you to upstream release tags, which would drop the fork's changes. Rebase the fork onto the target tag first, or point the lakefile at upstream Mathlib, then re-run.`);
  if (!from) throw new Error("could not read the Mathlib pin from lake-manifest.json or lean-toolchain; pass --from v4.N.0");
  const releases = await mathlibReleases();
  const target = opt.to || releases[releases.length - 1];
  if (!releases.includes(target)) throw new Error(`${target} is not a Mathlib release tag (latest: ${releases[releases.length - 1]})`);
  const tags = releases.filter((t) => cmpTag(t, from) > 0 && cmpTag(t, target) <= 0);
  if (!tags.length) { log(`already at ${from}; nothing to do for ${target}`); return null; }
  log(`${from} -> ${target}: ${tags.length} release(s): ${tags.join(", ")}`);
  mkdirSync(join(dir, STATE_DIR), { recursive: true });
  const head = (await git(dir, "rev-parse", "HEAD")).out.trim();
  const branch = (await git(dir, "rev-parse", "--abbrev-ref", "HEAD")).out.trim();
  return {
    opt: { maxReleases: opt.maxReleases || 0, timeBudget: opt.timeBudget || 0, agent: opt.agent, model: opt.model, maxIters: opt.maxIters, buildTimeout: opt.buildTimeout, pauseOnTimeout: !!opt.pauseOnTimeout, noVerify: !!opt.noVerify, mapFile: opt.map, host: opt.host, skipCache: opt.skipCache },
    tags, cursor: 0, current: null,
    report: { tool: `leanbump ${VERSION}`, project: dir, branch, start_commit: head, from, target, started_at: new Date().toISOString(), tags: [] },
  };
}

function excludeLocal(dir) {
  const ex = join(dir, ".git", "info", "exclude");
  const have = existsSync(ex) ? readFileSync(ex, "utf8") : "";
  const want = [".leanbump/", "leanbump-report.json", "leanbump-report.md", ".lake/"].filter((l) => !have.split("\n").includes(l));
  if (want.length) { mkdirSync(join(dir, ".git", "info"), { recursive: true }); appendFileSync(ex, (have && !have.endsWith("\n") ? "\n" : "") + want.join("\n") + "\n"); }
}

function newRecord(tag, prev) {
  return {
    tag, from: prev, phase: "bump", status: null, toolchain: null, errors_before: null, errors_after_deterministic: null, errors_after: null,
    deprecation_warnings_before: null, deterministic: [], changes: [], refused: [], unresolved: [], iterations: 0, model_calls: 0,
    tokens: { input: 0, output: 0, measured: true }, wall_clock_s: 0, agent_wait_s: 0, builds: 0, build_s: 0, update_s: 0, cache_s: 0, commit: null, attempt_branch: null, notes: [],
  };
}

const round = (x) => Math.round(x * 10) / 10;

async function build(dir, st, rec) {
  // before every build (idempotent): a run resumed from an older leanbump gets it too
  const opted = allowNonModules(dir);
  if (opted) {
    rec.notes.push(`Mathlib ${rec.tag} declares itself for the module system (requiresModuleSystem); ${opted} now sets allowNonModules, Lake's opt-out for projects whose files have no \`module\` header. Without it Lake warns once per import of Mathlib in every job, which on a large project crashed Lake (stack overflow).`);
    log(`[${rec.tag}] ${opted}: allowNonModules set (Mathlib requires the module system)`);
  }
  const r = await sh("lake", ["build"], { cwd: dir, timeoutSec: st.opt.buildTimeout || 0 });
  rec.builds++; rec.build_s = round(rec.build_s + r.secs);
  // --pause-on-build-timeout: a build cut by --build-timeout pauses the run instead of failing the release; lake keeps
  // the modules it compiled, so `leanbump run --resume` continues the same build (long builds split into short calls)
  if (r.timedOut && st.opt.pauseOnTimeout) throw Object.assign(new Error(`lake build stopped after ${st.opt.buildTimeout}s`), { buildPaused: true });
  try { writeFileSync(join(dir, STATE_DIR, `build-${rec.tag}-${rec.builds}.log`), r.out); } catch {}
  const p = parseBuild(r.out);
  return { code: r.code, ...p, out: r.out };
}

async function runTag(dir, st, rec, provider, save) {
  const tag = rec.tag;
  if (rec.phase === "bump") {
    log(`[${tag}] moving the pin`);
    rec.toolchain = await toolchainAt(tag);
    writeFileSync(join(dir, "lean-toolchain"), rec.toolchain + "\n");
    bumpLakefile(dir, tag);
    // Mathlib's post-update hook runs `lake exe cache get` itself; leanbump runs it once, below, after the
    // toolchain is matched to Mathlib's, so the hook is switched off here (it doubled the fetch).
    const env = { ...process.env, MATHLIB_NO_CACHE_ON_UPDATE: "1" };
    let u = await sh("lake", ["update", "mathlib"], { cwd: dir, env });
    if (u.code) { const u2 = await sh("lake", ["update"], { cwd: dir, env }); u2.secs += u.secs; u = u2; }
    rec.update_s = round(u.secs);
    log(`[${tag}] lake update ${Math.round(u.secs)}s`);
    if (u.code) {
      const others = otherRequires(dir);
      if (/mismatch|incompatible|different revision/i.test(u.out) && others.length)
        return fail(dir, st, rec, `lake update failed: this project also requires ${others.join(", ")}, which pin their own Mathlib. Bump those to ${tag} first, then re-run. ${tail(u.out, 300)}`);
      return fail(dir, st, rec, `lake update failed: ${tail(u.out)}`);
    }
    try {
      const pk = (JSON.parse(readFileSync(join(dir, "lake-manifest.json"), "utf8")).packages || []).find((p) => p.name === "mathlib");
      if (pk && pk.inputRev !== tag) return fail(dir, st, rec, `after lake update the manifest still pins Mathlib at ${pk.inputRev}, not ${tag}; leanbump could not edit this lakefile's mathlib requirement. Set it to ${tag} by hand and re-run.`);
    } catch {}
    // Mathlib's own lean-toolchain is the one its cache was built with; the project must match it exactly.
    const mtc = join(dir, ".lake", "packages", "mathlib", "lean-toolchain");
    if (existsSync(mtc)) {
      const want = readFileSync(mtc, "utf8").trim();
      if (want && want !== rec.toolchain) {
        rec.notes.push(`Mathlib ${tag} builds with ${want}; lean-toolchain set to that`);
        rec.toolchain = want;
        writeFileSync(join(dir, "lean-toolchain"), want + "\n");
      }
    }
    if (!st.opt.skipCache) {
      const c = await sh("lake", ["exe", "cache", "get"], { cwd: dir });
      rec.cache_s = round(c.secs);
      if (c.code) rec.notes.push(`lake exe cache get exited ${c.code}; the build may compile Mathlib itself: ${tail(c.out, 300)}`);
    }
    rec.phase = "build"; save();
  }
  if (rec.phase === "build") {
    log(`[${tag}] lake build`);
    const b = await build(dir, st, rec);
    rec.errors_before = b.errors.length;
    rec.deprecation_warnings_before = b.deprecations.length;
    log(`[${tag}] ${b.errors.length} error(s), ${b.deprecations.length} deprecation warning(s), exit ${b.code}`);
    if (b.code === 0) { rec.errors_after_deterministic = 0; rec.errors_after = 0; }
    if (b.code !== 0 && !b.errors.length) return fail(dir, st, rec, `lake build failed with no Lean error: ${b.fatal || tail(b.out)}`);
    rec.phase = "det"; rec._last = slim(b); save();
  }
  if (rec.phase === "det") {
    // A run stopped mid-pass leaves rewrites on disk that were never measured; sources are untouched before this phase,
    // so put every tracked .lean file back to HEAD and let the passes re-apply and re-measure them.
    const dirty = await sh("git", ["diff", "--name-only", "HEAD", "--", "*.lean"], { cwd: dir });
    const leftover = dirty.out.split("\n").map((s) => s.trim()).filter(Boolean);
    if (leftover.length) { log(`[${tag}] restoring ${leftover.length} file(s) left by an interrupted deterministic pass`); await sh("git", ["checkout", "HEAD", "--", ...leftover], { cwd: dir }); }
    let cur = rec._last;
    const du = await depUpdate(dir, st, rec, cur);
    if (du) cur = du;
    for (const pass of ["compiler-deprecation", "rename-map"]) {
      const facts = pass === "compiler-deprecation" ? deprecationFacts(cur.deprecations) : renameFacts(cur.errors, await renameRows(st, rec));
      const r = await tryPass(dir, st, rec, pass, facts, cur);
      if (r) cur = r;
    }
    rec.errors_after_deterministic = cur.errors.length;
    rec._last = cur;
    if (cur.code === 0) { rec.errors_after = 0; return green(dir, st, rec); }
    if (!provider) return fail(dir, st, rec, "no model configured (set ANTHROPIC_API_KEY or OPENROUTER_API_KEY for the agent loop)");
    rec.phase = "agent"; rec._agent = { extra: [], history: [] }; save();
  }
  if (rec.phase === "agent") return agentLoop(dir, st, rec, provider, save);
  throw new Error(`unknown phase ${rec.phase}`);
}

function slim(b) { return { code: b.code, errors: b.errors, deprecations: b.deprecations }; }
function tail(s, n = 800) { return s.trim().slice(-n); }
// Names of required packages other than mathlib (and its own deps), read from lakefile.toml or lakefile.lean.
export function otherRequires(dir) {
  const skip = new Set(["mathlib", "batteries", "aesop", "Qq", "proofwidgets", "importGraph", "LeanSearchClient", "plausible", "Cli"]);
  let names = [];
  try { const t = readFileSync(join(dir, "lakefile.toml"), "utf8"); names = [...t.matchAll(/\[\[require\]\][^\[]*?name\s*=\s*"([^"]+)"/g)].map((m) => m[1]); } catch {}
  try { const t = readFileSync(join(dir, "lakefile.lean"), "utf8"); names = names.concat([...t.matchAll(/require\s+[«"]?([\w-]+)[»"]?/g)].map((m) => m[1])); } catch {}
  return [...new Set(names)].filter((n) => !skip.has(n));
}

async function renameRows(st, rec) {
  let slice;
  if (st.opt.mapFile) slice = JSON.parse(readFileSync(st.opt.mapFile, "utf8"));
  else {
    const host = st.opt.host || "https://leanbump.grain64.com";
    try {
      const res = await fetch(`${host}/api/rename-map?from=${encodeURIComponent(rec.from)}&to=${encodeURIComponent(rec.tag)}`, { headers: { "user-agent": "leanbump" } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      slice = await res.json();
    } catch (e) { rec.notes.push(`rename map not loaded (${e.message}); the rename pass was skipped`); return []; }
  }
  return (slice.rows || []).map((r) => (Array.isArray(r) ? { old: r[0], new: r[1], confidence: r[2] } : r));
}

/** Errors whose file lives in a required package, not in the project: {pkg -> count}. */
export function depErrorPackages(dir, errors, pkgs) {
  const hit = new Map();
  for (const e of errors) {
    if (existsSync(join(dir, e.file))) continue;
    const p = pkgs.find((n) => existsSync(join(dir, ".lake", "packages", n, e.file)));
    if (p) hit.set(p, (hit.get(p) || 0) + 1);
  }
  return hit;
}

const manifestRevs = (dir) => {
  try { return Object.fromEntries((JSON.parse(readFileSync(join(dir, "lake-manifest.json"), "utf8")).packages || []).map((p) => [p.name, p.rev])); } catch { return {}; }
};

/** Chain projects: when errors sit inside a required package (not mathlib's own deps), move that package to the newest
 * revision its requirement allows (`lake update <pkg>`): its authors have often fixed it for the new Mathlib already.
 * Kept only when the total error count drops and Mathlib stays at the target; otherwise the manifest is put back. */
async function depUpdate(dir, st, rec, cur) {
  const hit = depErrorPackages(dir, cur.errors, otherRequires(dir));
  if (!hit.size) return null;
  const pkgs = [...hit.keys()];
  // kept on the record: a build paused by --build-timeout resumes this pass and must compare against the original pins
  const manifest = rec._depManifest ?? readFileSync(join(dir, "lake-manifest.json"), "utf8");
  rec._depManifest = manifest;
  const before = Object.fromEntries((JSON.parse(manifest).packages || []).map((p) => [p.name, p.rev]));
  rec.deterministic = rec.deterministic.filter((d) => d.pass !== "dependency-update");
  const entry = { pass: "dependency-update", candidates: pkgs.length, applied: 0, kept: false, errors_before: cur.errors.length, errors_after: cur.errors.length, packages: pkgs };
  rec.deterministic.push(entry);
  log(`[${rec.tag}] dependency-update: ${cur.errors.length} error(s), ${[...hit.values()].reduce((a, b) => a + b, 0)} of them inside ${pkgs.join(", ")}; lake update ${pkgs.join(" ")}`);
  const u = await sh("lake", ["update", ...pkgs], { cwd: dir, env: { ...process.env, MATHLIB_NO_CACHE_ON_UPDATE: "1" } });
  const after = manifestRevs(dir);
  const moved = pkgs.filter((p) => after[p] && after[p] !== before[p]);
  const undo = (why) => { writeFileSync(join(dir, "lake-manifest.json"), manifest); delete rec._depManifest; entry.sentence = `Dependency update: ${why}; nothing changed.`; log(`[${rec.tag}] dependency-update: ${why}`); return null; };
  if (u.code) return undo(`lake update ${pkgs.join(" ")} failed (${tail(u.out, 200)})`);
  if (after.mathlib !== before.mathlib) return undo(`updating ${pkgs.join(", ")} would move Mathlib off ${rec.tag}`);
  if (!moved.length) return undo(`${pkgs.join(", ")} already at the newest revision its requirement allows`);
  entry.applied = moved.length;
  const b = await build(dir, st, rec);
  if (!(b.code === 0 || b.errors.length < cur.errors.length)) {
    entry.errors_tried = b.errors.length;
    return undo(`${moved.join(", ")} moved to a newer revision but errors went ${cur.errors.length} -> ${b.errors.length}, so the update was undone`);
  }
  entry.kept = true; entry.errors_after = b.errors.length; delete rec._depManifest;
  entry.moved = moved.map((p) => ({ package: p, from: before[p], to: after[p] }));
  const what = entry.moved.map((m) => `${m.package} ${String(m.from).slice(0, 7)} -> ${String(m.to).slice(0, 7)}`).join(", ");
  entry.sentence = `Dependency update: ${what} (lake-manifest.json), kept (errors ${cur.errors.length} → ${b.errors.length}).`;
  rec.notes.push(`${cur.errors.length - b.errors.length} error(s) were inside required packages; their newer upstream revisions already fix them for ${rec.tag}: ${what} (lake-manifest.json only, no source edit).`);
  log(`[${rec.tag}] dependency-update: kept, ${what}, ${cur.errors.length} -> ${b.errors.length} error(s)`);
  return slim(b);
}

/** Apply one deterministic pass; keep it when errors in the edited files drop (or, for deprecations, do not rise). */
async function tryPass(dir, st, rec, pass, facts, cur) {
  if (!facts.length) { rec.deterministic.push({ pass, candidates: 0, applied: 0, kept: false, errors_before: cur.errors.length, errors_after: cur.errors.length }); return null; }
  const files = new Map();
  for (const f of new Set(facts.map((x) => x.file))) { const p = safePath(dir, f); if (p && existsSync(p)) files.set(f, readFileSync(p, "utf8")); }
  const orig = new Map(files);
  const { edits } = planEdits(facts, files);
  const touched = [...new Set(edits.map((e) => e.file))];
  if (!edits.length) { rec.deterministic.push({ pass, candidates: facts.length, applied: 0, kept: false, errors_before: cur.errors.length, errors_after: cur.errors.length }); return null; }
  for (const f of touched) writeFileSync(join(dir, f), files.get(f));
  log(`[${rec.tag}] ${pass}: ${edits.length} rewrite(s) in ${touched.length} file(s); rebuilding`);
  const b = await build(dir, st, rec);
  const inTouched = (errs) => errs.filter((e) => touched.includes(e.file)).length;
  const before = inTouched(cur.errors), after = inTouched(b.errors);
  const kept = b.code === 0 || (pass === "compiler-deprecation" ? b.errors.length <= cur.errors.length && after <= before : after < before);
  rec.deterministic.push({ pass, candidates: facts.length, applied: edits.length, kept, errors_before: cur.errors.length, errors_after: kept ? b.errors.length : cur.errors.length, errors_in_edited_files: { before, after } });
  if (!kept) {
    for (const f of touched) writeFileSync(join(dir, f), orig.get(f));
    log(`[${rec.tag}] ${pass}: reverted (errors in edited files ${before} -> ${after})`);
    return null;
  }
  for (const e of edits) rec.changes.push({ file: e.file, line: e.line, label: "rename", by: pass, reason: `${e.old} -> ${e.new}` + (pass === "compiler-deprecation" ? " (compiler deprecation notice)" : " (Leanbump rename map)"), before: e.written, after: e.rewritten });
  log(`[${rec.tag}] ${pass}: kept, ${cur.errors.length} -> ${b.errors.length} error(s)`);
  return slim(b);
}

async function agentLoop(dir, st, rec, provider, save) {
  const maxIters = st.opt.maxIters || 8;
  const A = rec._agent;
  let cur = rec._last;
  // resuming a handoff: rebuild to see the tree as it is, then apply the reply that was written
  // a run stopped between writing an iteration's edits and judging them: put those files back first, so the reply
  // is applied once and measured (re-applying on top of itself duplicated text whose "old" is a substring of "new")
  if (A.applying) {
    const files = Object.keys(A.applying.orig);
    log(`[${rec.tag}] restoring ${files.length} file(s) left by interrupted iteration ${A.applying.iter}`);
    for (const f of files) writeFileSync(join(dir, f), A.applying.orig[f]);
    A.applying = null; save();
  }
  // a handoff left at 0 Lean errors means the build failed for a non-Lean reason (a Lake crash); a rebuild may now pass
  if (A.pending && cur && cur.errors.length === 0) {
    log(`[${rec.tag}] resuming with 0 Lean errors left; rebuilding`);
    const b = await build(dir, st, rec);
    cur = slim(b); rec._last = cur; save();
    if (b.code === 0) { A.pending = null; rec.errors_after = 0; save(); return green(dir, st, rec); }
    if (!b.errors.length) return fail(dir, st, rec, `lake build failed with no Lean error: ${b.fatal || tail(b.out)}`);
  }
  if (A.pending) {
    const respPath = join(dir, STATE_DIR, `response-${rec.tag}-${A.pending.iter}.json`);
    if (!existsSync(respPath)) throw new Error(`waiting for the model's reply in ${respPath} (request: ${A.pending.request})`);
    const text = readFileSync(respPath, "utf8");
    if (!A.pending.counted) {
      rec.agent_wait_s = round(rec.agent_wait_s + (Date.now() - A.pending.at) / 1000);
      rec.tokens.input += A.pending.input_tokens; rec.tokens.output += estimateTokens(text); rec.tokens.measured = false;
      A.pending.counted = true; save();
    }
    const r = await applyReply(dir, st, rec, parseReply(text), cur, save);
    A.pending = null;
    cur = r.cur; rec._last = cur; save();
    if (cur.code === 0) { rec.errors_after = 0; return green(dir, st, rec); }
    if (r.stop) return fail(dir, st, rec, r.stop);
  }
  while (rec.iterations < maxIters) {
    // nothing for a model to fix: the build fails outside Lean (Lake crash, out of memory)
    if (cur && cur.code !== 0 && cur.errors.length === 0) return fail(dir, st, rec, "lake build failed with no Lean error left for the model to fix (see the last build log)");
    const hints = hintMap(cur.errors, await renameRows(st, rec));
    const prompt = buildPrompt({ dir, from: rec.from, to: rec.tag, errors: cur.errors, hints, extra: A.extra, history: A.history });
    rec.iterations++; rec.model_calls++;
    if (provider.name === "handoff") {
      const reqPath = join(dir, STATE_DIR, `request-${rec.tag}-${rec.iterations}.md`);
      writeFileSync(reqPath, `# SYSTEM\n\n${SYSTEM}\n\n# USER\n\n${prompt}\n`);
      A.pending = { iter: rec.iterations, request: reqPath, at: Date.now(), input_tokens: estimateTokens(SYSTEM + prompt) };
      log(`[${rec.tag}] handoff: request ${reqPath}; write the reply to ${join(dir, STATE_DIR, `response-${rec.tag}-${rec.iterations}.json`)} and run \`leanbump run --resume\``);
      return "handoff";
    }
    let reply;
    try {
      const r = await callModel(provider, prompt);
      rec.tokens.input += r.input_tokens; rec.tokens.output += r.output_tokens; if (!r.tokens_measured) rec.tokens.measured = false;
      reply = parseReply(r.text);
    } catch (e) { return fail(dir, st, rec, `model call failed: ${e.message}`); }
    const r = await applyReply(dir, st, rec, reply, cur, save);
    cur = r.cur; rec._last = cur; save();
    if (cur.code === 0) { rec.errors_after = 0; return green(dir, st, rec); }
    if (r.stop) return fail(dir, st, rec, r.stop);
  }
  return fail(dir, st, rec, `iteration cap reached (${maxIters} model calls)`);
}

function hintMap(errors, rows) {
  const m = new Map();
  for (const e of errors) {
    if (!e.ident) continue;
    const lastc = e.ident.slice(e.ident.lastIndexOf(".") + 1);
    m.set(e.ident, rows.filter((r) => r.old === e.ident || r.old.endsWith("." + lastc)).slice(0, 5));
  }
  return m;
}

export async function applyReply(dir, st, rec, reply, cur, save = () => {}) {
  const A = rec._agent;
  const it = rec.iterations;
  if (reply.error) { A.history.push(`iteration ${it}: your reply was not usable (${reply.error}); reply with one JSON object.`); return { cur }; }
  A.extra = await runLookups(dir, reply);
  const applied = [], rejected = [];
  const orig = new Map(), next = new Map();
  rec.refused ||= [];
  for (const e of reply.edits) {
    // the mergeability guard (src/guard.mjs): refused edits are recorded and the reason goes back to the model
    const no = refuseEdit(e.file, e.old, e.new);
    if (no) {
      rec.refused.push({ file: String(e.file ?? ""), rule: no.rule, why: no.why, iteration: it, before: String(e.old ?? "").slice(0, 300), after: String(e.new ?? "").slice(0, 300) });
      rejected.push(`${e.file}: REFUSED, ${no.why}; find a fix in the project's own sources that does not need this`);
      continue;
    }
    const p = safePath(dir, e.file);
    if (!p || !existsSync(p)) { rejected.push(`${e.file}: no such project file`); continue; }
    if (typeof e.old !== "string" || typeof e.new !== "string" || !e.old) { rejected.push(`${e.file}: edit needs non-empty "old" and a "new" string`); continue; }
    const src = next.has(e.file) ? next.get(e.file) : readFileSync(p, "utf8");
    const n = src.split(e.old).length - 1;
    if (n !== 1) { rejected.push(`${e.file}: "old" text found ${n} times (must be exactly once): ${JSON.stringify(e.old.slice(0, 80))}`); continue; }
    if (!orig.has(e.file)) orig.set(e.file, src);
    const at = src.indexOf(e.old);
    next.set(e.file, src.replace(e.old, () => e.new));
    const line = src.slice(0, at).split("\n").length;
    applied.push({ file: e.file, line, label: ["rename", "signature", "reproof"].includes(e.label) ? e.label : "reproof", by: "agent", reason: String(e.reason || "").slice(0, 300), before: e.old, after: e.new, iteration: it });
  }
  if (!applied.length) {
    A.history.push(`iteration ${it}: no edit applied${rejected.length ? "; rejected: " + rejected.join(" | ") : ""}${reply.read.length || reply.grep.length ? "; your reads/greps are below" : ""}.`);
    if (!rejected.length && !reply.read.length && !reply.grep.length) return { cur, stop: "the model returned no edits and asked for nothing more" };
    return { cur };
  }
  A.applying = { iter: it, orig: Object.fromEntries(orig) }; save();
  for (const [f, s] of next) writeFileSync(join(dir, f), s);
  log(`[${rec.tag}] iteration ${it}: ${applied.length} edit(s)${rejected.length ? `, ${rejected.length} rejected` : ""}; rebuilding`);
  const b = await build(dir, st, rec);
  const touched = [...orig.keys()];
  const inT = (errs) => errs.filter((e) => touched.includes(e.file)).length;
  const worse = b.code !== 0 && inT(b.errors) > inT(cur.errors) && b.errors.length >= cur.errors.length;
  if (worse) {
    for (const [f, s] of orig) writeFileSync(join(dir, f), s);
    A.history.push(`iteration ${it}: your ${applied.length} edit(s) made things worse (errors in edited files ${inT(cur.errors)} -> ${inT(b.errors)}) and were reverted.${rejected.length ? " Rejected: " + rejected.join(" | ") : ""}`);
    log(`[${rec.tag}] iteration ${it}: reverted (worse)`);
    A.applying = null;
    return { cur };
  }
  A.applying = null;
  rec.changes.push(...applied);
  A.history.push(`iteration ${it}: applied ${applied.length} edit(s) (${applied.map((a) => `${a.file}:${a.line} ${a.label}`).join(", ")}); errors ${cur.errors.length} -> ${b.errors.length}.${rejected.length ? " Rejected: " + rejected.join(" | ") : ""}`);
  log(`[${rec.tag}] iteration ${it}: errors ${cur.errors.length} -> ${b.errors.length}`);
  return { cur: slim(b) };
}

async function green(dir, st, rec) {
  rec.status = rec.changes.length ? "green" : "green-no-edits";
  rec.errors_after = 0;
  await git(dir, "add", "-A");
  const nAgent = rec.changes.filter((c) => c.by === "agent").length, nDet = rec.changes.length - nAgent;
  const msg = `Bump Mathlib to ${rec.tag}\n\nleanbump: ${rec.errors_before} error(s) at the new pin; ${nDet} deterministic rename(s), ${nAgent} agent edit(s); lake build passes.`;
  const c = await git(dir, "commit", "-q", "-m", msg);
  if (c.code) throw new Error(`git commit failed: ${tail(c.out)}`);
  rec.commit = (await git(dir, "rev-parse", "HEAD")).out.trim();
  log(`[${rec.tag}] green, committed ${rec.commit.slice(0, 10)}`);
  return "green";
}

async function fail(dir, st, rec, why) {
  rec.status = "failed";
  rec.notes.push(why);
  const cur = rec._last;
  rec.errors_after = cur ? cur.errors.length : rec.errors_after;
  rec.unresolved = (cur?.errors || []).map((e) => ({ file: e.file, line: e.line, col: e.col, kind: e.kind, message: e.msg, goal: goalOf(e) }));
  // keep the attempt on a side branch, then go back to the last green commit
  const branch = `leanbump/attempt-${rec.tag}`;
  const base = (await git(dir, "rev-parse", "HEAD")).out.trim();
  await git(dir, "add", "-A");
  const c = await git(dir, "commit", "-q", "-m", `leanbump: unfinished attempt at Mathlib ${rec.tag} (${rec.errors_after ?? "unknown"} error(s) left)`);
  if (!c.code) {
    await git(dir, "branch", "-f", branch, "HEAD");
    await git(dir, "reset", "-q", "--hard", base);
    rec.attempt_branch = branch;
  } else await git(dir, "reset", "-q", "--hard", base);
  // lake's view of the tree must match the restored manifest again
  await sh("lake", ["exe", "cache", "get"], { cwd: dir });
  log(`[${rec.tag}] not green: ${why}. Tree reset to ${base.slice(0, 10)} (${rec.from}); attempt kept on ${branch}`);
  return "failed";
}

export function goalOf(e) {
  const d = e.detail.join("\n").trim();
  return d ? d.slice(0, 1500) : null;
}

function finishRecord(rec) {
  const { _last, _agent, phase, ...r } = rec;
  r.errors_fixed_without_model = rec.errors_before == null || rec.errors_after_deterministic == null ? 0 : Math.max(0, rec.errors_before - rec.errors_after_deterministic);
  return r;
}

async function finish(dir, st, statePath) {
  const rep = st.report;
  const tags = rep.tags;
  const greens = tags.filter((t) => t.status.startsWith("green"));
  rep.reached = greens.length ? greens[greens.length - 1].tag : rep.from;
  // the final verdict comes from the committed tree in a fresh clone, not from the working tree (src/verify.mjs)
  if (greens.length) {
    if (st.opt.noVerify) rep.verify = { tree: "working-tree", commit: (await git(dir, "rev-parse", "HEAD")).out.trim(), ok: true, reason: "--no-clean-verify: the fresh-clone build was skipped" };
    else {
      log(`verifying: lake build of ${rep.reached} in a fresh clone of the committed tree`);
      rep.verify = await verifyClean(dir, { buildTimeout: st.opt.buildTimeout || 0 });
      log(rep.verify.ok ? `fresh clone builds (${rep.verify.secs}s)` : `fresh clone does NOT build: ${rep.verify.reason}`);
    }
  }
  rep.finished_at = new Date().toISOString();
  rep.green = rep.reached === rep.target && (!rep.verify || rep.verify.ok);
  rep.totals = {
    tags_attempted: tags.length, tags_green: greens.length,
    errors_before: sum(tags, "errors_before"), errors_fixed_without_model: sum(tags, "errors_fixed_without_model"),
    rewrites_without_model: tags.reduce((s, t) => s + t.changes.filter((c) => c.by !== "agent").length, 0),
    changes: tags.reduce((s, t) => s + t.changes.length, 0),
    changes_by_label: count(tags.flatMap((t) => t.changes.map((c) => c.label))),
    changes_by_source: count(tags.flatMap((t) => t.changes.map((c) => c.by))),
    unresolved: tags.reduce((s, t) => s + t.unresolved.length, 0),
    refused: tags.reduce((s, t) => s + (t.refused || []).length, 0),
    refused_by_rule: refusedByRule(tags.flatMap((t) => t.refused || [])),
    model_calls: sum(tags, "model_calls"), iterations: sum(tags, "iterations"),
    tokens_input: tags.reduce((s, t) => s + t.tokens.input, 0), tokens_output: tags.reduce((s, t) => s + t.tokens.output, 0),
    tokens_measured: tags.every((t) => t.tokens.measured),
    wall_clock_s: round(sum(tags, "wall_clock_s")), agent_wait_s: round(sum(tags, "agent_wait_s")),
  };
  writeFileSync(join(dir, "leanbump-report.json"), JSON.stringify(rep, null, 1) + "\n");
  writeFileSync(join(dir, "leanbump-report.md"), renderMarkdown(rep));
  writeFileSync(statePath, JSON.stringify({ ...st, done: true }, null, 1));
  log(`without a model: ${rep.totals.errors_fixed_without_model} error(s) fixed, ${rep.totals.rewrites_without_model} deprecated name(s) rewritten; with the model: ${rep.totals.changes - rep.totals.rewrites_without_model} edit(s), ${rep.totals.model_calls} call(s), ${rep.totals.tokens_input}/${rep.totals.tokens_output} tokens in/out.`);
  log(`${rep.green ? "green at " + rep.target : `stopped: green at ${rep.reached}, ${rep.target} not reached${rep.stopped ? ` (${rep.stopped.reason}; run again to continue from ${rep.stopped.next})` : ""}`}. Report: leanbump-report.md`);
  return rep.green ? 0 : 1;
}

const sum = (a, k) => a.reduce((s, t) => s + (t[k] || 0), 0);
const count = (xs) => xs.reduce((m, x) => ((m[x] = (m[x] || 0) + 1), m), {});
