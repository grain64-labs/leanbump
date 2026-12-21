// The workflow snippet in README.md names this Action's current tag, and every key it passes under `with:` is an
// input of action.yml.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
const action = readFileSync(new URL("../action.yml", import.meta.url), "utf8");
const inputs = new Set([...action.slice(action.indexOf("\ninputs:"), action.indexOf("\noutputs:")).matchAll(/^  ([a-z-]+):$/gm)].map((m) => m[1]));

test("README pins one Action tag", () => {
  const pins = new Set([...readme.matchAll(/grain64-labs\/leanbump@(v\d+)/g)].map((m) => m[1]));
  assert.equal(pins.size, 1, `pins: ${[...pins]}`);
});

test("every input the README names exists in action.yml", () => {
  const snip = readme.slice(readme.indexOf("uses: grain64-labs/leanbump@"));
  const withBlock = snip.slice(snip.indexOf("with:") + 5).split("\n```")[0];
  const keys = [...withBlock.matchAll(/^ {10}([a-z-]+):/gm)].map((m) => m[1]);
  assert.ok(keys.length > 0);
  for (const k of keys) assert.ok(inputs.has(k), `README snippet passes ${k}, not an input of action.yml`);
  // inputs named in prose as `name` with a dash, e.g. `time-budget`, `dry-run`
  for (const m of readme.matchAll(/`([a-z]+-[a-z-]+)`(?:\s*(?:input|\(|:))/g)) if (inputs.has(m[1]) === false && /budget|dry|releases|iters|timeout|directory|upload|token|key/.test(m[1])) assert.fail(`README names input ${m[1]}, missing from action.yml`);
});
