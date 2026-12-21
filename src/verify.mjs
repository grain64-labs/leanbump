// The clean-clone verdict. The working tree can build for reasons a maintainer's checkout does not share:
// an edited dependency under .lake/packages, a gitignored or generated file. So the final "green" comes from a build of
// the committed tree in a fresh clone. Dependency checkouts are reused (no re-download) only when each is pristine: at
// the rev lake-manifest.json pins, with no changed or untracked file. One edited dependency means not green.
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { git, parseBuild, sh } from "./lean.mjs";

/** Packages lake-manifest.json pins, as [{name, rev}]. */
export function manifestPackages(dir) {
  try {
    const m = JSON.parse(readFileSync(join(dir, "lake-manifest.json"), "utf8"));
    return (m.packages || []).map((p) => ({ name: p.name, rev: p.rev || null }));
  } catch { return []; }
}

/** Checks each dependency checkout in .lake/packages: [{name, path, pristine, why}]. */
export async function checkPackages(dir) {
  const out = [];
  for (const p of manifestPackages(dir)) {
    const path = resolve(dir, ".lake", "packages", p.name);
    if (!existsSync(path)) continue;
    if (!existsSync(join(path, ".git"))) { out.push({ name: p.name, path, pristine: false, why: "not a git checkout" }); continue; }
    const head = (await git(path, "rev-parse", "HEAD")).out.trim();
    // porcelain lines start with a 2-char status: never trim the first one. Untracked .lake/ is the dependency's own build output.
    const dirty = (await git(path, "status", "--porcelain")).out.split("\n").filter((l) => l.trim() && !/^\?\? \.lake\/?$/.test(l)).join("\n");
    const why = p.rev && head !== p.rev ? `at ${head.slice(0, 10)}, the manifest pins ${p.rev.slice(0, 10)}`
      : dirty ? `${dirty.split("\n").length} changed or untracked file(s): ${dirty.split("\n").slice(0, 3).map((l) => l.slice(3)).join(", ")}` : null;
    out.push({ name: p.name, path, pristine: !why, why });
  }
  return out;
}

/** Which of `lake test` / `lake lint` the project declares a driver for (lakefile.toml keys testDriver/lintDriver, or in
 * lakefile.lean the package fields or the @[test_driver]/@[lint_driver] attributes). */
export function declaredDrivers(dir) {
  const read = (f) => { try { return readFileSync(join(dir, f), "utf8"); } catch { return ""; } };
  const toml = read("lakefile.toml"), lean = read("lakefile.lean").replace(/--[^\n]*/g, "");
  const out = [];
  if (/^\s*testDriver\s*=/m.test(toml) || /\btestDriver\s*:=/.test(lean) || /@\[\s*test_driver\b/.test(lean)) out.push("test");
  if (/^\s*lintDriver\s*=/m.test(toml) || /\blintDriver\s*:=/.test(lean) || /@\[\s*lint_driver\b/.test(lean)) out.push("lint");
  return out;
}

/** Build HEAD in a fresh clone. Returns the record that goes to report.verify. */
export async function verifyClean(dir, { buildTimeout = 0 } = {}) {
  const commit = (await git(dir, "rev-parse", "HEAD")).out.trim();
  const t0 = Date.now();
  const pkgs = await checkPackages(dir);
  const edited = pkgs.filter((p) => !p.pristine);
  const rec = { tree: "fresh-clone", commit, ok: false, secs: 0, errors: [], edited_dependencies: edited.map(({ name, why }) => ({ name, why })) };
  if (edited.length) {
    rec.reason = `the working tree built with edited dependency checkouts (${edited.map((p) => `${p.name}: ${p.why}`).join("; ")}); a fresh clone would not have those edits`;
    rec.secs = Math.round((Date.now() - t0) / 100) / 10;
    return rec;
  }
  const tmp = mkdtempSync(join(tmpdir(), "leanbump-verify-"));
  try {
    const c = await git(tmp, "clone", "-q", "--no-checkout", resolve(dir), "clone");
    const cl = join(tmp, "clone");
    const co = c.code ? c : await git(cl, "checkout", "-q", commit);
    if (co.code) { rec.reason = `git clone/checkout failed: ${co.out.trim().slice(-300)}`; return rec; }
    if (pkgs.length) {
      mkdirSync(join(cl, ".lake", "packages"), { recursive: true });
      for (const p of pkgs) symlinkSync(p.path, join(cl, ".lake", "packages", p.name));
    }
    const r = await sh("lake", ["build"], { cwd: cl, timeoutSec: buildTimeout });
    const b = parseBuild(r.out);
    rec.ok = r.code === 0 && !b.errors.length;
    rec.errors = b.errors.slice(0, 20).map((e) => ({ file: e.file, line: e.line, col: e.col, message: e.msg }));
    // The project's own checks, in the same clone, after a green build. They are reported, not part of "green".
    rec.checks = [];
    if (rec.ok) for (const kind of declaredDrivers(cl)) {
      const k = await sh("lake", [kind], { cwd: cl, timeoutSec: buildTimeout });
      rec.checks.push({ check: `lake ${kind}`, ok: k.code === 0, secs: Math.round(k.secs * 10) / 10, tail: k.code === 0 ? undefined : k.out.trim().slice(-600) });
    }
    if (!rec.ok) rec.reason = r.timedOut ? `lake build in the fresh clone stopped after ${buildTimeout}s` : `lake build fails in a fresh clone of ${commit.slice(0, 10)}${b.errors.length ? "" : `: ${r.out.trim().slice(-300)}`}`;
  } finally {
    rec.secs = Math.round((Date.now() - t0) / 100) / 10;
    rmSync(tmp, { recursive: true, force: true });
  }
  return rec;
}
