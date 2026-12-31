const { checkEnvironment } = require("./config/environment");
const logger = require("./logger");
const { once } = require("node:events");
const mongoose = require("mongoose");
const { connectDatabase } = require("./config/database");

async function start() {
  const { port, uri, disabled, logLevel } = checkEnvironment();
  logger.setLevel(logLevel);
  if (disabled.length) logger.warn("Services disabled due to missing or invalid credentials", { disabled });
  await connectDatabase(uri);
  // Register models only after checking the deployment. Never drop existing
  // indexes and never accept requests before all model indexes are ready.
  const User = require("./models/User");
  const Product = require("./models/Product");
  const Order = require("./models/Order");
  await Promise.all([require("./models/Job").init(), require("./models/Session").init(), User.init(), Product.init(), Order.init()]);

  const server = require("./app").listen(port);
  await once(server, "listening");
  const stopWorker = process.env.JOB_WORKER === "external"
    ? async () => {}
    : require("./services/jobWorker").startWorker();
  logger.info("Server running", { port: server.address().port });

  // Keep raw connection errors out of process logs.
  process.on("uncaughtException", () => {
    logger.error("Unexpected fatal API error");
    process.exit(1);
  });

  // Drain in-flight requests before closing their MongoDB sessions.
  function shutdown() {
    if (!server.listening) return;
    logger.info("Server shutting down");
    const drained = stopWorker();
    server.close(() => drained.then(disconnect));
  }
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

async function disconnect() {
  try {
    await mongoose.disconnect();
  } catch {
    logger.error("Database shutdown failed");
    process.exitCode = 1;
  }
}

start().catch(async err => {
  logger.error("API startup failed", { code: logger.diagnosticCode(err) });
  process.exitCode = 1;
  await disconnect();
});
