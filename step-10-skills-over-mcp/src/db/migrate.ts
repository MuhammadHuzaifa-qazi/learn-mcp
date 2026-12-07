import type { Client } from "pg";
import {
  CONNECTOR_ROLE_NAME,
  DEDICATED_ENTERPRISE_DB_NAME,
  withPgClient,
} from "./client.ts";

export const DEMO_ORG_ID = "org_demo_stockroom";

export interface SqlMigrationInput {
  filename: string;
  sql: string;
}

export interface MigrationRunResult {
  applied: string[];
  skipped: string[];
}

export interface TenantDatabaseTarget {
  label: string;
  binding: "HYPERDRIVE" | "HYPERDRIVE_ENTERPRISE";
  ownerConnectionString: string;
}

export interface MultiTenantMigrationSummary {
  label: string;
  binding: "HYPERDRIVE" | "HYPERDRIVE_ENTERPRISE";
  databaseName: string;
  applied: string[];
  skipped: string[];
}

export interface SeedCompanyResult {
  orgId: string;
  databaseName: string;
  flatSalesRows: number;
  categories: number;
  customers: number;
  products: number;
  orders: number;
  orderItems: number;
}

async function sha256Hex(content: string): Promise<string> {
  const normalized = content.replace(/\r\n/g, "\n");
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(normalized),
  );
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function assertSafeIdentifier(identifier: string): string {
  if (!/^[a-z][a-z0-9_]{1,62}$/.test(identifier)) {
    throw new Error(`Unsafe PostgreSQL database identifier "${identifier}".`);
  }
  return identifier;
}

/**
 * Ensures the dedicated enterprise PostgreSQL database (default `stockroom_enterprise`)
 * exists on the Neon branch before applying migrations across all tenant databases.
 * `CREATE DATABASE` must run outside a transaction block in PostgreSQL.
 */
export async function ensureDatabaseExists(
  adminConnectionString: string,
  targetDatabaseName: string = DEDICATED_ENTERPRISE_DB_NAME,
): Promise<{ created: boolean; databaseName: string }> {
  const dbName = assertSafeIdentifier(targetDatabaseName);
  return withPgClient(adminConnectionString, async (client) => {
    const checkRes = await client.query<{ exists: number }>(
      `SELECT 1 AS exists FROM pg_catalog.pg_database WHERE datname = $1 LIMIT 1`,
      [dbName],
    );
    if (checkRes.rows.length > 0) {
      return { created: false, databaseName: dbName };
    }
    await client.query(`CREATE DATABASE "${dbName}"`);
    return { created: true, databaseName: dbName };
  });
}

/**
 * Applies numbered SQL files in lexicographical order and records every applied
 * migration in `public.schema_migrations`.
 */
export async function applySqlMigrations(
  client: Client,
  migrations: SqlMigrationInput[],
): Promise<MigrationRunResult> {
  await client.query(`
    CREATE TABLE IF NOT EXISTS public.schema_migrations (
      filename text PRIMARY KEY,
      checksum text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    );
  `);

  const existingRes = await client.query<{
    filename: string;
    checksum: string;
  }>(`SELECT filename, checksum FROM public.schema_migrations ORDER BY filename ASC`);

  const appliedMap = new Map<string, string>(
    existingRes.rows.map((row) => [row.filename, row.checksum]),
  );

  const sorted = [...migrations].sort((a, b) =>
    a.filename.localeCompare(b.filename),
  );

  const applied: string[] = [];
  const skipped: string[] = [];

  for (const migration of sorted) {
    const checksum = await sha256Hex(migration.sql);
    const recordedChecksum = appliedMap.get(migration.filename);

    if (recordedChecksum !== undefined) {
      if (recordedChecksum !== checksum) {
        throw new Error(
          `Migration "${migration.filename}" was modified after being applied ` +
            `(recorded checksum ${recordedChecksum.slice(0, 12)}…, current ${checksum.slice(0, 12)}…). ` +
            `Never edit an applied migration in place — add a new numbered migration instead.`,
        );
      }
      skipped.push(migration.filename);
      continue;
    }

    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [
        DEMO_ORG_ID,
      ]);
      await client.query(migration.sql);
      await client.query(
        `INSERT INTO public.schema_migrations (filename, checksum) VALUES ($1, $2)`,
        [migration.filename, checksum],
      );
      await client.query("COMMIT");
      applied.push(migration.filename);
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    }
  }

  return { applied, skipped };
}

/**
 * Sets the SCRAM password for `stockroom_app` (`NOBYPASSRLS`) and grants `CONNECT`
 * on the current database without committing secrets into `.sql` files.
 */
