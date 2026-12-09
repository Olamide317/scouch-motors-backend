import "dotenv/config";
import app from "./app.js";
import connectDB, { isAiStudioPreviewMode } from "./config/db.js";
import { validatePaystackTestCallbackConfig } from "./services/paystackService.js";
import { startVehicleImageCleanupWorker } from "./services/vehicleImageCleanupService.js";

const PORT = Number(process.env.PORT) || 3000;
const HOST = "0.0.0.0";

const startServer = async () => {
  try {
    validatePaystackTestCallbackConfig();

    const previewMode = isAiStudioPreviewMode();
    const dbConnected = await connectDB({
      allowOfflineInPreview: previewMode,
    });

    if (!dbConnected && !previewMode) {
      throw new Error(
        "MongoDB connection is required outside AI Studio preview mode."
      );
    }

    // Start background Cloudinary image cleanup only when MongoDB is connected.
    if (dbConnected) {
      startVehicleImageCleanupWorker();
    } else {
      console.warn(
        "[AI Studio Preview] Running without MongoDB; vehicle image cleanup worker is not started."
      );
    }

    const server = app.listen(PORT, HOST, () => {
      console.log(`Scouch Motors API running on http://${HOST}:${PORT}`);
    });

    server.on("error", (error) => {
      console.error("HTTP server error:", error);
      process.exitCode = 1;
    });
  } catch (error) {
    console.error("Startup failed:", error.message);
    process.exitCode = 1;
  }
};

startServer();
