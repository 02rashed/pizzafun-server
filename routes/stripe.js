import { Router } from "express";
import Stripe from "stripe";
import { ObjectId } from "mongodb";
import { getDb } from "../lib/db.js";
import { ok, fail, parsePagination, pagedResult, escapeRegExp } from "../lib/http.js";
import { authenticateJWT, requireVendor, requireAdmin } from "../middleware/auth.js";
import { publicUser, findUserById } from "../lib/users.js";

// NO Stripe webhooks anywhere in this project. Premium is activated only
// after the Express server independently retrieves and verifies the real
// Checkout Session from Stripe (see POST /api/stripe/verify-payment).

const router = Router();

let stripe = null;
function getStripe() {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) return null;
  if (!stripe) stripe = new Stripe(key);
  return stripe;
}

function priceId() {
  return process.env.STRIPE_PRICE_ID || "";
}

function frontendUrl() {
  return (process.env.FRONTEND_URL || "http://localhost:3000").replace(/\/$/, "");
}

// Create a one-time Premium Checkout Session for the authenticated vendor.
// User id/email always come from the verified JWT + MongoDB, never the client.
router.post("/api/stripe/create-checkout-session", authenticateJWT, requireVendor, async (req, res, next) => {
  try {
    const s = getStripe();
    const pid = priceId();
    if (!s || !pid) return fail(res, 500, "Stripe is not configured on the server");

    if (req.user.premium === true) {
      return fail(res, 400, "Premium is already active for this vendor", { code: "ALREADY_PREMIUM" });
    }

    const successUrl = `${frontendUrl()}/payment/success?session_id={CHECKOUT_SESSION_ID}`;
    const cancelUrl = `${frontendUrl()}/payment/cancel`;

    // 10-minute idempotency window: simultaneous double-clicks reuse one
    // Stripe session instead of creating duplicates.
    const idempotencyKey = `premium-${req.user._id}-${Math.floor(Date.now() / (10 * 60 * 1000))}`;

    const session = await s.checkout.sessions.create(
      {
        mode: "payment",
        customer_email: req.user.email,
        client_reference_id: req.user._id,
        metadata: {
          userId: req.user._id,
          email: req.user.email,
          purpose: "vendor_premium",
        },
        line_items: [{ price: pid, quantity: 1 }],
        success_url: successUrl,
        cancel_url: cancelUrl,
      },
      { idempotencyKey }
    );

    return ok(res, { url: session.url, sessionId: session.id }, "Checkout session created");
  } catch (err) {
    if (err && err.type === "StripeInvalidRequestError") {
      return fail(res, 400, `Stripe rejected the checkout session: ${err.message}`);
    }
    return next(err);
  }
});

