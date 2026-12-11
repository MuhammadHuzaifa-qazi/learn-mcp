Live `/mcp` URL: https://learn-mcp-step-19.muhammadhuzaifa2.workers.dev/mcp

# Step 19 Notes: Generative UI Sales Dashboard

## What I built

I deployed Stockroom's intent-driven sales dashboard as an MCP App. The model chooses approved widgets from the user's request instead of requiring a fixed navigation menu.

## Cross-client live evidence

I tested the same two intents in Claude and ChatGPT using the deployed MCP connector:

1. `How did we do last quarter?`
   - MCP tool: `get_sales_summary`
   - Widget: `SalesChart` (`ui://widgets/sales-chart.html`)
2. `Show all paid and shipped orders from last quarter.`
   - MCP tool: `list_orders`
   - Widget: `OrdersTable` (`ui://widgets/orders-table.html`)

Both clients rendered the two different widgets successfully. The current tenant has no matching sales or order rows, so the widgets correctly show zero/empty results. No data was invented.

Evidence files:

- `claude.png` and `claude1.png` — Claude live test
- `chatgpt.png` and `chatgpt1.png` — ChatGPT live test

Both clients also showed that the results came from the authenticated company, that the organization scope remained consistent, and that no company ID was accepted from the user prompt.

## Reflection

What I learned: I learned how an MCP server can map natural-language intent to approved, composable React widgets and live tenant-scoped tools.
What was hard and how I got past it: The import-status test required an import ID, so I replaced it with a valid orders query that demonstrated a second widget without guessing data.
What I will learn next on my own: I will learn how to improve dashboard data seeding and evaluate widget selection across a larger set of realistic client prompts.
