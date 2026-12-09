import type { Client } from "pg";
import {
  assertValidIsoDate,
  ToolValidationError,
  type GetSalesSummaryOptions,
  type GetSalesSummaryResult,
} from "./production-tools";

export const BUSINESS_QUESTIONS = [
  "monthly_revenue",
  "top_products_by_revenue",
  "top_customers_by_spend",
  "revenue_by_category",
  "revenue_by_city",
  "recent_orders",
  "unsold_products",
  "customers_without_orders",
  "price_change_impact",
  "order_status_breakdown",
] as const;

export type BusinessQuestionName = (typeof BUSINESS_QUESTIONS)[number];

export const DESIGN_COMPARISONS = [
  "customer_cities",
  "revenue_by_city",
  "top_products",
  "catalog_and_customer_coverage",
] as const;

export type DesignComparisonName = (typeof DESIGN_COMPARISONS)[number];

export interface SchemaColumnInfo {
  name: string;
  dataType: string;
  nullable: boolean;
  defaultValue: string | null;
}

export interface SchemaForeignKeyInfo {
  constraintName: string;
  columns: string[];
  referencedTable: string;
  referencedColumns: string[];
  onDelete: string;
}

export interface SchemaTableInfo {
  schema: string;
  table: string;
  normalFormStage: string;
  purpose: string;
  companyRowCount: number;
  primaryKey: string[];
  uniqueConstraints: string[][];
  foreignKeys: SchemaForeignKeyInfo[];
  checkConstraints: string[];
  columns: SchemaColumnInfo[];
}

export interface DescribeSchemaResult {
  organizationId: string;
  databaseName: string;
  designSummary: string;
  tables: SchemaTableInfo[];
}

export interface BusinessQuestionOptions {
  year?: number;
  limit: number;
}

export interface BusinessQuestionResult {
  organizationId: string;
  question: BusinessQuestionName;
  questionTitle: string;
  appliedFilters: {
    year: number | null;
    limit: number;
  };
  rowCount: number;
  rows: Record<string, unknown>[];
  summaryText: string;
}

export interface CompareDesignsResult {
  organizationId: string;
  comparison: DesignComparisonName;
  title: string;
  flatDesignRows: Record<string, unknown>[];
  normalizedDesignRows: Record<string, unknown>[];
  anomaliesDetected: string[];
  explanation: string;
}

const TABLE_METADATA: Record<
  string,
  { normalFormStage: string; purpose: string; order: number }
> = {
  "public.categories": {
    normalFormStage: "3NF",
    purpose:
      "Product categories and tax rates, extracted from products in 3NF so tax rates live in one place per company.",
    order: 1,
  },
  "public.customers": {
    normalFormStage: "3NF",
    purpose:
      "Customer master records (one row per customer per company), extracted from orders in 3NF so city/email updates happen once and zero-order customers can exist.",
    order: 2,
  },
  "public.products": {
    normalFormStage: "3NF",
    purpose:
      "Product catalog with current `catalog_price` and composite FK `(org_id, category_id)` to `public.categories`; allows unsold catalog items.",
    order: 3,
  },
  "public.orders": {
    normalFormStage: "3NF",
    purpose:
      "Order headers (`order_date`, `status`) pointing to `public.customers` via composite FK `(org_id, customer_id)`.",
    order: 4,
  },
  "public.order_items": {
    normalFormStage: "3NF (with purposeful `unit_price` copy)",
    purpose:
      "Order lines keyed by `(org_id, order_id, product_id)`. Keeps `unit_price` as a deliberate copy at the time of sale so future catalog price changes never rewrite historical invoices.",
    order: 5,
  },
  "public.company_settings": {
    normalFormStage: "3NF",
    purpose:
      "Per-company preferences (`currency`, `fiscal_year_start`, `sales_threshold`) and plain-data playbook fields (`sales_targets`, `product_terms`, `sign_off_steps`) keyed by `org_id` under forced RLS.",
    order: 6,
  },
  "staging.flat_sales": {
    normalFormStage: "Unnormalized (0NF)",
    purpose:
      "Raw imported spreadsheet with semicolon-packed multi-product cells and repeated customer, product, and category columns.",
    order: 10,
  },
  "staging.sales_1nf": {
    normalFormStage: "1NF",
    purpose:
      "Intermediate 1NF table after splitting semicolon-delimited multi-product cells into atomic typed rows.",
    order: 11,
  },
  "staging.orders_2nf": {
    normalFormStage: "2NF",
    purpose:
      "Intermediate 2NF order headers (still carrying transitive customer columns before 3NF).",
    order: 12,
  },
  "staging.products_2nf": {
    normalFormStage: "2NF",
    purpose:
      "Intermediate 2NF product rows (still carrying transitive category columns before 3NF).",
    order: 13,
  },
  "staging.order_items_2nf": {
    normalFormStage: "2NF",
    purpose:
      "Intermediate 2NF order lines depending on the whole `(org_id, order_code, product_sku)` composite key.",
    order: 14,
  },
};

function roundMoney(value: unknown): number {
  const num = Number(value ?? 0);
  return Math.round(num * 100) / 100;
}

/**
 * Inspects live PostgreSQL catalog metadata for the normalized `public` business
 * tables (and optionally `staging` normalization tables), returning columns,
 * primary keys, foreign keys, unique/check constraints, and row counts scoped to
 * `orgId` — with no sample rows so the payload stays compact for the model.
 */
