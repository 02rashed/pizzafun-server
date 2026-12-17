import { ObjectId } from "mongodb";

export const ROLES = ["user", "vendor", "admin"];

// Better Auth stores users in the `user` collection with an ObjectId _id.
// Legacy/existing documents may lack role/premium; normalize on read so a
// missing role means "user" and only an explicit true means Premium.
export function normalizeUser(doc) {
  if (!doc) return null;
  return {
    ...doc,
    _id: String(doc._id),
    id: String(doc._id),
    role: ROLES.includes(doc.role) ? doc.role : "user",
    premium: doc.premium === true,
    image: doc.image || null,
  };
}

// Safe shape for API responses: never expose password/account/session data.
export function publicUser(doc) {
  const u = normalizeUser(doc);
  if (!u) return null;
  return {
    id: u.id,
    _id: u._id,
    name: u.name || "",
    email: u.email || "",
    image: u.image,
    emailVerified: u.emailVerified === true,
    role: u.role,
    premium: u.premium,
    createdAt: u.createdAt || null,
    updatedAt: u.updatedAt || null,
  };
}

export function userIdQuery(id) {
  const clauses = [{ _id: id }];
  if (typeof id === "string" && /^[0-9a-fA-F]{24}$/.test(id)) {
    clauses.push({ _id: new ObjectId(id) });
  }
  return clauses.length > 1 ? { $or: clauses } : clauses[0];
}

export async function findUserById(db, id) {
  if (!id) return null;
  return db.collection("user").findOne(userIdQuery(String(id)));
}

export async function findUserByEmail(db, email) {
  if (!email) return null;
  return db.collection("user").findOne({ email: String(email).toLowerCase() });
}
