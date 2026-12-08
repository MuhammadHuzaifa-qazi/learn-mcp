import type { McpServer } from "@modelcontextprotocol/server";
import {
  DIRECTORY_MIME_TYPE,
  SkillsExtension,
  skillEntry,
  type Skill,
  type SkillReadResult,
  type SkillSource,
} from "@modelcontextprotocol/server/ext/skills";
import {
  getCompanyPlaybook,
  renderCompanyPlaybookSkillFiles,
} from "../company-playbook";
import { assertSafeTenantSegment, type TenantContext } from "../tenant";
import type { TenantRouter } from "../tenant-router";
import {
  MONTHLY_SALES_REVIEW_CHECKLIST_MD,
  MONTHLY_SALES_REVIEW_SKILL_MD,
} from "../../dist/skills/monthly-sales-review";

export const SHARED_MONTHLY_REVIEW_SKILL_PATH = "monthly-sales-review";
export const SHARED_MONTHLY_REVIEW_SKILL_URI =
  "skill://monthly-sales-review/SKILL.md";

const SHARED_MONTHLY_REVIEW_FILES: Readonly<Record<string, string>> = {
  "SKILL.md": MONTHLY_SALES_REVIEW_SKILL_MD,
  "references/review-checklist.md": MONTHLY_SALES_REVIEW_CHECKLIST_MD,
};

let cachedSharedMonthlyReviewPromise: Promise<Skill> | null = null;

/**
 * Builds and validates the static shared `monthly-sales-review` skill entry once
 * (pure immutable files with zero tenant data).
 */
export function getSharedMonthlyReviewSkillEntry(): Promise<Skill> {
  cachedSharedMonthlyReviewPromise ??= skillEntry(
    SHARED_MONTHLY_REVIEW_SKILL_PATH,
    { ...SHARED_MONTHLY_REVIEW_FILES },
  );
  return cachedSharedMonthlyReviewPromise;
}

/**
 * Builds the canonical `skill://` path and manifest URI for a company's private
 * `company-playbook` skill strictly from verified `TenantContext.orgId`.
 *
 * Using `"companies"` as the lowercase URI authority keeps `orgId` in a case-preserving
 * path segment (`skill://companies/<orgId>/company-playbook/SKILL.md`), while keeping
 * the final directory segment `"company-playbook"` matching `frontmatter.name`.
 */
export function companyPlaybookSkillPath(
  ctx: Pick<TenantContext, "orgId">,
): string {
  const safeOrgId = assertSafeTenantSegment(ctx.orgId, "orgId");
  return `companies/${safeOrgId}/company-playbook`;
}

export function companyPlaybookSkillUri(
  ctx: Pick<TenantContext, "orgId">,
): string {
  const safeOrgId = encodeURIComponent(
    assertSafeTenantSegment(ctx.orgId, "orgId"),
  );
  return `skill://companies/${safeOrgId}/company-playbook/SKILL.md`;
}

interface ResolvedSkillBundle {
  skill: Skill;
  rootUri: string;
  filesByUri: Map<string, { content: string; mimeType: string; size: number }>;
  directoriesByUri: Map<
    string,
    Array<{ uri: string; name: string; mimeType: string; size?: number }>
  >;
}

function mimeTypeForPath(relPath: string): string {
  if (relPath.endsWith(".md")) return "text/markdown";
  if (relPath.endsWith(".json")) return "application/json";
  return "text/plain";
}

function buildResolvedBundle(
  skill: Skill,
  rawFiles: Readonly<Record<string, string>>,
): ResolvedSkillBundle {
  const rootUri = skill.uri.slice(0, -"/SKILL.md".length);
  const encoder = new TextEncoder();
  const filesByUri = new Map<
    string,
    { content: string; mimeType: string; size: number }
  >();
  const directoriesByUri = new Map<
    string,
    Array<{ uri: string; name: string; mimeType: string; size?: number }>
  >();

  for (const [relPath, content] of Object.entries(rawFiles)) {
    const cleanRel = relPath.replace(/^\/+/, "");
    const fileUri = `${rootUri}/${cleanRel}`;
    const size = encoder.encode(content).byteLength;
    const mimeType = mimeTypeForPath(cleanRel);
    filesByUri.set(fileUri, { content, mimeType, size });

    const segments = cleanRel.split("/");
    let currentDirUri = rootUri;
    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i]!;
      const isFile = i === segments.length - 1;
      const childUri = `${currentDirUri}/${seg}`;
      let list = directoriesByUri.get(currentDirUri);
      if (!list) {
        list = [];
        directoriesByUri.set(currentDirUri, list);
      }
      if (!list.some((entry) => entry.uri === childUri)) {
        list.push(
          isFile
            ? { uri: childUri, name: seg, mimeType, size }
            : { uri: childUri, name: seg, mimeType: DIRECTORY_MIME_TYPE },
        );
      }
      currentDirUri = childUri;
    }
  }

  for (const children of directoriesByUri.values()) {
    children.sort((a, b) => (a.uri < b.uri ? -1 : a.uri > b.uri ? 1 : 0));
  }

  return {
    skill,
    rootUri,
    filesByUri,
    directoriesByUri,
  };
}

