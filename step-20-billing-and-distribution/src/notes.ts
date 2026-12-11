import { z } from "zod";
import {
  tenantKey,
  tenantKeyPrefix,
  type TenantContext,
} from "./tenant";

export const NOTE_CATEGORIES = [
  "call",
  "meeting",
  "follow_up",
  "order",
  "general",
] as const;

export const NOTE_PRIORITIES = ["low", "normal", "high"] as const;

export const NOTE_ID_REGEX = /^note_[a-f0-9]{8}$/;

export const noteSummarySchema = z.object({
  id: z.string().describe("Unique note identifier, e.g. 'note_a1b2c3d4'."),
  account: z.string().describe("Customer or distributor account name."),
  title: z.string().describe("Short headline summarizing the note."),
  category: z.enum(NOTE_CATEGORIES).describe("Type of account note."),
  priority: z.enum(NOTE_PRIORITIES).describe("Urgency level for follow-up."),
  createdAt: z
    .string()
    .describe("ISO 8601 UTC timestamp when the note was saved."),
});

export const noteSchema = noteSummarySchema.extend({
  body: z.string().describe("Full text body of the account note."),
});

export type NoteSummary = z.infer<typeof noteSummarySchema>;
export type Note = z.infer<typeof noteSchema>;

export function isValidNoteId(id: string): boolean {
  return NOTE_ID_REGEX.test(id);
}

export function generateNoteId(): string {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `note_${hex}`;
}

export function toNoteResourceUri(id: string): string {
  return `note://${id}`;
}

export function formatNoteText(note: Note): string {
  return (
    `[${note.id}] ${note.account} — ${note.title}\n` +
    `Category: ${note.category} | Priority: ${note.priority} | Created: ${note.createdAt}\n\n` +
    note.body
  );
}

function buildUserNoteKey(
  ctx: Pick<TenantContext, "orgId" | "userId">,
  noteId: string,
): string {
  return tenantKey(ctx, "user", ctx.userId, "note", noteId);
}

function buildUserNotePrefix(
  ctx: Pick<TenantContext, "orgId" | "userId">,
): string {
  return tenantKeyPrefix(ctx, "user", ctx.userId, "note");
}

export async function listTenantNotes(
  kv: KVNamespace,
  ctx: Pick<TenantContext, "orgId" | "userId">,
): Promise<NoteSummary[]> {
  const prefix = buildUserNotePrefix(ctx);
  const summaries: NoteSummary[] = [];
  let cursor: string | undefined;

  do {
    const page = await kv.list<NoteSummary>({
      prefix,
      limit: 1000,
      ...(cursor ? { cursor } : {}),
    });

    for (const key of page.keys) {
      if (key.metadata) {
        const parsed = noteSummarySchema.safeParse(key.metadata);
        if (parsed.success) {
          summaries.push(parsed.data);
          continue;
        }
      }
      const raw = await kv.get(key.name, "json");
      const parsed = noteSchema.safeParse(raw);
      if (parsed.success) {
        const { body: _body, ...summary } = parsed.data;
        summaries.push(summary);
      }
    }

    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);

  summaries.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return summaries;
}

export async function readTenantNote(
  kv: KVNamespace,
  ctx: Pick<TenantContext, "orgId" | "userId">,
  noteId: string,
): Promise<Note | null> {
  const raw = await kv.get(buildUserNoteKey(ctx, noteId), "json");
  if (raw === null) {
    return null;
  }
  const parsed = noteSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export async function saveTenantNote(
  kv: KVNamespace,
  ctx: Pick<TenantContext, "orgId" | "userId">,
  note: Note,
): Promise<string> {
  const key = buildUserNoteKey(ctx, note.id);
  const { body: _body, ...metadata } = note;
  await kv.put(key, JSON.stringify(note), { metadata });
  return key;
}
