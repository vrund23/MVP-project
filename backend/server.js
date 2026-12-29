const { checkEnvironment } = require("./config/environment");
const { once } = require("node:events");
const mongoose = require("mongoose");
const { connectDatabase } = require("./config/database");

async function start() {
  const { port, uri } = checkEnvironment();
  await connectDatabase(uri);
  // Register models only after checking the deployment. Never drop existing
  // indexes and never accept requests before all model indexes are ready.
  const User = require("./models/User");
  const Product = require("./models/Product");
  const Order = require("./models/Order");
  await Promise.all([User.init(), Product.init(), Order.init()]);

  const server = require("./app").listen(port);
  await once(server, "listening");
  console.log("Server running on port", server.address().port);

  // Keep raw connection errors out of process logs.
  process.on("uncaughtException", () => {
    console.error("Unexpected fatal API error.");
    process.exit(1);
  });

  // Drain in-flight requests before closing their MongoDB sessions.
  function shutdown() {
    if (!server.listening) return;
    server.close(disconnect);
  }
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

async function disconnect() {
  try {
    await mongoose.disconnect();
  } catch {
    console.error("Database shutdown failed.");
    process.exitCode = 1;
  }
}

start().catch(async err => {
  // Driver messages can contain connection strings. Log only the failure type and code.
  console.error("API startup failed.", err.name, err.code);
  process.exitCode = 1;
  await disconnect();
});
