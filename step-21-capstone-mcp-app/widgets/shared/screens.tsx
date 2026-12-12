import { useState, type ReactNode } from "react";
import type { z } from "zod";
import type { stockResult, reorderResult, reorder, orderResult, kpiResult } from "../../src/schemas";
import { parseToolResultPayload, useMcpWidget } from "./useMcpWidget";

const money = (cents: number) => new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(cents / 100);

type Insets = { top: number; right: number; bottom: number; left: number };

function Panel({ title, status, children, safeArea }: {
  title: string; status?: string | null; children: ReactNode; safeArea?: Insets;
}) {
  return <main className="panel" style={safeArea ? {
    paddingTop: 18 + safeArea.top, paddingRight: 18 + safeArea.right,
    paddingBottom: 18 + safeArea.bottom, paddingLeft: 18 + safeArea.left,
  } : undefined}>
    <h1>{title}</h1>
    {status && <p role="status">{status}</p>}
    {children}
  </main>;
}

export function StockTable() {
  type Data = z.infer<typeof stockResult>;
  const view = useMcpWidget<Data>("Stock levels");
  const [busy, setBusy] = useState(false);
  const [filters, setFilters] = useState<Record<string, unknown> | null>(null);
  const nextOffset = view.payload?.nextOffset;
  async function nextPage() {
    if (!view.app || nextOffset == null || busy) return;
    const args = filters ?? view.toolInput ?? {};
    setFilters(args);
    setBusy(true);
    view.setErrorMessage(null);
    try {
      const raw = await view.app.callServerTool({ name: "get_stock", arguments: { ...args, offset: nextOffset } });
      const parsed = parseToolResultPayload<Data>(raw);
      if (parsed.data) view.setPayload(parsed.data);
      else view.setErrorMessage(parsed.errorMessage ?? "The next page could not be read.");
    } catch {
      view.setErrorMessage("The next page could not be loaded. Try again.");
    } finally {
      setBusy(false);
    }
  }
  return <Panel safeArea={view.safeArea} title="Stock levels" status={view.errorMessage ?? (!view.payload ? "Loading stock…" : null)}>
    {view.payload && (view.payload.rows.length > 0 ? <>
      <div className="table-frame"><table>
        <thead><tr><th scope="col">Product</th><th scope="col">Warehouse</th><th scope="col">On hand</th><th scope="col">Reorder point</th></tr></thead>
        <tbody>{view.payload.rows.map((row) => <tr key={row.sku + ":" + row.warehouse}>
          <td><strong>{row.product}</strong><small>{row.sku}</small></td>
          <td>{row.warehouse}</td>
          <td className={row.onHand <= row.reorderPoint ? "low" : undefined}>{row.onHand}{row.onHand <= row.reorderPoint && <small>Low stock</small>}</td>
          <td>{row.reorderPoint}</td>
        </tr>)}</tbody>
      </table></div>
      {nextOffset != null && <button type="button" disabled={busy || !view.isConnected} onClick={() => void nextPage()}>{busy ? "Loading…" : "Next page"}</button>}
    </> : <p>No stock records match these filters.</p>)}
  </Panel>;
}

type Draft = z.infer<typeof reorder>;
type FormData = z.infer<typeof reorderResult> & { submissionId: string };
type OrderData = z.infer<typeof orderResult>;

export function ReorderForm() {
  const view = useMcpWidget<FormData>("Reorder form");
  return <Panel safeArea={view.safeArea} title="Reorder form" status={view.errorMessage ?? (!view.payload ? "Loading supplier options…" : null)}>
    {view.payload && <OrderEditor key={view.payload.submissionId} data={view.payload} app={view.app} />}
  </Panel>;
}

