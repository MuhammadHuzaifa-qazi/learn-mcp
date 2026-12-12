import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { URL } from "node:url";
import pg from "pg";

const ownerUrl = process.env.INVENTORY_OWNER_DATABASE_URL;
if (!ownerUrl) throw new Error("Set INVENTORY_OWNER_DATABASE_URL for the Step 21 branch.");
const password = process.env.INVENTORY_APP_PASSWORD;
if (password && password.length < 24) throw new Error("INVENTORY_APP_PASSWORD must contain at least 24 characters.");
const db = new pg.Client({ connectionString: ownerUrl });
try {
  await db.connect();
  await db.query("BEGIN");
  await db.query("SELECT pg_advisory_xact_lock(hashtext('stockroom_inventory_migrations'))");
  const { rows: [role] } = await db.query<{ safe: boolean }>(
    "SELECT NOT (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication) AND rolcanlogin AS safe FROM pg_roles WHERE rolname = 'inventory_app'",
  );
  if (role && !role.safe) throw new Error("The inventory_app role has unsafe permissions.");
  if (!role) {
    if (!password) throw new Error("Set INVENTORY_APP_PASSWORD to create the limited inventory_app role.");
    const { rows: [statement] } = await db.query<{ sql: string }>(
      "SELECT format('CREATE ROLE inventory_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD %L', $1::text) AS sql",
      [password],
    );
    await db.query(statement!.sql);
  }
  const { rows: [permissions] } = await db.query<{ inherited: boolean }>(
    "SELECT EXISTS (SELECT 1 FROM pg_auth_members WHERE member = 'inventory_app'::regrole) AS inherited",
  );
  if (permissions?.inherited) throw new Error("Remove inherited roles from inventory_app before deploying.");

  await db.query(`CREATE TABLE IF NOT EXISTS public.stockroom_inventory_migrations (
    filename text PRIMARY KEY, checksum text NOT NULL
  )`);
  const directory = new URL("../db/migrations/", import.meta.url);
  for (const filename of (await readdir(directory)).filter((name) => name.endsWith(".sql")).sort()) {
    const sql = await readFile(new URL(filename, directory), "utf8");
    const checksum = createHash("sha256").update(sql).digest("hex");
    const { rows: [existing] } = await db.query<{ checksum: string }>(
      "SELECT checksum FROM public.stockroom_inventory_migrations WHERE filename = $1", [filename],
    );
    if (existing && existing.checksum !== checksum) throw new Error(`Applied migration ${filename} has changed.`);
    if (existing) continue;
    await db.query(sql);
    await db.query("INSERT INTO public.stockroom_inventory_migrations VALUES ($1, $2)", [filename, checksum]);
    console.log("Applied " + filename);
  }
  await db.query("COMMIT");
} catch (error) {
  await db.query("ROLLBACK").catch(() => undefined);
  const detail = error instanceof Error && /^(Set |The inventory_app|Remove inherited|Applied migration)/.test(error.message)
    ? error.message : "Inventory migration failed. Check the isolated branch, role privileges and migration history.";
  console.error(detail);
  process.exitCode = 1;
} finally {
  await db.end();
}
