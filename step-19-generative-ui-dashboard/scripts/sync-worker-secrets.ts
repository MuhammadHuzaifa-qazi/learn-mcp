import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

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

/**
 * Uploads `BETTER_AUTH_SECRET` from git-ignored `.dev.vars` to the deployed
 * `learn-mcp-step-19` Worker via stdin (never printing secrets) and ensures
 * zero database connection-string secrets exist on the Worker.
 */
function main(): void {
  const stepDir = path.resolve(import.meta.dirname, "..");
  const vars = loadDevVars(stepDir);
  const authSecret =
    process.env.BETTER_AUTH_SECRET?.trim() ||
    vars.BETTER_AUTH_SECRET?.trim() ||
    "";

  if (
    !authSecret ||
    authSecret === "replace-with-at-least-32-random-characters" ||
    authSecret.length < 32
  ) {
    throw new Error(
      "BETTER_AUTH_SECRET in `.dev.vars` is missing or invalid (must be 32+ random characters).",
    );
  }

  const { cmd, prefixArgs } = resolveWranglerBin(stepDir);

  const putRes = spawnSync(
    cmd,
    [...prefixArgs, "secret", "put", "BETTER_AUTH_SECRET"],
    {
      cwd: stepDir,
      input: authSecret,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  if (putRes.status !== 0) {
    throw new Error(
      `Failed to upload BETTER_AUTH_SECRET: ${putRes.stderr || putRes.stdout}`,
    );
  }
  console.log("Uploaded BETTER_AUTH_SECRET to Worker learn-mcp-step-19.");

  const listRes = spawnSync(cmd, [...prefixArgs, "secret", "list"], {
    cwd: stepDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (listRes.status === 0) {
    for (const forbiddenSecret of ["DATABASE_URL", "ENTERPRISE_DATABASE_URL"]) {
      if (listRes.stdout.includes(`"${forbiddenSecret}"`)) {
        spawnSync(
          cmd,
          [...prefixArgs, "secret", "delete", forbiddenSecret, "--force"],
          {
            cwd: stepDir,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
      }
    }
  }
}

main();

