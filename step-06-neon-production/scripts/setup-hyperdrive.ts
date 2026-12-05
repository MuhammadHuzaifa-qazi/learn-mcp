import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { CONNECTOR_ROLE_NAME } from "../src/db/client.ts";

const HYPERDRIVE_NAME = "learn-mcp-step-06-neon";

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

function resolveWranglerBin(stepDir: string): { cmd: string; prefixArgs: string[] } {
  const cliJs = path.join(stepDir, "node_modules", "wrangler", "bin", "wrangler.js");
  if (fs.existsSync(cliJs)) {
    return { cmd: process.execPath, prefixArgs: [cliJs] };
  }
  return { cmd: "npx", prefixArgs: ["wrangler"] };
}

/**
 * Formats a clean `postgresql://stockroom_app:<pwd>@<host>:5432/<db>` URL with
 * explicit port `5432` as required by `wrangler hyperdrive create`.
 */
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
  return text.replace(/postgres(?:ql)?:\/\/[^\s"']+/gi, "postgresql://<redacted>");
}

function runWranglerSafe(
  cmd: string,
  args: string[],
  cwd: string,
): string {
  try {
    return execFileSync(cmd, args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    const detail = sanitizeOutput(
      `${e.stderr ?? ""}\n${e.stdout ?? ""}`.trim() || e.message || "Unknown Wrangler error",
    );
    throw new Error(`Wrangler Hyperdrive command failed:\n${detail}`);
  }
}

/**
 * Creates (or updates) the Cloudflare Hyperdrive config `learn-mcp-step-06-neon`
 * pointing at the `step-06` production Neon branch using the least-privilege
 * `stockroom_app` (`NOBYPASSRLS`) role, with **query caching disabled** and
 * `sslmode=require`, without ever printing credentials to stdout.
 */
function main(): void {
  const stepDir = path.resolve(import.meta.dirname, "..");
  const vars = loadDevVars(stepDir);

  const prodOwnerUrl =
    process.env.PROD_DATABASE_URL?.trim() || vars.PROD_DATABASE_URL?.trim() || "";
  const connectorPassword =
    process.env.CONNECTOR_PASSWORD?.trim() || vars.CONNECTOR_PASSWORD?.trim() || "";

  if (!prodOwnerUrl || prodOwnerUrl.includes("replace-with-password")) {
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

  const originUrl = buildHyperdriveOriginUrl(prodOwnerUrl, connectorPassword);
  const { cmd, prefixArgs } = resolveWranglerBin(stepDir);

  const listRaw = runWranglerSafe(
    cmd,
    [...prefixArgs, "hyperdrive", "list"],
    stepDir,
  );

  const lines = listRaw.split(/\r?\n/);
  let existingId: string | null = null;
  for (const line of lines) {
    if (line.includes(HYPERDRIVE_NAME)) {
      const uuidMatch = line.match(
        /[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i,
      );
      if (uuidMatch) {
        existingId = uuidMatch[0];
        break;
      }
    }
  }

  let hyperdriveId = existingId;
  if (hyperdriveId) {
    runWranglerSafe(
      cmd,
      [
        ...prefixArgs,
        "hyperdrive",
        "update",
        hyperdriveId,
        `--connection-string=${originUrl}`,
        "--sslmode=require",
        "--caching-disabled",
      ],
      stepDir,
    );
    console.log(
      `Updated existing Hyperdrive "${HYPERDRIVE_NAME}" (id: ${hyperdriveId}) with sslmode=require and caching disabled.`,
    );
  } else {
    const createOut = runWranglerSafe(
      cmd,
      [
        ...prefixArgs,
        "hyperdrive",
        "create",
        HYPERDRIVE_NAME,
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
        "Hyperdrive was created, but could not parse its ID from wrangler output.",
      );
    }
    hyperdriveId = idMatch[1];
    console.log(
      `Created Hyperdrive "${HYPERDRIVE_NAME}" (id: ${hyperdriveId}) with sslmode=require and caching disabled.`,
    );
  }

  console.log(`HYPERDRIVE_ID=${hyperdriveId}`);
}

main();