function OrderEditor({ data, app }: { data: FormData; app: ReturnType<typeof useMcpWidget<FormData>>["app"] }) {
  const [warehouse, setWarehouse] = useState(data.draft?.warehouse ?? "");
  const [supplier, setSupplier] = useState(data.draft?.supplier ?? "");
  const [lines, setLines] = useState(data.draft?.lines ?? [{ sku: "", quantity: 1 }]);
  const [notes, setNotes] = useState(data.draft?.notes ?? "");
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [submitted, setSubmitted] = useState<OrderData | null>(null);

  const available = data.catalog.filter((item) => item.supplier === supplier);
  const quoted = lines.map((line) => available.find((item) => item.sku === line.sku)?.unitCents);
  const valid = Boolean(
    warehouse && supplier && quoted.every((amount) => amount !== undefined) &&
    new Set(lines.map((line) => line.sku)).size === lines.length &&
    lines.every((line) => Number.isInteger(line.quantity) && line.quantity >= 1 && line.quantity <= 100000),
  );
  const total = lines.reduce((sum, line, index) => sum + line.quantity * (quoted[index] ?? 0), 0);

  async function save(place: boolean) {
    if (!app || !valid || busy || submitted) return;
    const draft: Draft = { warehouse, supplier, lines, notes };
    setBusy(true);
    setFeedback("");
    try {
      const response = await app.callServerTool({
        name: place ? "submit_purchase_order" : "save_reorder_draft",
        arguments: place ? { id: data.submissionId, draft } : draft,
      });
      const parsed = parseToolResultPayload<OrderData>(response);
      if (parsed.errorMessage) setFeedback(parsed.errorMessage);
      else if (place && parsed.data?.order) setSubmitted(parsed.data);
      else if (place) setFeedback("Check recent orders before retrying with the same submission ID.");
      else setFeedback("Draft saved. Reopen the reorder form to resume.");
    } catch {
      setFeedback("The app could not confirm the request. Retry from this form.");
    } finally {
      setBusy(false);
    }
  }

  if (submitted) return <OrderDetails data={submitted} />;

  return <form onSubmit={(event) => { event.preventDefault(); void save(true); }}>
    <p>Choose a warehouse, supplier, and quantities. Submit records the purchase order inside Stockroom.</p>
    <div className="fields">
      <label>Warehouse<select value={warehouse} onChange={(event) => setWarehouse(event.target.value)} required>
        <option value="">Choose warehouse</option>
        {data.warehouses.map((entry) => <option key={entry.code} value={entry.code}>{entry.name}</option>)}
      </select></label>
      <label>Supplier<select value={supplier} onChange={(event) => {
        setSupplier(event.target.value);
        setLines([{ sku: "", quantity: 1 }]);
      }} required>
        <option value="">Choose supplier</option>
        {data.suppliers.map((entry) => <option key={entry.code} value={entry.code}>{entry.name}</option>)}
      </select></label>
    </div>
    <fieldset>
      <legend>Items</legend>
      {lines.map((line, index) => <div className="fields" key={index}>
        <label>Product<select disabled={!supplier} value={line.sku} onChange={(event) => {
          const sku = event.target.value;
          setLines((current) => current.map((item, i) => i === index ? { ...item, sku } : item));
        }} required>
          <option value="">Choose product</option>
          {available.map((item) => <option key={item.sku} value={item.sku}>{item.product} · {item.sku} · {money(item.unitCents)}</option>)}
        </select></label>
        <label>Quantity<input type="number" min={1} max={100000} value={line.quantity || ""} required onChange={(event) => {
          const quantity = Number(event.target.value);
          setLines((current) => current.map((item, i) => i === index ? { ...item, quantity } : item));
        }} /></label>
        {lines.length > 1 && <button type="button" aria-label={`Remove item ${index + 1}`} onClick={() => {
          setLines((current) => current.filter((_, i) => i !== index));
        }}>Remove</button>}
      </div>)}
      {lines.length < 20 && <button type="button" disabled={!supplier} onClick={() => setLines((current) => [...current, { sku: "", quantity: 1 }])}>Add item</button>}
    </fieldset>
    <label>Notes <textarea rows={2} maxLength={500} value={notes} onChange={(event) => setNotes(event.target.value)} /></label>
    {valid && <p>Estimated total <strong>{money(total)}</strong></p>}
    {feedback && <p role="status">{feedback}</p>}
    <div className="actions">
      <button type="button" disabled={!valid || busy || !app} onClick={() => void save(false)}>Save draft</button>
      <button className="primary" type="submit" disabled={!valid || busy || !app}>Submit purchase order</button>
    </div>
  </form>;
}

function OrderDetails({ data }: { data: OrderData }) {
  const { order } = data;
  return <>
    <dl className="metrics">
      <div><dt>Status</dt><dd>{order.status}</dd></div>
      <div><dt>Supplier</dt><dd>{order.supplier}</dd></div>
      <div><dt>Warehouse</dt><dd>{order.warehouse}</dd></div>
      <div><dt>Total</dt><dd>{money(order.lines.reduce((sum, row) => sum + row.quantity * row.unitCents, 0))}</dd></div>
    </dl>
    <p><small>Order ID <span className="identifier">{order.id}</span></small></p>
    <div className="table-frame"><table>
      <thead><tr><th scope="col">SKU</th><th scope="col">Quantity</th><th scope="col">Unit price</th></tr></thead>
      <tbody>{order.lines.map((line) => <tr key={line.sku}><td>{line.sku}</td><td>{line.quantity}</td><td>{money(line.unitCents)}</td></tr>)}</tbody>
    </table></div>
    {order.notes && <p className="notes">{order.notes}</p>}
  </>;
}

export function PurchaseOrder() {
  const view = useMcpWidget<OrderData>("Purchase order");
  return <Panel safeArea={view.safeArea} title="Purchase order" status={view.errorMessage ?? (!view.payload ? "Loading order…" : null)}>
    {view.payload && <OrderDetails data={view.payload} />}
  </Panel>;
}

export function InventoryDashboard() {
  const view = useMcpWidget<z.infer<typeof kpiResult>>("Inventory dashboard");
  const data = view.payload;
  return <Panel safeArea={view.safeArea} title="Inventory dashboard" status={view.errorMessage ?? (!data ? "Loading inventory totals…" : null)}>
    {data && <dl className="metrics">
      <div><dt>Low-stock locations</dt><dd className={data.lowStockItems ? "low" : undefined}>{data.lowStockItems}</dd></div>
      <div><dt>Stocked locations</dt><dd>{data.stockedItems}</dd></div>
      <div><dt>Units on hand</dt><dd>{data.unitsOnHand.toLocaleString("en-US")}</dd></div>
      <div><dt>Open purchase orders</dt><dd>{data.openOrders}</dd></div>
      <div><dt>Open order value</dt><dd>{money(data.openOrderCents)}</dd></div>
    </dl>}
  </Panel>;
}
