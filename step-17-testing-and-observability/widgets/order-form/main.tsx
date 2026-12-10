import React, { useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import "../shared/theme.css";
import {
  formatMoney,
  type CreatableOrderStatus,
  type CreatedOrderPayload,
  type OrderFormPayload,
} from "../shared/types.ts";
import {
  parseToolResultPayload,
  useMcpWidget,
  type ToolResultShape,
} from "../shared/useMcpWidget.ts";

interface DraftLine {
  id: string;
  productId: string;
  quantity: number;
}

function makeLineId(): string {
  return `line-${Math.random().toString(36).slice(2, 9)}`;
}

function OrderFormApp() {
  const fallbackTool = useMemo(
    () => ({
      name: "open_order_form",
      buildArguments: (input: Record<string, unknown> | null) => input ?? {},
    }),
    [],
  );

  const {
    app,
    isConnected,
    payload,
    isStreamingInput,
    errorMessage,
    setErrorMessage,
    superseded,
    safeAreaStyle,
    sendChatMessage,
    syncModelContext,
  } = useMcpWidget<OrderFormPayload>({
    name: "StockroomOrderForm",
    channelName: "stockroom-order-form",
    fallbackTool,
  });

  const [customerId, setCustomerId] = useState("");
  const [status, setStatus] = useState<CreatableOrderStatus>("pending");
  const [orderDate, setOrderDate] = useState("");
  const [lines, setLines] = useState<DraftLine[]>([]);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [createdOrder, setCreatedOrder] = useState<CreatedOrderPayload | null>(
    null,
  );

  // Initialize form defaults once company catalog + customer list arrive.
  useEffect(() => {
    if (!payload) return;
    setCustomerId((prev) => {
      if (prev && payload.customers.some((c) => c.customerId === prev)) {
        return prev;
      }
      return payload.defaultCustomerId ?? payload.customers[0]?.customerId ?? "";
    });
    setStatus(payload.defaultStatus ?? "pending");
    setOrderDate(payload.defaultOrderDate);
    setLines((prev) => {
      if (prev.length > 0) return prev;
      const firstProduct = payload.products[0];
      return firstProduct
        ? [{ id: makeLineId(), productId: firstProduct.productId, quantity: 1 }]
        : [];
    });
  }, [payload]);

  const currency = payload?.currency ?? "PKR";

  const productById = useMemo(() => {
    const map = new Map<
      string,
      OrderFormPayload["products"][number]
    >();
    for (const p of payload?.products ?? []) {
      map.set(p.productId, p);
    }
    return map;
  }, [payload]);

  const draftTotal = useMemo(() => {
    let total = 0;
    for (const line of lines) {
      const product = productById.get(line.productId);
      if (product && line.quantity > 0) {
        total += product.catalogPrice * line.quantity;
      }
    }
    return Math.round(total * 100) / 100;
  }, [lines, productById]);

  function addLineItem() {
    if (!payload) return;
    const usedIds = new Set(lines.map((l) => l.productId));
    const nextProduct =
      payload.products.find((p) => !usedIds.has(p.productId)) ??
      payload.products[0];
    if (!nextProduct) return;
    setLines((prev) => [
      ...prev,
      { id: makeLineId(), productId: nextProduct.productId, quantity: 1 },
    ]);
  }

  function updateLine(lineId: string, patch: Partial<DraftLine>) {
    setLines((prev) =>
      prev.map((l) => (l.id === lineId ? { ...l, ...patch } : l)),
    );
  }

  function removeLine(lineId: string) {
    setLines((prev) => (prev.length > 1 ? prev.filter((l) => l.id !== lineId) : prev));
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!app || !isConnected || superseded || !payload) return;
    setErrorMessage(null);

    if (!customerId) {
      setErrorMessage("Select a customer before submitting the order.");
      return;
    }
    if (lines.length === 0) {
      setErrorMessage("Add at least one product line item.");
      return;
    }

    const seenProducts = new Set<string>();
    for (const line of lines) {
      if (!line.productId) {
        setErrorMessage("Choose a product for every order line.");
        return;
      }
      if (!Number.isInteger(line.quantity) || line.quantity < 1 || line.quantity > 10_000) {
        setErrorMessage("Each line item quantity must be a whole number between 1 and 10,000.");
        return;
      }
      if (seenProducts.has(line.productId)) {
        setErrorMessage(
          "Each product may appear once on an order. Combine duplicate lines into one quantity.",
        );
        return;
      }
      seenProducts.add(line.productId);
    }

    setIsSubmitting(true);
    try {
      // Calls `create_order` on the MCP server through the host — the server re-verifies
      // the caller's OAuth token, live D1 membership, and Postgres RLS before inserting.
      const result = await app.callServerTool({
        name: "create_order",
        arguments: {
          customerId,
          status,
          ...(orderDate ? { orderDate } : {}),
          items: lines.map((l) => ({
            productId: l.productId,
            quantity: l.quantity,
          })),
        },
      });

      const parsed = parseToolResultPayload<CreatedOrderPayload>(
        result as ToolResultShape,
      );
      if (parsed.errorMessage) {
        setErrorMessage(parsed.errorMessage);
        return;
      }
      if (parsed.data) {
        setCreatedOrder(parsed.data);
        await syncModelContext(
          `Created order ${parsed.data.orderId} for ${parsed.data.customerName} (${formatMoney(parsed.data.orderTotal, currency)}) via OrderForm widget.`,
        );
      }
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : "Failed to submit order.",
      );
    } finally {
      setIsSubmitting(false);
    }
  }

  function resetForAnotherOrder() {
    setCreatedOrder(null);
    setErrorMessage(null);
    if (payload?.products[0]) {
      setLines([
        { id: makeLineId(), productId: payload.products[0].productId, quantity: 1 },
      ]);
    }
  }

  return (
    <div
      className={`sr-widget${superseded ? " sr-superseded" : ""}`}
      style={safeAreaStyle}
    >
      <header className="sr-header">
        <div className="sr-title-group">
          <h2 className="sr-title">New Sales Order</h2>
          <p className="sr-subtitle">
            {payload
              ? `Create a transactional order using live catalog prices (${currency})`
              : isStreamingInput
                ? "Loading company catalog…"
                : "Preparing order form…"}
          </p>
        </div>
        {payload && (
          <span className="sr-tenant-pill" title={`Tenant ID: ${payload.organizationId}`}>
            {payload.organizationName}
          </span>
        )}
      </header>

      {errorMessage && (
        <div className="sr-alert sr-alert-error" role="alert">
          {errorMessage}
        </div>
      )}

      {!payload && !errorMessage ? (
        <div className="sr-empty">Loading customers and active catalog products…</div>
      ) : createdOrder ? (
        <div>
          <div className="sr-alert sr-alert-success" role="status">
            <strong>Order {createdOrder.orderId} created!</strong> Saved for{" "}
            {createdOrder.customerName} ({createdOrder.city}) on{" "}
            {createdOrder.orderDate} with status{" "}
            <strong>{createdOrder.status}</strong>.
          </div>

          <div
            style={{
              background: "var(--sr-bg-subtle)",
              border: "1px solid var(--sr-border)",
              borderRadius: "var(--sr-radius-md)",
              padding: "10px 12px",
              marginBottom: "12px",
              fontSize: "13px",
            }}
          >
            <div style={{ fontWeight: 600, marginBottom: "6px" }}>
              Order Summary · {formatMoney(createdOrder.orderTotal, currency)} (
              {createdOrder.totalUnits} units)
            </div>
            <ul style={{ margin: 0, paddingLeft: "18px" }}>
              {createdOrder.items.map((item) => (
                <li key={item.productId}>
                  {item.productName} (<span className="sr-mono">{item.sku}</span>
                  ): {item.quantity} × {formatMoney(item.unitPrice, currency)} ={" "}
                  <strong>{formatMoney(item.lineTotal, currency)}</strong>
                </li>
              ))}
            </ul>
          </div>

          <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
            <button
              type="button"
              className="sr-btn sr-btn-primary"
              disabled={superseded}
              onClick={resetForAnotherOrder}
            >
              Create Another Order
            </button>
            <button
              type="button"
              className="sr-btn"
              disabled={superseded}
              onClick={() =>
                void sendChatMessage(
                  `I just created order ${createdOrder.orderId} for ${createdOrder.customerName} (${formatMoney(createdOrder.orderTotal, currency)}). Show me the updated orders table.`,
                )
              }
            >
              Confirm &amp; View Orders Table
            </button>
          </div>
        </div>
      ) : payload && (payload.customers.length === 0 || payload.products.length === 0) ? (
        <div className="sr-empty">
          Your company needs at least one customer and one active catalog product before placing an order.
        </div>
      ) : payload ? (
        <form onSubmit={(e) => void handleSubmit(e)}>
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))",
              gap: "10px",
              marginBottom: "12px",
            }}
          >
            <div>
              <label
                htmlFor="sr-order-customer"
                style={{
                  display: "block",
                  fontSize: "12px",
                  fontWeight: 600,
                  marginBottom: "4px",
                }}
              >
                Customer
              </label>
              <select
                id="sr-order-customer"
                className="sr-select"
                style={{ width: "100%" }}
                value={customerId}
                disabled={isSubmitting || superseded}
                onChange={(e) => setCustomerId(e.target.value)}
              >
                {payload.customers.map((c) => (
                  <option key={c.customerId} value={c.customerId}>
                    {c.name} ({c.customerId} · {c.city})
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label
                htmlFor="sr-order-status"
                style={{
                  display: "block",
                  fontSize: "12px",
                  fontWeight: 600,
                  marginBottom: "4px",
                }}
              >
                Initial Status
              </label>
              <select
                id="sr-order-status"
                className="sr-select"
                style={{ width: "100%" }}
                value={status}
                disabled={isSubmitting || superseded}
                onChange={(e) =>
                  setStatus(e.target.value as CreatableOrderStatus)
                }
              >
                <option value="pending">Pending</option>
                <option value="paid">Paid</option>
                <option value="shipped">Shipped</option>
              </select>
            </div>

            <div>
              <label
                htmlFor="sr-order-date"
                style={{
                  display: "block",
                  fontSize: "12px",
                  fontWeight: 600,
                  marginBottom: "4px",
                }}
              >
                Order Date
              </label>
              <input
                id="sr-order-date"
                type="date"
                className="sr-input"
                style={{ width: "100%" }}
                value={orderDate}
                disabled={isSubmitting || superseded}
                onChange={(e) => setOrderDate(e.target.value)}
              />
            </div>
          </div>

          <div style={{ marginBottom: "10px" }}>
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                marginBottom: "6px",
              }}
            >
              <span style={{ fontSize: "12px", fontWeight: 600 }}>
                Line Items ({lines.length})
              </span>
              <button
                type="button"
                className="sr-btn"
                style={{ minHeight: "30px", padding: "4px 10px", fontSize: "12px" }}
                disabled={
                  isSubmitting ||
                  superseded ||
                  lines.length >= payload.products.length
                }
                onClick={addLineItem}
              >
                + Add Product
              </button>
            </div>

            <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
              {lines.map((line, index) => {
                const selectedProduct = productById.get(line.productId);
                const lineSubtotal = selectedProduct
                  ? selectedProduct.catalogPrice * Math.max(0, line.quantity)
                  : 0;
                return (
                  <div
                    key={line.id}
                    style={{
                      display: "grid",
                      gridTemplateColumns: "1fr 90px auto",
                      gap: "8px",
                      alignItems: "center",
                      background: "var(--sr-bg-subtle)",
                      padding: "8px",
                      borderRadius: "var(--sr-radius-sm)",
                      border: "1px solid var(--sr-border)",
                    }}
                  >
                    <div>
                      <label htmlFor={`sr-prod-${line.id}`} className="sr-sr-only">
                        Product for line {index + 1}
                      </label>
                      <select
                        id={`sr-prod-${line.id}`}
                        className="sr-select"
                        style={{ width: "100%" }}
                        value={line.productId}
                        disabled={isSubmitting || superseded}
                        onChange={(e) =>
                          updateLine(line.id, { productId: e.target.value })
                        }
                      >
                        {payload.products.map((p) => (
                          <option key={p.productId} value={p.productId}>
                            {p.name} [{p.sku}] — {formatMoney(p.catalogPrice, currency)}
                          </option>
                        ))}
                      </select>
                      <div
                        style={{
                          fontSize: "11px",
                          color: "var(--sr-text-secondary)",
                          marginTop: "3px",
                        }}
                      >
                        Line subtotal: {formatMoney(lineSubtotal, currency)}
                      </div>
                    </div>

                    <div>
                      <label htmlFor={`sr-qty-${line.id}`} className="sr-sr-only">
                        Quantity for line {index + 1}
                      </label>
                      <input
                        id={`sr-qty-${line.id}`}
                        type="number"
                        min={1}
                        max={10000}
                        step={1}
                        className="sr-input"
                        style={{ width: "100%" }}
                        value={line.quantity}
                        disabled={isSubmitting || superseded}
                        onChange={(e) =>
                          updateLine(line.id, {
                            quantity: Math.max(1, Number.parseInt(e.target.value || "1", 10) || 1),
                          })
                        }
                      />
                    </div>

                    <button
                      type="button"
                      className="sr-btn"
                      aria-label={`Remove line ${index + 1}`}
                      disabled={lines.length <= 1 || isSubmitting || superseded}
                      onClick={() => removeLine(line.id)}
                    >
                      ✕
                    </button>
                  </div>
                );
              })}
            </div>
          </div>

          <footer className="sr-footer">
            <div>
              <span style={{ color: "var(--sr-text-secondary)" }}>
                Estimated Total:{" "}
              </span>
              <strong style={{ fontSize: "15px", color: "var(--sr-text-primary)" }}>
                {formatMoney(draftTotal, currency)}
              </strong>
            </div>
            <button
              type="submit"
              className="sr-btn sr-btn-primary"
              disabled={isSubmitting || superseded}
            >
              {isSubmitting ? "Creating Order…" : "Submit Order"}
            </button>
          </footer>
        </form>
      ) : null}
    </div>
  );
}

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(<OrderFormApp />);
}
