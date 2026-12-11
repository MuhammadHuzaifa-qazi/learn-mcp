import { DatabaseSync } from "node:sqlite";
import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { fetchClientMetadataResource } from "./src/cimd-fetch";

/**
 * CLI-only configuration entry point used by `npx auth generate` to emit D1
 * SQLite schema migrations matching the exact plugin set enabled in `src/auth.ts`.
 * Never imported by the Worker runtime.
 */
export const auth = betterAuth({
  database: new DatabaseSync(":memory:"),
  secret: "cli-schema-generation-placeholder-secret-not-used-at-runtime",
  baseURL: "https://learn-mcp-step-19.muhammadhuzaifa2.workers.dev",
  emailAndPassword: {
    enabled: true,
  },
  plugins: [
    jwt(),
    organization({
      creatorRole: "admin",
      allowUserToCreateOrganization: true,
    }),
    mcp({
      loginPage: "/login",
      consentPage: "/consent",
      resource: "https://learn-mcp-step-19.muhammadhuzaifa2.workers.dev/mcp",
      scopes: ["openid", "profile", "email", "offline_access", "mcp:access"],
      allowDynamicClientRegistration: true,
      allowUnauthenticatedClientRegistration: true,
      clientRegistrationDefaultApplicationType: "infer",
    }),
    cimd({
      fetchClientMetadataResource,
      metadataProfile: "mcp-2026-07-28",
    }),
  ],
});

