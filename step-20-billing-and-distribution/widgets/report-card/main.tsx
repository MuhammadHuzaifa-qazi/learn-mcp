import React from "react";
import { createRoot } from "react-dom/client";
import "../shared/theme.css";
import { useMcpWidget } from "../shared/useMcpWidget.ts";

type ReportPayload = {
  organizationName?: string;
  reportId?: string;
  status?: string;
  summaryText?: string;
  currentStep?: string;
};

function App(): React.ReactElement {
  const { payload, errorMessage, safeAreaStyle } = useMcpWidget<ReportPayload>({
    name: "StockroomReportCard",
    channelName: "stockroom-report-card",
  });
  const data = payload ?? {};
  return (
    <main className="sr-widget" style={safeAreaStyle} aria-live="polite">
      <header className="sr-header"><div className="sr-title-group"><h1 className="sr-title">Sales insight report</h1><p className="sr-subtitle">{data.currentStep ?? "Tenant-scoped report status"}</p></div>{data.organizationName ? <span className="sr-tenant-pill">{data.organizationName}</span> : null}</header>
      <div className="sr-alert sr-alert-info">Status: {data.status ?? "unknown"}</div>
      <p>{errorMessage ?? data.summaryText ?? "The report has not returned a summary yet."}</p>
      {data.reportId ? <p className="sr-subtitle">Report ID: <span className="sr-mono">{data.reportId}</span></p> : null}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
