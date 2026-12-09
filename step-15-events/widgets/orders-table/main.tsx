import React, { useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import "../shared/theme.css";
import {
  formatMoney,
  type OrderItem,
  type OrdersTablePayload,
  type OrderStatus,
} from "../shared/types.ts";
import {
  parseToolResultPayload,
  useMcpWidget,
  type ToolResultShape,
} from "../shared/useMcpWidget.ts";

const STATUS_OPTIONS: Array<{ label: string; value: OrderStatus | "all" }> = [
  { label: "All", value: "all" },
  { label: "Pending", value: "pending" },
  { label: "Paid", value: "paid" },
  { label: "Shipped", value: "shipped" },
  { label: "Cancelled", value: "cancelled" },
];

function OrdersTableApp() {
  const fallbackTool = useMemo(
    () => ({
      name: "list_orders",
      buildArguments: (input: Record<string, unknown> | null) => input ?? {},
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
  } = useMcpWidget<OrdersTablePayload>({
    name: "StockroomOrdersTable",
    channelName: "stockroom-orders-table",
    fallbackTool,
  });

  const [expandedOrderId, setExpandedOrderId] = useState<string | null>(null);
  const [customerSearch, setCustomerSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<OrderStatus | "all">("all");
  const [isFetching, setIsFetching] = useState(false);
  const [cursorHistory, setCursorHistory] = useState<string[]>([]);

  const currency = payload?.currency ?? "PKR";

  async function fetchOrders(options: {
    status?: OrderStatus | "all";
    customer?: string;
    cursor?: string | null;
    resetHistory?: boolean;
  }) {
    if (!app || !isConnected || superseded) return;
    setIsFetching(true);
    setErrorMessage(null);

    const nextStatus = options.status ?? statusFilter;
    const nextCustomer = (options.customer ?? customerSearch).trim();
    const limit = payload?.appliedFilters.limit ?? 8;

    const args: Record<string, unknown> = { limit };
    if (nextStatus !== "all") {
      args.status = nextStatus;
    }
    if (nextCustomer) {
      args.customer = nextCustomer;
    }
    if (payload?.appliedFilters.dateFrom) {
      args.dateFrom = payload.appliedFilters.dateFrom;
    }
    if (payload?.appliedFilters.dateTo) {
      args.dateTo = payload.appliedFilters.dateTo;
    }
    if (payload?.appliedFilters.product) {
      args.product = payload.appliedFilters.product;
    }
    if (options.cursor) {
      args.cursor = options.cursor;
    }

    try {
      const result = await app.callServerTool({
        name: "list_orders",
        arguments: args,
      });
      const parsed = parseToolResultPayload<OrdersTablePayload>(
        result as ToolResultShape,
      );
      if (parsed.errorMessage) {
        setErrorMessage(parsed.errorMessage);
        return;
      }
      if (parsed.data) {
        setPayload(parsed.data);
        setExpandedOrderId(null);
        if (options.resetHistory) {
          setCursorHistory([]);
        }
        await syncModelContext(
          `OrdersTable viewing ${parsed.data.returnedCount} orders` +
            (nextStatus !== "all" ? ` (status=${nextStatus})` : "") +
            (nextCustomer ? ` (customer="${nextCustomer}")` : ""),
        );
      }
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : "Could not refresh orders.",
      );
    } finally {
      setIsFetching(false);
    }
  }

  function handleStatusSelect(next: OrderStatus | "all") {
    setStatusFilter(next);
    void fetchOrders({ status: next, cursor: null, resetHistory: true });
  }

  function handleSearchSubmit(e: React.FormEvent) {
    e.preventDefault();
    void fetchOrders({ customer: customerSearch, cursor: null, resetHistory: true });
  }

  function handleNextPage() {
    if (!payload?.nextCursor) return;
    setCursorHistory((prev) => [...prev, payload.nextCursor!]);
    void fetchOrders({ cursor: payload.nextCursor });
  }

  function handleFirstPage() {
    setCursorHistory([]);
    void fetchOrders({ cursor: null, resetHistory: true });
  }

  const pageTotalAmount = useMemo(() => {
    if (!payload) return 0;
    return payload.orders.reduce((sum, order) => sum + order.orderTotal, 0);
  }, [payload]);

  return (
    <div
      className={`sr-widget${superseded ? " sr-superseded" : ""}`}
      style={safeAreaStyle}
    >
      <header className="sr-header">
        <div className="sr-title-group">
          <h2 className="sr-title">Sales Orders</h2>
          <p className="sr-subtitle">
            {payload
              ? `Showing ${payload.returnedCount} order${payload.returnedCount === 1 ? "" : "s"} · Page value ${formatMoney(pageTotalAmount, currency)}`
              : isStreamingInput
                ? "Preparing order filters…"
                : "Loading company orders…"}
          </p>
        </div>
        {payload && (
          <span className="sr-tenant-pill" title={`Tenant ID: ${payload.organizationId}`}>
            {payload.organizationName ?? payload.organizationId}
          </span>
        )}
      </header>

      <div className="sr-toolbar" role="toolbar" aria-label="Order status filters">
        {STATUS_OPTIONS.map((opt) => {
          const active = statusFilter === opt.value;
          return (
            <button
              key={opt.value}
              type="button"
              className={`sr-btn${active ? " sr-btn-active" : ""}`}
              disabled={isFetching || superseded || !payload}
              onClick={() => handleStatusSelect(opt.value)}
            >
              {opt.label}
            </button>
          );
        })}

        <form
          onSubmit={handleSearchSubmit}
          style={{ display: "flex", gap: "6px", marginLeft: "auto", flexWrap: "wrap" }}
        >
          <label htmlFor="sr-customer-filter" className="sr-sr-only">
            Filter by customer name or ID
          </label>
          <input
            id="sr-customer-filter"
            type="search"
            className="sr-input"
            placeholder="Customer name or ID…"
            value={customerSearch}
            disabled={isFetching || superseded || !payload}
            onChange={(e) => setCustomerSearch(e.target.value)}
          />
          <button
            type="submit"
            className="sr-btn"
            disabled={isFetching || superseded || !payload}
          >
            {isFetching ? "Loading…" : "Filter"}
          </button>
        </form>
      </div>

      {errorMessage && (
        <div className="sr-alert sr-alert-error" role="alert">
          {errorMessage}
        </div>
      )}

      {payload?.truncatedCount ? (
        <div className="sr-alert sr-alert-info">
          Showing compact view ({payload.truncatedCount} extra rows omitted to fit chat payload budget). Use filters or pagination to inspect more.
        </div>
      ) : null}

      {!payload && !errorMessage ? (
        <div className="sr-empty">Waiting for order results from Stockroom…</div>
      ) : payload && payload.orders.length === 0 ? (
        <div className="sr-empty">
          No orders matched these filters for your company.
        </div>
      ) : payload ? (
        <div style={{ overflowX: "auto" }}>
          <table
            style={{
              width: "100%",
              borderCollapse: "collapse",
              fontSize: "13px",
            }}
          >
            <thead>
              <tr
                style={{
                  borderBottom: "1px solid var(--sr-border-strong)",
                  textAlign: "left",
                  color: "var(--sr-text-secondary)",
                  fontSize: "11px",
                  textTransform: "uppercase",
                }}
              >
                <th style={{ padding: "8px 6px" }}>Order</th>
                <th style={{ padding: "8px 6px" }}>Date</th>
                <th style={{ padding: "8px 6px" }}>Customer</th>
                <th style={{ padding: "8px 6px" }}>Status</th>
                <th style={{ padding: "8px 6px", textAlign: "right" }}>Units</th>
                <th style={{ padding: "8px 6px", textAlign: "right" }}>Total</th>
                <th style={{ padding: "8px 6px", textAlign: "right" }}>Details</th>
              </tr>
            </thead>
            <tbody>
              {payload.orders.map((order: OrderItem) => {
                const isExpanded = expandedOrderId === order.orderId;
                return (
                  <React.Fragment key={order.orderId}>
                    <tr
                      style={{
                        borderBottom: "1px solid var(--sr-border)",
                        background: isExpanded
                          ? "var(--sr-bg-subtle)"
                          : "transparent",
                      }}
                    >
                      <td style={{ padding: "9px 6px" }} className="sr-mono">
                        {order.orderId}
                      </td>
                      <td style={{ padding: "9px 6px", whiteSpace: "nowrap" }}>
                        {order.orderDate}
                      </td>
                      <td style={{ padding: "9px 6px" }}>
                        <div style={{ fontWeight: 600 }}>{order.customerName}</div>
                        <div
                          style={{
                            fontSize: "11px",
                            color: "var(--sr-text-secondary)",
                          }}
                        >
                          {order.customerId} · {order.city}
                        </div>
                      </td>
                      <td style={{ padding: "9px 6px" }}>
                        <span className={`sr-badge sr-badge-${order.status}`}>
                          {order.status}
                        </span>
                      </td>
                      <td style={{ padding: "9px 6px", textAlign: "right" }}>
                        {order.totalUnits}
                      </td>
                      <td
                        style={{
                          padding: "9px 6px",
                          textAlign: "right",
                          fontWeight: 600,
                          whiteSpace: "nowrap",
                        }}
                      >
                        {formatMoney(order.orderTotal, currency)}
                      </td>
                      <td style={{ padding: "9px 6px", textAlign: "right" }}>
                        <button
                          type="button"
                          className="sr-btn"
                          style={{ minHeight: "30px", padding: "4px 9px", fontSize: "12px" }}
                          aria-expanded={isExpanded}
                          onClick={() =>
                            setExpandedOrderId(isExpanded ? null : order.orderId)
                          }
                        >
                          {isExpanded ? "Hide" : `Items (${order.lineCount})`}
                        </button>
                      </td>
                    </tr>
                    {isExpanded && (
                      <tr style={{ background: "var(--sr-bg-subtle)" }}>
                        <td
                          colSpan={7}
                          style={{
                            padding: "10px 12px",
                            borderBottom: "1px solid var(--sr-border-strong)",
                          }}
                        >
                          <div
                            style={{
                              display: "flex",
                              justifyContent: "space-between",
                              alignItems: "center",
                              gap: "8px",
                              marginBottom: "6px",
                              flexWrap: "wrap",
                            }}
                          >
                            <strong style={{ fontSize: "12px" }}>
                              Line items for {order.orderId}
                            </strong>
                            <button
                              type="button"
                              className="sr-btn"
                              style={{ minHeight: "28px", padding: "3px 9px", fontSize: "12px" }}
                              disabled={superseded}
                              onClick={() =>
                                void sendChatMessage(
                                  `Summarize order ${order.orderId} for ${order.customerName} and check if any return or discount policies apply.`,
                                )
                              }
                            >
                              Ask Assistant About {order.orderId}
                            </button>
                          </div>
                          {order.items.length === 0 ? (
                            <div style={{ fontSize: "12px", color: "var(--sr-text-secondary)" }}>
                              No line items recorded on this order.
                            </div>
                          ) : (
                            <ul
                              style={{
                                margin: 0,
                                paddingLeft: "18px",
                                fontSize: "12px",
                              }}
                            >
                              {order.items.map((line) => (
                                <li key={`${order.orderId}-${line.productId}`}>
                                  <strong>{line.productName}</strong> (
                                  <span className="sr-mono">{line.sku}</span>) —{" "}
                                  {line.quantity} ×{" "}
                                  {formatMoney(line.unitPrice, currency)} ={" "}
                                  <strong>
                                    {formatMoney(line.lineTotal, currency)}
                                  </strong>
                                </li>
                              ))}
                            </ul>
                          )}
                        </td>
                      </tr>
                    )}
                  </React.Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : null}

      {payload && (
        <footer className="sr-footer">
          <span>
            {cursorHistory.length > 0
              ? `Page ${cursorHistory.length + 1}`
              : "First page"}
            {payload.hasMore ? " · More orders available" : " · End of results"}
          </span>
          <div style={{ display: "flex", gap: "6px" }}>
            {cursorHistory.length > 0 && (
              <button
                type="button"
                className="sr-btn"
                disabled={isFetching || superseded}
                onClick={handleFirstPage}
              >
                First Page
              </button>
            )}
            <button
              type="button"
              className="sr-btn"
              disabled={!payload.hasMore || isFetching || superseded}
              onClick={handleNextPage}
            >
              Next Page →
            </button>
          </div>
        </footer>
      )}
    </div>
  );
}

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(<OrdersTableApp />);
}
