import "dotenv/config";
import path from "node:path";
import { fileURLToPath } from "node:url";

import connectDB, { isAiStudioPreviewMode } from "./config/db.js";
import { validatePaystackTestCallbackConfig } from "./services/paystackService.js";

const PORT = Number(process.env.PORT) || 3000;
const HOST = "0.0.0.0";

export async function startServer({
  connect = connectDB,
  isPreviewMode = isAiStudioPreviewMode,
  validateCallbackConfig = validatePaystackTestCallbackConfig,
  port = PORT,
  host = HOST,
  listen = null,
  startCleanupWorker = null,
} = {}) {
  try {
    validateCallbackConfig();

    const previewMode = isPreviewMode();
    const dbConnected = await connect({
      allowOfflineInPreview: previewMode,
    });

    if (!dbConnected && !previewMode) {
      throw new Error(
        "MongoDB connection is required outside AI Studio preview mode."
      );
    }

    // Import application and model modules only after MongoDB connects so
    // Mongoose does not compile models and cache rejected Model.init()
    // promises while bufferCommands is disabled.
    const { default: app } = await import("./app.js");

    if (dbConnected) {
      const [
        { ensureCheckoutLockIndexes },
        { ensurePaymentIndexes },
        { startVehicleImageCleanupWorker },
      ] = await Promise.all([
        import("./services/checkoutLockService.js"),
        import("./controllers/paymentController.js"),
        import("./services/vehicleImageCleanupService.js"),
      ]);

      await Promise.all([
        ensureCheckoutLockIndexes(),
        ensurePaymentIndexes(),
      ]);

      console.log("CheckoutLock and Payment indexes initialized.");

      if (startCleanupWorker) {
        startCleanupWorker();
      } else {
        startVehicleImageCleanupWorker();
      }
    } else {
      console.warn(
        "[AI Studio Preview] Running without MongoDB; vehicle image cleanup worker is not started."
      );
    }

    if (listen) {
      return await listen(app, port, host);
    }

    const server = app.listen(port, host, () => {
      console.log(`Scouch Motors API running on http://${host}:${port}`);
    });

    server.on("error", (error) => {
      console.error("HTTP server error:", error);
      process.exitCode = 1;
    });

    return server;
  } catch (error) {
    console.error("Startup failed:", error.message);
    process.exitCode = 1;
    throw error;
  }
}

const isMainModule =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  startServer().catch(() => {
    // Error is already logged and process.exitCode is set in startServer.
  });
}
