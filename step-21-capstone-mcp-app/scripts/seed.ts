import { withInventory } from "../src/inventory.ts";
import { seedCompany } from "./seed-data.ts";

const owner = process.env.INVENTORY_OWNER_DATABASE_URL;
const [, , first, second] = process.argv;
if (!owner || !first || first === second || ![first, ...(second ? [second] : [])].every((id) => /^[A-Za-z0-9_-]{1,100}$/.test(id))) {
  throw new Error("Set the isolated owner DSN and supply one or two distinct D1 organization IDs.");
}
try {
  await withInventory(owner, { orgId: first }, async (client) => {
    await seedCompany(client, first, 6);
    if (second) await seedCompany(client, second, 42);
  });
  console.log(`Seeded ${second ? "two Inventory demo companies" : "one Inventory demo company"}.`);
} catch {
  console.error("Inventory demo seed failed. Check the branch and migration history.");
  process.exitCode = 1;
}
