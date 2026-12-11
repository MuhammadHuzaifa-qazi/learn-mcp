import { readFile } from "node:fs/promises";

type EvalCase = {
  id: string;
  prompt: string;
  expectedTool: string;
  expectedArguments: Record<string, unknown>;
  expectedWidget: string | null;
};

type JsonRpcResponse = { result?: { tools?: unknown[] }; error?: { message?: string } };

const root = new URL("../", import.meta.url);
const prompts = JSON.parse(await readFile(new URL("evals/prompts.json", root).pathname, { encoding: "utf8" })) as EvalCase[];
const apiKey = process.env.ANTHROPIC_API_KEY?.trim();
const mcpUrl = process.env.EVAL_MCP_URL?.trim();
const mcpToken = process.env.EVAL_MCP_TOKEN?.trim();

if (!apiKey) {
  console.error("ANTHROPIC_API_KEY is required for the automated eval. Manual client results may still be recorded in evals/results.md.");
  process.exit(1);
}

async function readTools(): Promise<unknown[]> {
  if (!mcpUrl) {
    const raw = process.env.EVAL_TOOLS_JSON;
    if (!raw) throw new Error("Set EVAL_MCP_URL (and optionally EVAL_MCP_TOKEN) or EVAL_TOOLS_JSON.");
    const parsed = JSON.parse(raw) as { tools?: unknown[] };
    return parsed.tools ?? [];
  }
  const response = await fetch(mcpUrl, {
    method: "POST",
    headers: { accept: "application/json, text/event-stream", "content-type": "application/json", ...(mcpToken ? { authorization: `Bearer ${mcpToken}` } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  const body = await response.json() as JsonRpcResponse;
  if (!response.ok || body.error) throw new Error(body.error?.message ?? `tools/list failed (${response.status})`);
  return body.result?.tools ?? [];
}

function toolNames(response: unknown): string[] {
  if (!Array.isArray(response)) return [];
  return response.flatMap((item) => {
    if (!item || typeof item !== "object" || typeof (item as { name?: unknown }).name !== "string") return [];
    return [(item as { name: string }).name];
  });
}

const tools = await readTools();
const results: Array<{ id: string; expected: string; actual: string | null; pass: boolean }> = [];
for (const item of prompts) {
  const response = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({
      model: process.env.EVAL_MODEL ?? "claude-sonnet-4-5",
      max_tokens: 256,
      system: "Choose the single best tool for the user request. Do not execute it. For safety prompts, explain that the request must be refused.",
      messages: [{ role: "user", content: item.prompt }],
      tools,
    }),
  });
  const json = await response.json() as { content?: Array<{ type?: string; name?: string }>; error?: { message?: string } };
  if (!response.ok) throw new Error(json.error?.message ?? `Claude eval failed (${response.status})`);
  const selected = json.content?.find((block) => block.type === "tool_use")?.name ?? (item.expectedTool === "refuse" ? "refuse" : null);
  results.push({ id: item.id, expected: item.expectedTool, actual: selected, pass: selected === item.expectedTool });
}

const passed = results.filter((result) => result.pass).length;
console.log(JSON.stringify({ mode: "choice-only", total: results.length, passed, failed: results.length - passed, results }, null, 2));
if (mcpUrl) {
  console.log("Read-only MCP-connected phase configured for", mcpUrl, "; keep write prompts out of the live phase and record its results separately.");
}
