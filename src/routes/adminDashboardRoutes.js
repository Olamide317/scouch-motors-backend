import express from "express";

import { getAdminDashboardSummary } from "../controllers/adminDashboardController.js";
import { authenticate } from "../middleware/authMiddleware.js";
import { authorize } from "../middleware/authorize.js";

const router = express.Router();

// All dashboard summary endpoints require active administrator privileges.
router.use(authenticate, authorize("admin"));

// Read-only operational dashboard summary.
router.get("/summary", getAdminDashboardSummary);

export default router;