export async function describeSalesSchema(
  client: Client,
  orgId: string,
  includeStaging = false,
): Promise<DescribeSchemaResult> {
  const schemas = includeStaging ? ["public", "staging"] : ["public"];

  const columnsRes = await client.query<{
    table_schema: string;
    table_name: string;
    column_name: string;
    data_type: string;
    udt_name: string;
    numeric_precision: number | null;
    numeric_scale: number | null;
    is_nullable: string;
    column_default: string | null;
  }>(
    `SELECT
       c.table_schema,
       c.table_name,
       c.column_name,
       c.data_type,
       c.udt_name,
       c.numeric_precision,
       c.numeric_scale,
       c.is_nullable,
       c.column_default
     FROM information_schema.columns c
     WHERE c.table_schema = ANY($1::text[])
       AND c.table_name <> 'schema_migrations'
     ORDER BY c.table_schema, c.table_name, c.ordinal_position`,
    [schemas],
  );

  const constraintsRes = await client.query<{
    schema_name: string;
    table_name: string;
    conname: string;
    contype: string;
    columns: string[] | null;
    ref_table: string | null;
    ref_columns: string[] | null;
    confdeltype: string | null;
    definition: string;
  }>(
    `SELECT
       ns.nspname::text AS schema_name,
       cls.relname::text AS table_name,
       con.conname::text AS conname,
       con.contype::text AS contype,
       ARRAY(
         SELECT att.attname::text
         FROM unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
         JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = k.attnum
         ORDER BY k.ord
       )::text[] AS columns,
       CASE
         WHEN con.confrelid <> 0 THEN (ref_ns.nspname || '.' || ref_cls.relname)::text
         ELSE NULL
       END AS ref_table,
       CASE
         WHEN con.confrelid <> 0 THEN ARRAY(
           SELECT ratt.attname::text
           FROM unnest(con.confkey) WITH ORDINALITY AS rk(attnum, ord)
           JOIN pg_attribute ratt ON ratt.attrelid = con.confrelid AND ratt.attnum = rk.attnum
           ORDER BY rk.ord
         )::text[]
         ELSE NULL
       END AS ref_columns,
       con.confdeltype::text AS confdeltype,
       pg_get_constraintdef(con.oid, true) AS definition
     FROM pg_constraint con
     JOIN pg_class cls ON cls.oid = con.conrelid
     JOIN pg_namespace ns ON ns.oid = cls.relnamespace
     LEFT JOIN pg_class ref_cls ON ref_cls.oid = con.confrelid
     LEFT JOIN pg_namespace ref_ns ON ref_ns.oid = ref_cls.relnamespace
     WHERE ns.nspname = ANY($1::text[])
       AND cls.relname <> 'schema_migrations'
     ORDER BY ns.nspname, cls.relname, con.contype, con.conname`,
    [schemas],
  );

  const tableMap = new Map<string, SchemaTableInfo>();

  for (const row of columnsRes.rows) {
    const fullName = `${row.table_schema}.${row.table_name}`;
    const meta = TABLE_METADATA[fullName];
    if (!meta) {
      continue;
    }

    let entry = tableMap.get(fullName);
    if (!entry) {
      entry = {
        schema: row.table_schema,
        table: row.table_name,
        normalFormStage: meta.normalFormStage,
        purpose: meta.purpose,
        companyRowCount: 0,
        primaryKey: [],
        uniqueConstraints: [],
        foreignKeys: [],
        checkConstraints: [],
        columns: [],
      };
      tableMap.set(fullName, entry);
    }

    const formattedType =
      row.data_type === "numeric" && row.numeric_precision !== null
        ? `numeric(${row.numeric_precision},${row.numeric_scale ?? 0})`
        : row.data_type === "timestamp with time zone"
          ? "timestamptz"
          : row.data_type;

    entry.columns.push({
      name: row.column_name,
      dataType: formattedType,
      nullable: row.is_nullable === "YES",
      defaultValue: row.column_default,
    });
  }

  const fkDeleteActionMap: Record<string, string> = {
    a: "NO ACTION",
    r: "RESTRICT",
    c: "CASCADE",
    n: "SET NULL",
    d: "SET DEFAULT",
  };

  for (const con of constraintsRes.rows) {
    const fullName = `${con.schema_name}.${con.table_name}`;
    const entry = tableMap.get(fullName);
    if (!entry) {
      continue;
    }

    if (con.contype === "p" && con.columns) {
      entry.primaryKey = con.columns;
    } else if (con.contype === "u" && con.columns) {
      entry.uniqueConstraints.push(con.columns);
    } else if (con.contype === "f" && con.columns && con.ref_table && con.ref_columns) {
      entry.foreignKeys.push({
        constraintName: con.conname,
        columns: con.columns,
        referencedTable: con.ref_table,
        referencedColumns: con.ref_columns,
        onDelete: fkDeleteActionMap[con.confdeltype ?? "a"] ?? "NO ACTION",
      });
    } else if (con.contype === "c") {
      entry.checkConstraints.push(con.definition);
    }
  }

  // Count rows owned strictly by `orgId` across all inspected tables in a single
  // static parameterized round-trip (zero identifier interpolation).
  const dbNameRes = await client.query<{ db_name: string }>(
    "SELECT current_database() AS db_name",
  );
  const databaseName = dbNameRes.rows[0]?.db_name ?? "unknown";

  const countSql = includeStaging
    ? `SELECT 'public.categories'::text AS full_name, count(*)::int AS cnt FROM public.categories WHERE org_id = $1
       UNION ALL
       SELECT 'public.customers', count(*)::int FROM public.customers WHERE org_id = $1
       UNION ALL
       SELECT 'public.products', count(*)::int FROM public.products WHERE org_id = $1
       UNION ALL
       SELECT 'public.orders', count(*)::int FROM public.orders WHERE org_id = $1
       UNION ALL
       SELECT 'public.order_items', count(*)::int FROM public.order_items WHERE org_id = $1
       UNION ALL
       SELECT 'public.company_settings', count(*)::int FROM public.company_settings WHERE org_id = $1
       UNION ALL
       SELECT 'staging.flat_sales', count(*)::int FROM staging.flat_sales WHERE org_id = $1
       UNION ALL
       SELECT 'staging.sales_1nf', count(*)::int FROM staging.sales_1nf WHERE org_id = $1
       UNION ALL
       SELECT 'staging.orders_2nf', count(*)::int FROM staging.orders_2nf WHERE org_id = $1
       UNION ALL
       SELECT 'staging.products_2nf', count(*)::int FROM staging.products_2nf WHERE org_id = $1
       UNION ALL
       SELECT 'staging.order_items_2nf', count(*)::int FROM staging.order_items_2nf WHERE org_id = $1`
    : `SELECT 'public.categories'::text AS full_name, count(*)::int AS cnt FROM public.categories WHERE org_id = $1
       UNION ALL
       SELECT 'public.customers', count(*)::int FROM public.customers WHERE org_id = $1
       UNION ALL
       SELECT 'public.products', count(*)::int FROM public.products WHERE org_id = $1
       UNION ALL
       SELECT 'public.orders', count(*)::int FROM public.orders WHERE org_id = $1
       UNION ALL
       SELECT 'public.order_items', count(*)::int FROM public.order_items WHERE org_id = $1
       UNION ALL
       SELECT 'public.company_settings', count(*)::int FROM public.company_settings WHERE org_id = $1`;

  const countRes = await client.query<{ full_name: string; cnt: number }>(
    countSql,
    [orgId],
  );
  for (const row of countRes.rows) {
    const entry = tableMap.get(row.full_name);
    if (entry) {
      entry.companyRowCount = row.cnt;
    }
  }

  const tables = Array.from(tableMap.values()).sort((a, b) => {
    const orderA = TABLE_METADATA[`${a.schema}.${a.table}`]?.order ?? 99;
    const orderB = TABLE_METADATA[`${b.schema}.${b.table}`]?.order ?? 99;
    return orderA - orderB;
  });

  return {
    organizationId: orgId,
    databaseName,
    designSummary:
      `3NF multi-tenant Stockroom sales schema in PostgreSQL database "${databaseName}" (\`categories\`, \`customers\`, \`products\`, \`orders\`, \`order_items\`, \`company_settings\`). ` +
      "Every primary key and foreign key begins with `org_id` so no row can reference another company's data, and `order_items.unit_price` " +
      "is kept as a purposeful copy of the sale-time price alongside `products.catalog_price`.",
    tables,
  };
}

/**
 * Executes one of ten fixed, reviewed, parameterized SQL business queries scoped
 * strictly to `orgId`. Never accepts raw SQL from the model.
 */
