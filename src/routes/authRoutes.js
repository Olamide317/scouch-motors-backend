import express from "express";

import {
  registerUser,
  loginUser,
  getCurrentUser,
} from "../controllers/authController.js";

import {
  loginLimiter,
  registrationLimiter,
} from "../middleware/authRateLimiters.js";

import { authenticate } from "../middleware/authMiddleware.js";

const router = express.Router();

// Public routes
router.post("/register", registrationLimiter, registerUser);
router.post("/login", loginLimiter, loginUser);

// Protected route
router.get("/me", authenticate, getCurrentUser);

export default router;
