import "dotenv/config";
import app from "./app.js";
import connectDB from "./config/db.js";
import { startVehicleImageCleanupWorker } from "./services/vehicleImageCleanupService.js";

const PORT = Number(process.env.PORT) || 3000;
const HOST = "0.0.0.0";

const startServer = async () => {
  try {
    const dbConnected = await connectDB();

    // Start background Cloudinary image cleanup only when MongoDB is connected.
    if (dbConnected) {
      startVehicleImageCleanupWorker();
    } else {
      console.warn(
        "[AI Studio] Skipping vehicle image cleanup worker while MongoDB is offline."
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