export async function answerBusinessQuestion(
  client: Client,
  orgId: string,
  question: BusinessQuestionName,
  options: BusinessQuestionOptions,
): Promise<BusinessQuestionResult> {
  const year = options.year ?? null;
  const limit = options.limit;

  switch (question) {
    case "monthly_revenue": {
      const rows = await queryMonthlyRevenueRows(client, orgId, {
        year,
        dateFrom: null,
        dateTo: null,
        limit,
      });
      const totalRev = roundMoney(rows.reduce((acc, r) => acc + r.revenue, 0));

      return {
        organizationId: orgId,
        question,
        questionTitle: "Monthly non-cancelled revenue (paid & shipped orders)",
        appliedFilters: { year, limit },
        rowCount: rows.length,
        rows,
        summaryText:
          rows.length === 0
            ? emptyCompanyDataHint(orgId)
            : `Monthly revenue (${rows.length} months, total PKR ${totalRev.toFixed(2)}):\n` +
              rows
                .map(
                  (r) =>
                    `- ${r.month}: PKR ${r.revenue.toFixed(2)} across ${r.orderCount} orders (${r.unitsSold} units)`,
                )
                .join("\n"),
      };
    }

    case "top_products_by_revenue": {
      const rows = await queryTopProductRevenueRows(client, orgId, {
        year,
        dateFrom: null,
        dateTo: null,
        limit,
      });

      return {
        organizationId: orgId,
        question,
        questionTitle: "Top products ranked by paid/shipped revenue",
        appliedFilters: { year, limit },
        rowCount: rows.length,
        rows,
        summaryText:
          rows.length === 0
            ? emptyCompanyDataHint(orgId)
            : `Top ${rows.length} products by revenue:\n` +
              rows
                .map(
                  (r, i) =>
                    `${i + 1}. ${r.productName} [${r.sku}] (${r.categoryName}): PKR ${r.revenue.toFixed(2)} (${r.unitsSold} units across ${r.orderCount} orders; catalog PKR ${r.currentCatalogPrice.toFixed(2)})`,
                )
                .join("\n"),
      };
    }

    case "top_customers_by_spend": {
      const rows = await queryTopCustomerSpendRows(client, orgId, {
        year,
        dateFrom: null,
        dateTo: null,
        limit,
      });

      return {
        organizationId: orgId,
        question,
        questionTitle: "Top customers ranked by paid/shipped spend",
        appliedFilters: { year, limit },
        rowCount: rows.length,
        rows,
        summaryText:
          rows.length === 0
            ? emptyCompanyDataHint(orgId)
            : `Top ${rows.length} customers by spend:\n` +
              rows
                .map(
                  (r, i) =>
                    `${i + 1}. ${r.customerName} (${r.city}, ${r.email}): PKR ${r.totalSpend.toFixed(2)} across ${r.orderCount} orders (last order ${r.lastOrderDate})`,
                )
                .join("\n"),
      };
    }

    case "revenue_by_category": {
      const cleanRes = await client.query<{
        category_id: string;
        category_name: string;
        tax_rate_pct: string;
        products_sold: number;
        units_sold: number;
        revenue: string;
      }>(
        `SELECT
           cat.category_id,
           cat.name AS category_name,
           cat.tax_rate_pct,
           count(DISTINCT CASE WHEN o.order_id IS NOT NULL THEN p.product_id END)::int AS products_sold,
           COALESCE(sum(CASE WHEN o.order_id IS NOT NULL THEN oi.quantity ELSE 0 END), 0)::int AS units_sold,
           COALESCE(sum(CASE WHEN o.order_id IS NOT NULL THEN oi.quantity * oi.unit_price ELSE 0 END), 0)::numeric(12,2) AS revenue
         FROM public.categories cat
         LEFT JOIN public.products p
           ON p.org_id = cat.org_id AND p.category_id = cat.category_id
         LEFT JOIN public.order_items oi
           ON oi.org_id = p.org_id AND oi.product_id = p.product_id
         LEFT JOIN public.orders o
           ON o.org_id = oi.org_id
          AND o.order_id = oi.order_id
          AND o.status IN ('paid', 'shipped')
          AND ($2::int IS NULL OR EXTRACT(YEAR FROM o.order_date)::int = $2::int)
         WHERE cat.org_id = $1
         GROUP BY cat.category_id, cat.name, cat.tax_rate_pct
         ORDER BY revenue DESC, cat.category_id ASC
         LIMIT $3`,
        [orgId, year, limit],
      );

      const grandTotal = cleanRes.rows.reduce(
        (acc, r) => acc + Number(r.revenue),
        0,
      );
      const rows = cleanRes.rows.map((r) => {
        const rev = roundMoney(r.revenue);
        const sharePct =
          grandTotal > 0 ? Math.round((rev / grandTotal) * 10000) / 100 : 0;
        return {
          categoryId: r.category_id,
          categoryName: r.category_name,
          taxRatePct: roundMoney(r.tax_rate_pct),
          productsSold: r.products_sold,
          unitsSold: r.units_sold,
          revenue: rev,
          revenueSharePct: sharePct,
        };
      });

      return {
        organizationId: orgId,
        question,
        questionTitle: "Revenue and share by product category",
        appliedFilters: { year, limit },
        rowCount: rows.length,
        rows,
        summaryText:
          rows.length === 0
            ? emptyCompanyDataHint(orgId)
            : `Revenue by category (${rows.length} categories):\n` +
              rows
                .map(
                  (r) =>
                    `- ${r.categoryName} (${r.taxRatePct}% tax): PKR ${r.revenue.toFixed(2)} (${r.revenueSharePct}% share, ${r.unitsSold} units across ${r.productsSold} products)`,
                )
                .join("\n"),
      };
    }

    case "revenue_by_city": {
      const res = await client.query<{
        city: string;
        active_customers: number;
        order_count: number;
        revenue: string;
      }>(
        `SELECT
           c.city,
           count(DISTINCT c.customer_id)::int                 AS active_customers,
           count(DISTINCT o.order_id)::int                    AS order_count,
           COALESCE(sum(oi.quantity * oi.unit_price), 0)::numeric(12,2) AS revenue
         FROM public.customers c
         JOIN public.orders o
           ON o.org_id = c.org_id AND o.customer_id = c.customer_id
         JOIN public.order_items oi
           ON oi.org_id = o.org_id AND oi.order_id = o.order_id
         WHERE c.org_id = $1
           AND o.status IN ('paid', 'shipped')
           AND ($2::int IS NULL OR EXTRACT(YEAR FROM o.order_date)::int = $2::int)
         GROUP BY c.city
         ORDER BY revenue DESC, c.city ASC
         LIMIT $3`,
        [orgId, year, limit],
      );

      const rows = res.rows.map((r) => ({
        city: r.city,
        activeCustomers: r.active_customers,
        orderCount: r.order_count,
        revenue: roundMoney(r.revenue),
      }));

      return {
        organizationId: orgId,
        question,
        questionTitle: "Paid/shipped revenue grouped by current customer city (3NF)",
        appliedFilters: { year, limit },
        rowCount: rows.length,
        rows,
        summaryText:
          rows.length === 0
            ? emptyCompanyDataHint(orgId)
            : `Revenue by customer city (${rows.length} cities):\n` +
              rows
                .map(
                  (r) =>
                    `- ${r.city}: PKR ${r.revenue.toFixed(2)} (${r.activeCustomers} customers, ${r.orderCount} orders)`,
                )
                .join("\n"),
      };
    }

    case "recent_orders": {
      const res = await client.query<{
        order_id: string;
        order_date: string;
        status: string;
        customer_name: string;
        city: string;
        line_count: number;
        total_units: number;
        order_total: string;
      }>(
        `SELECT
           o.order_id,
           to_char(o.order_date, 'YYYY-MM-DD') AS order_date,
           o.status,
           c.name AS customer_name,
           c.city,
           count(oi.product_id)::int AS line_count,
           COALESCE(sum(oi.quantity), 0)::int AS total_units,
           COALESCE(sum(oi.quantity * oi.unit_price), 0)::numeric(12,2) AS order_total
         FROM public.orders o
         JOIN public.customers c
           ON c.org_id = o.org_id AND c.customer_id = o.customer_id
         LEFT JOIN public.order_items oi
           ON oi.org_id = o.org_id AND oi.order_id = o.order_id
         WHERE o.org_id = $1
           AND ($2::int IS NULL OR EXTRACT(YEAR FROM o.order_date)::int = $2::int)
         GROUP BY o.order_id, o.order_date, o.status, c.name, c.city
         ORDER BY o.order_date DESC, o.order_id DESC
         LIMIT $3`,
        [orgId, year, limit],
      );

      const rows = res.rows.map((r) => ({
        orderId: r.order_id,
        orderDate: r.order_date,
        status: r.status,
        customerName: r.customer_name,
        city: r.city,
        lineCount: r.line_count,
        totalUnits: r.total_units,
        orderTotal: roundMoney(r.order_total),
      }));

      return {
        organizationId: orgId,
        question,
        questionTitle: "Most recent orders",
        appliedFilters: { year, limit },
        rowCount: rows.length,
        rows,
        summaryText:
          rows.length === 0
            ? emptyCompanyDataHint(orgId)
            : `Most recent ${rows.length} orders:\n` +
              rows
                .map(
                  (r) =>
                    `- ${r.orderId} (${r.orderDate}, ${r.status}): ${r.customerName} [${r.city}] — PKR ${r.orderTotal.toFixed(2)} (${r.lineCount} items, ${r.totalUnits} units)`,
                )
                .join("\n"),
      };
    }

    case "unsold_products": {
      const res = await client.query<{
        product_id: string;
        sku: string;
        product_name: string;
        category_name: string;
        catalog_price: string;
      }>(
        `SELECT
           p.product_id,
           p.sku,
           p.name AS product_name,
           cat.name AS category_name,
           p.catalog_price
         FROM public.products p
         JOIN public.categories cat
           ON cat.org_id = p.org_id AND cat.category_id = p.category_id
         LEFT JOIN (
           public.order_items oi
           JOIN public.orders o
             ON o.org_id = oi.org_id
            AND o.order_id = oi.order_id
            AND o.status <> 'cancelled'
         ) ON oi.org_id = p.org_id AND oi.product_id = p.product_id
         WHERE p.org_id = $1
           AND p.active = true
           AND oi.product_id IS NULL
         ORDER BY p.sku ASC
         LIMIT $2`,
        [orgId, limit],
      );

      const rows = res.rows.map((r) => ({
        productId: r.product_id,
        sku: r.sku,
        productName: r.product_name,
        categoryName: r.category_name,
        catalogPrice: roundMoney(r.catalog_price),
      }));

      return {
        organizationId: orgId,
        question,
        questionTitle: "Active catalog products with zero non-cancelled orders",
        appliedFilters: { year: null, limit },
        rowCount: rows.length,
        rows,
        summaryText:
          rows.length === 0
            ? "Every active catalog product in your company has at least one non-cancelled order (or your company has not been seeded yet)."
            : `Active catalog products with zero orders (${rows.length}):\n` +
              rows
                .map(
                  (r) =>
                    `- ${r.productName} [${r.sku}] (${r.categoryName}) — catalog PKR ${r.catalogPrice.toFixed(2)}`,
                )
                .join("\n"),
      };
    }

    case "customers_without_orders": {
      const res = await client.query<{
        customer_id: string;
        name: string;
        email: string;
        city: string;
        created_at: string;
      }>(
        `SELECT
           c.customer_id,
           c.name,
           c.email,
           c.city,
           to_char(c.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS created_at
         FROM public.customers c
         LEFT JOIN public.orders o
           ON o.org_id = c.org_id AND o.customer_id = c.customer_id
         WHERE c.org_id = $1
           AND o.order_id IS NULL
         ORDER BY c.customer_id ASC
         LIMIT $2`,
        [orgId, limit],
      );

      const rows = res.rows.map((r) => ({
        customerId: r.customer_id,
        customerName: r.name,
        email: r.email,
        city: r.city,
        createdAt: r.created_at,
      }));

      return {
        organizationId: orgId,
        question,
        questionTitle: "Registered customers who have placed zero orders",
        appliedFilters: { year: null, limit },
        rowCount: rows.length,
        rows,
        summaryText:
          rows.length === 0
            ? "Every registered customer in your company has placed at least one order (or your company has not been seeded yet)."
            : `Customers with zero orders (${rows.length}):\n` +
              rows
                .map(
                  (r) =>
                    `- ${r.customerName} [${r.customerId}] (${r.city}, ${r.email}) — onboarded ${r.createdAt}`,
                )
                .join("\n"),
      };
    }

    case "price_change_impact": {
      const res = await client.query<{
        sku: string;
        product_name: string;
        catalog_price: string;
        min_sold_price: string;
        max_sold_price: string;
        units_sold: number;
        historical_billed_revenue: string;
        recomputed_at_current_catalog: string;
        drift_if_not_copied: string;
      }>(
        `SELECT
           p.sku,
           p.name AS product_name,
           p.catalog_price,
           min(oi.unit_price) AS min_sold_price,
           max(oi.unit_price) AS max_sold_price,
           sum(oi.quantity)::int AS units_sold,
           sum(oi.quantity * oi.unit_price)::numeric(12,2) AS historical_billed_revenue,
           sum(oi.quantity * p.catalog_price)::numeric(12,2) AS recomputed_at_current_catalog,
           sum(oi.quantity * (p.catalog_price - oi.unit_price))::numeric(12,2) AS drift_if_not_copied
         FROM public.products p
         JOIN public.order_items oi
           ON oi.org_id = p.org_id AND oi.product_id = p.product_id
         JOIN public.orders o
           ON o.org_id = oi.org_id AND o.order_id = oi.order_id
         WHERE p.org_id = $1
           AND o.status IN ('paid', 'shipped')
         GROUP BY p.product_id, p.sku, p.name, p.catalog_price
         HAVING bool_or(oi.unit_price <> p.catalog_price)
         ORDER BY abs(sum(oi.quantity * (p.catalog_price - oi.unit_price))) DESC
         LIMIT $2`,
        [orgId, limit],
      );

      const rows = res.rows.map((r) => ({
        sku: r.sku,
        productName: r.product_name,
        currentCatalogPrice: roundMoney(r.catalog_price),
        minHistoricalUnitPrice: roundMoney(r.min_sold_price),
        maxHistoricalUnitPrice: roundMoney(r.max_sold_price),
        unitsSold: r.units_sold,
        historicalBilledRevenue: roundMoney(r.historical_billed_revenue),
        recomputedAtCurrentCatalog: roundMoney(r.recomputed_at_current_catalog),
        revenueDriftPrevented: roundMoney(r.drift_if_not_copied),
      }));

      return {
        organizationId: orgId,
        question,
        questionTitle:
          "Impact of keeping `order_items.unit_price` as a purposeful copy when catalog prices change",
        appliedFilters: { year: null, limit },
        rowCount: rows.length,
        rows,
        summaryText:
          rows.length === 0
            ? emptyCompanyDataHint(orgId)
            : `Products whose catalog price changed after earlier orders (${rows.length}):\n` +
              rows
                .map(
                  (r) =>
                    `- ${r.productName} [${r.sku}]: sold at PKR ${r.minHistoricalUnitPrice.toFixed(2)}–${r.maxHistoricalUnitPrice.toFixed(2)} vs current catalog PKR ${r.currentCatalogPrice.toFixed(2)}; keeping unit_price preserved PKR ${r.historicalBilledRevenue.toFixed(2)} instead of overstating by PKR ${r.revenueDriftPrevented.toFixed(2)}`,
                )
                .join("\n"),
      };
    }

    case "order_status_breakdown": {
      const res = await client.query<{
        status: string;
        order_count: number;
        total_units: number;
        gross_amount: string;
      }>(
        `SELECT
           o.status,
           count(DISTINCT o.order_id)::int AS order_count,
           COALESCE(sum(oi.quantity), 0)::int AS total_units,
           COALESCE(sum(oi.quantity * oi.unit_price), 0)::numeric(12,2) AS gross_amount
         FROM public.orders o
         LEFT JOIN public.order_items oi
           ON oi.org_id = o.org_id AND oi.order_id = o.order_id
         WHERE o.org_id = $1
           AND ($2::int IS NULL OR EXTRACT(YEAR FROM o.order_date)::int = $2::int)
         GROUP BY o.status
         ORDER BY order_count DESC, o.status ASC`,
        [orgId, year],
      );

      const rows = res.rows.map((r) => ({
        status: r.status,
        orderCount: r.order_count,
        totalUnits: r.total_units,
        grossAmount: roundMoney(r.gross_amount),
      }));

      return {
        organizationId: orgId,
        question,
        questionTitle: "Orders and gross value grouped by status",
        appliedFilters: { year, limit },
        rowCount: rows.length,
        rows,
        summaryText:
          rows.length === 0
            ? emptyCompanyDataHint(orgId)
            : `Order status breakdown:\n` +
              rows
                .map(
                  (r) =>
                    `- ${r.status}: ${r.orderCount} orders (${r.totalUnits} units, PKR ${r.grossAmount.toFixed(2)})`,
                )
                .join("\n"),
      };
    }
  }
}

