import { MongoClient } from "mongodb";

// One MongoClient singleton per Express process. The client is created lazily,
// its connect() promise is cached, and a failed attempt clears the cached
// promise (only if it is still the active one) so a later call can retry with
// a fresh client instead of reusing a permanently rejected promise.
// The client is only ever closed during graceful process shutdown in index.js
// — never after an individual request.
let cachedClient = null;
let cachedDb = null;
let cachedPromise = null;
let lastOkAt = 0;

function mongoUri() {
  return process.env.MONGODB_URI || process.env.MONGO_URI || "";
}

export async function connectDB() {
  if (cachedDb && cachedClient) {
    // Re-verify stale connections (at most one ping per 10s). If the
    // topology died (driver-closed after a failed connect, freeze/thaw on
    // serverless, ...), its operations throw MongoTopologyClosedError
    // forever — discard that client and fall through to create a fresh one
    // instead of serving a poisoned singleton.
    if (Date.now() - lastOkAt <= 10000) return cachedDb;
    try {
      await cachedDb.command({ ping: 1 }, { timeoutMS: 5000 });
      lastOkAt = Date.now();
      return cachedDb;
    } catch {
      const dead = cachedClient;
      cachedClient = null;
      cachedDb = null;
      cachedPromise = null;
      lastOkAt = 0;
      await dead.close().catch(() => {});
    }
  }
  if (cachedPromise) return cachedPromise;

  const uri = mongoUri();
  if (!uri) {
    const err = new Error("MONGODB_URI is not configured on the Express server");
    err.status = 500;
    throw err;
  }

  const promise = (async () => {
    const client = new MongoClient(uri, {
      // Smaller pool per instance on Vercel serverless (many instances may
      // run in parallel against the same Atlas cluster); larger for the
      // single persistent local/production process.
      maxPoolSize: process.env.VERCEL ? 5 : 10,
      minPoolSize: 0,
      maxIdleTimeMS: 60000,
      serverSelectionTimeoutMS: 15000,
      retryWrites: true,
    });
    try {
      await client.connect();
    } catch (err) {
      // This client never became the reusable pooled client, so closing it
      // here is correct and does not affect any other request.
      await client.close().catch(() => {});
      throw err;
    }
    cachedClient = client;
    cachedDb = client.db(process.env.MONGODB_DATABASE || "pizzahub");
    lastOkAt = Date.now();
    return cachedDb;
  })();

  cachedPromise = promise;
  try {
    return await promise;
  } catch (err) {
    if (cachedPromise === promise) {
      cachedPromise = null;
      cachedClient = null;
      cachedDb = null;
      lastOkAt = 0;
    }
    throw err;
  }
}

export async function getDb() {
  return connectDB();
}

export async function closeDB() {
  if (cachedPromise) {
    try {
      await cachedPromise;
    } catch {
      // Already handled by the connectDB caller; shutdown continues.
    }
  }
  const client = cachedClient;
  cachedClient = null;
  cachedDb = null;
  cachedPromise = null;
  lastOkAt = 0;
  if (client) await client.close();
}
