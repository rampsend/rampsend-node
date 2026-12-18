// Builds dist/esm (ES modules) and dist/cjs (CommonJS, .cjs) with the TypeScript compiler only.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, renameSync, rmSync, writeFileSync, statSync } from "node:fs";
import { join } from "node:path";

const tsc = join("node_modules", ".bin", "tsc");
rmSync("dist", { recursive: true, force: true });
execFileSync(tsc, ["-p", "tsconfig.json"], { stdio: "inherit" });
execFileSync(tsc, ["-p", "tsconfig.json", "--module", "commonjs", "--moduleResolution", "node10", "--verbatimModuleSyntax", "false", "--outDir", "dist/cjs"], { stdio: "inherit" });

function walk(dir) {
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) { walk(p); continue; }
    const fix = (s) => s.replace(/(require\(|from )"(\.{1,2}\/[^"]+)\.js"/g, (_, a, b) => `${a}"${b}.cjs"`);
    if (p.endsWith(".js")) { writeFileSync(p, fix(readFileSync(p, "utf8"))); renameSync(p, p.slice(0, -3) + ".cjs"); }
    else if (p.endsWith(".d.ts")) { writeFileSync(p, fix(readFileSync(p, "utf8"))); renameSync(p, p.slice(0, -5) + ".d.cts"); }
  }
}
walk("dist/cjs");
writeFileSync("dist/cjs/package.json", '{ "type": "commonjs" }\n');
console.log("built dist/esm and dist/cjs");
