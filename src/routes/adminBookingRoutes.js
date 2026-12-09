import express from "express";

import {
  getAdminBookings,
  approveBooking,
  rejectBooking,
  cancelAdminBooking,
  startBooking,
  completeBooking,
} from "../controllers/adminBookingController.js";

import {
  authenticate,
} from "../middleware/authMiddleware.js";

import {
  authorize,
} from "../middleware/authorize.js";

const router = express.Router();

// All routes require administrator privileges.
router.use(authenticate, authorize("admin"));

// Retrieve customer booking requests
router.get("/", getAdminBookings);

// Provisionally approve a request
router.patch("/:id/approve", approveBooking);

// Reject a request
router.patch("/:id/reject", rejectBooking);

// Cancel an unconfirmed booking without unresolved or completed payments
router.patch("/:id/cancel", cancelAdminBooking);

// Start a confirmed, paid rental (confirmed -> in_progress)
router.patch("/:id/start", startBooking);

// Complete an in-progress rental (in_progress -> completed)
router.patch("/:id/complete", completeBooking);

export default router;