export async function configureConnectorRolePassword(
  client: Client,
  connectorPassword: string,
): Promise<void> {
  const trimmed = connectorPassword.trim();
  if (trimmed.length < 16) {
    throw new Error(
      "CONNECTOR_PASSWORD must be at least 16 characters before configuring `stockroom_app`.",
    );
  }

  await client.query("BEGIN");
  try {
    await client.query("SELECT set_config('app.connector_password', $1, true)", [
      trimmed,
    ]);
    await client.query(`
      DO $$
      DECLARE
        pwd text := current_setting('app.connector_password', true);
      BEGIN
        EXECUTE format(
          'ALTER ROLE ${CONNECTOR_ROLE_NAME} WITH LOGIN NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT PASSWORD %L',
          pwd
        );
        EXECUTE format('GRANT CONNECT ON DATABASE %I TO ${CONNECTOR_ROLE_NAME}', current_database());
      END
      $$;
    `);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  }
}

/**
 * Applies all pending numbered migrations and `stockroom_app` privileges across
 * **every** configured tenant database (shared + dedicated enterprise) in one run
 * so no enterprise database ever drifts behind the shared schema (Practice Q6).
 */
export async function migrateAllTenantDatabases(
  targets: TenantDatabaseTarget[],
  migrations: SqlMigrationInput[],
  connectorPassword: string,
): Promise<MultiTenantMigrationSummary[]> {
  if (targets.length === 0) {
    throw new Error("At least one tenant database target is required.");
  }

  const summaries: MultiTenantMigrationSummary[] = [];
  for (const target of targets) {
    const summary = await withPgClient(
      target.ownerConnectionString,
      async (client) => {
        const dbRes = await client.query<{ db_name: string }>(
          "SELECT current_database() AS db_name",
        );
        const result = await applySqlMigrations(client, migrations);
        await configureConnectorRolePassword(client, connectorPassword);
        return {
          label: target.label,
          binding: target.binding,
          databaseName: dbRes.rows[0]?.db_name ?? "unknown",
          applied: result.applied,
          skipped: result.skipped,
        };
      },
    );
    summaries.push(summary);
  }

  return summaries;
}

/**
 * Copies the canonical `org_demo_stockroom` dataset into `targetOrgId` idempotently
 * inside one transaction while respecting `FORCE ROW LEVEL SECURITY`.
 */
