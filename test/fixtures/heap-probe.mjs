// Child process for bounded-output.test.mjs: run sh() on ~1.2 GB of output where every line is a message header.
import { sh, parseBuild } from "../../src/lean.mjs";
const r = await sh("sh", ["-c", "yes 'warning: A.lean:1:0: some deprecation warning text that goes on for a while to fill the line' | head -c 1200000000; echo; echo 'error: C.lean:1:1: boom'"]);
console.log(JSON.stringify({ code: r.code, len: r.out.length, err: parseBuild(r.out).errors.map((e) => e.file) }));