/**
 * Runs the same analytical check against `staging.flat_sales` and the normalized
 * 3NF `public` tables (both scoped strictly to `orgId`) and explains the exact
 * anomalies caused by the flat spreadsheet.
 */
export async function compareDatabaseDesigns(
  client: Client,
  orgId: string,
  comparison: DesignComparisonName,
): Promise<CompareDesignsResult> {
  switch (comparison) {
    case "customer_cities": {
      const flatRes = await client.query<{
        customer_code: string;
        customer_email: string;
        customer_names: string[];
        cities_in_sheet: string[];
        distinct_city_count: number;
        sheet_rows: number;
      }>(
        `SELECT
           customer_code,
           lower(btrim(customer_email)) AS customer_email,
           array_agg(DISTINCT customer_name ORDER BY customer_name)::text[] AS customer_names,
           array_agg(DISTINCT customer_city ORDER BY customer_city)::text[] AS cities_in_sheet,
           count(DISTINCT customer_city)::int AS distinct_city_count,
           count(*)::int AS sheet_rows
         FROM staging.flat_sales
         WHERE org_id = $1
         GROUP BY customer_code, lower(btrim(customer_email))
         ORDER BY distinct_city_count DESC, customer_code ASC`,
        [orgId],
      );

      const normRes = await client.query<{
        customer_id: string;
        email: string;
        name: string;
        city: string;
      }>(
        `SELECT customer_id, email, name, city
         FROM public.customers
         WHERE org_id = $1
         ORDER BY customer_id ASC`,
        [orgId],
      );

      const multiCityCustomers = flatRes.rows.filter(
        (r) => r.distinct_city_count > 1,
      );
      const anomalies = multiCityCustomers.map(
        (c) =>
          `Update anomaly (3NF violation): ${c.customer_names.join("/")} (${c.customer_code}, ${c.customer_email}) appears in ${c.distinct_city_count} different cities in staging.flat_sales (${c.cities_in_sheet.join(" and ")}) because customer_city was repeated on every order row and historical rows were not updated when the customer relocated.`,
      );
      if (normRes.rows.length > flatRes.rows.length) {
        anomalies.push(
          `Insert anomaly in staging.flat_sales: public.customers holds ${normRes.rows.length} customers while staging.flat_sales holds only ${flatRes.rows.length}, because customers with zero orders (such as CUST-07 Quetta Bakers) cannot exist in an order-line spreadsheet.`,
        );
      }

      return {
        organizationId: orgId,
        comparison,
        title: "Customer city consistency: staging.flat_sales vs 3NF public.customers",
        flatDesignRows: flatRes.rows.map((r) => ({
          customerCode: r.customer_code,
          customerEmail: r.customer_email,
          customerNames: r.customer_names,
          citiesInSpreadsheet: r.cities_in_sheet,
          distinctCityCount: r.distinct_city_count,
          spreadsheetRowCount: r.sheet_rows,
        })),
        normalizedDesignRows: normRes.rows.map((r) => ({
          customerId: r.customer_id,
          customerEmail: r.email,
          customerName: r.name,
          city: r.city,
        })),
        anomaliesDetected: anomalies,
        explanation:
          flatRes.rows.length === 0
            ? emptyCompanyDataHint(orgId)
            : `In staging.flat_sales, customer_city was stored on every order line instead of in a dedicated customers table (violating 2NF and 3NF). When Tariq Traders (CUST-01) relocated from Karachi to Lahore in July 2026, Jan–May rows still said Karachi while Jul–Dec rows said Lahore — giving one customer two cities. Moving customer attributes into public.customers stores each customer's city once (${normRes.rows.length} clean rows).`,
      };
    }

    case "revenue_by_city": {
      // Naive flat query: can only multiply single-item cells cleanly and skips/flags semicolon-packed 1NF violation rows!
      const flatRes = await client.query<{
        customer_city: string;
        atomic_rows_counted: number;
        packed_multi_item_rows_skipped: number;
        naive_atomic_revenue: string;
      }>(
        `SELECT
           customer_city,
           count(*) FILTER (WHERE position(';' in quantities) = 0)::int AS atomic_rows_counted,
           count(*) FILTER (WHERE position(';' in quantities) > 0)::int AS packed_multi_item_rows_skipped,
           COALESCE(
             sum(
               CASE
                 WHEN position(';' in quantities) = 0
                 THEN btrim(quantities)::numeric * btrim(unit_prices)::numeric
                 ELSE 0
               END
             ),
             0
           )::numeric(12,2) AS naive_atomic_revenue
         FROM staging.flat_sales
         WHERE org_id = $1
           AND order_status IN ('paid', 'shipped')
         GROUP BY customer_city
         ORDER BY naive_atomic_revenue DESC, customer_city ASC`,
        [orgId],
      );

      const normRes = await client.query<{
        city: string;
        active_customers: number;
        order_count: number;
        revenue: string;
      }>(
        `SELECT
           c.city,
           count(DISTINCT c.customer_id)::int AS active_customers,
           count(DISTINCT o.order_id)::int AS order_count,
           COALESCE(sum(oi.quantity * oi.unit_price), 0)::numeric(12,2) AS revenue
         FROM public.customers c
         JOIN public.orders o
           ON o.org_id = c.org_id AND o.customer_id = c.customer_id
         JOIN public.order_items oi
           ON oi.org_id = o.org_id AND oi.order_id = o.order_id
         WHERE c.org_id = $1
           AND o.status IN ('paid', 'shipped')
         GROUP BY c.city
         ORDER BY revenue DESC, c.city ASC`,
        [orgId],
      );

      const skippedPacked = flatRes.rows.reduce(
        (acc, r) => acc + r.packed_multi_item_rows_skipped,
        0,
      );

      return {
        organizationId: orgId,
        comparison,
        title: "Paid/shipped revenue by city: naive staging.flat_sales vs normalized 3NF",
        flatDesignRows: flatRes.rows.map((r) => ({
          city: r.customer_city,
          atomicRowsCounted: r.atomic_rows_counted,
          packedMultiItemRowsSkipped: r.packed_multi_item_rows_skipped,
          naiveRevenue: roundMoney(r.naive_atomic_revenue),
        })),
        normalizedDesignRows: normRes.rows.map((r) => ({
          city: r.city,
          activeCustomers: r.active_customers,
          orderCount: r.order_count,
          normalizedRevenue: roundMoney(r.revenue),
        })),
        anomaliesDetected: [
          `1NF violation: ${skippedPacked} spreadsheet rows pack semicolon-separated lists of quantities and prices into one cell, so a plain numeric expression cannot sum them without first unpacking to 1NF.`,
          "Update anomaly (city drift): Tariq Traders' Jan–May 2026 orders (PKR 269,650.00) are attributed to Karachi in staging.flat_sales and to Lahore in normalized 3NF where Tariq Traders has one canonical customer record.",
        ],
        explanation:
          flatRes.rows.length === 0
            ? emptyCompanyDataHint(orgId)
            : "City totals drift between the two designs for two independent reasons: (1) semicolon-stuffed multi-product cells break numeric aggregation in 0NF, and (2) Tariq Traders' historical Karachi rows vs current Lahore customer record shift PKR 269,650.00 between Karachi and Lahore.",
      };
    }

    case "top_products": {
      const flatRes = await client.query<{
        product_skus_cell: string;
        product_names_cell: string;
        is_multi_product_cell: boolean;
        row_count: number;
        naive_revenue: string | null;
      }>(
        `SELECT
           product_skus AS product_skus_cell,
           product_names AS product_names_cell,
           (position(';' in product_skus) > 0) AS is_multi_product_cell,
           count(*)::int AS row_count,
           CASE
             WHEN position(';' in product_skus) = 0 THEN
               sum(
                 CASE
                   WHEN position(';' in quantities) = 0 AND position(';' in unit_prices) = 0
                   THEN btrim(quantities)::numeric * btrim(unit_prices)::numeric
                   ELSE NULL
                 END
               )::numeric(12,2)
             ELSE NULL
           END AS naive_revenue
         FROM staging.flat_sales
         WHERE org_id = $1
           AND order_status IN ('paid', 'shipped')
         GROUP BY product_skus, product_names
         ORDER BY is_multi_product_cell DESC, product_skus ASC, product_names ASC`,
        [orgId],
      );

      const normRes = await client.query<{
        sku: string;
        product_name: string;
        catalog_price: string;
        units_sold: number;
        revenue: string;
      }>(
        `SELECT
           p.sku,
           p.name AS product_name,
           p.catalog_price,
           sum(oi.quantity)::int AS units_sold,
           sum(oi.quantity * oi.unit_price)::numeric(12,2) AS revenue
         FROM public.products p
         JOIN public.order_items oi
           ON oi.org_id = p.org_id AND oi.product_id = p.product_id
         JOIN public.orders o
           ON o.org_id = oi.org_id AND o.order_id = oi.order_id
         WHERE p.org_id = $1
           AND o.status IN ('paid', 'shipped')
         GROUP BY p.product_id, p.sku, p.name, p.catalog_price
         ORDER BY revenue DESC, p.sku ASC`,
        [orgId],
      );

      return {
        organizationId: orgId,
        comparison,
        title: "Product rankings: staging.flat_sales vs normalized 3NF products + order_items",
        flatDesignRows: flatRes.rows.map((r) => ({
          productSkusCell: r.product_skus_cell,
          productNamesCell: r.product_names_cell,
          isMultiProductCell: r.is_multi_product_cell,
          rowCount: r.row_count,
          naiveRevenue: r.naive_revenue !== null ? roundMoney(r.naive_revenue) : null,
        })),
        normalizedDesignRows: normRes.rows.map((r) => ({
          sku: r.sku,
          productName: r.product_name,
          currentCatalogPrice: roundMoney(r.catalog_price),
          unitsSold: r.units_sold,
          revenue: roundMoney(r.revenue),
        })),
        anomaliesDetected: [
          "1NF violation: multi-product semicolon cells (`SKU-RICE-25KG; SKU-ATTA-10KG`, etc.) appear as fake combined products in staging.flat_sales instead of crediting each individual SKU.",
          "2NF partial-dependency update anomaly: `SKU-OIL-5L` was called `Cooking Oil 5L` in H1 and `Premium Cooking Oil 5L` in H2, splitting one product into two groups when grouping flat rows by product name.",
        ],
        explanation:
          flatRes.rows.length === 0
            ? emptyCompanyDataHint(orgId)
            : "Normalizing to 1NF splits multi-item cells into atomic order lines, and normalizing to 2NF/3NF stores `SKU-OIL-5L`'s name once in `public.products` while keeping each order line's historical `unit_price` in `public.order_items`.",
      };
    }

    case "catalog_and_customer_coverage": {
      const summaryRes = await client.query<{
        flat_customers: number;
        norm_customers: number;
        flat_atomic_skus: number;
        norm_products: number;
      }>(
        `SELECT
           (SELECT count(DISTINCT customer_code)::int FROM staging.flat_sales WHERE org_id = $1) AS flat_customers,
           (SELECT count(*)::int FROM public.customers WHERE org_id = $1) AS norm_customers,
           (
             SELECT count(DISTINCT btrim(sku))::int
             FROM staging.flat_sales f
             CROSS JOIN LATERAL unnest(string_to_array(f.product_skus, ';')) AS sku
             WHERE f.org_id = $1
           ) AS flat_atomic_skus,
           (SELECT count(*)::int FROM public.products WHERE org_id = $1) AS norm_products`,
        [orgId],
      );

      const singleOrderRes = await client.query<{
        customer_code: string;
        customer_name: string;
        order_code: string;
      }>(
        `SELECT
           customer_code,
           min(customer_name) AS customer_name,
           min(order_code) AS order_code
         FROM staging.flat_sales
         WHERE org_id = $1
         GROUP BY customer_code
         HAVING count(DISTINCT order_code) = 1
         ORDER BY customer_code ASC`,
        [orgId],
      );

      const counts = summaryRes.rows[0]!;
      const deleteRiskRows = singleOrderRes.rows.map((r) => ({
        customerCode: r.customer_code,
        customerName: r.customer_name,
        soleOrderCode: r.order_code,
      }));

      return {
        organizationId: orgId,
        comparison,
        title: "Insert and Delete anomalies: staging.flat_sales vs 3NF master tables",
        flatDesignRows: [
          {
            distinctCustomersInFlatSheet: counts.flat_customers,
            distinctSkusInFlatSheet: counts.flat_atomic_skus,
            customersAtDeleteAnomalyRisk: deleteRiskRows,
          },
        ],
        normalizedDesignRows: [
          {
            customersIn3nfTable: counts.norm_customers,
            productsIn3nfTable: counts.norm_products,
            zeroOrderCustomersSupported: counts.norm_customers - counts.flat_customers,
            unsoldProductsSupported: counts.norm_products - counts.flat_atomic_skus,
          },
        ],
        anomaliesDetected: [
          `Insert anomaly: ${counts.norm_customers - counts.flat_customers} registered customer(s) (CUST-07 Quetta Bakers) and ${counts.norm_products - counts.flat_atomic_skus} catalog product(s) (SKU-SAFFRON-50G Kashmiri Saffron Tin 50g) exist in 3NF with zero orders, which staging.flat_sales cannot store without fake order rows.`,
          ...deleteRiskRows.map(
            (r) =>
              `Delete anomaly: ${r.customerName} (${r.customerCode}) appears on only one order (${r.soleOrderCode}) in staging.flat_sales — deleting that order from the flat table erases the customer's name, email, and city, whereas deleting an order in 3NF leaves public.customers intact.`,
          ),
        ],
        explanation:
          counts.norm_customers === 0
            ? emptyCompanyDataHint(orgId)
            : "3NF separates master entities (`customers`, `categories`, `products`) from event records (`orders`, `order_items`), eliminating both insert anomalies (recording new products/customers before their first sale) and delete anomalies (keeping customer records when an order is removed).",
      };
    }
  }
}

