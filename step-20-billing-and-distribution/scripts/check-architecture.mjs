import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const src = join(root, "src");
let failed = false;
for (const file of ["ARCHITECTURE.md", "OBSERVABILITY.md", "src/observability.ts", "evals/prompts.json"]) {
  if (!existsSync(join(root, file))) {
    console.error(`FAIL architecture prerequisites: missing ${file}`);
    failed = true;
  }
}
for (const file of ["server.ts", "index.ts"]) {
  const content = readFileSync(join(src, file), "utf8");
  if (/from\s+["']pg["']|require\(["']pg["']\)/.test(content)) {
    console.error(`FAIL rule 1: ${file} imports pg directly; use database helpers`);
    failed = true;
  }
}
console.log(failed ? "Architecture checks failed" : "PASS architecture checks: required boundaries and observability guard are present");
process.exitCode = failed ? 1 : 0;
