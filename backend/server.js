const path = require("path");
require("dotenv").config({ path: path.resolve(__dirname, ".env") });
require("./config/auth").jwtSecret();
const User = require("./models/User");
const dns = require("dns");
dns.setServers(["8.8.8.8", "8.8.4.4"]);
const mongoose = require("mongoose");
const app = require("./app");

const PORT = process.env.PORT || 5000;

mongoose
  .connect(process.env.MONGODB_URI, {
    maxPoolSize: 10,
    minPoolSize: 2,
    serverSelectionTimeoutMS: 5000,
    socketTimeoutMS: 45000,
  })
  .then(() => User.init()) // Wait for the unique owner index before accepting registrations.
  .then(() => {
    console.log("Connected to MongoDB Atlas");
    app.listen(PORT, () => {
      console.log(`Server running on port ${PORT}`);
    });
    process.on("unhandledRejection", (err) => {
      console.error("Unhandled Promise Rejection 💥:", err.message);
      // In production, log error to monitoring and close server cleanly if critical
    });
    process.on("uncaughtException", (err) => {
      console.error("Uncaught Exception 💥:", err.message);
      process.exit(1);
    });
  })
  .catch((err) => {
    console.error("Database connection or user index initialization failed:", err.name, err.code);
    process.exitCode = 1;
    return mongoose.disconnect();
  });
