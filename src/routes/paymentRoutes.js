import express from "express";

import { authenticate } from "../middleware/authMiddleware.js";
import { authorize } from "../middleware/authorize.js";
import {
  initializeTestPayment,
  verifyTestPayment,
  getMyTestPayments,
  getAdminTestPayments,
  getAdminTestPaymentDetails,
  reconcileAdminTestPayment,
} from "../controllers/paymentController.js";

const router = express.Router();

router.use(authenticate);

router.post("/test/bookings/:bookingId/initialize", initializeTestPayment);

router.get("/test/:reference/verify", verifyTestPayment);

router.get("/test/my", getMyTestPayments);

// Admin visibility & explicit authoritative reconciliation (no refund processing).
router.get("/admin/test", authorize("admin"), getAdminTestPayments);

router.get("/admin/test/:reference", authorize("admin"), getAdminTestPaymentDetails);

router.post(
  "/admin/test/:reference/reconcile",
  authorize("admin"),
  reconcileAdminTestPayment,
);

export default router;
