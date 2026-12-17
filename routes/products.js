import { Router } from "express";
import { getDb } from "../lib/db.js";
import { ok, fail, parsePagination, pagedResult, escapeRegExp } from "../lib/http.js";
import { authenticateJWT, requireVendor, requireAdmin, requirePremium } from "../middleware/auth.js";
import {
  serializeProduct, findProductById, validateProduct,
  PRODUCT_CATEGORIES, PRODUCT_STATUSES,
} from "../lib/products.js";

const router = Router();

function sortSpec(sort) {
  switch (sort) {
    case "price_asc": return { price: 1 };
    case "price_desc": return { price: -1 };
    case "name_asc": return { name: 1 };
    case "newest":
    default: return { createdAt: -1 };
  }
}

function buildPublicFilter(query) {
  const filter = { status: "approved", available: { $ne: false } };
  if (query.category && PRODUCT_CATEGORIES.includes(query.category)) {
    filter.category = query.category;
  }
  const min = Number(query.minPrice);
  const max = Number(query.maxPrice);
  if (Number.isFinite(min) && query.minPrice) filter.price = { ...filter.price, $gte: min };
  if (Number.isFinite(max) && query.maxPrice) filter.price = { ...filter.price, $lte: max };
  if (query.search) {
    const rx = new RegExp(escapeRegExp(query.search), "i");
    filter.$or = [{ name: rx }, { description: rx }];
  }
  return filter;
}

// Create product (vendor + Premium enforced on the server from MongoDB).
router.post("/api/products", authenticateJWT, requirePremium, async (req, res, next) => {
  try {
    const { value, errors } = validateProduct(req.body || {});
    if (errors.length) return fail(res, 400, errors.join(". "));
    const db = await getDb();
    const now = new Date();
    const doc = {
      ...value,
      sizes: value.sizes,
      vendorId: req.user._id,
      vendorName: req.user.name,
      vendorEmail: req.user.email,
      status: "pending",
      available: value.available !== false,
      createdAt: now,
      updatedAt: now,
    };
    const result = await db.collection("products").insertOne(doc);
    const created = await findProductById(db, result.insertedId);
    return ok(res, serializeProduct(created), "Product submitted for approval", 201);
  } catch (err) {
    return next(err);
  }
});

// Public approved products with search/filter/sort/pagination.
router.get("/api/products/public", async (req, res, next) => {
  try {
    const db = await getDb();
    const { page, limit, skip } = parsePagination(req.query);
    const filter = buildPublicFilter(req.query);
    const coll = db.collection("products");
    const [docs, total] = await Promise.all([
      coll.find(filter).sort(sortSpec(req.query.sort)).skip(skip).limit(limit).toArray(),
      coll.countDocuments(filter),
    ]);
    return ok(res, pagedResult(docs.map(serializeProduct), total, { page, limit }));
  } catch (err) {
    return next(err);
  }
});

// Vendor's own products.
router.get("/api/products/mine", authenticateJWT, requireVendor, async (req, res, next) => {
  try {
    const db = await getDb();
    const docs = await db
      .collection("products")
      .find({ vendorId: req.user._id })
      .sort({ createdAt: -1 })
      .toArray();
    return ok(res, docs.map(serializeProduct));
  } catch (err) {
    return next(err);
  }
});

// Admin: all products / pending approvals queue.
router.get("/api/admin/products", authenticateJWT, requireAdmin, async (req, res, next) => {
  try {
    const db = await getDb();
    const { page, limit, skip } = parsePagination(req.query, { defaultLimit: 20 });
    const filter = {};
    if (req.query.status && PRODUCT_STATUSES.includes(req.query.status)) filter.status = req.query.status;
    if (req.query.search) {
      const rx = new RegExp(escapeRegExp(req.query.search), "i");
      filter.$or = [{ name: rx }, { vendorName: rx }, { vendorEmail: rx }];
    }
    const coll = db.collection("products");
    const [docs, total] = await Promise.all([
      coll.find(filter).sort(sortSpec(req.query.sort)).skip(skip).limit(limit).toArray(),
      coll.countDocuments(filter),
    ]);
    return ok(res, pagedResult(docs.map(serializeProduct), total, { page, limit }));
  } catch (err) {
    return next(err);
  }
});

