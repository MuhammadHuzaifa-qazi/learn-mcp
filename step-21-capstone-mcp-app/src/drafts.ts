import { DurableObject } from "cloudflare:workers";
import { z } from "zod";
import { reorder } from "./schemas";

export class InventoryDraft extends DurableObject<Cloudflare.Env> {
  async readDraft() {
    return (await this.ctx.storage.get<z.infer<typeof reorder>>("draft")) ?? null;
  }

  async saveDraft(value: z.infer<typeof reorder>) {
    const draft = reorder.parse(value);
    await this.ctx.storage.put("draft", draft);
    return draft;
  }

  async reserveWrite() {
    return this.ctx.storage.transaction(async (storage) => {
      const minute = Math.floor(Date.now() / 60000);
      const previous = await storage.get<{ minute: number; count: number }>("writes");
      const count = previous?.minute === minute ? previous.count : 0;
      if (count >= 12) return false;
      await storage.put("writes", { minute, count: count + 1 });
      return true;
    });
  }
}
