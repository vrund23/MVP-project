const express = require("express");
const { requestContext } = require("./middleware/requestContext");
const database = require("./config/database");
const { writeJson } = require("./serialization");
const { validateQuery, methodNotAllowed, notFound, handleError } = require("./middleware/http");
const cors = require("cors");
const helmet = require("helmet");
const compression = require("compression");
const { apiLimiter } = require("./middleware/rateLimiter");
const productRoutes = require("./routes/productRoutes");
const authRoutes = require("./routes/authRoutes");
const orderRoutes = require("./routes/orderRoutes");
const paymentRoutes = require("./routes/paymentRoutes");
const uploadRoutes = require("./routes/uploadRoutes");

const app = express();
const { allowedOrigins, trustProxy } = require("./config/environment").httpConfig();
// Express walks the chain from the socket and stops at the first untrusted address.
app.set("trust proxy", trustProxy);
app.set("json replacer", writeJson);
app.set("query parser", "simple");
app.use(requestContext);
app.use(helmet());
app.use((req, res, next) => {
  // Only successful public catalog reads opt into shared caching.
  res.set("Cache-Control", "no-store");
  next();
});
// Compress substantial responses, excluding tokens, MFA setup and recovery secrets.
app.use(compression({
  threshold: 1024,
  filter: (req, res) => req.context.basePath !== "/api/auth" && compression.filter(req, res),
}));

app.use(
  cors({
    origin: (origin, callback) => {
      // Allow requests with no origin (like mobile apps, curl, or Postman)
      if (origin === undefined || allowedOrigins.has(origin)) {
        callback(null, true);
      } else {
        const error = new Error("Origin denied");
        error.code = "ORIGIN_DENIED";
        callback(error);
      }
    },
    credentials: true,
    // The matching route supplies its own Allow and CORS methods.
    methods: [],
    preflightContinue: true,
    allowedHeaders: ["Content-Type", "Authorization", "Idempotency-Key", "X-CSRF-Token"],
    exposedHeaders: ["Location", "Link", "Allow", "Accept-Patch", "Retry-After", "X-Request-ID"],
  }),
);

function health(_req, res) {
  res.status(200).json({ status: "healthy", timestamp: new Date() });
}

// Keep GET and HEAD probes available even when the storefront quota is exhausted.
app.get("/", health);
app.all("/", methodNotAllowed("GET"));
app.get("/api/health", validateQuery, health);

let pendingReadiness;
app.get("/api/ready", validateQuery, async (_req, res) => {
  // Share overlapping MongoDB checks and discard the result as soon as it settles.
  pendingReadiness ??= database.databaseReady()
    .catch(() => false)
    .finally(() => { pendingReadiness = undefined; });
  const ready = await pendingReadiness;
  if (!ready) return res.status(503).json({ success: false, status: "unavailable" });
  res.status(200).json({ success: true, status: "ready" });
});

// Razorpay signs the exact bytes. Gateway retries must not share a shopper's quota.
app.post("/api/payments/webhook", validateQuery,
  express.raw({ type: "application/json", limit: "10kb", inflate: false }),
  require("./controllers/paymentController").webhook);
app.all("/api/payments/webhook", methodNotAllowed("POST"));

// Count other API calls before processing filters or bodies. OPTIONS is free.
app.use("/api", apiLimiter, validateQuery);
app.all("/api/health", methodNotAllowed("GET"));
app.all("/api/ready", methodNotAllowed("GET"));

// Keep the configured mount path for diagnostics. Express restores req.baseUrl
// when forwarding errors, and the raw URL can contain private values.
function mount(path, router) {
  app.use(path, (req, res, next) => {
    req.context.basePath = path;
    next();
  }, router);
}

mount("/api/products", productRoutes);
mount("/api/auth", authRoutes);
mount("/api/orders", orderRoutes);
mount("/api/delivery", require("./routes/deliveryRoutes"));
mount("/api/payments", paymentRoutes);
mount("/api/upload", uploadRoutes);

app.use(notFound);
app.use(handleError);

module.exports = app;