router.get("/api/admin/products/pending", authenticateJWT, requireAdmin, async (req, res, next) => {
  try {
    const db = await getDb();
    const docs = await db
      .collection("products")
      .find({ status: "pending" })
      .sort({ createdAt: 1 })
      .toArray();
    return ok(res, docs.map(serializeProduct));
  } catch (err) {
    return next(err);
  }
});

async function reviewProduct(req, res, next, status) {
  try {
    const db = await getDb();
    const product = await findProductById(db, req.params.id);
    if (!product) return fail(res, 404, "Product not found");
    const update = {
      status,
      reviewedAt: new Date(),
      reviewedBy: req.user._id,
      updatedAt: new Date(),
    };
    if (status === "rejected") {
      update.rejectionReason = typeof req.body?.reason === "string" ? req.body.reason.slice(0, 500) : "";
    } else {
      update.rejectionReason = "";
    }
    await db.collection("products").updateOne({ _id: product._id }, { $set: update });
    const fresh = await findProductById(db, req.params.id);
    return ok(res, serializeProduct(fresh), status === "approved" ? "Product approved" : "Product rejected");
  } catch (err) {
    return next(err);
  }
}

router.patch("/api/admin/products/:id/approve", authenticateJWT, requireAdmin, (req, res, next) =>
  reviewProduct(req, res, next, "approved")
);
router.patch("/api/admin/products/:id/reject", authenticateJWT, requireAdmin, (req, res, next) =>
  reviewProduct(req, res, next, "rejected")
);

// Product details: approved is public; anything else only owner vendor or admin.
router.get("/api/products/:id", async (req, res, next) => {
  try {
    const db = await getDb();
    const product = await findProductById(db, req.params.id);
    if (!product) return fail(res, 404, "Product not found");
    if (product.status === "approved" && product.available !== false) {
      return ok(res, serializeProduct(product));
    }
    // Not public: require a verified JWT and ownership/admin rights.
    const authorization = req.headers.authorization;
    if (!authorization?.startsWith("Bearer ")) return fail(res, 404, "Product not found");
    // Reuse JWT verification by delegating to the auth middleware chain manually.
    return authenticateJWT(req, res, async () => {
      const isOwner = String(product.vendorId) === req.user._id;
      if (!isOwner && req.user.role !== "admin") return fail(res, 404, "Product not found");
      return ok(res, serializeProduct(product));
    });
  } catch (err) {
    return next(err);
  }
});

// Vendor edits own product. Substantive edits to an approved product send it
// back to pending for re-approval. Status can never be set by the vendor.
router.patch("/api/products/:id", authenticateJWT, requireVendor, async (req, res, next) => {
  try {
    const db = await getDb();
    const product = await findProductById(db, req.params.id);
    if (!product) return fail(res, 404, "Product not found");
    if (String(product.vendorId) !== req.user._id) {
      return fail(res, 403, "You can only edit your own products");
    }
    const { value, errors } = validateProduct(req.body || {}, { partial: true });
    if (errors.length) return fail(res, 400, errors.join(". "));

    const substantive = ["name", "description", "price", "category", "image", "sizes"].some(
      (k) => value[k] !== undefined && JSON.stringify(value[k]) !== JSON.stringify(product[k])
    );
    const update = { ...value, updatedAt: new Date() };
    if (substantive && (product.status === "approved" || product.status === "rejected")) {
      update.status = "pending";
      update.reviewedAt = null;
      update.reviewedBy = null;
      update.rejectionReason = "";
    }
    await db.collection("products").updateOne({ _id: product._id }, { $set: update });
    const fresh = await findProductById(db, req.params.id);
    return ok(
      res,
      serializeProduct(fresh),
      update.status === "pending" ? "Product updated and sent for re-approval" : "Product updated"
    );
  } catch (err) {
    return next(err);
  }
});

router.delete("/api/products/:id", authenticateJWT, async (req, res, next) => {
  try {
    const db = await getDb();
    const product = await findProductById(db, req.params.id);
    if (!product) return fail(res, 404, "Product not found");
    const isOwner = String(product.vendorId) === req.user._id;
    if (!isOwner && req.user.role !== "admin") {
      return fail(res, 403, "You can only delete your own products");
    }
    await db.collection("products").deleteOne({ _id: product._id });
    return ok(res, { id: String(product._id) }, "Product deleted");
  } catch (err) {
    return next(err);
  }
});

export default router;
