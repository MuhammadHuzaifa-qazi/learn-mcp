# Step 14 Notes — Long-Running Work with MCP Tasks

Live MCP server URL: `https://learn-mcp-step-14.muhammadhuzaifa1.workers.dev/mcp`

## What I Built

- Exposed the Step 13 Cloudflare Workflow through the MCP Tasks extension.
- Added task lifecycle handling for `working`, `input_required`, `completed`, `failed`, and `cancelled`.
- Kept `start_sales_report`, `get_report_status`, and `approve_report` as the fallback tools for clients that do not expose raw Tasks methods.
- Added tenant-scoped task ownership checks and Workflow cancellation.
- Added the React `TaskStatus` widget for progress and approval state.
- Fixed the Tasks adapter routing so standard `tools/list`, `resources/list`, and `prompts/list` requests pass through to the MCP SDK.

## Verification

- Tasks tests: passed, 6/6.
- TypeScript typecheck: passed.
- Claude live test: `start_sales_report` loaded successfully; the task moved from `running` to `awaiting_approval` and the Task Status widget rendered.
- Tenant test: the report used the signed-in company context without accepting `org_id`, `user_id`, company ID, or tenant ID as tool arguments.
- Deployed Worker version: `1d061f9b-d613-4444-a2b7-c104e516911b`.

## Reflection

- **What I learned:** I learned how MCP Tasks provide a standard protocol-level lifecycle for long-running Cloudflare Workflow jobs, while ordinary MCP tools remain useful as a fallback for clients that do not expose Tasks methods directly.
- **What was hard and how I got past it:** Claude initially could not load any Step 14 tools. Live Worker logs showed that the Tasks adapter was intercepting `tools/list` and returning `A string taskId is required`. I changed the routing so only `tasks/get`, `tasks/result`, `tasks/update`, and `tasks/cancel` require a task ID, then added a regression test and redeployed.
- **What I will learn next on my own:** I will learn how to run a direct MCP protocol client for `tasks/get`, `tasks/result`, and `tasks/cancel`, because Claude and ChatGPT expose the fallback tools but do not show those raw protocol methods as ordinary tools.
