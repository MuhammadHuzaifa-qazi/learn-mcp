# Step 17 evals

`prompts.json` contains 30 realistic Stockroom requests. Each item records the expected tool, safe arguments and widget (when a widget is appropriate). `npm run evals` performs a choice-only Claude API pass and a read-only MCP-connected pass when `ANTHROPIC_API_KEY` and `EVAL_MCP_URL` are available. It never sends write tools in the live pass.

Record automated and manual results in `results.md`. Manual widget checks must be run in claude.ai or Claude Desktop and ChatGPT because widget rendering is a host behaviour.
