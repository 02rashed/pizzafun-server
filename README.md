# PizzaFun Server (Express)

Existing Express backend for all PizzaFun marketplace APIs: products,
orders, Stripe Premium checkout + verification (**no webhooks**), ImgBB
uploads, dashboard stats, and JWT verification.

**Better Auth is intentionally absent from this server.** It only verifies
JWTs issued by the Next.js Better Auth JWT plugin, using `jose` +
`createRemoteJWKSet` against the Next.js JWKS endpoint
(`middleware/auth.js`). Role/Premium are always re-read from MongoDB.

```bash
npm install
npm run migrate:products   # one-time: import legacy pizzaCollection seeds
npm run dev                # node --watch index.js (http://localhost:5000)
npm start                  # production
```

Copy `.env.example` to `.env`. See `../PROJECT_CONTEXT.md` for endpoints,
Stripe/ImgBB configuration, and deployment.

**Vercel:** deploy as its own Vercel project with Root Directory = `server`.
When `VERCEL` env is present the app is exported for serverless invocation
(no `listen()`); DB/index init is lazy per warm instance. Set
`NODE_ENV=production` and allow `0.0.0.0/0` in Atlas Network Access.
