import "dotenv/config";
import express from "express";
import cors from "cors";
import { connectDB, closeDB } from "./lib/db.js";
import { ensureIndexes } from "./lib/indexes.js";
import { fail } from "./lib/http.js";
import usersRouter from "./routes/users.js";
import statsRouter from "./routes/stats.js";
import productsRouter from "./routes/products.js";
import ordersRouter from "./routes/orders.js";
import stripeRouter from "./routes/stripe.js";
import uploadsRouter from "./routes/uploads.js";

const app = express();
const PORT = process.env.PORT || 5000;

function allowedOrigins() {
  const fromEnv = (process.env.FRONTEND_URL || "http://localhost:3000")
    .split(",")
    // Browsers send Origin without a trailing slash
    // ("https://example.com"), so a FRONTEND_URL copied with one
    // ("https://example.com/") must be normalized or CORS rejects every
    // browser request.
    .map((s) => s.trim().replace(/\/+$/, ""))
    .filter(Boolean);
  return fromEnv;
}

app.use(
  cors({
    origin(origin, callback) {
      if (!origin) return callback(null, true);
      const allowed = allowedOrigins();
      const isLocalDevOrigin =
        process.env.NODE_ENV !== "production" &&
        /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
      if (allowed.includes(origin) || isLocalDevOrigin) return callback(null, true);
      const corsError = new Error("Origin not allowed by CORS");
      corsError.status = 403;
      return callback(corsError);
    },
    methods: ["GET", "POST", "PATCH", "PUT", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
    credentials: false,
  })
);

app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: true }));

// Indexes are ensured lazily exactly once per process/instance. On a
// persistent server start() below also ensures them before listening; on
// Vercel serverless there is no startup hook, so the first request warms
// this cached promise instead. A failed attempt clears the cache (only if
// it is still the active promise) so the next request can retry.
let indexesPromise = null;
async function ensureIndexesOnce() {
  if (!indexesPromise) {
    indexesPromise = (async () => {
      const db = await connectDB();
      await ensureIndexes(db);
    })();
    indexesPromise.catch(() => {
      indexesPromise = null;
    });
  }
  return indexesPromise;
}

app.use(async (req, res, next) => {
  try {
    await ensureIndexesOnce();
    return next();
  } catch (err) {
    return next(err);
  }
});

app.get("/", (req, res) => {
  res.json({ success: true, message: "PizzaFun Express server is running", data: { status: "ok" } });
});

app.get("/api/hello", (req, res) => {
  res.json({ success: true, message: "Hello from Express server!", data: {} });
});

// Legacy endpoint preserved from the original server: now serves only
// approved, available products (the old unauthenticated POST was removed).
app.get("/pizzaCollection", async (req, res, next) => {
  try {
    const db = await connectDB();
    const docs = await db
      .collection("products")
      .find({ status: "approved", available: { $ne: false } })
      .sort({ createdAt: -1 })
      .toArray();
    res.json(docs.map((d) => ({ ...d, _id: String(d._id) })));
  } catch (err) {
    return next(err);
  }
});

app.use(usersRouter);
app.use(statsRouter);
app.use(productsRouter);
app.use(ordersRouter);
app.use(stripeRouter);
app.use(uploadsRouter);

app.use((req, res) => fail(res, 404, "Route not found"));

app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  const status = err.status && Number.isInteger(err.status) ? err.status : 500;
  if (status >= 500) {
    console.error("Server error:", err.message);
    return fail(res, 500, "Internal server error");
  }
  return fail(res, status, err.message || "Request failed");
});

let server = null;
let shuttingDown = false;

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${signal}, shutting down gracefully...`);
  try {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    await closeDB();
    console.log("MongoDB client closed during shutdown");
  } catch (err) {
    console.error("Error during shutdown:", err.message);
  } finally {
    process.exit(0);
  }
}

async function start() {
  const db = await connectDB();
  await ensureIndexes(db);
  server = app.listen(PORT, () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

// Persistent mode (local dev / Render / Railway / VPS): connect, ensure
// indexes, then listen, with graceful shutdown closing the MongoClient once.
// Vercel serverless mode: Vercel invokes the exported app as a function —
// do NOT listen, install signal handlers, or exit the process. DB
// connections and indexes initialize lazily per warm instance (see
// ensureIndexesOnce above and lib/db.js).
const isVercel = Boolean(process.env.VERCEL);

if (!isVercel) {
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  start().catch((err) => {
    console.error("Failed to start server:", err.message);
    process.exit(1);
  });
}

export default app;
