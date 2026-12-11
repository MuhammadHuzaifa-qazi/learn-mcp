import { bindings, defineConfig, exports, triggers } from "cf/config";

/**
 * Secret-like files were detected but not read or migrated: .dev.vars, .dev.vars.example. Only `secrets.required` entries are migrated.
 * @see https://developers.cloudflare.com/workers/configuration/secrets/
 */

export default defineConfig((ctx) => {
	const production = ctx.mode === "production";
	const workerName = production
		? "learn-mcp-step-19"
		: "learn-mcp-step-19-staging";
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
				deadLetterQueue: `learn-mcp-step-19-order-imports-dlq${suffix}`,
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxConcurrency: 2,
				maxRetries: 3,
				name: `learn-mcp-step-19-order-imports${suffix}`,
			}),
			triggers.queue({
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxConcurrency: 1,
				maxRetries: 1,
				name: `learn-mcp-step-19-order-imports-dlq${suffix}`,
			}),
			triggers.queue({
				deadLetterQueue: `learn-mcp-step-19-events-dlq${suffix}`,
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxConcurrency: 2,
				maxRetries: 3,
				name: `learn-mcp-step-19-events${suffix}`,
			}),
			triggers.queue({
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxConcurrency: 1,
				maxRetries: 1,
				name: `learn-mcp-step-19-events-dlq${suffix}`,
			}),
		],
		env: {
			BETTER_AUTH_SECRET: bindings.secret(),
			SECURITY_HMAC_SECRET: bindings.secret(),
			BETTER_AUTH_URL: bindings.text(
				production
					? "https://learn-mcp-step-19.muhammadhuzaifa2.workers.dev"
					: "https://learn-mcp-step-19-staging.muhammadhuzaifa2.workers.dev",
			),
			DB: bindings.d1({
				name: production
					? "learn-mcp-step-19-auth-production"
					: "learn-mcp-step-19-auth-staging",
				id: production
					? "f7828baf-0ce5-420b-b493-421da231b545"
					: "4a4a6ead-0b99-44b6-b4be-787392fbc9bb",
			}),
			HYPERDRIVE: bindings.hyperdrive({
				id: production
					? "435c1584fc1f4464ac0081fd618780b0"
					: "REPLACE_WITH_STEP_19_STAGING_HYPERDRIVE_ID",
			}),
			HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
				id: production
					? "4e8406fe32d94b22a98942dfc6f98971"
					: "REPLACE_WITH_STEP_19_STAGING_ENTERPRISE_HYPERDRIVE_ID",
			}),
			TENANT_KV: bindings.kv({
				id: production
					? "d81dfcf287034dc7bca4aa934ea94b4c"
					: "f5b986b6ef2e4918b32a0b494346ca0c",
			}),
			ORDER_IMPORTS_QUEUE: bindings.queue({
				name: `learn-mcp-step-19-order-imports${suffix}`,
			}),
			EVENT_DELIVERY_QUEUE: bindings.queue({
				name: `learn-mcp-step-19-events${suffix}`,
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
				name: `learn-mcp-step-19-generate-sales-report${suffix}`,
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
				name: `learn-mcp-step-19-generate-sales-report${suffix}`,
			}),
		},
	},
	};
});
