import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  useApp,
  useDocumentTheme,
  useHostStyles,
  type App,
  type McpUiHostContext,
} from "@modelcontextprotocol/ext-apps/react";

export interface ToolResultShape {
  isError?: boolean;
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: unknown;
}

/**
 * Extracts structured JSON data or a clean error string from a standard MCP
 * `CallToolResult`. Uses `structuredContent` first (standard MCP Apps / SEP-1865)
 * and falls back to parsing JSON text blocks if a host or preview passes JSON in `content`.
 */
export function parseToolResultPayload<T>(result: ToolResultShape): {
  data: T | null;
  errorMessage: string | null;
} {
  const firstText =
    result.content?.find((c) => c.type === "text" && typeof c.text === "string")
      ?.text ?? null;

  if (result.isError) {
    return {
      data: null,
      errorMessage: firstText || "The server could not complete this request.",
    };
  }

  if (result.structuredContent && typeof result.structuredContent === "object") {
    return {
      data: result.structuredContent as T,
      errorMessage: null,
    };
  }

  if (result.content) {
    for (const block of result.content) {
      if (block.type !== "text" || typeof block.text !== "string") continue;
      const trimmed = block.text.trim();
      if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
        try {
          return {
            data: JSON.parse(trimmed) as T,
            errorMessage: null,
          };
        } catch {
          // Ignore prose blocks that aren't JSON.
        }
      }
    }
  }

  return { data: null, errorMessage: null };
}

export interface UseMcpWidgetOptions {
  name: string;
  channelName: string;
  fallbackTool?: {
    name: string;
    buildArguments: (toolInput: Record<string, unknown> | null) => Record<string, unknown>;
  };
}

export interface UseMcpWidgetResult<T> {
  app: App | null;
  isConnected: boolean;
  theme: "light" | "dark";
  hostContext: McpUiHostContext | undefined;
  payload: T | null;
  setPayload: React.Dispatch<React.SetStateAction<T | null>>;
  toolInput: Record<string, unknown> | null;
  isStreamingInput: boolean;
  errorMessage: string | null;
  setErrorMessage: React.Dispatch<React.SetStateAction<string | null>>;
  superseded: boolean;
  safeAreaStyle: React.CSSProperties;
  sendChatMessage: (text: string) => Promise<void>;
  syncModelContext: (text: string) => Promise<void>;
}

/**
 * Shared portable MCP Apps widget hook built solely on `@modelcontextprotocol/ext-apps/react`.
 * Works identically in Claude (web & Desktop), ChatGPT, and standalone `?payload=` preview tabs.
 */
