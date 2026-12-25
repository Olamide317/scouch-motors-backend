import express from "express";
import cors from "cors";
import helmet from "helmet";
import { isAiStudioPreviewMode, isDatabaseConnected } from "./config/db.js";
import authRoutes from "./routes/authRoutes.js";
import vehicleRoutes from "./routes/vehicleRoutes.js";
import adminVehicleRoutes from "./routes/adminVehicleRoutes.js";
import adminPricingRoutes from "./routes/adminPricingRoutes.js";
import adminDashboardRoutes from "./routes/adminDashboardRoutes.js";
import bookingRoutes from "./routes/bookingRoutes.js";
import adminBookingRoutes from "./routes/adminBookingRoutes.js";
import verificationRoutes from "./modules/verification/routes/verificationRoutes.js";
import paymentRoutes from "./routes/paymentRoutes.js";
import { handlePaystackTestWebhook } from "./controllers/paymentWebhookController.js";
import contactRoutes from "./routes/contactRoutes.js";
import repairEnquiryRoutes from "./routes/repairEnquiryRoutes.js";

const SAFE_TRUST_PROXY_PRESETS = new Set([
  "loopback",
  "linklocal",
  "uniquelocal",
]);
const MAX_TRUST_PROXY_HOPS = 10;

export function parseTrustProxy(rawValue = process.env.TRUST_PROXY) {
  if (rawValue === undefined || rawValue.trim() === "") {
    return false;
  }

  const normalized = rawValue.trim().toLowerCase();

  if (normalized === "false" || normalized === "0") {
    return false;
  }

  if (normalized === "true") {
    throw new Error(
      'TRUST_PROXY must not be set to "true". Specify an exact proxy hop count (for example, "1") or "false".',
    );
  }

  if (/^\d+$/.test(normalized)) {
    const hops = Number(normalized);

    if (Number.isSafeInteger(hops) && hops >= 1 && hops <= MAX_TRUST_PROXY_HOPS) {
      return hops;
    }

    throw new Error(
      `TRUST_PROXY hop count must be between 1 and ${MAX_TRUST_PROXY_HOPS}.`,
    );
  }

  if (SAFE_TRUST_PROXY_PRESETS.has(normalized)) {
    return normalized;
  }

  throw new Error(
    'Invalid TRUST_PROXY value. Use "false", a proxy hop count (1-10), or one of: loopback, linklocal, uniquelocal.',
  );
}

const DATABASE_UNAVAILABLE_RESPONSE = {
  success: false,
  message: "Database service is currently unavailable.",
};

function isDatabaseUnavailableError(error) {
  if (!error) {
    return false;
  }

  return (
    error.name === "MongooseError" ||
    error.name === "MongoNetworkError" ||
    error.name === "MongoServerSelectionError" ||
    error.message?.includes("buffering timed out") ||
    error.message?.includes("before initial connection is complete")
  );
}

const app = express();

app.set("trust proxy", parseTrustProxy());

// Relax frameguard and CSP only during explicit non-production AI Studio preview.
app.use(
  isAiStudioPreviewMode()
    ? helmet({
        frameguard: false,
        contentSecurityPolicy: false,
      })
    : helmet(),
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

// Minimal root route (does not disclose internal or administrative route lists).
app.get("/", (req, res) => {
  res.status(200).json({
    success: true,
    service: "Scouch Motors API",
    health: "/api/health",
  });
});

// Health check: accurately reports database availability (503 when unavailable).
app.get("/api/health", (req, res) => {
  if (!isDatabaseConnected()) {
    return res.status(503).json({
      success: false,
      message:
        "Scouch Motors API is running, but the database service is currently unavailable.",
      database: "unavailable",
    });
  }

  return res.status(200).json({
    success: true,
    message: "Scouch Motors API is running",
    database: "connected",
  });
});

// Fail closed with HTTP 503 on database-dependent API routes when MongoDB is unavailable.
// Never fabricate HTTP 200 responses or bypass access checks.
app.use("/api", (req, res, next) => {
  if (!isDatabaseConnected()) {
    return res.status(503).json(DATABASE_UNAVAILABLE_RESPONSE);
  }

  return next();
});

// Authentication routes
app.use("/api/auth", authRoutes);

app.use("/api/vehicles", vehicleRoutes);

app.use("/api/admin", adminVehicleRoutes);

app.use("/api/admin/pricing-policy", adminPricingRoutes);

app.use("/api/admin/dashboard", adminDashboardRoutes);

app.use("/api/bookings", bookingRoutes);

app.use("/api/admin/bookings", adminBookingRoutes);

// Identity verification routes
app.use("/api/verification", verificationRoutes);

app.use("/api/payments", paymentRoutes);

app.use("/api/contact", contactRoutes);

app.use("/api/repair-enquiries", repairEnquiryRoutes);

// Return HTTP 503 if an unhandled database connectivity error reaches Express.
app.use((err, req, res, next) => {
  if (isDatabaseUnavailableError(err)) {
    return res.status(503).json(DATABASE_UNAVAILABLE_RESPONSE);
  }

  return next(err);
});

export default app;