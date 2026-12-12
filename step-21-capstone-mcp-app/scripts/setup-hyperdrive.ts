import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { URL } from "node:url";

const mode = process.argv[2];
if (mode !== "staging" && mode !== "production") {
  throw new Error("Specify staging or production.");
}

const lines = (await readFile(new URL("../.env.inventory-admin", import.meta.url), "utf8"))
  .split(/\r?\n/);
const env = Object.fromEntries(lines.flatMap((line) => {
  const split = line.indexOf("=");
  return split < 1 ? [] : [[line.slice(0, split).trim(), line.slice(split + 1).trim()]];
}));
const owner = env.INVENTORY_OWNER_DATABASE_URL;
const password = env.INVENTORY_APP_PASSWORD;
if (!owner || !password) throw new Error("Set the owner URL and app password in .env.inventory-admin.");

const origin = new URL(owner);
const cf = fileURLToPath(new URL("../node_modules/cf/bin/cf", import.meta.url));
const workerName = mode === "production" ? "learn-mcp-step-21" : "learn-mcp-step-21-staging";
const name = `${workerName}-neon`;
const call = (args: string[]) => execFileSync(process.execPath, [cf, ...args], {
  encoding: "utf8",
  stdio: ["ignore", "pipe", "pipe"],
});

try {
  const result = call([
    "hyperdrive", "create", "--mode", mode,
    "--name", name,
    "--origin-scheme", "postgres",
    "--origin-host", origin.hostname,
    "--origin-port", origin.port || "5432",
    "--origin-database", decodeURIComponent(origin.pathname.slice(1)),
    "--origin-user", "inventory_app",
    "--origin-password", password,
  ]);
  const id = result.match(/"id"\s*:\s*"([a-f0-9]{32})"/i)?.[1];
  if (!id) throw new Error("Could not read the new Hyperdrive ID from Cloudflare's response.");
  call(["hyperdrive", "edit", id, "--mode", mode, "--caching-disabled"]);
  console.log(`${mode} Hyperdrive is ready. ID: ${id}`);
} catch (error) {
  const detail = error instanceof Error ? error.message : "Unknown error";
  const safeDetail = detail
    .replaceAll(owner, "<owner URL redacted>")
    .replaceAll(password, "<password redacted>")
    .replace(/postgres(?:ql)?:\/\/[^\s"']+/gi, "postgresql://<redacted>");
  console.error(`Hyperdrive setup failed. ${safeDetail}`);
  process.exitCode = 1;
}