export function useMcpWidget<T>(
  options: UseMcpWidgetOptions,
): UseMcpWidgetResult<T> {
  const isStandalonePreview =
    typeof window !== "undefined" &&
    window.parent === window &&
    new URLSearchParams(window.location.search).has("payload");

  const [payload, setPayload] = useState<T | null>(() => {
    if (!isStandalonePreview) return null;
    const raw = new URLSearchParams(window.location.search).get("payload");
    if (!raw) return null;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  });

  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [toolInput, setToolInput] = useState<Record<string, unknown> | null>(null);
  const [isStreamingInput, setIsStreamingInput] = useState(false);
  const [hostContext, setHostContext] = useState<McpUiHostContext | undefined>(
    undefined,
  );
  const [superseded, setSuperseded] = useState(false);

  const latestInputRef = useRef<Record<string, unknown> | null>(null);
  const needsFallbackFetchRef = useRef(false);
  const didFallbackFetchRef = useRef(false);

  // Supersession guard across multiple mounted widget instances in the same transcript.
  useEffect(() => {
    if (typeof BroadcastChannel === "undefined") return;
    const seq = Date.now() + Math.random();
    const bc = new BroadcastChannel(options.channelName);
    bc.onmessage = (event: MessageEvent<{ seq?: number }>) => {
      if (typeof event.data?.seq === "number" && event.data.seq > seq) {
        setSuperseded(true);
      }
    };
    bc.postMessage({ seq });
    return () => bc.close();
  }, [options.channelName]);

  const { app, isConnected, error } = useApp({
    appInfo: { name: options.name, version: "1.0.0" },
    capabilities: {},
    autoResize: true,
    onAppCreated: (createdApp) => {
      // Handlers MUST be registered before `connect()` completes so initial tool events are never missed.
      createdApp.ontoolinputpartial = (params) => {
        setIsStreamingInput(true);
        if (params.arguments) {
          setToolInput(params.arguments);
        }
      };

      createdApp.ontoolinput = (params) => {
        setIsStreamingInput(false);
        const args = params.arguments ?? {};
        latestInputRef.current = args;
        setToolInput(args);
      };

      createdApp.ontoolresult = (result) => {
        setIsStreamingInput(false);
        const parsed = parseToolResultPayload<T>(result as ToolResultShape);
        if (parsed.errorMessage) {
          setErrorMessage(parsed.errorMessage);
          return;
        }
        if (parsed.data) {
          setErrorMessage(null);
          setPayload(parsed.data);
        } else {
          // Host stripped `structuredContent`; trigger one `callServerTool` fallback after connect.
          needsFallbackFetchRef.current = true;
        }
      };

      createdApp.ontoolcancelled = (params) => {
        setIsStreamingInput(false);
        setErrorMessage(
          params.reason
            ? `Request cancelled: ${params.reason}`
            : "The tool call was cancelled.",
        );
      };

      createdApp.onhostcontextchanged = (ctx) => {
        setHostContext((prev) => ({ ...prev, ...ctx }));
      };
    },
  });

  useHostStyles(app, app?.getHostContext());
  const theme = useDocumentTheme();

  useEffect(() => {
    if (app && isConnected) {
      const initialCtx = app.getHostContext();
      if (initialCtx) {
        setHostContext((prev) => ({ ...prev, ...initialCtx }));
      }
    }
  }, [app, isConnected]);

  // Automatic fallback if a host delivered text-only `ontoolresult` without `structuredContent`.
  useEffect(() => {
    if (
      !app ||
      !isConnected ||
      payload !== null ||
      !needsFallbackFetchRef.current ||
      didFallbackFetchRef.current ||
      !options.fallbackTool
    ) {
      return;
    }
    didFallbackFetchRef.current = true;
    const args = options.fallbackTool.buildArguments(latestInputRef.current);
    void app
      .callServerTool({
        name: options.fallbackTool.name,
        arguments: args,
      })
      .then((res) => {
        const parsed = parseToolResultPayload<T>(res as ToolResultShape);
        if (parsed.errorMessage) {
          setErrorMessage(parsed.errorMessage);
        } else if (parsed.data) {
          setPayload(parsed.data);
        }
      })
      .catch(() => {
        // Ignore transport fallback error if host does not permit server tool calls.
      });
  }, [app, isConnected, options.fallbackTool, payload]);

  const safeAreaStyle = useMemo<React.CSSProperties>(() => {
    const insets = hostContext?.safeAreaInsets;
    if (!insets) return {};
    return {
      paddingTop: insets.top ? `${insets.top}px` : undefined,
      paddingRight: insets.right ? `${insets.right}px` : undefined,
      paddingBottom: insets.bottom ? `${insets.bottom}px` : undefined,
      paddingLeft: insets.left ? `${insets.left}px` : undefined,
    };
  }, [hostContext?.safeAreaInsets]);

  const sendChatMessage = useCallback(
    async (text: string) => {
      if (!app || !isConnected || superseded) return;
      await app.sendMessage({
        role: "user",
        content: [{ type: "text", text }],
      });
    },
    [app, isConnected, superseded],
  );

  const syncModelContext = useCallback(
    async (text: string) => {
      if (!app || !isConnected || superseded) return;
      try {
        await app.updateModelContext({
          content: [{ type: "text", text }],
        });
      } catch {
        // Not all hosts implement silent context updates; degrade gracefully.
      }
    },
    [app, isConnected, superseded],
  );

  const combinedError =
    errorMessage ??
    (!isStandalonePreview && error ? `Host connection error: ${error.message}` : null);

  return {
    app,
    isConnected: isConnected || isStandalonePreview,
    theme,
    hostContext,
    payload,
    setPayload,
    toolInput,
    isStreamingInput,
    errorMessage: combinedError,
    setErrorMessage,
    superseded,
    safeAreaStyle,
    sendChatMessage,
    syncModelContext,
  };
}
