export async function ensureIndexes(db) {
  await db.collection("products").createIndex({ status: 1, createdAt: -1 });
  await db.collection("products").createIndex({ vendorId: 1, status: 1, createdAt: -1 });
  await db.collection("products").createIndex(
    { legacyId: 1 },
    { unique: true, sparse: true, name: "legacyId_unique" }
  );
  await db.collection("orders").createIndex({ customerId: 1, createdAt: -1 });
  await db.collection("orders").createIndex({ vendorId: 1, status: 1, createdAt: -1 });
  await db.collection("orders").createIndex({ status: 1, createdAt: -1 });
  await db.collection("payments").createIndex(
    { stripeSessionId: 1 },
    { unique: true, name: "stripeSessionId_unique" }
  );
  await db.collection("payments").createIndex({ userId: 1, createdAt: -1 });
}
