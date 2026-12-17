import { ObjectId } from "mongodb";
import { roundMoney } from "./http.js";

export const PRODUCT_CATEGORIES = ["Pizza", "Chotpoti", "Fuska", "Sides", "Drinks"];
export const PRODUCT_SIZES = [6, 8, 12];
export const PRODUCT_STATUSES = ["pending", "approved", "rejected"];

export function serializeProduct(doc) {
  if (!doc) return null;
  return {
    ...doc,
    _id: String(doc._id),
    vendorId: doc.vendorId != null ? String(doc.vendorId) : doc.vendorId,
    price: typeof doc.price === "number" ? doc.price : Number(doc.price) || 0,
  };
}

export function productIdQuery(id) {
  const clauses = [{ _id: id }];
  if (typeof id === "string" && /^[0-9a-fA-F]{24}$/.test(id)) {
    clauses.push({ _id: new ObjectId(id) });
  }
  return clauses.length > 1 ? { $or: clauses } : clauses[0];
}

export async function findProductById(db, id) {
  if (!id) return null;
  return db.collection("products").findOne(productIdQuery(String(id)));
}

function isHttpsUrl(value) {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

// Validates (or partially validates) a product payload. Returns {value, errors}.
export function validateProduct(body = {}, { partial = false } = {}) {
  const errors = [];
  const value = {};
  const has = (k) => body[k] !== undefined;

  if (!partial || has("name")) {
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (name.length < 2 || name.length > 120) errors.push("Product name must be 2–120 characters");
    else value.name = name;
  }
  if (!partial || has("description")) {
    const description = typeof body.description === "string" ? body.description.trim() : "";
    if (description.length < 10 || description.length > 1000) {
      errors.push("Description must be 10–1000 characters");
    } else value.description = description;
  }
  if (!partial || has("price")) {
    const price = Number(body.price);
    if (!Number.isFinite(price) || price <= 0 || price > 100000) {
      errors.push("Price must be a positive amount");
    } else value.price = roundMoney(price);
  }
  if (!partial || has("category")) {
    if (!PRODUCT_CATEGORIES.includes(body.category)) {
      errors.push(`Category must be one of: ${PRODUCT_CATEGORIES.join(", ")}`);
    } else value.category = body.category;
  }
  if (!partial || has("image")) {
    if (typeof body.image !== "string" || !isHttpsUrl(body.image)) {
      errors.push("Product image must be an https image URL");
    } else value.image = body.image;
  }
  if (has("sizes")) {
    const raw = Array.isArray(body.sizes) ? body.sizes : [];
    const sizes = [...new Set(raw.map((s) => Number(s)))].filter((s) =>
      PRODUCT_SIZES.includes(s)
    );
    if (raw.length === 0 || sizes.length !== raw.length) {
      errors.push("Sizes must be a selection from 6, 8 and 12");
    } else value.sizes = sizes.sort((a, b) => a - b);
  } else if (!partial) {
    value.sizes = [6, 8, 12];
  }
  if (has("available")) value.available = body.available === true;

  return { value, errors };
}
