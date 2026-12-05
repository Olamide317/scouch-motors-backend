import express from "express";
import cors from "cors";
import helmet from "helmet";
import mongoose from "mongoose";
import authRoutes from "./routes/authRoutes.js";
import vehicleRoutes from "./routes/vehicleRoutes.js";
import adminVehicleRoutes from "./routes/adminVehicleRoutes.js";
import adminPricingRoutes from "./routes/adminPricingRoutes.js";
import bookingRoutes from "./routes/bookingRoutes.js";
import adminBookingRoutes from "./routes/adminBookingRoutes.js";

const app = express();

// Allow rendering inside the AI Studio preview iframe while keeping core Helmet headers
app.use(
  helmet({
    contentSecurityPolicy: false,
    frameguard: false,
  })
);

app.use(
  cors({
    origin: process.env.CLIENT_URL || true,
  })
);

app.use(express.json());

// Root status route
app.get("/", (req, res) => {
  const dbConnected = mongoose.connection.readyState === 1;
  res.status(200).json({
    success: true,
    name: "Scouch Motors API",
    message: "Scouch Motors API is running",
    database: dbConnected ? "connected" : "offline",
    endpoints: [
      "/api/health",
      "/api/auth",
      "/api/vehicles",
      "/api/bookings",
      "/api/admin",
      "/api/admin/pricing-policy",
      "/api/admin/bookings",
    ],
  });
});

// Health check
app.get("/api/health", (req, res) => {
  res.status(200).json({
    success: true,
    message: "Scouch Motors API is running",
    database: mongoose.connection.readyState === 1 ? "connected" : "offline",
  });
});

// Graceful fallback when MongoDB is offline (controllers catch Mongoose errors directly)
app.use("/api", (req, res, next) => {
  if (mongoose.connection.readyState !== 1) {
    console.warn(`[AI Studio] Database offline — returning mock response for ${req.method} ${req.originalUrl}`);
    if (req.method === "GET") {
      return res.json(req.path.endsWith("s") || req.path.endsWith("s/") ? [] : {});
    }
    return res.status(503).json({
      success: false,
      error: "Service temporarily unavailable (database offline)",
    });
  }
  next();
});

// Authentication routes
app.use("/api/auth", authRoutes);

app.use("/api/vehicles", vehicleRoutes);

app.use("/api/admin", adminVehicleRoutes);

app.use("/api/admin/pricing-policy", adminPricingRoutes);

app.use("/api/bookings", bookingRoutes);

app.use("/api/admin/bookings", adminBookingRoutes);

// Express error middleware fallback for database errors
app.use((err, req, res, next) => {
  if (
    err?.name === "MongooseError" ||
    err?.name === "MongoNetworkError" ||
    err?.message?.includes("buffering timed out")
  ) {
    console.warn("[AI Studio] Database offline — returning mock empty response");
    if (req.method === "GET") {
      return res.json(req.path.endsWith("s") || req.path.endsWith("s/") ? [] : {});
    }
    return res.status(503).json({
      success: false,
      error: "Service temporarily unavailable (database offline)",
    });
  }
  next(err);
});

export default app;