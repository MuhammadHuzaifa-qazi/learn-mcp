-- Grant the least privilege required by the Hyperdrive connector role for the
-- billing tables. Migration 0005_billing creates these tables after the global
-- least-privilege migration has revoked PUBLIC/default access, so these grants
-- must be applied explicitly.
REVOKE ALL ON TABLE public.billing_plans, public.company_billing,
  public.stripe_checkout_sessions, public.stripe_events
  FROM PUBLIC, stockroom_app;

GRANT SELECT ON TABLE public.billing_plans TO stockroom_app;
GRANT SELECT, INSERT, UPDATE ON TABLE public.company_billing TO stockroom_app;
GRANT SELECT, INSERT ON TABLE public.stripe_checkout_sessions TO stockroom_app;

-- Stripe event rows are written through billing_claim_event(), which is
-- SECURITY DEFINER. No direct table access is granted to the connector role.
GRANT USAGE ON SCHEMA public TO stockroom_app;

GRANT EXECUTE ON FUNCTION public.billing_lookup_checkout_org(text) TO stockroom_app;
GRANT EXECUTE ON FUNCTION public.billing_claim_event(text, text, timestamptz) TO stockroom_app;
GRANT EXECUTE ON FUNCTION public.billing_latest_change(text) TO stockroom_app;
GRANT EXECUTE ON FUNCTION public.billing_lookup_subscription_org(text) TO stockroom_app;