// Verify a Checkout Session directly with Stripe and activate Premium.
// Idempotent: the payments collection has a unique index on stripeSessionId.
router.post("/api/stripe/verify-payment", authenticateJWT, requireVendor, async (req, res, next) => {
  try {
    const s = getStripe();
    const pid = priceId();
    if (!s || !pid) return fail(res, 500, "Stripe is not configured on the server");

    const sessionId = typeof req.body?.sessionId === "string" ? req.body.sessionId.trim() : "";
    if (!sessionId || !sessionId.startsWith("cs_")) {
      return fail(res, 400, "A valid Stripe Checkout Session ID is required");
    }

    const session = await s.checkout.sessions.retrieve(sessionId, {
      expand: ["line_items", "payment_intent"],
    });

    // --- Independent verification against Stripe's own records ---
    if (session.mode !== "payment") return fail(res, 400, "Checkout Session is not a payment");
    if (session.payment_status !== "paid") return fail(res, 400, "Payment has not been completed");
    if (session.metadata?.userId !== req.user._id) return fail(res, 403, "Checkout Session belongs to a different user");
    if (session.client_reference_id && session.client_reference_id !== req.user._id) {
      return fail(res, 403, "Checkout Session belongs to a different user");
    }
    const sessionEmail = session.customer_email || session.metadata?.email || "";
    if (sessionEmail && sessionEmail.toLowerCase() !== String(req.user.email).toLowerCase()) {
      return fail(res, 403, "Checkout email does not match the authenticated vendor");
    }

    const lineItems = session.line_items?.data || [];
    if (lineItems.length !== 1) return fail(res, 400, "Checkout Session must contain exactly one item");
    const item = lineItems[0];
    if (item.price?.id !== pid) return fail(res, 400, "Checkout Session used an unexpected Price");
    if (item.quantity !== 1) return fail(res, 400, "Checkout Session quantity must be exactly 1");

    const expectedPrice = await s.prices.retrieve(pid);
    if (session.amount_total !== expectedPrice.unit_amount) {
      return fail(res, 400, "Paid amount does not match the Premium price");
    }
    if (session.currency !== expectedPrice.currency) {
      return fail(res, 400, "Paid currency does not match the Premium price");
    }

    const db = await getDb();
    const payments = db.collection("payments");

    const existing = await payments.findOne({ stripeSessionId: session.id });
    if (existing) {
      const user = await findUserById(db, req.user._id);
      return ok(res, {
        alreadyProcessed: true,
        premium: user?.premium === true,
        payment: serializePayment(existing),
        user: publicUser(user),
      }, "Payment already verified");
    }

    const now = new Date();
    const paymentIntentId =
      typeof session.payment_intent === "object" && session.payment_intent
        ? session.payment_intent.id
        : session.payment_intent || null;

    const paymentDoc = {
      userId: req.user._id,
      userEmail: req.user.email,
      stripeSessionId: session.id,
      stripePaymentIntentId: paymentIntentId,
      priceId: pid,
      amountCents: session.amount_total,
      amount: session.amount_total / 100,
      currency: session.currency,
      paymentStatus: session.payment_status,
      premiumActivated: false,
      duplicateReview: false,
      createdAt: now,
      verifiedAt: now,
    };

    try {
      await payments.insertOne(paymentDoc);
    } catch (err) {
      if (err && err.code === 11000) {
        const raced = await payments.findOne({ stripeSessionId: session.id });
        const user = await findUserById(db, req.user._id);
        return ok(res, {
          alreadyProcessed: true,
          premium: user?.premium === true,
          payment: raced ? serializePayment(raced) : null,
          user: publicUser(user),
        }, "Payment already verified");
      }
      throw err;
    }

    // Already Premium via an earlier, separately paid session: keep this
    // payment record for audit and flag it instead of silently discarding it.
    if (req.user.premium === true) {
      await payments.updateOne(
        { stripeSessionId: session.id },
        { $set: { duplicateReview: true } }
      );
      return ok(res, {
        alreadyPremium: true,
        premium: true,
        duplicateReview: true,
        payment: serializePayment({ ...paymentDoc, duplicateReview: true }),
        user: publicUser(req.user),
      }, "Premium is already active. This extra payment was recorded for admin review.");
    }

    // Atomic conditional activation: only flips premium false -> true.
    const updateResult = await db.collection("user").updateOne(
      { _id: new ObjectId(req.user._id), premium: { $ne: true } },
      {
        $set: {
          premium: true,
          premiumActivatedAt: now,
          stripePremiumSessionId: session.id,
          stripePremiumPaymentIntentId: paymentIntentId,
          updatedAt: now,
        },
      }
    );

    if (updateResult.modifiedCount !== 1) {
      await payments.updateOne(
        { stripeSessionId: session.id },
        { $set: { duplicateReview: true } }
      );
      const user = await findUserById(db, req.user._id);
      return ok(res, {
        alreadyPremium: true,
        premium: true,
        duplicateReview: true,
        payment: serializePayment({ ...paymentDoc, duplicateReview: true }),
        user: publicUser(user),
      }, "Premium is already active. This payment was recorded for admin review.");
    }

    await payments.updateOne(
      { stripeSessionId: session.id },
      { $set: { premiumActivated: true } }
    );

    const user = await findUserById(db, req.user._id);
    return ok(res, {
      premium: true,
      payment: serializePayment({ ...paymentDoc, premiumActivated: true }),
      user: publicUser(user),
    }, "Premium activated");
  } catch (err) {
    if (err && err.code === "resource_missing") {
      return fail(res, 404, "Checkout Session not found");
    }
    if (err && err.type === "StripeInvalidRequestError") {
      return fail(res, 400, `Stripe rejected the request: ${err.message}`);
    }
    return next(err);
  }
});

function serializePayment(doc) {
  if (!doc) return null;
  return { ...doc, _id: String(doc._id) };
}

// Current user's Premium/payment status (also exposes the public price info).
router.get("/api/stripe/payment-status", authenticateJWT, async (req, res, next) => {
  try {
    const db = await getDb();
    const latestPayment = await db
      .collection("payments")
      .find({ userId: req.user._id })
      .sort({ createdAt: -1 })
      .limit(1)
      .toArray();

    let premiumPrice = null;
    const s = getStripe();
    if (s && priceId()) {
      try {
        const p = await s.prices.retrieve(priceId());
        premiumPrice = {
          priceId: p.id,
          amount: (p.unit_amount || 0) / 100,
          amountCents: p.unit_amount,
          currency: p.currency,
        };
      } catch {
        premiumPrice = null;
      }
    }

    return ok(res, {
      premium: req.user.premium === true,
      role: req.user.role,
      premiumPrice,
      latestPayment: latestPayment[0] ? serializePayment(latestPayment[0]) : null,
    });
  } catch (err) {
    return next(err);
  }
});

router.get("/api/stripe/payments/mine", authenticateJWT, requireVendor, async (req, res, next) => {
  try {
    const db = await getDb();
    const docs = await db
      .collection("payments")
      .find({ userId: req.user._id })
      .sort({ createdAt: -1 })
      .toArray();
    return ok(res, docs.map(serializePayment));
  } catch (err) {
    return next(err);
  }
});

// Admin payment records.
router.get("/api/admin/payments", authenticateJWT, requireAdmin, async (req, res, next) => {
  try {
    const db = await getDb();
    const { page, limit, skip } = parsePagination(req.query, { defaultLimit: 20 });
    const filter = {};
    if (req.query.search) {
      const rx = new RegExp(escapeRegExp(req.query.search), "i");
      filter.$or = [{ userEmail: rx }, { userId: rx }, { stripeSessionId: rx }];
    }
    const coll = db.collection("payments");
    const [docs, total] = await Promise.all([
      coll.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
      coll.countDocuments(filter),
    ]);
    return ok(res, pagedResult(docs.map(serializePayment), total, { page, limit }));
  } catch (err) {
    return next(err);
  }
});

export default router;
