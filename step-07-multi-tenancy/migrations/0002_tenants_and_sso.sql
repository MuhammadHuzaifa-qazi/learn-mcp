-- Step 07 D1 Auth & Tenant Directory Migration:
-- 1. `tenants`: maps every organization (`org_id`) to its isolation tier (`shared` vs `enterprise`),
--    target Cloudflare Hyperdrive binding (`HYPERDRIVE` vs `HYPERDRIVE_ENTERPRISE`), and lifecycle status.
-- 2. `ssoProvider`: Better Auth `@better-auth/sso` table linking a company's OIDC/SAML identity provider
--    directly to its `organizationId` so staff signing in through it land in that company as `member`.

create table if not exists "tenants" (
  "org_id" text not null primary key references "organization" ("id") on delete cascade,
  "tier" text not null default 'shared' check ("tier" in ('shared', 'enterprise')),
  "database_binding" text not null default 'HYPERDRIVE' check ("database_binding" in ('HYPERDRIVE', 'HYPERDRIVE_ENTERPRISE')),
  "status" text not null default 'active' check ("status" in ('active', 'closed')),
  "created_at" text not null,
  "updated_at" text not null
);

create index if not exists "tenants_tier_idx" on "tenants" ("tier");
create index if not exists "tenants_status_idx" on "tenants" ("status");

create table if not exists "ssoProvider" (
  "id" text not null primary key,
  "issuer" text not null,
  "oidcConfig" text,
  "samlConfig" text,
  "userId" text references "user" ("id") on delete cascade,
  "providerId" text not null unique,
  "organizationId" text references "organization" ("id") on delete cascade,
  "domain" text not null
);

create index if not exists "ssoProvider_organizationId_idx" on "ssoProvider" ("organizationId");
create index if not exists "ssoProvider_domain_idx" on "ssoProvider" ("domain");
