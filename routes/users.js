import { Router } from "express";
import { getDb } from "../lib/db.js";
import { ok, fail, parsePagination, pagedResult, escapeRegExp } from "../lib/http.js";
import { authenticateJWT, requireAdmin } from "../middleware/auth.js";
import { publicUser, findUserById } from "../lib/users.js";

const router = Router();

function isHttpsUrl(value) {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

// Current authenticated user (role/premium always from MongoDB).
router.get("/api/users/me", authenticateJWT, async (req, res, next) => {
  try {
    return ok(res, publicUser(req.user));
  } catch (err) {
    return next(err);
  }
});

router.get("/api/users/profile", authenticateJWT, async (req, res) => {
  return ok(res, publicUser(req.user));
});

// Update only permitted profile fields. role/premium/email are never accepted here.
router.patch("/api/users/profile", authenticateJWT, async (req, res, next) => {
  try {
    const body = req.body || {};
    const update = {};
    if (body.name !== undefined) {
      const name = typeof body.name === "string" ? body.name.trim() : "";
      if (name.length < 2 || name.length > 80) {
        return fail(res, 400, "Name must be 2–80 characters");
      }
      update.name = name;
    }
    if (body.image !== undefined) {
      if (body.image === null || body.image === "") {
        update.image = null;
      } else if (typeof body.image === "string" && isHttpsUrl(body.image) && body.image.length <= 2048) {
        update.image = body.image;
      } else {
        return fail(res, 400, "Profile image must be an https image URL");
      }
    }
    if (Object.keys(update).length === 0) {
      return fail(res, 400, "Nothing to update");
    }
    const db = await getDb();
    update.updatedAt = new Date();
    await db.collection("user").updateOne({ _id: req.user._id }, { $set: update });
    const fresh = await findUserById(db, req.user._id);
    return ok(res, publicUser(fresh), "Profile updated");
  } catch (err) {
    return next(err);
  }
});

// ---- Admin user management ----
router.get("/api/admin/users", authenticateJWT, requireAdmin, async (req, res, next) => {
  try {
    const db = await getDb();
    const { page, limit, skip } = parsePagination(req.query, { defaultLimit: 20 });
    const filter = {};
    if (req.query.role) filter.role = req.query.role;
    if (req.query.premium === "true") filter.premium = true;
    if (req.query.premium === "false") filter.premium = { $ne: true };
    if (req.query.search) {
      const rx = new RegExp(escapeRegExp(req.query.search), "i");
      filter.$or = [{ name: rx }, { email: rx }];
    }
    const coll = db.collection("user");
    const [docs, total] = await Promise.all([
      coll.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
      coll.countDocuments(filter),
    ]);
    return ok(res, pagedResult(docs.map(publicUser), total, { page, limit }));
  } catch (err) {
    return next(err);
  }
});

router.get("/api/admin/users/:id", authenticateJWT, requireAdmin, async (req, res, next) => {
  try {
    const db = await getDb();
    const user = await findUserById(db, req.params.id);
    if (!user) return fail(res, 404, "User not found");
    const [productCount, orderCount] = await Promise.all([
      db.collection("products").countDocuments({ vendorId: String(user._id) }),
      db.collection("orders").countDocuments({
        $or: [{ customerId: String(user._id) }, { vendorId: String(user._id) }],
      }),
    ]);
    return ok(res, { ...publicUser(user), productCount, orderCount });
  } catch (err) {
    return next(err);
  }
});

export default router;
