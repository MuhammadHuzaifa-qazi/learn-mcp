export {};

const mode = process.argv[2];
if (mode !== "staging" && mode !== "production") throw new Error("Specify staging or production.");

const prefix = `INVENTORY_${mode.toUpperCase()}`;
const required = [
  "CLOUDFLARE_API_TOKEN",
  "CLOUDFLARE_ACCOUNT_ID",
  "INVENTORY_OWNER_DATABASE_URL",
  `${prefix}_D1_ID`,
  `${prefix}_HYPERDRIVE_ID`,
  `${prefix}_ORIGIN`,
];
const missing = required.filter((name) => !process.env[name]?.trim());
if (missing.length) {
  console.error(`Configure the inventory-${mode} GitHub environment before deploying. Missing: ${missing.join(", ")}. See RELEASE.md for GitHub secret and variable names.`);
  process.exitCode = 1;
} else {
  console.log(`Required inventory-${mode} deployment settings are present (values hidden).`);
}
