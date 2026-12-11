import React from "react";
import { createRoot } from "react-dom/client";
import "../shared/theme.css";
import { useMcpWidget } from "../shared/useMcpWidget.ts";

type PlanPayload = {
  organizationName?: string;
  displayName?: string;
  used?: number;
  monthlyToolLimit?: number;
  remaining?: number;
  period?: string;
  upgradeUrl?: string | null;
  note?: string;
};

function App(): React.ReactElement {
  const { payload, errorMessage, safeAreaStyle, app } = useMcpWidget<PlanPayload>({ name: "StockroomBillingPlan", channelName: "stockroom-billing-plan" });
  const data = payload ?? {};
  const used = data.used ?? 0;
  const limit = data.monthlyToolLimit ?? 1;
  const percentage = Math.min(100, Math.round((used / limit) * 100));
  return <main className="sr-widget" style={safeAreaStyle} aria-live="polite">
    <header className="sr-header"><div className="sr-title-group"><h1 className="sr-title">{data.displayName ?? "Stockroom plan"}</h1><p className="sr-subtitle">{data.period ?? "Current month"}</p></div>{data.organizationName ? <span className="sr-tenant-pill">{data.organizationName}</span> : null}</header>
    <div className="sr-toolbar"><strong>{used.toLocaleString()} / {limit.toLocaleString()} calls</strong><span className="sr-subtitle">{data.remaining?.toLocaleString() ?? 0} remaining</span></div>
    <div style={{ height: 10, background: "var(--sr-bg-muted)", borderRadius: 999 }}><div style={{ width: `${percentage}%`, height: "100%", background: percentage >= 90 ? "var(--sr-danger-text)" : "var(--sr-accent)", borderRadius: 999 }} /></div>
    {data.upgradeUrl ? <button className="sr-btn sr-btn-primary" style={{ marginTop: 14 }} onClick={() => app?.openLink({ url: data.upgradeUrl! })}>Upgrade outside chat</button> : null}
    <p className="sr-subtitle" style={{ marginTop: 10 }}>{errorMessage ?? data.note ?? "Usage is enforced by the server for this company."}</p>
  </main>;
}

createRoot(document.getElementById("root")!).render(<App />);