interface SummaryWindowFilter {
  year: number | null;
  dateFrom: string | null;
  dateTo: string | null;
  limit: number;
}

async function queryMonthlyRevenueRows(
  client: Client,
  orgId: string,
  filter: SummaryWindowFilter,
) {
  const res = await client.query<{
    month: string;
    order_count: number;
    units_sold: number;
    revenue: string;
  }>(
    `SELECT
       to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
       count(DISTINCT o.order_id)::int                      AS order_count,
       COALESCE(sum(oi.quantity), 0)::int                   AS units_sold,
       COALESCE(sum(oi.quantity * oi.unit_price), 0)::numeric(12,2) AS revenue
     FROM public.orders o
     JOIN public.order_items oi
       ON oi.org_id = o.org_id AND oi.order_id = o.order_id
     WHERE o.org_id = $1
       AND o.status IN ('paid', 'shipped')
       AND ($2::int IS NULL OR EXTRACT(YEAR FROM o.order_date)::int = $2::int)
       AND ($3::date IS NULL OR o.order_date >= $3::date)
       AND ($4::date IS NULL OR o.order_date <= $4::date)
     GROUP BY 1
     ORDER BY 1 ASC
     LIMIT $5`,
    [orgId, filter.year, filter.dateFrom, filter.dateTo, filter.limit],
  );

  return res.rows.map((r) => ({
    month: r.month,
    orderCount: r.order_count,
    unitsSold: r.units_sold,
    revenue: roundMoney(r.revenue),
  }));
}