function canonicalizeUri(rawUri: string): string | undefined {
  try {
    return new URL(rawUri).href;
  } catch {
    return undefined;
  }
}

/**
 * Attaches MCP SDK v2's `SkillsExtension` (`@modelcontextprotocol/server/ext/skills`)
 * to the per-request `McpServer` bound to `ctx` (`TenantContext`).
 *
 * What `@modelcontextprotocol/server/ext/skills` handles for us:
 * - Advertises `"io.modelcontextprotocol/skills"` in server capabilities.
 * - Registers `skills/list`, `skills/get`, `resources/directory/read`, and the
 *   `skill://{+path}` resource template for `resources/read` & `resources/list`.
 * - Parses and validates YAML frontmatter, structural Agent Skills naming rules,
 *   and computes `sha256:...` digests + byte sizes via `skillEntry(...)`.
 *
 * What our server decides:
 * - **Which skills each caller may see:** every signed-in caller sees the shared
 *   `monthly-sales-review` skill (which contains zero company data) plus ONLY their
 *   own company's `company-playbook` skill (`skill://companies/<ctx.orgId>/company-playbook/SKILL.md`),
 *   built from Neon `public.company_settings` under forced Row-Level Security. Any
 *   `skills/get`, `resources/read`, or `resources/directory/read` naming another
 *   company's playbook URI returns `undefined` (refused as not found).
 * - **Cache scope:** `cacheHint: { ttlMs: 0, cacheScope: "private" }`, ensuring
 *   caller-dependent skill lists, manifests, and files are never stored in a shared/public cache.
 */
export function registerStockroomSkills(
  server: McpServer,
  env: Env,
  router: TenantRouter,
  ctx: TenantContext,
): SkillsExtension {
  async function loadCallerBundles(): Promise<ResolvedSkillBundle[]> {
    const [sharedSkill, playbookRecord] = await Promise.all([
      getSharedMonthlyReviewSkillEntry(),
      getCompanyPlaybook(env, router, ctx),
    ]);

    const companyFiles = renderCompanyPlaybookSkillFiles(
      ctx.orgName,
      playbookRecord,
    );
    const companySkill = await skillEntry(
      companyPlaybookSkillPath(ctx),
      companyFiles,
    );

    const bundles = [
      buildResolvedBundle(sharedSkill, SHARED_MONTHLY_REVIEW_FILES),
      buildResolvedBundle(companySkill, companyFiles),
    ];
    bundles.sort((a, b) =>
      a.skill.uri < b.skill.uri ? -1 : a.skill.uri > b.skill.uri ? 1 : 0,
    );
    return bundles;
  }

  const source: SkillSource = {
    async list() {
      const bundles = await loadCallerBundles();
      return {
        skills: bundles.map((b) => b.skill),
      };
    },

    async get(uri: string) {
      const canonical = canonicalizeUri(uri);
      if (!canonical) return undefined;
      const bundles = await loadCallerBundles();
      return bundles.find((b) => b.skill.uri === canonical)?.skill;
    },

    async read(uri: string): Promise<SkillReadResult | undefined> {
      const canonical = canonicalizeUri(uri);
      if (!canonical) return undefined;
      const bundles = await loadCallerBundles();
      for (const bundle of bundles) {
        const hit = bundle.filesByUri.get(canonical);
        if (hit) {
          return {
            text: hit.content,
            mimeType: hit.mimeType,
          };
        }
      }
      return undefined;
    },

    async readDirectory(uri: string) {
      const canonical = canonicalizeUri(uri);
      if (!canonical) return undefined;
      const bundles = await loadCallerBundles();
      for (const bundle of bundles) {
        const children = bundle.directoriesByUri.get(canonical);
        if (children) {
          return { resources: children };
        }
      }
      return undefined;
    },

    async listResources() {
      const bundles = await loadCallerBundles();
      return bundles.map((bundle) => {
        const manifest = bundle.filesByUri.get(bundle.skill.uri);
        return {
          uri: bundle.skill.uri,
          name: bundle.skill.frontmatter.name,
          description: bundle.skill.frontmatter.description,
          mimeType: "text/markdown",
          ...(manifest ? { size: manifest.size } : {}),
        };
      });
    },
  };

  const extension = new SkillsExtension({
    source,
    cacheHint: {
      ttlMs: 0,
      cacheScope: "private",
    },
    strict: true,
  });

  extension.attach(server);
  return extension;
}
