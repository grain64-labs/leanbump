#!/usr/bin/env node
// Print the PR (or issue) body the action would open for a leanbump-report.json: node action/render.mjs <report.json> [run-url]
import { readFileSync } from "node:fs";
import { prBody, prTitle, issueTitle, branchName } from "./pr.mjs";

const [file, runUrl] = process.argv.slice(2);
const rep = JSON.parse(readFileSync(file, "utf8"));
const hasCommits = rep.tags.some((t) => t.commit);
console.log(hasCommits ? `PR ${branchName(rep)}: ${prTitle(rep)}` : `ISSUE: ${issueTitle(rep)}`);
console.log("");
console.log(prBody(rep, { runUrl: runUrl || null, hasCommits }));
