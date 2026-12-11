# Step 19 Release and Rollback Checklist

## Before release

- [ ] Review the diff and confirm no `.dev.vars`, token, connection string or other secret is tracked.
- [ ] Confirm the release version and changelog entry describe any tool/schema or database change.
- [ ] Run `npm run typecheck`, `npm test` and `npm run check:architecture`.
- [ ] Run the cross-tenant suite against the isolated staging database.
- [ ] Run the automated evals against staging, or record the complete manual free-route evaluation.
- [ ] Confirm staging has its own D1, KV, Neon branch and Cloudflare bindings.
- [ ] Apply backward-compatible database migrations before deploying code that depends on them.

## Release

- [ ] Build once in CI with `cf build`.
- [ ] Deploy that exact artifact to staging with `cf deploy --prebuilt --mode staging`.
- [ ] Run the staging smoke and cross-client checklist.
- [ ] Approve production only after staging evidence passes.
- [ ] Deploy the same artifact to production with `cf deploy --prebuilt --mode production`.
- [ ] Use a gradual rollout when the release or schema change warrants it.

## After release

- [ ] Run one safe read call on production `/mcp`.
- [ ] Watch logs, error rate, request latency, CPU time and traces for the agreed observation window.
- [ ] Verify a widget and its text fallback in Claude and ChatGPT.
- [ ] Record the production URL, version, result and screenshots in `NOTES.md`.

## Rollback

1. Stop the rollout if smoke tests, error rate, latency or tenant-isolation checks fail.
2. Roll back the Worker to the last known-good Cloudflare version using the Cloudflare dashboard or the documented `cf` rollback command.
3. Re-run the production smoke test and confirm logs return to normal.
4. If a database migration caused the incident, keep it backward-compatible; do not run a destructive down-migration during the incident.
5. Record the incident, affected version, rollback version, evidence and follow-up fix.
6. Fix the release on a branch and send it through the full staging gate before trying production again.
