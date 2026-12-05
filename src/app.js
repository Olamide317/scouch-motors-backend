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
import verificationRoutes from "./modules/verification/routes/verificationRoutes.js";
import paymentRoutes from "./routes/paymentRoutes.js";
import { handlePaystackTestWebhook } from "./controllers/paymentWebhookController.js";
import contactRoutes from "./routes/contactRoutes.js";
import repairEnquiryRoutes from "./routes/repairEnquiryRoutes.js";

const app = express();

app.set("trust proxy", 1);

app.use(
  helmet({
    frameguard: false,
    contentSecurityPolicy: false,
  }),
);

app.use(
  cors({
    origin: process.env.CLIENT_URL || "http://localhost:5173",
  }),
);

// Paystack must receive the raw request body.
// This route uses signature authentication, not JWT.
app.post(
  "/api/payments/webhook",
  express.raw({
    type: "application/json",
    limit: "256kb",
  }),
  handlePaystackTestWebhook,
);

app.use(express.json());

// Root API summary endpoint
app.get("/", (req, res) => {
  res.status(200).json({
    success: true,
    service: "Scouch Motors API",
    database:
      mongoose.connection.readyState === 1 ? "connected" : "offline (mock fallback)",
    endpoints: [
      "/api/health",
      "/api/auth",
      "/api/vehicles",
      "/api/bookings",
      "/api/payments",
      "/api/verification",
      "/api/contact",
      "/api/repair-enquiries",
      "/api/admin",
    ],
  });
});

// Health check
app.get("/api/health", (req, res) => {
  res.status(200).json({
    success: true,
    message: "Scouch Motors API is running",
    database:
      mongoose.connection.readyState === 1 ? "connected" : "offline",
  });
});

// Fail fast with graceful mock fallback when MongoDB is offline
app.use("/api", (req, res, next) => {
  if (mongoose.connection.readyState !== 1) {
    console.warn("[AI Studio] Database offline — returning mock fallback response");
    if (req.method === "GET") {
      return res.json(req.path.endsWith("s") || req.path.endsWith("s/") ? [] : {});
    }
    return res
      .status(503)
      .json({ error: "Service temporarily unavailable (database offline)" });
  }
  return next();
});

// Authentication routes
app.use("/api/auth", authRoutes);

app.use("/api/vehicles", vehicleRoutes);

app.use("/api/admin", adminVehicleRoutes);

app.use("/api/admin/pricing-policy", adminPricingRoutes);

app.use("/api/bookings", bookingRoutes);

app.use("/api/admin/bookings", adminBookingRoutes);

// Identity verification routes
app.use("/api/verification", verificationRoutes);

app.use("/api/payments", paymentRoutes);

app.use("/api/contact", contactRoutes);

app.use("/api/repair-enquiries", repairEnquiryRoutes);

// Express error middleware to handle Mongoose offline failures gracefully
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
    return res
      .status(503)
      .json({ error: "Service temporarily unavailable (database offline)" });
  }
  return next(err);
});

export default app;