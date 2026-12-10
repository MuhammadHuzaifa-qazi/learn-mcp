import { bindings, defineConfig, exports, triggers } from "cf/config";

/**
 * Secret-like files were detected but not read or migrated: .dev.vars, .dev.vars.example. Only `secrets.required` entries are migrated.
 * @see https://developers.cloudflare.com/workers/configuration/secrets/
 */

export default defineConfig((ctx) => {
	const production = ctx.mode === "production";
	const workerName = production
		? "learn-mcp-step-18"
		: "learn-mcp-step-18-staging";
	const suffix = production ? "" : "-staging";

	return {
	worker: {
		name: workerName,
		compatibilityDate: "2026-12-10",
		entrypoint: "src/index.ts",
		workersDev: true,
		observability: {
			enabled: true,
		},
		triggers: [
			triggers.queue({
				deadLetterQueue: `learn-mcp-step-18-order-imports-dlq${suffix}`,
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxConcurrency: 2,
				maxRetries: 3,
				name: `learn-mcp-step-18-order-imports${suffix}`,
			}),
			triggers.queue({
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxConcurrency: 1,
				maxRetries: 1,
				name: `learn-mcp-step-18-order-imports-dlq${suffix}`,
			}),
			triggers.queue({
				deadLetterQueue: `learn-mcp-step-18-events-dlq${suffix}`,
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxConcurrency: 2,
				maxRetries: 3,
				name: `learn-mcp-step-18-events${suffix}`,
			}),
			triggers.queue({
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxConcurrency: 1,
				maxRetries: 1,
				name: `learn-mcp-step-18-events-dlq${suffix}`,
			}),
		],
		env: {
			BETTER_AUTH_SECRET: bindings.secret(),
			SECURITY_HMAC_SECRET: bindings.secret(),
			BETTER_AUTH_URL: bindings.text(
				production
					? "https://learn-mcp-step-18.muhammadhuzaifa2.workers.dev"
					: "https://learn-mcp-step-18-staging.muhammadhuzaifa2.workers.dev",
			),
			DB: bindings.d1({
				name: production
					? "learn-mcp-step-18-auth-production"
					: "learn-mcp-step-18-auth-staging",
				id: production
					? "a212eade-a5fa-4edc-9b87-584d4aeddcd4"
					: "00950eed-740f-472e-91db-156a6d88f8e2",
			}),
			HYPERDRIVE: bindings.hyperdrive({
				id: production
					? "206669c5aaa64fc5bbb5305eb67494ce"
					: "e473b80ff0374c77ba79a277ea6e4103",
			}),
			HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
				id: production
					? "702dcf5ec6234806ad47e752f3f3b997"
					: "fcc36ea0d6044c2f968f68ad0f9d7069",
			}),
			TENANT_KV: bindings.kv({
				id: production
					? "4ab3216e470044ac8cf4f11a3f5c306e"
					: "db4c7f97c5904827baebe49d3be93d88",
			}),
			ORDER_IMPORTS_QUEUE: bindings.queue({
				name: `learn-mcp-step-18-order-imports${suffix}`,
			}),
			EVENT_DELIVERY_QUEUE: bindings.queue({
				name: `learn-mcp-step-18-events${suffix}`,
			}),
			USER_STATE: bindings.durableObject({
				/**
				 * cf migrate: `USER_STATE` binds to `UserState`, which this Worker exports. Use `exports.UserState` from `cloudflare:workers` (or `ctx.exports.UserState`) instead: it's typed, and in a Preview it stays inside the Preview. Then remove `USER_STATE` from `worker.env`.
				 * @see https://developers.cloudflare.com/workers/runtime-apis/context/#exports
				 */
				worker: workerName,
				exportName: "UserState",
			}),
			SALES_REPORT_WORKFLOW: bindings.workflow({
				name: `learn-mcp-step-18-generate-sales-report${suffix}`,
				/**
				 * cf migrate: `SALES_REPORT_WORKFLOW` binds to `GenerateSalesReportWorkflow`, which this Worker exports. Use `exports.GenerateSalesReportWorkflow` from `cloudflare:workers` (or `ctx.exports.GenerateSalesReportWorkflow`) instead: it's typed. Then remove `SALES_REPORT_WORKFLOW` from `worker.env`.
				 * @see https://developers.cloudflare.com/workers/runtime-apis/context/#exports
				 */
				worker: workerName,
				exportName: "GenerateSalesReportWorkflow",
			}),
			AI: bindings.ai({}),
		},
		exports: {
			UserState: exports.durableObject({
				storage: "sqlite",
			}),
			GenerateSalesReportWorkflow: exports.workflow({
				name: `learn-mcp-step-18-generate-sales-report${suffix}`,
			}),
		},
	},
	};
});