async function queryTopProductRevenueRows(
  client: Client,
  orgId: string,
  filter: SummaryWindowFilter,
) {
  const res = await client.query<{
    product_id: string;
    sku: string;
    product_name: string;
    category_name: string;
    catalog_price: string;
    order_count: number;
    units_sold: number;
    revenue: string;
  }>(
    `SELECT
       p.product_id,
       p.sku,
       p.name AS product_name,
       cat.name AS category_name,
       p.catalog_price,
       count(DISTINCT o.order_id)::int              AS order_count,
       COALESCE(sum(oi.quantity), 0)::int           AS units_sold,
       COALESCE(sum(oi.quantity * oi.unit_price), 0)::numeric(12,2) AS revenue
     FROM public.products p
     JOIN public.categories cat
       ON cat.org_id = p.org_id AND cat.category_id = p.category_id
     JOIN public.order_items oi
       ON oi.org_id = p.org_id AND oi.product_id = p.product_id
     JOIN public.orders o
       ON o.org_id = oi.org_id AND o.order_id = oi.order_id
     WHERE p.org_id = $1
       AND o.status IN ('paid', 'shipped')
       AND ($2::int IS NULL OR EXTRACT(YEAR FROM o.order_date)::int = $2::int)
       AND ($3::date IS NULL OR o.order_date >= $3::date)
       AND ($4::date IS NULL OR o.order_date <= $4::date)
     GROUP BY p.product_id, p.sku, p.name, cat.name, p.catalog_price
     ORDER BY revenue DESC, p.sku ASC
     LIMIT $5`,
    [orgId, filter.year, filter.dateFrom, filter.dateTo, filter.limit],
  );

  return res.rows.map((r) => ({
    productId: r.product_id,
    sku: r.sku,
    productName: r.product_name,
    categoryName: r.category_name,
    currentCatalogPrice: roundMoney(r.catalog_price),
    orderCount: r.order_count,
    unitsSold: r.units_sold,
    revenue: roundMoney(r.revenue),
  }));
}

