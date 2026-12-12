import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig(({ mode }) => {
  const production = mode === "production";
  const local = mode !== "production" && mode !== "staging";
  const name = production ? "learn-mcp-step-21" : "learn-mcp-step-21-staging";
  const prefix = production ? "INVENTORY_PRODUCTION" : "INVENTORY_STAGING";

  return {
    worker: {
      name,
      compatibilityDate: "2026-12-11",
      entrypoint: "src/index.ts",
      workersDev: true,
      observability: { enabled: true, traces: { enabled: true, headSamplingRate: 0.1 } },
      env: {
        BETTER_AUTH_SECRET: bindings.secret(),
        SECURITY_HMAC_SECRET: bindings.secret(),
        BETTER_AUTH_URL: bindings.text(
          local ? "http://localhost:8787" :
            process.env[`${prefix}_ORIGIN`] || `https://${name}.muhammadhuzaifa2.workers.dev`,
        ),
        DB: bindings.d1({
          name: `${name}-auth`,
          id: process.env[`${prefix}_D1_ID`] || (
            production ? "6849f967-36e3-429c-b443-ac9a0caa48a0" : "3fb2d94c-5821-4964-b7df-35ed57f16110"
          ),
        }),
        HYPERDRIVE: bindings.hyperdrive({
          id: process.env[`${prefix}_HYPERDRIVE_ID`] ?? (
            production ? "d17205a02dda49b2a7177915e3f392fd" : "86f86721ba534eb0b9cecc2fcdea4043"
          ),
        }),
        INVENTORY_DRAFTS: bindings.durableObject({
          worker: name,
          exportName: "InventoryDraft",
        }),
      },
      exports: {
        InventoryDraft: exports.durableObject({ storage: "sqlite" }),
      },
    },
  };
});
