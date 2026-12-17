import "dotenv/config";
import { connectDB, closeDB } from "../lib/db.js";

// One-time, idempotent migration of the seeded `pizzaCollection` documents
// into the marketplace `products` collection. The legacy collection is left
// untouched. Re-running skips documents whose legacyId already migrated.
async function main() {
  const db = await connectDB();
  const legacy = await db.collection("pizzaCollection").find({}).toArray();
  let inserted = 0;
  let skipped = 0;

  for (const doc of legacy) {
    const legacyId = doc.id || String(doc._id);
    const exists = await db.collection("products").findOne({ legacyId });
    if (exists) {
      skipped += 1;
      continue;
    }
    const legacySizes = Array.isArray(doc.sizes) ? doc.sizes : [];
    const medium =
      legacySizes.find((s) => typeof s?.size === "string" && s.size.includes('12"')) ||
      legacySizes[0];
    const price = Number(medium?.price) || 0;
    const now = new Date();

    await db.collection("products").insertOne({
      name: doc.name,
      description: doc.description,
      price,
      category: "Pizza",
      legacyCategory: doc.category || null,
      image: doc.image,
      sizes: [6, 8, 12],
      legacySizes,
      alt: doc.alt || null,
      crust: doc.crust || null,
      toppings: doc.toppings || [],
      legacyId,
      vendorId: "seed-pizzafun-kitchen",
      vendorName: "PizzaFun Kitchen",
      vendorEmail: null,
      status: "approved",
      available: doc.available !== false,
      source: "pizzaCollection",
      createdAt: doc.createdAt ? new Date(doc.createdAt) : now,
      updatedAt: now,
    });
    inserted += 1;
  }

  console.log(`Migration complete: inserted=${inserted} skipped=${skipped} totalLegacy=${legacy.length}`);
  await closeDB();
}

main().catch(async (err) => {
  console.error("Migration failed:", err.message);
  await closeDB().catch(() => {});
  process.exit(1);
});
