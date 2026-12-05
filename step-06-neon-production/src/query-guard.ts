import type { Client, QueryConfig, QueryResult, QueryResultRow } from "pg";

const TENANT_SCOPED_TABLES = [
  "public.categories",
  "public.customers",
  "public.products",
  "public.orders",
  "public.order_items",
  "staging.flat_sales",
  "staging.sales_1nf",
  "staging.orders_2nf",
  "staging.products_2nf",
  "staging.order_items_2nf",
] as const;

/**
 * Strips SQL comments and string literals before inspecting a statement so a
 * literal or comment containing `org_id` can never fool the check.
 */
function normalizeSqlForInspection(sql: string): string {
  return sql
    .replace(/--[^\r\n]*/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/'(?:''|[^'])*'/g, "''")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/**
 * Verifies that any DML statement (`SELECT`, `INSERT`, `UPDATE`, `DELETE`) that
 * touches a Stockroom tenant table explicitly constrains `org_id` in the query
 * itself (defense-in-depth alongside PostgreSQL Row-Level Security).
 *
 * Why a separate query check is needed (Book Lesson 19.12, Bug #3):
 * When Row-Level Security is active on `stockroom_app`, a tool query that
 * accidentally omits `WHERE org_id = $1` still returns only the current tenant's
 * rows because RLS filters the table first — so the black-box Data Matrix test
 * CANNOT detect the missing `WHERE org_id` clause! Auditing the executed SQL (and
 * running tool queries against a `BYPASSRLS` connection in tests) catches Bug #3
 * before a future role misconfiguration or dedicated-DB move could turn it into
 * a cross-tenant leak.
 */
export function assertSqlScopesTenantTables(sql: string): void {
  const normalized = normalizeSqlForInspection(sql);

  const touchesTenantTable = TENANT_SCOPED_TABLES.some((table) =>
    normalized.includes(table),
  );
  if (!touchesTenantTable) {
    return;
  }

  const isDml =
    normalized.startsWith("select ") ||
    normalized.startsWith("with ") ||
    normalized.startsWith("insert ") ||
    normalized.startsWith("update ") ||
    normalized.startsWith("delete ");

  if (!isDml) {
    return;
  }

  if (normalized.startsWith("insert ")) {
    // Every INSERT into a business table must explicitly populate `org_id`.
    if (!/\(\s*org_id\b/.test(normalized)) {
      throw new Error(
        `Query check failed: INSERT touching a tenant table does not list org_id as its leading key column: "${sql.slice(0, 120)}"`,
      );
    }
    return;
  }

  // Every SELECT / UPDATE / DELETE on a tenant table must carry an explicit `org_id =`
  // predicate in its WHERE clause, not merely in a JOIN ON condition.
  const hasWhereOrgId =
    /\bwhere\b[\s\S]*?\borg_id\s*=/.test(normalized);
  if (!hasWhereOrgId) {
    throw new Error(
      `Query check failed (missing WHERE org_id filter): business query touches a tenant table without an explicit WHERE org_id predicate: "${sql.slice(0, 140)}"`,
    );
  }
}

/**
 * Wraps a `pg.Client` with a non-invasive proxy that inspects every SQL statement
 * passed to `client.query(...)` with `assertSqlScopesTenantTables`, recording how
 * many tenant-table DML statements were verified.
 */
export function withOrgIdQueryAudit(client: Client): {
  auditedClient: Client;
  getVerifiedQueryCount: () => number;
} {
  let verifiedCount = 0;

  const originalQuery = client.query.bind(client);

  const auditedClient = new Proxy(client, {
    get(target, prop, receiver) {
      if (prop === "query") {
        return (
          queryTextOrConfig: string | QueryConfig,
          values?: unknown[],
        ): Promise<QueryResult<QueryResultRow>> => {
          const sqlText =
            typeof queryTextOrConfig === "string"
              ? queryTextOrConfig
              : queryTextOrConfig.text;
          if (typeof sqlText === "string") {
            assertSqlScopesTenantTables(sqlText);
            const normalized = normalizeSqlForInspection(sqlText);
            if (
              TENANT_SCOPED_TABLES.some((tbl) => normalized.includes(tbl))
            ) {
              verifiedCount += 1;
            }
          }
          if (typeof queryTextOrConfig === "string") {
            return values !== undefined
              ? originalQuery(queryTextOrConfig, values)
              : originalQuery(queryTextOrConfig);
          }
          return originalQuery(queryTextOrConfig);
        };
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === "function" ? val.bind(target) : val;
    },
  });

  return {
    auditedClient,
    getVerifiedQueryCount: () => verifiedCount,
  };
}
