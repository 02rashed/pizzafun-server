import { Router } from "express";
import { getDb } from "../lib/db.js";
import { ok, fail, parsePagination, pagedResult, escapeRegExp, roundMoney } from "../lib/http.js";
import { authenticateJWT, requireRole, requireVendor, requireAdmin } from "../middleware/auth.js";
import { findProductById } from "../lib/products.js";
import { ObjectId } from "mongodb";

const router = Router();

function serializeOrder(doc) {
  if (!doc) return null;
  return { ...doc, _id: String(doc._id) };
}

function orderIdQuery(id) {
  const clauses = [{ _id: id }];
  if (typeof id === "string" && /^[0-9a-fA-F]{24}$/.test(id)) {
    clauses.push({ _id: new ObjectId(id) });
  }
  return clauses.length > 1 ? { $or: clauses } : clauses[0];
}

// Place an order. Prices/totals are always computed from the MongoDB product;
// the client-sent price/total are ignored. No real online payment is taken.
router.post("/api/orders", authenticateJWT, requireRole("user", "admin"), async (req, res, next) => {
  try {
    const body = req.body || {};
    const quantity = Number.parseInt(body.quantity, 10) || 1;
    if (!body.productId || !Number.isInteger(quantity) || quantity < 1 || quantity > 50) {
      return fail(res, 400, "A valid product and a quantity between 1 and 50 are required");
    }
    const db = await getDb();
    const product = await findProductById(db, body.productId);
    if (!product || product.status !== "approved" || product.available === false) {
      return fail(res, 404, "Product not found");
    }
    let size = null;
    if (body.size !== undefined && body.size !== null && body.size !== "") {
      size = Number(body.size);
      const allowed = Array.isArray(product.sizes) ? product.sizes.map(Number) : [];
      if (!allowed.includes(size)) return fail(res, 400, "Selected size is not available for this product");
    }
    const unitPrice = roundMoney(Number(product.price));
    const now = new Date();
    const doc = {
      customerId: req.user._id,
      customerName: req.user.name,
      customerEmail: req.user.email,
      productId: String(product._id),
      productName: product.name,
      productImage: product.image,
      vendorId: String(product.vendorId),
      vendorName: product.vendorName || "",
      vendorEmail: product.vendorEmail || "",
      unitPrice,
      quantity,
      size,
      totalAmount: roundMoney(unitPrice * quantity),
      status: "pending",
      paymentType: "demo",
      paymentStatus: "demo_unpaid",
      paymentNote: "Demo Payment — no real online payment is taken for customer orders",
      createdAt: now,
      updatedAt: now,
    };
    const result = await db.collection("orders").insertOne(doc);
    const created = await db.collection("orders").findOne(orderIdQuery(String(result.insertedId)));
    return ok(res, serializeOrder(created), "Order placed (Demo Payment — pay on delivery)", 201);
  } catch (err) {
    return next(err);
  }
});

// Customer's own orders.
router.get("/api/orders/mine", authenticateJWT, requireRole("user", "admin"), async (req, res, next) => {
  try {
    const db = await getDb();
    const filter = { customerId: req.user._id };
    if (req.query.status) filter.status = req.query.status;
    const docs = await db.collection("orders").find(filter).sort({ createdAt: -1 }).toArray();
    return ok(res, docs.map(serializeOrder));
  } catch (err) {
    return next(err);
  }
});

async function conditionalTransition(db, filter, allowedFrom, toStatus) {
  const result = await db.collection("orders").updateOne(
    { ...filter, status: { $in: allowedFrom } },
    { $set: { status: toStatus, updatedAt: new Date() } }
  );
  return result.modifiedCount === 1;
}

// Customer cancels own eligible order.
router.patch("/api/orders/mine/:id/cancel", authenticateJWT, requireRole("user", "admin"), async (req, res, next) => {
  try {
    const db = await getDb();
    const filter = { ...orderIdQuery(req.params.id), customerId: req.user._id };
    const done = await conditionalTransition(db, filter, ["pending", "accepted"], "cancelled");
    if (!done) {
      const existing = await db.collection("orders").findOne(filter);
      return existing ? fail(res, 409, "This order can no longer be cancelled") : fail(res, 404, "Order not found");
    }
    const fresh = await db.collection("orders").findOne(orderIdQuery(req.params.id));
    return ok(res, serializeOrder(fresh), "Order cancelled");
  } catch (err) {
    return next(err);
  }
});

// Vendor incoming orders (only orders for this vendor's products).
router.get("/api/orders/incoming", authenticateJWT, requireVendor, async (req, res, next) => {
  try {
    const db = await getDb();
    const filter = { vendorId: req.user._id };
    if (req.query.status) filter.status = req.query.status;
    if (req.query.search) {
      const rx = new RegExp(escapeRegExp(req.query.search), "i");
      filter.$or = [{ customerName: rx }, { customerEmail: rx }, { productName: rx }];
    }
    const docs = await db.collection("orders").find(filter).sort({ createdAt: -1 }).toArray();
    return ok(res, docs.map(serializeOrder));
  } catch (err) {
    return next(err);
  }
});

const VENDOR_TRANSITIONS = {
  accept: { from: ["pending"], to: "accepted", message: "Order accepted" },
  cancel: { from: ["pending", "accepted"], to: "cancelled", message: "Order cancelled" },
  complete: { from: ["accepted"], to: "completed", message: "Order completed" },
};

router.patch("/api/orders/incoming/:id/:action", authenticateJWT, requireVendor, async (req, res, next) => {
  try {
    const transition = VENDOR_TRANSITIONS[req.params.action];
    if (!transition) return fail(res, 400, "Invalid order action");
    const db = await getDb();
    const filter = { ...orderIdQuery(req.params.id), vendorId: req.user._id };
    const done = await conditionalTransition(db, filter, transition.from, transition.to);
    if (!done) {
      const existing = await db.collection("orders").findOne(filter);
      return existing
        ? fail(res, 409, `Order cannot be ${req.params.action}ed from its current status`)
        : fail(res, 404, "Order not found");
    }
    const fresh = await db.collection("orders").findOne(orderIdQuery(req.params.id));
    return ok(res, serializeOrder(fresh), transition.message);
  } catch (err) {
    return next(err);
  }
});

// Admin: all orders.
router.get("/api/admin/orders", authenticateJWT, requireAdmin, async (req, res, next) => {
  try {
    const db = await getDb();
    const { page, limit, skip } = parsePagination(req.query, { defaultLimit: 20 });
    const filter = {};
    if (req.query.status) filter.status = req.query.status;
    if (req.query.search) {
      const rx = new RegExp(escapeRegExp(req.query.search), "i");
      filter.$or = [{ customerName: rx }, { customerEmail: rx }, { vendorName: rx }, { productName: rx }];
    }
    const coll = db.collection("orders");
    const [docs, total] = await Promise.all([
      coll.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
      coll.countDocuments(filter),
    ]);
    return ok(res, pagedResult(docs.map(serializeOrder), total, { page, limit }));
  } catch (err) {
    return next(err);
  }
});

export default router;
