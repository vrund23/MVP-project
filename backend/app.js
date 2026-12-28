const express = require("express");
const { requestContext } = require("./middleware/requestContext");
const { databaseReady } = require("./config/database");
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
app.set("json replacer", writeJson);
app.set("query parser", "simple");
app.use(requestContext);
app.use(helmet());
app.use((req, res, next) => {
  // Only successful public catalog reads opt into shared caching.
  res.set("Cache-Control", "no-store");
  next();
});
app.use(compression()); // Gzip/Brotli response compression

const allowedOrigins = new Set();
if (process.env.NODE_ENV !== "production") {
  allowedOrigins.add("http://localhost:3000");
  allowedOrigins.add("http://localhost:5173");
}
const frontend = URL.parse(process.env.FRONTEND_URL || "");
if (frontend && ["http:", "https:"].includes(frontend.protocol) && !frontend.username && !frontend.password) {
  allowedOrigins.add(frontend.origin);
}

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
    allowedHeaders: ["Content-Type", "Authorization", "Idempotency-Key"],
    exposedHeaders: ["Location", "Link", "Allow", "Accept-Patch", "Retry-After", "X-Request-ID"],
  }),
);

// Count API calls before processing filters or bodies. OPTIONS is free.
// The routes apply their own access checks and quotas before JSON or multipart parsing.
app.use("/api", apiLimiter, validateQuery);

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
mount("/api/payments", paymentRoutes);
mount("/api/upload", uploadRoutes);

app.get("/api/health", (req, res) => {
  res.status(200).json({ status: "healthy", timestamp: new Date() });
});
app.all("/api/health", methodNotAllowed("GET"));

// Health is process liveness. Readiness additionally requires a writable database.
app.get("/api/ready", async (_req, res) => {
  const ready = await databaseReady().catch(() => false);
  if (!ready) return res.status(503).json({ success: false, status: "unavailable" });
  res.status(200).json({ success: true, status: "ready" });
});
app.all("/api/ready", methodNotAllowed("GET"));

app.use(notFound);
app.use(handleError);

module.exports = app;
