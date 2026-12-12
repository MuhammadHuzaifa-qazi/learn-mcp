# Stockroom Inventory release

## Environment setup

- Staging and production have separate D1 and Hyperdrive resources. Create a Neon branch or database for each environment. Put its direct owner connection string in `.env.inventory-admin`, run `npm run db:migrate`, then run `npm run hyperdrive:setup staging` or `npm run hyperdrive:setup production` for that environment.
- Each Hyperdrive uses the limited `inventory_app` login with query caching disabled. Tenant context is set inside a Postgres transaction.
- Set the deployment values `INVENTORY_STAGING_D1_ID`, `INVENTORY_STAGING_HYPERDRIVE_ID`, `INVENTORY_STAGING_ORIGIN` and the corresponding `INVENTORY_PRODUCTION_*` values where the CLI runs. Domains contain only the origin and omit the trailing slash.
- Set `.dev.vars` for staging and `.dev.vars.production` for production with separate generated values for both Worker secrets. Both files are git-ignored and are passed to the first deployment with `--secrets-file`. For later secret rotation, run the `cf workers secrets update` commands in your terminal and enter each value at the prompt.

```sh
cf workers secrets update BETTER_AUTH_SECRET --mode staging
cf workers secrets update SECURITY_HMAC_SECRET --mode staging
```

## Release checklist

- [ ] Run `npm run typecheck` and `npm test` against disposable Postgres after migrations.
- [ ] Apply D1 migrations locally first, then to the intended environment. Apply Neon schema migrations to staging before production.
- [ ] Deploy staging with `npm run deploy:staging`. Check the staging `/mcp` route using `npm run smoke -- "$INVENTORY_STAGING_ORIGIN/mcp"`. In Windows PowerShell access the variable with `$env:INVENTORY_STAGING_ORIGIN`.
- [ ] Check the protected MCP route with a demo OAuth token and run the three-client [evaluation](evals/results.md). Confirm the two company stock counts, roles, cancellation, retry behavior, and fallback.
- [ ] Record the previous Worker version in Cloudflare. Deploy production only after staging acceptance.
- [ ] Run the production smoke and verify Cloudflare logs and traces. Record the deployment and client evidence in [NOTES.md](NOTES.md).

The [CI workflow](../.github/workflows/step-21-ci.yml) uses disposable Postgres for verification, deploys staging from main, and offers production promotion through a manual action. Configure the `inventory-staging` and `inventory-production` GitHub environments with the D1 and Hyperdrive IDs, the environment origin, the Cloudflare account ID, a scoped Cloudflare API token, and the appropriate Neon migration secret. Cloudflare Worker secrets remain at Cloudflare. Set repository environment deployment protection before releasing production.

In GitHub **Settings → Environments**, create `inventory-staging` and add these exact names. Repeat for `inventory-production` using its own resources before promoting.

| Kind | Name | Value |
| --- | --- | --- |
| Secret | `CLOUDFLARE_API_TOKEN` | Scoped token for the intended account's Worker deployment, D1 migrations and bindings |
| Secret | `INVENTORY_OWNER_DATABASE_URL` | Owner connection string for this environment's Neon branch |
| Secret | `INVENTORY_APP_PASSWORD` | Existing limited-role password; required when provisioning a new branch (24+ characters) |
| Secret, optional | `INVENTORY_SMOKE_TOKEN` | Valid OAuth access token for authenticated smoke checks; without it only OAuth discovery/challenge is checked |
| Variable | `CLOUDFLARE_ACCOUNT_ID` | Cloudflare account ID |
| Variable | `INVENTORY_D1_ID` | This environment's D1 database ID |
| Variable | `INVENTORY_HYPERDRIVE_ID` | Hyperdrive ID pointing to this environment's limited database role |
| Variable | `INVENTORY_ORIGIN` | HTTPS Worker origin, without `/mcp` or a trailing slash |

The workflow maps these environment variable names to the staging/production names used by the config. Its preflight reports missing names without printing values. CI deploys use secrets already provisioned at Cloudflare and do not read `.dev.vars` or `.dev.vars.production`. Provision both Worker secrets before the first CI deployment. Never upload local credential files to git or paste their contents into a workflow.

## Rollback

Roll back the Worker to the previous version in Cloudflare Deployments. Run the smoke test against the rolled-back endpoint. Future migrations should preserve compatibility with the prior Worker. If business data needs recovery, investigate on an isolated Neon restore branch, confirm the recovery point with the client, and switch the production binding only after checking the recovered tenant data and orders. Keep D1 recovery separate from Neon recovery.
