import React, { useMemo } from "react";
import { createRoot } from "react-dom/client";
import "../shared/theme.css";
import { useMcpWidget } from "../shared/useMcpWidget.ts";

type TaskPayload = {
  taskId?: string;
  status?: string;
  statusMessage?: string;
  result?: { structuredContent?: { summaryText?: string } };
  error?: { message?: string };
};

function App(): React.ReactElement {
  const { payload, errorMessage, safeAreaStyle } = useMcpWidget<TaskPayload>({
    name: "StockroomTaskStatus",
    channelName: "stockroom-task-status",
  });
  const task = payload ?? {};

  const status = task.status ?? "working";
  const progress = useMemo(() => {
    if (status === "completed") return 100;
    if (status === "input_required") return 75;
    if (status === "failed" || status === "cancelled") return 100;
    return 45;
  }, [status]);

  return (
    <main className="task-card" style={safeAreaStyle} aria-live="polite">
      <div className="task-header">
        <div>
          <p className="eyebrow">Stockroom task</p>
          <h1>Sales report</h1>
        </div>
        <span className={`status status-${status}`}>{status.replace("_", " ")}</span>
      </div>
      <div className="progress-track" aria-label={`${progress}% complete`}>
        <div className="progress-value" style={{ width: `${progress}%` }} />
      </div>
      <p className="message">{task.statusMessage ?? errorMessage ?? "Waiting for the Workflow status…"}</p>
      {status === "completed" && task.result?.structuredContent?.summaryText ? (
        <pre className="result">{task.result.structuredContent.summaryText}</pre>
      ) : null}
      {status === "failed" || status === "cancelled" ? (
        <p className="error">{task.error?.message ?? "The task did not finish successfully."}</p>
      ) : null}
      {task.taskId ? <small>Task: {task.taskId}</small> : null}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