async function queryTopCustomerSpendRows(
  client: Client,
  orgId: string,
  filter: SummaryWindowFilter,
) {
  const res = await client.query<{
    customer_id: string;
    customer_name: string;
    email: string;
    city: string;
    order_count: number;
    units_bought: number;
    total_spend: string;
    last_order_date: string;
  }>(
    `SELECT
       c.customer_id,
       c.name AS customer_name,
       c.email,
       c.city,
       count(DISTINCT o.order_id)::int                    AS order_count,
       COALESCE(sum(oi.quantity), 0)::int                 AS units_bought,
       COALESCE(sum(oi.quantity * oi.unit_price), 0)::numeric(12,2) AS total_spend,
       to_char(max(o.order_date), 'YYYY-MM-DD')           AS last_order_date
     FROM public.customers c
     JOIN public.orders o
       ON o.org_id = c.org_id AND o.customer_id = c.customer_id
     JOIN public.order_items oi
       ON oi.org_id = o.org_id AND oi.order_id = o.order_id
     WHERE c.org_id = $1
       AND o.status IN ('paid', 'shipped')
       AND ($2::int IS NULL OR EXTRACT(YEAR FROM o.order_date)::int = $2::int)
       AND ($3::date IS NULL OR o.order_date >= $3::date)
       AND ($4::date IS NULL OR o.order_date <= $4::date)
     GROUP BY c.customer_id, c.name, c.email, c.city
     ORDER BY total_spend DESC, c.customer_id ASC
     LIMIT $5`,
    [orgId, filter.year, filter.dateFrom, filter.dateTo, filter.limit],
  );

  return res.rows.map((r) => ({
    customerId: r.customer_id,
    customerName: r.customer_name,
    email: r.email,
    city: r.city,
    orderCount: r.order_count,
    unitsBought: r.units_bought,
    totalSpend: roundMoney(r.total_spend),
    lastOrderDate: r.last_order_date,
  }));
}

