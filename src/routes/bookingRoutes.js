import express from "express";

import {
  getRentalQuote,
  createBookingRequest,
  getMyBookings,
  getMyBookingById,
  lockBookingCheckout,
  releaseBookingCheckout,
  cancelMyBooking,
} from "../controllers/bookingController.js";

import {
  authenticate,
} from "../middleware/authMiddleware.js";

const router = express.Router();

// Public: Calculate rental quotation
router.post("/quote", getRentalQuote);

// Protected: Submit a new booking request
router.post("/", authenticate, createBookingRequest);

// Protected: Retrieve the customer's booking history
router.get("/my", authenticate, getMyBookings);

// Protected: Acquire or reuse a checkout lock for an approved booking
router.post("/:id/checkout/lock", authenticate, lockBookingCheckout);

// Protected: Release the customer's active checkout lock
router.post("/:id/checkout/release", authenticate, releaseBookingCheckout);

// Protected: Cancel an unconfirmed booking without active/completed payments
router.patch("/:id/cancel", authenticate, cancelMyBooking);

// Protected: Retrieve one booking belonging to the customer
router.get("/:id", authenticate, getMyBookingById);

export default router;