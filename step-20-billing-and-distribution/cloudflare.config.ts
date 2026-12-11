import { bindings, defineConfig, exports, triggers } from "cf/config";

/**
 * Secret-like files were detected but not read or migrated: .dev.vars, .dev.vars.example. Only `secrets.required` entries are migrated.
 * @see https://developers.cloudflare.com/workers/configuration/secrets/
 */

export default defineConfig((ctx) => {
	const production = ctx.mode === "production";
	const workerName = production
		? "learn-mcp-step-20"
		: "learn-mcp-step-20-staging";
	const suffix = production ? "" : "-staging";

	return {
	worker: {
		name: workerName,
		compatibilityDate: "2026-12-11",
		entrypoint: "src/index.ts",
		workersDev: true,
		observability: {
			enabled: true,
		},
		triggers: [
			triggers.queue({
				deadLetterQueue: `learn-mcp-step-20-order-imports-dlq${suffix}`,
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxConcurrency: 2,
				maxRetries: 3,
				name: `learn-mcp-step-20-order-imports${suffix}`,
			}),
			triggers.queue({
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxConcurrency: 1,
				maxRetries: 1,
				name: `learn-mcp-step-20-order-imports-dlq${suffix}`,
			}),
			triggers.queue({
				deadLetterQueue: `learn-mcp-step-20-events-dlq${suffix}`,
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxConcurrency: 2,
				maxRetries: 3,
				name: `learn-mcp-step-20-events${suffix}`,
			}),
			triggers.queue({
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxConcurrency: 1,
				maxRetries: 1,
				name: `learn-mcp-step-20-events-dlq${suffix}`,
			}),
		],
		env: {
			BETTER_AUTH_SECRET: bindings.secret(),
			SECURITY_HMAC_SECRET: bindings.secret(),
			STRIPE_SECRET_KEY: bindings.secret(),
			STRIPE_WEBHOOK_SECRET: bindings.secret(),
			STRIPE_PRICE_PRO: bindings.secret(),
			STRIPE_PRICE_TEAM: bindings.secret(),
			BETTER_AUTH_URL: bindings.text(
				production
					? "https://learn-mcp-step-20.muhammadhuzaifa2.workers.dev"
					: "https://learn-mcp-step-20-staging.muhammadhuzaifa2.workers.dev",
			),
			DB: bindings.d1({
				name: production
					? "learn-mcp-step-20-auth-production"
					: "learn-mcp-step-20-auth-staging",
				id: production
					? "2a284d43-0e44-4d68-b1fd-40805f228300"
					: "de4b8101-eb71-4fb4-b9b2-9ee3c79f3de5",
			}),
			HYPERDRIVE: bindings.hyperdrive({
				id: production
						? "9856165b377045178e0072a9e1ac141a"
					: "REPLACE_WITH_STEP_20_STAGING_HYPERDRIVE_ID",
			}),
			HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
				id: production
						? "5a622163e17a46daac2d25a57be81eba"
					: "REPLACE_WITH_STEP_20_STAGING_ENTERPRISE_HYPERDRIVE_ID",
			}),
			TENANT_KV: bindings.kv({
				id: production
					? "3d82a929a73b48c9864b32afe6698d0d"
					: "dbfceecc65854392981317ccedadbd31",
			}),
			ORDER_IMPORTS_QUEUE: bindings.queue({
				name: `learn-mcp-step-20-order-imports${suffix}`,
			}),
			EVENT_DELIVERY_QUEUE: bindings.queue({
				name: `learn-mcp-step-20-events${suffix}`,
			}),
			USER_STATE: bindings.durableObject({
				/**
				 * cf migrate: `USER_STATE` binds to `UserState`, which this Worker exports. Use `exports.UserState` from `cloudflare:workers` (or `ctx.exports.UserState`) instead: it's typed, and in a Preview it stays inside the Preview. Then remove `USER_STATE` from `worker.env`.
				 * @see https://developers.cloudflare.com/workers/runtime-apis/context/#exports
				 */
				worker: workerName,
				exportName: "UserState",
			}),
			BILLING_USAGE: bindings.durableObject({
				worker: workerName,
				exportName: "BillingUsage",
			}),
			SALES_REPORT_WORKFLOW: bindings.workflow({
				name: `learn-mcp-step-20-generate-sales-report${suffix}`,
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
			BillingUsage: exports.durableObject({
				storage: "sqlite",
			}),
			GenerateSalesReportWorkflow: exports.workflow({
				name: `learn-mcp-step-20-generate-sales-report${suffix}`,
			}),
		},
	},
	};
});