export async function seedCompanyFromDemo(
  client: Client,
  targetOrgId: string,
  options: {
    currency?: string;
    fiscalYearStart?: string;
    salesThreshold?: number;
    salesTargets?: string;
    productTerms?: string;
    signOffSteps?: string;
  } = {},
): Promise<SeedCompanyResult> {
  const orgId = targetOrgId.trim();
  if (!orgId) {
    throw new Error("Target orgId must be a non-empty string.");
  }
  if (orgId === DEMO_ORG_ID) {
    throw new Error(
      `Refusing to overwrite canonical template company "${DEMO_ORG_ID}". Pass your signed-in company's org_id instead.`,
    );
  }

  const currency = options.currency ?? "PKR";
  const fiscalYearStart = options.fiscalYearStart ?? "July";
  const salesThreshold = options.salesThreshold ?? 100_000;

  await client.query("BEGIN");
  try {
    const dbRes = await client.query<{ db_name: string }>(
      "SELECT current_database() AS db_name",
    );

    await client.query("SELECT set_config('app.tenant_id', $1, true)", [
      DEMO_ORG_ID,
    ]);

    await client.query(`
      CREATE TEMP TABLE _seed_flat_sales ON COMMIT DROP AS
      SELECT
        sheet_row_id, order_code, order_date, order_status,
        customer_code, customer_name, customer_email, customer_city,
        product_skus, product_names, category_codes, category_names, category_tax_rates,
        quantities, unit_prices
      FROM staging.flat_sales
      WHERE org_id = current_setting('app.tenant_id', true);

      CREATE TEMP TABLE _seed_categories ON COMMIT DROP AS
      SELECT category_id, name, tax_rate_pct
      FROM public.categories
      WHERE org_id = current_setting('app.tenant_id', true);

      CREATE TEMP TABLE _seed_customers ON COMMIT DROP AS
      SELECT customer_id, name, email, city, created_at
      FROM public.customers
      WHERE org_id = current_setting('app.tenant_id', true);

      CREATE TEMP TABLE _seed_products ON COMMIT DROP AS
      SELECT product_id, sku, name, category_id, catalog_price, active, description
      FROM public.products
      WHERE org_id = current_setting('app.tenant_id', true);

      CREATE TEMP TABLE _seed_orders ON COMMIT DROP AS
      SELECT order_id, customer_id, order_date, status, created_at
      FROM public.orders
      WHERE org_id = current_setting('app.tenant_id', true);

      CREATE TEMP TABLE _seed_order_items ON COMMIT DROP AS
      SELECT order_id, product_id, quantity, unit_price
      FROM public.order_items
      WHERE org_id = current_setting('app.tenant_id', true);
    `);

    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);

    await client.query(
      `INSERT INTO staging.flat_sales (
         org_id, sheet_row_id, order_code, order_date, order_status,
         customer_code, customer_name, customer_email, customer_city,
         product_skus, product_names, category_codes, category_names, category_tax_rates,
         quantities, unit_prices
       )
       SELECT
         $1, sheet_row_id, order_code, order_date, order_status,
         customer_code, customer_name, customer_email, customer_city,
         product_skus, product_names, category_codes, category_names, category_tax_rates,
         quantities, unit_prices
       FROM _seed_flat_sales
       ON CONFLICT (org_id, sheet_row_id) DO NOTHING`,
      [orgId],
    );

    await client.query(
      `INSERT INTO public.categories (org_id, category_id, name, tax_rate_pct)
       SELECT $1, category_id, name, tax_rate_pct
       FROM _seed_categories
       ON CONFLICT (org_id, category_id) DO NOTHING`,
      [orgId],
    );

    await client.query(
      `INSERT INTO public.customers (org_id, customer_id, name, email, city, created_at)
       SELECT $1, customer_id, name, email, city, created_at
       FROM _seed_customers
       ON CONFLICT (org_id, customer_id) DO NOTHING`,
      [orgId],
    );

    await client.query(
      `INSERT INTO public.products (org_id, product_id, sku, name, category_id, catalog_price, active, description)
       SELECT $1, product_id, sku, name, category_id, catalog_price, active, description
       FROM _seed_products
       ON CONFLICT (org_id, product_id) DO UPDATE SET
         description = COALESCE(public.products.description, excluded.description)`,
      [orgId],
    );

    await client.query(
      `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status, created_at)
       SELECT $1, order_id, customer_id, order_date, status, created_at
       FROM _seed_orders
       ON CONFLICT (org_id, order_id) DO NOTHING`,
      [orgId],
    );

    await client.query(
      `INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
       SELECT $1, order_id, product_id, quantity, unit_price
       FROM _seed_order_items
       ON CONFLICT (org_id, order_id, product_id) DO NOTHING`,
      [orgId],
    );

    await client.query(
      `INSERT INTO public.company_settings (
         org_id,
         currency,
         fiscal_year_start,
         sales_threshold,
         sales_targets,
         product_terms,
         sign_off_steps
       )
       VALUES (
         $1,
         $2,
         $3,
         $4,
         COALESCE($5, 'Achieve monthly paid-and-shipped revenue budget across active distributor accounts.'),
         COALESCE($6, 'Standard 14-day invoice settlement; catalog prices lock into order_items.unit_price at order creation.'),
         COALESCE($7, 'Orders at or above the company salesThreshold require regional manager sign-off before shipment.')
       )
       ON CONFLICT (org_id) DO NOTHING`,
      [
        orgId,
        currency,
        fiscalYearStart,
        salesThreshold,
        options.salesTargets ?? null,
        options.productTerms ?? null,
        options.signOffSteps ?? null,
      ],
    );

    const counts = await client.query<{
      flat_sales: string;
      categories: string;
      customers: string;
      products: string;
      orders: string;
      order_items: string;
    }>(
      `SELECT
         (SELECT count(*) FROM staging.flat_sales WHERE org_id = $1) AS flat_sales,
         (SELECT count(*) FROM public.categories WHERE org_id = $1) AS categories,
         (SELECT count(*) FROM public.customers WHERE org_id = $1) AS customers,
         (SELECT count(*) FROM public.products WHERE org_id = $1) AS products,
         (SELECT count(*) FROM public.orders WHERE org_id = $1) AS orders,
         (SELECT count(*) FROM public.order_items WHERE org_id = $1) AS order_items`,
      [orgId],
    );

    await client.query("COMMIT");

    const row = counts.rows[0]!;
    return {
      orgId,
      databaseName: dbRes.rows[0]?.db_name ?? "unknown",
      flatSalesRows: Number(row.flat_sales),
      categories: Number(row.categories),
      customers: Number(row.customers),
      products: Number(row.products),
      orders: Number(row.orders),
      orderItems: Number(row.order_items),
    };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  }
}
