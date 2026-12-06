import React, { useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import "../shared/theme.css";
import {
  formatMoney,
  type SalesChartPayload,
  type SalesSummaryRow,
  type SummaryDimension,
} from "../shared/types.ts";
import {
  parseToolResultPayload,
  useMcpWidget,
  type ToolResultShape,
} from "../shared/useMcpWidget.ts";

const DIMENSIONS: Array<{ label: string; value: SummaryDimension }> = [
  { label: "By Month", value: "month" },
  { label: "By Product", value: "product" },
  { label: "By Customer", value: "customer" },
];

type ChartMetric = "revenue" | "units";

function getRowLabel(row: SalesSummaryRow, groupBy: SummaryDimension): string {
  if (groupBy === "month") {
    return String(row.month ?? "Unknown month");
  }
  if (groupBy === "product") {
    const name = String(row.productName ?? row.sku ?? "Unknown product");
    return row.sku ? `${name} (${row.sku})` : name;
  }
  const cname = String(row.customerName ?? row.customerId ?? "Unknown customer");
  return row.city ? `${cname} · ${row.city}` : cname;
}

function getRowRevenue(row: SalesSummaryRow): number {
  const val = Number(row.revenue ?? row.totalSpend ?? 0);
  return Number.isFinite(val) ? val : 0;
}

function getRowUnits(row: SalesSummaryRow): number {
  const val = Number(row.unitsSold ?? row.orderCount ?? 0);
  return Number.isFinite(val) ? val : 0;
}

function SalesChartApp() {
  const fallbackTool = useMemo(
    () => ({
      name: "get_sales_summary",
      buildArguments: (input: Record<string, unknown> | null) => ({
        groupBy: "month",
        ...(input ?? {}),
      }),
    }),
    [],
  );

  const {
    app,
    isConnected,
    payload,
    setPayload,
    isStreamingInput,
    errorMessage,
    setErrorMessage,
    superseded,
    safeAreaStyle,
    sendChatMessage,
    syncModelContext,
  } = useMcpWidget<SalesChartPayload>({
    name: "StockroomSalesChart",
    channelName: "stockroom-sales-chart",
    fallbackTool,
  });

  const [metric, setMetric] = useState<ChartMetric>("revenue");
  const [isFetching, setIsFetching] = useState(false);

  const currency = payload?.currency ?? "PKR";
  const currentGroupBy: SummaryDimension = payload?.groupBy ?? "month";

  async function switchDimension(nextGroupBy: SummaryDimension) {
    if (!app || !isConnected || superseded || nextGroupBy === currentGroupBy) {
      return;
    }
    setIsFetching(true);
    setErrorMessage(null);

    const args: Record<string, unknown> = {
      groupBy: nextGroupBy,
      limit: payload?.appliedFilters.limit ?? 12,
    };
    if (payload?.appliedFilters.year !== null && payload?.appliedFilters.year !== undefined) {
      args.year = payload.appliedFilters.year;
    }
    if (payload?.appliedFilters.dateFrom) {
      args.dateFrom = payload.appliedFilters.dateFrom;
    }
    if (payload?.appliedFilters.dateTo) {
      args.dateTo = payload.appliedFilters.dateTo;
    }

    try {
      const result = await app.callServerTool({
        name: "get_sales_summary",
        arguments: args,
      });
      const parsed = parseToolResultPayload<SalesChartPayload>(
        result as ToolResultShape,
      );
      if (parsed.errorMessage) {
        setErrorMessage(parsed.errorMessage);
        return;
      }
      if (parsed.data) {
        setPayload(parsed.data);
        await syncModelContext(
          `SalesChart switched to groupBy=${nextGroupBy} (${parsed.data.rowCount} bars)`,
        );
      }
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : "Could not refresh sales chart.",
      );
    } finally {
      setIsFetching(false);
    }
  }

  const chartPoints = useMemo(() => {
    if (!payload) return [];
    const mapped = payload.rows.map((row) => {
      const label = getRowLabel(row, payload.groupBy);
      const revenue = getRowRevenue(row);
      const units = getRowUnits(row);
      const orderCount = Number(row.orderCount ?? 0);
      const value = metric === "revenue" ? revenue : units;
      return { label, revenue, units, orderCount, value };
    });
    const maxVal = mapped.reduce((m, r) => (r.value > m ? r.value : m), 0);
    return mapped.map((item) => ({
      ...item,
      pct: maxVal > 0 ? Math.max(4, Math.round((item.value / maxVal) * 100)) : 0,
    }));
  }, [metric, payload]);

  const topItem = chartPoints[0];

  return (
    <div
      className={`sr-widget${superseded ? " sr-superseded" : ""}`}
      style={safeAreaStyle}
    >
      <header className="sr-header">
        <div className="sr-title-group">
          <h2 className="sr-title">Paid &amp; Shipped Sales Summary</h2>
          <p className="sr-subtitle">
            {payload
              ? `Grouped by ${payload.groupBy}${payload.appliedFilters.year ? ` (${payload.appliedFilters.year})` : ""} · ${payload.rowCount} ${payload.rowCount === 1 ? "group" : "groups"}`
              : isStreamingInput
                ? "Preparing chart breakdown…"
                : "Loading sales totals…"}
          </p>
        </div>
        {payload && (
          <span className="sr-tenant-pill" title={`Tenant ID: ${payload.organizationId}`}>
            {payload.organizationName ?? payload.organizationId}
          </span>
        )}
      </header>

      {payload && (
        <section className="sr-kpi-grid" aria-label="Key sales totals">
          <div className="sr-kpi-card">
            <div className="sr-kpi-label">Total Revenue</div>
            <div className="sr-kpi-value">
              {formatMoney(payload.totals.totalRevenue, currency)}
            </div>
          </div>
          <div className="sr-kpi-card">
            <div className="sr-kpi-label">Paid / Shipped Orders</div>
            <div className="sr-kpi-value">
              {payload.totals.orderCount.toLocaleString("en-US")}
            </div>
          </div>
          <div className="sr-kpi-card">
            <div className="sr-kpi-label">Units Sold</div>
            <div className="sr-kpi-value">
              {payload.totals.unitsSold.toLocaleString("en-US")}
            </div>
          </div>
        </section>
      )}

      <div className="sr-toolbar" role="toolbar" aria-label="Chart controls">
        {DIMENSIONS.map((dim) => {
          const active = currentGroupBy === dim.value;
          return (
            <button
              key={dim.value}
              type="button"
              className={`sr-btn${active ? " sr-btn-active" : ""}`}
              disabled={isFetching || superseded || !payload}
              onClick={() => void switchDimension(dim.value)}
            >
              {dim.label}
            </button>
          );
        })}

        <div style={{ display: "flex", gap: "6px", marginLeft: "auto" }}>
          <button
            type="button"
            className={`sr-btn${metric === "revenue" ? " sr-btn-active" : ""}`}
            disabled={!payload}
            onClick={() => setMetric("revenue")}
          >
            Revenue
          </button>
          <button
            type="button"
            className={`sr-btn${metric === "units" ? " sr-btn-active" : ""}`}
            disabled={!payload}
            onClick={() => setMetric("units")}
          >
            {currentGroupBy === "customer" ? "Orders" : "Units"}
          </button>
        </div>
      </div>

      {errorMessage && (
        <div className="sr-alert sr-alert-error" role="alert">
          {errorMessage}
        </div>
      )}

      {!payload && !errorMessage ? (
        <div className="sr-empty">Waiting for sales summary data…</div>
      ) : payload && chartPoints.length === 0 ? (
        <div className="sr-empty">
          No paid or shipped sales found for the selected period in your company.
        </div>
      ) : payload ? (
        <div role="img" aria-label={`Bar chart of sales grouped by ${payload.groupBy}`}>
          <div style={{ display: "flex", flexDirection: "column", gap: "9px" }}>
            {chartPoints.map((pt) => (
              <div key={pt.label}>
                <div
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    gap: "8px",
                    fontSize: "12px",
                    marginBottom: "3px",
                  }}
                >
                  <span style={{ fontWeight: 600 }}>{pt.label}</span>
                  <span style={{ whiteSpace: "nowrap", fontWeight: 600 }}>
                    {metric === "revenue"
                      ? formatMoney(pt.revenue, currency)
                      : currentGroupBy === "customer"
                        ? `${pt.orderCount} orders`
                        : `${pt.units.toLocaleString("en-US")} units`}
                  </span>
                </div>
                <div
                  style={{
                    height: "14px",
                    width: "100%",
                    background: "var(--sr-bg-muted)",
                    borderRadius: "999px",
                    overflow: "hidden",
                  }}
                >
                  <div
                    style={{
                      width: `${pt.pct}%`,
                      height: "100%",
                      background: "var(--sr-accent)",
                      borderRadius: "999px",
                      transition: "width 220ms ease",
                    }}
                  />
                </div>
              </div>
            ))}
          </div>

          <table className="sr-sr-only">
            <caption>Sales summary by {payload.groupBy}</caption>
            <thead>
              <tr>
                <th>Group</th>
                <th>Revenue</th>
                <th>Orders</th>
                <th>Units</th>
              </tr>
            </thead>
            <tbody>
              {chartPoints.map((pt) => (
                <tr key={`sr-${pt.label}`}>
                  <td>{pt.label}</td>
                  <td>{formatMoney(pt.revenue, currency)}</td>
                  <td>{pt.orderCount}</td>
                  <td>{pt.units}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}

      {payload && (
        <footer className="sr-footer">
          <span>
            {isFetching
              ? "Updating chart…"
              : `Excludes cancelled & pending orders`}
          </span>
          {topItem && (
            <button
              type="button"
              className="sr-btn"
              disabled={superseded || isFetching}
              onClick={() =>
                void sendChatMessage(
                  `Show me the recent orders behind "${topItem.label}" from the ${payload.groupBy} sales chart.`,
                )
              }
            >
              Drill Into Top {payload.groupBy === "month" ? "Month" : "Leader"} →
            </button>
          )}
        </footer>
      )}
    </div>
  );
}

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(<SalesChartApp />);
}
