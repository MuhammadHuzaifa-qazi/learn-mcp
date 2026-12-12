import { useState } from "react";
import { useApp, useDocumentTheme, useHostStyles, type McpUiHostContext } from "@modelcontextprotocol/ext-apps/react";

interface ToolResultShape {
  isError?: boolean;
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: unknown;
}

export function parseToolResultPayload<T>(result: ToolResultShape): { data: T | null; errorMessage: string | null } {
  const text = result.content?.find((item) => item.type === "text")?.text;
  if (result.isError) return { data: null, errorMessage: text ?? "The server could not complete the request." };
  if (result.structuredContent && typeof result.structuredContent === "object") {
    return { data: result.structuredContent as T, errorMessage: null };
  }
  if (text?.trimStart().startsWith("{")) {
    try {
      return { data: JSON.parse(text) as T, errorMessage: null };
    } catch {
      // If the host delivered only a summary, keep the retry message visible.
    }
  }
  return { data: null, errorMessage: "The host did not provide widget data. Ask for the result again." };
}

export function useMcpWidget<T>(name: string) {
  const localPayload = window.parent === window ? new URLSearchParams(window.location.search).get("payload") : null;
  const [payload, setPayload] = useState<T | null>(() => {
    if (!localPayload) return null;
    try {
      return JSON.parse(localPayload) as T;
    } catch {
      return null;
    }
  });
  const [toolInput, setToolInput] = useState<Record<string, unknown> | null>(null);
  const [hostContext, setHostContext] = useState<McpUiHostContext>();
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const { app, isConnected, error } = useApp({
    appInfo: { name, version: "1.0.0" },
    capabilities: {},
    autoResize: true,
    onAppCreated: (instance) => {
      instance.ontoolinput = ({ arguments: args }) => setToolInput(args ?? {});
      instance.ontoolresult = (raw) => {
        const outcome = parseToolResultPayload<T>(raw);
        setPayload(outcome.data);
        setErrorMessage(outcome.errorMessage);
      };
      instance.ontoolcancelled = () => setErrorMessage("The tool call was cancelled.");
      instance.onhostcontextchanged = (context) => setHostContext((previous) => ({ ...previous, ...context }));
    },
  });
  const context = hostContext ?? app?.getHostContext();
  useHostStyles(app, context);
  useDocumentTheme();
  return {
    app, isConnected, payload, setPayload, toolInput, setErrorMessage,
    safeArea: context?.safeAreaInsets,
    errorMessage: errorMessage ?? (!localPayload && error ? "Could not connect to the chat host." : null),
  };
}
