const express = require("express");
const { readJson, writeJson } = require("./serialization");
const { methodNotAllowed, notFound, handleError } = require("./middleware/http");
const cors = require("cors");
const helmet = require("helmet");
const mongoSanitize = require("express-mongo-sanitize");
const hpp = require("hpp");
const compression = require("compression");
const { apiLimiter } = require("./middleware/rateLimiter");
const productRoutes = require("./routes/productRoutes");
const authRoutes = require("./routes/authRoutes");
const orderRoutes = require("./routes/orderRoutes");
const paymentRoutes = require("./routes/paymentRoutes");
const uploadRoutes = require("./routes/uploadRoutes");

const app = express();
app.set("json replacer", writeJson);
app.use(helmet());
app.use((req, res, next) => {
  // Only successful public catalog reads opt into shared caching.
  res.set("Cache-Control", "no-store");
  next();
});
app.use(compression()); // Gzip/Brotli response compression
const allowedOrigins = [
  "http://localhost:3000",
  "http://localhost:5173",
  process.env.FRONTEND_URL, // e.g., 'https://mchocolatesandcakes.com'
].filter(Boolean);

app.use(
  cors({
    origin: (origin, callback) => {
      // Allow requests with no origin (like mobile apps, curl, or Postman)
      if (!origin || allowedOrigins.includes(origin)) {
        callback(null, true);
      } else {
        const error = new Error("Origin denied");
        error.code = "ORIGIN_DENIED";
        callback(error);
      }
    },
    credentials: true,
    methods: ["GET", "HEAD", "POST", "PUT", "DELETE"],
    allowedHeaders: ["Content-Type", "Authorization"],
  }),
);
app.use(express.json({ limit: "10kb", reviver: readJson }));
// Express 5 exposes a getter. The sanitizer needs a writable query object.
app.use((req, res, next) => {
  Object.defineProperty(req, "query", {
    value: req.query ? { ...req.query } : {},
    writable: true,
    configurable: true,
    enumerable: true,
  });
  next();
});
app.use(mongoSanitize());
app.use(
  hpp({
    whitelist: ["category", "sort", "status"], // Query params allowed to appear multiple times if needed
  }),
);
app.use("/api", apiLimiter);

app.use("/api/products", productRoutes);
app.use("/api/auth", authRoutes);
app.use("/api/orders", orderRoutes);
app.use("/api/payments", paymentRoutes);
app.use("/api/upload", uploadRoutes);

app.get("/api/health", (req, res) => {
  res.status(200).json({ status: "healthy", timestamp: new Date() });
});
app.all("/api/health", methodNotAllowed("GET"));

app.use(notFound);
app.use(handleError);

module.exports = app;
