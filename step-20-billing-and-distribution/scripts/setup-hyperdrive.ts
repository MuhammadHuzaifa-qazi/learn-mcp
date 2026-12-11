import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import {
  CONNECTOR_ROLE_NAME,
  DEDICATED_ENTERPRISE_DB_NAME,
  deriveDedicatedDatabaseUrl,
  isPlaceholderPostgresUrl,
} from "../src/db/client.ts";

const SHARED_HYPERDRIVE_NAME = "learn-mcp-step-20-neon";
const ENTERPRISE_HYPERDRIVE_NAME = "learn-mcp-step-20-enterprise";

function loadDevVars(stepDir: string): Record<string, string> {
  const devVarsPath = path.join(stepDir, ".dev.vars");
  if (!fs.existsSync(devVarsPath)) {
    return {};
  }
  const out: Record<string, string> = {};
  const raw = fs.readFileSync(devVarsPath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) {
      continue;
    }
    const key = trimmed.slice(0, eqIdx).trim();
    let value = trimmed.slice(eqIdx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

function resolveWranglerBin(stepDir: string): {
  cmd: string;
  prefixArgs: string[];
} {
  const cliJs = path.join(
    stepDir,
    "node_modules",
    "wrangler",
    "bin",
    "wrangler.js",
  );
  if (fs.existsSync(cliJs)) {
    return { cmd: process.execPath, prefixArgs: [cliJs] };
  }
  return { cmd: "npx", prefixArgs: ["wrangler"] };
}

function buildHyperdriveOriginUrl(
  prodOwnerUrl: string,
  connectorPassword: string,
): string {
  const parsed = new URL(prodOwnerUrl.trim());
  parsed.username = CONNECTOR_ROLE_NAME;
  parsed.password = connectorPassword.trim();
  if (!parsed.port) {
    parsed.port = "5432";
  }
  parsed.search = "";
  return parsed.toString();
}

function sanitizeOutput(text: string): string {
  return text.replace(
    /postgres(?:ql)?:\/\/[^\s"']+/gi,
    "postgresql://<redacted>",
  );
}

function runWranglerSafe(cmd: string, args: string[], cwd: string): string {
  try {
    return execFileSync(cmd, args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    const detail = sanitizeOutput(
      `${e.stderr ?? ""}\n${e.stdout ?? ""}`.trim() ||
        e.message ||
        "Unknown Wrangler error",
    );
    throw new Error(`Wrangler Hyperdrive command failed:\n${detail}`);
  }
}

function ensureHyperdriveConfig(options: {
  name: string;
  originUrl: string;
  listOutput: string;
  cmd: string;
  prefixArgs: string[];
  stepDir: string;
}): string {
  const { name, originUrl, listOutput, cmd, prefixArgs, stepDir } = options;
  let existingId: string | null = null;
  for (const line of listOutput.split(/\r?\n/)) {
    if (line.includes(name)) {
      const uuidMatch = line.match(
        /[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i,
      );
      if (uuidMatch) {
        existingId = uuidMatch[0];
        break;
      }
    }
  }

  if (existingId) {
    runWranglerSafe(
      cmd,
      [
        ...prefixArgs,
        "hyperdrive",
        "update",
        existingId,
        `--connection-string=${originUrl}`,
        "--sslmode=require",
        "--caching-disabled",
      ],
      stepDir,
    );
    console.log(
      `Updated Hyperdrive "${name}" (id: ${existingId}) with sslmode=require and caching disabled.`,
    );
    return existingId;
  }

  const createOut = runWranglerSafe(
    cmd,
    [
      ...prefixArgs,
      "hyperdrive",
      "create",
      name,
      `--connection-string=${originUrl}`,
      "--sslmode=require",
      "--caching-disabled",
    ],
    stepDir,
  );
  const idMatch =
    createOut.match(/"id"\s*:\s*"([0-9a-f-]+)"/i) ??
    createOut.match(/id:\s*([0-9a-f-]{32,36})/i) ??
    createOut.match(/([0-9a-f]{32})/i);
  if (!idMatch?.[1]) {
    throw new Error(
      `Hyperdrive "${name}" was created, but could not parse its ID from wrangler output.`,
    );
  }
  console.log(
    `Created Hyperdrive "${name}" (id: ${idMatch[1]}) with sslmode=require and caching disabled.`,
  );
  return idMatch[1];
}

function updateWranglerJsoncHyperdriveIds(
  stepDir: string,
  sharedId: string,
  enterpriseId: string,
): void {
  const wranglerPath = path.join(stepDir, "wrangler.jsonc");
  if (!fs.existsSync(wranglerPath)) {
    return;
  }
  let content = fs.readFileSync(wranglerPath, "utf8");
  content = content.replace(
    /("binding"\s*:\s*"HYPERDRIVE"\s*,\s*"id"\s*:\s*")[0-9a-f-]+(")/i,
    `$1${sharedId}$2`,
  );
  content = content.replace(
    /("binding"\s*:\s*"HYPERDRIVE_ENTERPRISE"\s*,\s*"id"\s*:\s*")[0-9a-f-]+(")/i,
    `$1${enterpriseId}$2`,
  );
  fs.writeFileSync(wranglerPath, content, "utf8");
}

function main(): void {
  const stepDir = path.resolve(import.meta.dirname, "..");
  const vars = loadDevVars(stepDir);

  const prodSharedOwnerUrl =
    process.env.PROD_DATABASE_URL?.trim() || vars.PROD_DATABASE_URL?.trim() || "";
  const rawProdEnterpriseUrl =
    process.env.PROD_ENTERPRISE_DATABASE_URL?.trim() ||
    vars.PROD_ENTERPRISE_DATABASE_URL?.trim() ||
    "";
  const connectorPassword =
    process.env.CONNECTOR_PASSWORD?.trim() ||
    vars.CONNECTOR_PASSWORD?.trim() ||
    "";

  if (!prodSharedOwnerUrl || isPlaceholderPostgresUrl(prodSharedOwnerUrl)) {
    throw new Error(
      "PROD_DATABASE_URL is missing or still holds the placeholder in `.dev.vars`.",
    );
  }
  if (
    !connectorPassword ||
    connectorPassword === "replace-with-at-least-24-random-characters"
  ) {
    throw new Error(
      "CONNECTOR_PASSWORD is missing or still holds the placeholder in `.dev.vars`.",
    );
  }

  const prodEnterpriseOwnerUrl =
    rawProdEnterpriseUrl && !isPlaceholderPostgresUrl(rawProdEnterpriseUrl)
      ? rawProdEnterpriseUrl
      : deriveDedicatedDatabaseUrl(
          prodSharedOwnerUrl,
          DEDICATED_ENTERPRISE_DB_NAME,
        );

  const sharedOriginUrl = buildHyperdriveOriginUrl(
    prodSharedOwnerUrl,
    connectorPassword,
  );
  const enterpriseOriginUrl = buildHyperdriveOriginUrl(
    prodEnterpriseOwnerUrl,
    connectorPassword,
  );

  const { cmd, prefixArgs } = resolveWranglerBin(stepDir);
  const listOutput = runWranglerSafe(
    cmd,
    [...prefixArgs, "hyperdrive", "list"],
    stepDir,
  );

  const sharedId = ensureHyperdriveConfig({
    name: SHARED_HYPERDRIVE_NAME,
    originUrl: sharedOriginUrl,
    listOutput,
    cmd,
    prefixArgs,
    stepDir,
  });

  const enterpriseId = ensureHyperdriveConfig({
    name: ENTERPRISE_HYPERDRIVE_NAME,
    originUrl: enterpriseOriginUrl,
    listOutput,
    cmd,
    prefixArgs,
    stepDir,
  });

  updateWranglerJsoncHyperdriveIds(stepDir, sharedId, enterpriseId);
  console.log(`HYPERDRIVE_ID=${sharedId}`);
  console.log(`HYPERDRIVE_ENTERPRISE_ID=${enterpriseId}`);
}

main();

