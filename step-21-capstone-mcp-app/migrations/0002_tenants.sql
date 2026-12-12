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

