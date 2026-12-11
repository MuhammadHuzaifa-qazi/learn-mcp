import React from "react";
import { createRoot } from "react-dom/client";
import "../shared/theme.css";
import { useMcpWidget } from "../shared/useMcpWidget.ts";

type KpiPayload = {
  organizationName?: string;
  label?: string;
  value?: string | number;
  period?: string;
  note?: string;
};

function App(): React.ReactElement {
  const { payload, errorMessage, safeAreaStyle } = useMcpWidget<KpiPayload>({
    name: "StockroomKpiCard",
    channelName: "stockroom-kpi-card",
  });
  const data = payload ?? {};
  return (
    <main className="sr-widget" style={safeAreaStyle} aria-live="polite">
      <header className="sr-header">
        <div className="sr-title-group"><h1 className="sr-title">{data.label ?? "Sales KPI"}</h1><p className="sr-subtitle">{data.period ?? "Selected period"}</p></div>
        {data.organizationName ? <span className="sr-tenant-pill">{data.organizationName}</span> : null}
      </header>
      <div className="sr-kpi-card"><div className="sr-kpi-label">{data.label ?? "Metric"}</div><div className="sr-kpi-value">{data.value ?? "—"}</div></div>
      <p className="sr-subtitle">{errorMessage ?? data.note ?? "Calculated from tenant-scoped server data."}</p>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
