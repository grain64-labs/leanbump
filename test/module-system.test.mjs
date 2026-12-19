// Mathlib v4.37.0 sets requiresModuleSystem; leanbump adds Lake's allowNonModules opt-out to non-module projects.
import { test } from "node:test";
import assert from "node:assert";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { allowNonModules, parseBuild } from "../src/lean.mjs";

function project({ mathlib = "package mathlib where\n  requiresModuleSystem := true\n", lakefile, toml, file = "import Mathlib\n\ntheorem x : True := trivial\n" }) {
  const d = mkdtempSync(join(tmpdir(), "lb-mod-"));
  mkdirSync(join(d, ".lake", "packages", "mathlib"), { recursive: true });
  if (mathlib) writeFileSync(join(d, ".lake", "packages", "mathlib", "lakefile.lean"), mathlib);
  if (lakefile != null) writeFileSync(join(d, "lakefile.lean"), lakefile);
  if (toml != null) writeFileSync(join(d, "lakefile.toml"), toml);
  mkdirSync(join(d, "Proj"));
  writeFileSync(join(d, "Proj", "A.lean"), file);
  return d;
}

test("lakefile.lean `package «X» where` gets the option, indented like the block", () => {
  const d = project({ lakefile: "import Lake\nopen Lake DSL\n\npackage «Analysis» where\n    leanOptions := #[]\n\nlean_lib «Analysis»\n" });
  assert.strictEqual(allowNonModules(d), "lakefile.lean");
  assert.strictEqual(readFileSync(join(d, "lakefile.lean"), "utf8"),
    "import Lake\nopen Lake DSL\n\npackage «Analysis» where\n    allowNonModules := true\n    leanOptions := #[]\n\nlean_lib «Analysis»\n");
  assert.strictEqual(allowNonModules(d), null, "idempotent");
});

test("lakefile.lean `package foo` without where", () => {
  const d = project({ lakefile: "import Lake\nopen Lake DSL\n\npackage foo\n\nlean_lib Foo\n" });
  assert.strictEqual(allowNonModules(d), "lakefile.lean");
  assert.strictEqual(readFileSync(join(d, "lakefile.lean"), "utf8"), "import Lake\nopen Lake DSL\n\npackage foo where\n  allowNonModules := true\n\nlean_lib Foo\n");
});

test("lakefile.toml gets a top-level key before the first table", () => {
  const d = project({ toml: 'name = "foo"\ndefaultTargets = ["Foo"]\n\n[[require]]\nname = "mathlib"\n' });
  assert.strictEqual(allowNonModules(d), "lakefile.toml");
  assert.strictEqual(readFileSync(join(d, "lakefile.toml"), "utf8"), 'name = "foo"\ndefaultTargets = ["Foo"]\nallowNonModules = true\n\n[[require]]\nname = "mathlib"\n');
  assert.strictEqual(allowNonModules(d), null, "idempotent");
});

test("left alone: Mathlib without requiresModuleSystem, or every file a module", () => {
  const lf = "package foo where\n  x := 1\n";
  const a = project({ mathlib: "package mathlib where\n", lakefile: lf });
  assert.strictEqual(allowNonModules(a), null);
  const b = project({ lakefile: lf, file: "/- header -/\n-- c\nmodule\n\npublic import Mathlib\n" });
  assert.strictEqual(allowNonModules(b), null);
  assert.strictEqual(readFileSync(join(b, "lakefile.lean"), "utf8"), lf);
});

test("a Lake stack overflow with no Lean error is reported as a crash", () => {
  const p = parseBuild("warning: A.lean: imports `Mathlib` ... designStack overflow detected. Aborting.\n");
  assert.strictEqual(p.errors.length, 0);
  assert.match(p.fatal, /^Lake crashed: Stack overflow detected/);
});
