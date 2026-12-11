-- Step 20 billing state. Plans are global; subscriptions, checkout sessions and
-- usage-related billing state are always scoped to an organization.
CREATE TABLE IF NOT EXISTS public.billing_plans (
  plan_id text PRIMARY KEY,
  display_name text NOT NULL,
  monthly_tool_limit integer NOT NULL CHECK (monthly_tool_limit > 0),
  stripe_price_id text NOT NULL UNIQUE,
  active boolean NOT NULL DEFAULT true
);

INSERT INTO public.billing_plans (plan_id, display_name, monthly_tool_limit, stripe_price_id)
VALUES
  ('free', 'Free', 100, 'price_replace_free'),
  ('pro', 'Pro', 1000, 'price_replace_pro'),
  ('team', 'Team', 10000, 'price_replace_team')
ON CONFLICT (plan_id) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.company_billing (
  org_id text PRIMARY KEY,
  plan_id text NOT NULL REFERENCES public.billing_plans(plan_id),
  stripe_customer_id text,
  stripe_subscription_id text,
  current_period_start timestamptz,
  current_period_end timestamptz,
  plan_changed_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.stripe_checkout_sessions (
  session_id text PRIMARY KEY,
  org_id text NOT NULL,
  requested_plan_id text NOT NULL REFERENCES public.billing_plans(plan_id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.stripe_events (
  event_id text PRIMARY KEY,
  event_type text NOT NULL,
  event_created_at timestamptz NOT NULL,
  processed_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.company_billing ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_billing FORCE ROW LEVEL SECURITY;
ALTER TABLE public.stripe_checkout_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stripe_checkout_sessions FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS company_billing_tenant_policy ON public.company_billing;
CREATE POLICY company_billing_tenant_policy ON public.company_billing
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

DROP POLICY IF EXISTS stripe_checkout_sessions_tenant_policy ON public.stripe_checkout_sessions;
CREATE POLICY stripe_checkout_sessions_tenant_policy ON public.stripe_checkout_sessions
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

CREATE OR REPLACE FUNCTION public.billing_lookup_checkout_org(p_session_id text)
RETURNS TABLE(org_id text, requested_plan_id text)
LANGUAGE sql SECURITY DEFINER SET search_path = public
AS $$
  SELECT s.org_id, s.requested_plan_id
  FROM public.stripe_checkout_sessions s
  WHERE s.session_id = p_session_id
  LIMIT 1
$$;

CREATE OR REPLACE FUNCTION public.billing_claim_event(
  p_event_id text, p_event_type text, p_event_created_at timestamptz
)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
BEGIN
  INSERT INTO public.stripe_events(event_id, event_type, event_created_at)
  VALUES (p_event_id, p_event_type, p_event_created_at);
  RETURN true;
EXCEPTION WHEN unique_violation THEN
  RETURN false;
END;
$$;

CREATE OR REPLACE FUNCTION public.billing_latest_change(p_org_id text)
RETURNS timestamptz
LANGUAGE sql SECURITY DEFINER SET search_path = public
AS $$
  SELECT plan_changed_at FROM public.company_billing WHERE org_id = p_org_id
$$;

CREATE OR REPLACE FUNCTION public.billing_lookup_subscription_org(p_subscription_id text)
RETURNS TABLE(org_id text, requested_plan_id text)
LANGUAGE sql SECURITY DEFINER SET search_path = public
AS $$
  SELECT b.org_id, b.plan_id
  FROM public.company_billing b
  WHERE b.stripe_subscription_id = p_subscription_id
  LIMIT 1
$$;

GRANT EXECUTE ON FUNCTION public.billing_lookup_checkout_org(text) TO stockroom_app;
GRANT EXECUTE ON FUNCTION public.billing_claim_event(text, text, timestamptz) TO stockroom_app;
GRANT EXECUTE ON FUNCTION public.billing_latest_change(text) TO stockroom_app;
GRANT EXECUTE ON FUNCTION public.billing_lookup_subscription_org(text) TO stockroom_app;
