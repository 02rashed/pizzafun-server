import { Router } from "express";
import { getDb } from "../lib/db.js";
import { ok } from "../lib/http.js";
import { authenticateJWT, requireAdmin } from "../middleware/auth.js";

const router = Router();

async function adminStats(db) {
  const users = db.collection("user");
  const [totalUsers, vendors, customers, admins, premiumVendors, pendingProducts, approvedProducts, totalProducts, totalOrders, pendingOrders, completedOrders] =
    await Promise.all([
      users.countDocuments(),
      users.countDocuments({ role: "vendor" }),
      users.countDocuments({ role: { $in: ["user", null] } }),
      users.countDocuments({ role: "admin" }),
      users.countDocuments({ role: "vendor", premium: true }),
      db.collection("products").countDocuments({ status: "pending" }),
      db.collection("products").countDocuments({ status: "approved" }),
      db.collection("products").countDocuments(),
      db.collection("orders").countDocuments(),
      db.collection("orders").countDocuments({ status: "pending" }),
      db.collection("orders").countDocuments({ status: "completed" }),
    ]);
  const payments = await db.collection("payments").find({ paymentStatus: "paid" }).toArray();
  const revenueCents = payments.reduce((sum, p) => sum + (p.amountCents || 0), 0);
  return {
    totalUsers, vendors, customers, admins, premiumVendors,
    totalProducts, pendingProducts, approvedProducts,
    totalOrders, pendingOrders, completedOrders,
    totalPayments: payments.length, revenueCents,
  };
}

router.get("/api/admin/stats", authenticateJWT, requireAdmin, async (req, res, next) => {
  try {
    return ok(res, await adminStats(await getDb()));
  } catch (err) {
    return next(err);
  }
});

// Role-based dashboard statistics from real MongoDB data.
router.get("/api/dashboard/stats", authenticateJWT, async (req, res, next) => {
  try {
    const db = await getDb();
    const userId = req.user._id;

    if (req.user.role === "admin") {
      return ok(res, { role: "admin", ...await adminStats(db) });
    }

    if (req.user.role === "vendor") {
      const ordersColl = db.collection("orders");
      const [totalProducts, approvedProducts, pendingProducts, rejectedProducts, totalIncomingOrders, pendingOrders, acceptedOrders, cancelledOrders, completedOrders] =
        await Promise.all([
          db.collection("products").countDocuments({ vendorId: userId }),
          db.collection("products").countDocuments({ vendorId: userId, status: "approved" }),
          db.collection("products").countDocuments({ vendorId: userId, status: "pending" }),
          db.collection("products").countDocuments({ vendorId: userId, status: "rejected" }),
          ordersColl.countDocuments({ vendorId: userId }),
          ordersColl.countDocuments({ vendorId: userId, status: "pending" }),
          ordersColl.countDocuments({ vendorId: userId, status: "accepted" }),
          ordersColl.countDocuments({ vendorId: userId, status: "cancelled" }),
          ordersColl.countDocuments({ vendorId: userId, status: "completed" }),
        ]);
      const recentOrders = await ordersColl
        .find({ vendorId: userId })
        .sort({ createdAt: -1 })
        .limit(5)
        .toArray();
      return ok(res, {
        role: "vendor",
        premium: req.user.premium,
        totalProducts, approvedProducts, pendingProducts, rejectedProducts,
        totalIncomingOrders, pendingOrders, acceptedOrders, cancelledOrders, completedOrders,
        recentOrders: recentOrders.map((o) => ({ ...o, _id: String(o._id) })),
      });
    }

    const ordersColl = db.collection("orders");
    const [totalOrders, pendingOrders, acceptedOrders, cancelledOrders, completedOrders] =
      await Promise.all([
        ordersColl.countDocuments({ customerId: userId }),
        ordersColl.countDocuments({ customerId: userId, status: "pending" }),
        ordersColl.countDocuments({ customerId: userId, status: "accepted" }),
        ordersColl.countDocuments({ customerId: userId, status: "cancelled" }),
        ordersColl.countDocuments({ customerId: userId, status: "completed" }),
      ]);
    const recentOrders = await ordersColl
      .find({ customerId: userId })
      .sort({ createdAt: -1 })
      .limit(5)
      .toArray();
    return ok(res, {
      role: "user",
      totalOrders, pendingOrders, acceptedOrders, cancelledOrders, completedOrders,
      recentOrders: recentOrders.map((o) => ({ ...o, _id: String(o._id) })),
    });
  } catch (err) {
    return next(err);
  }
});

export default router;
