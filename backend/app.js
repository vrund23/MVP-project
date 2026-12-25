const express = require("express");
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
app.use(helmet());
app.use((req, res, next) => {
  // Only successful public catalog reads opt into shared caching.
  res.set("Cache-Control", "no-store");
  next();
});
app.use(compression());
 // Gzip/Brotli response compression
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
    methods: ["GET", "HEAD", "POST", "PUT", "DELETE"],
    allowedHeaders: ["Content-Type", "Authorization"],
    exposedHeaders: ["Retry-After"],
  }),
);

// CORS handles preflights first. Count requests before processing filters or bodies.
// The routes apply their own access checks and quotas before JSON or multipart parsing.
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