/**
 * Computes compact paid/shipped sales totals grouped by `month`, `product`, or
 * `customer` for `orgId`, reusing the exact reviewed SQL helpers behind
 * `answer_business_question` while keeping the response small enough for the
 * model's context window.
 */
export async function getSalesSummary(
  client: Client,
  orgId: string,
  options: GetSalesSummaryOptions,
): Promise<GetSalesSummaryResult> {
  const year = options.year ?? null;
  const dateFrom = options.dateFrom
    ? assertValidIsoDate(options.dateFrom, "dateFrom")
    : null;
  const dateTo = options.dateTo
    ? assertValidIsoDate(options.dateTo, "dateTo")
    : null;

  if (dateFrom && dateTo && dateFrom > dateTo) {
    throw new ToolValidationError(
      `Invalid date range: dateFrom ("${dateFrom}") cannot be after dateTo ("${dateTo}"). Swap the dates and retry.`,
    );
  }

  const filter: SummaryWindowFilter = {
    year,
    dateFrom,
    dateTo,
    limit: options.limit,
  };

  // Compute exact window-wide headline totals so even a top-N limited breakdown
  // reports accurate company-wide totals for the selected period.
  const totalsRes = await client.query<{
    order_count: number;
    units_sold: number;
    total_revenue: string;
  }>(
    `SELECT
       count(DISTINCT o.order_id)::int AS order_count,
       COALESCE(sum(oi.quantity), 0)::int AS units_sold,
       COALESCE(sum(oi.quantity * oi.unit_price), 0)::numeric(12,2) AS total_revenue
     FROM public.orders o
     JOIN public.order_items oi
       ON oi.org_id = o.org_id AND oi.order_id = o.order_id
     WHERE o.org_id = $1
       AND o.status IN ('paid', 'shipped')
       AND ($2::int IS NULL OR EXTRACT(YEAR FROM o.order_date)::int = $2::int)
       AND ($3::date IS NULL OR o.order_date >= $3::date)
       AND ($4::date IS NULL OR o.order_date <= $4::date)`,
    [orgId, year, dateFrom, dateTo],
  );

  const totalsRow = totalsRes.rows[0]!;
  const totals = {
    orderCount: totalsRow.order_count,
    unitsSold: totalsRow.units_sold,
    totalRevenue: roundMoney(totalsRow.total_revenue),
  };

  if (options.groupBy === "month") {
    const rows = await queryMonthlyRevenueRows(client, orgId, filter);
    return {
      organizationId: orgId,
      groupBy: "month",
      appliedFilters: filter,
      totals,
      rowCount: rows.length,
      rows,
      summaryText:
        rows.length === 0
          ? emptyCompanyDataHint(orgId)
          : `Sales summary by month (${rows.length} month${rows.length === 1 ? "" : "s"}; window total PKR ${totals.totalRevenue.toFixed(2)} across ${totals.orderCount} paid/shipped orders, ${totals.unitsSold} units):\n` +
            rows
              .map(
                (r) =>
                  `- ${r.month}: PKR ${r.revenue.toFixed(2)} (${r.orderCount} orders, ${r.unitsSold} units)`,
              )
              .join("\n"),
    };
  }

  if (options.groupBy === "product") {
    const rows = await queryTopProductRevenueRows(client, orgId, filter);
    return {
      organizationId: orgId,
      groupBy: "product",
      appliedFilters: filter,
      totals,
      rowCount: rows.length,
      rows,
      summaryText:
        rows.length === 0
          ? emptyCompanyDataHint(orgId)
          : `Sales summary by product (top ${rows.length}; window total PKR ${totals.totalRevenue.toFixed(2)} across ${totals.orderCount} paid/shipped orders):\n` +
            rows
              .map(
                (r, idx) =>
                  `${idx + 1}. ${r.productName} [${r.sku}]: PKR ${r.revenue.toFixed(2)} (${r.unitsSold} units across ${r.orderCount} orders; catalog PKR ${r.currentCatalogPrice.toFixed(2)})`,
              )
              .join("\n"),
    };
  }

  const rows = await queryTopCustomerSpendRows(client, orgId, filter);
  return {
    organizationId: orgId,
    groupBy: "customer",
    appliedFilters: filter,
    totals,
    rowCount: rows.length,
    rows,
    summaryText:
      rows.length === 0
        ? emptyCompanyDataHint(orgId)
        : `Sales summary by customer (top ${rows.length}; window total PKR ${totals.totalRevenue.toFixed(2)} across ${totals.orderCount} paid/shipped orders):\n` +
          rows
            .map(
              (r, idx) =>
                `${idx + 1}. ${r.customerName} [${r.customerId}, ${r.city}]: PKR ${r.totalSpend.toFixed(2)} (${r.orderCount} orders, ${r.unitsBought} units, last order ${r.lastOrderDate})`,
            )
            .join("\n"),
  };
}

function emptyCompanyDataHint(orgId: string): string {
  return (
    `No Stockroom sales rows were found for your company (${orgId}) yet. ` +
    `To load the sample year of sales into your signed-in company, run: ` +
    `npm run db:seed -- --org ${orgId}`
  );
}
