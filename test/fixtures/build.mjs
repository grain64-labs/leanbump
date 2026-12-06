// Rebuild the action test fixtures from real bench reports: node test/fixtures/build.mjs
import { readFileSync, writeFileSync } from "node:fs";
const R = (p) => JSON.parse(readFileSync(new URL(`../../bench/m1cli/${p}/leanbump-report.json`, import.meta.url), "utf8"));
const out = (n, o) => { o = { ...o, project: "/home/runner/work/project" }; writeFileSync(new URL(`./${n}.json`, import.meta.url), JSON.stringify(o, null, 1) + "\n"); };
const green = R("imosl");
out("report-green", green);
// Two releases: LeanSage's v4.35.0 step (green, committed) then StatsMLlib's v4.36.0 step (not green).
const ls = R("leansage"), sm = R("statsml");
const failed = sm.tags[sm.tags.length - 1];
const partial = { ...ls, from: ls.from, target: "v4.36.0", reached: ls.tags[0].tag, green: false,
  tags: [ls.tags[0], failed], totals: { ...sm.totals, tags_attempted: 2, tags_green: 1 } };
out("report-partial", partial);
