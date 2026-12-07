import mongoose from "mongoose";
import { randomUUID } from "node:crypto";

import Booking from "../models/Booking.js";
import Payment from "../models/Payment.js";
import CheckoutLock from "../models/CheckoutLock.js";
import { evaluateCheckoutVerificationEligibility } from "../modules/verification/services/sandboxEligibilityService.js";
import {
  expireBookingIfPastPickupInSession,
  EXPIRABLE_BOOKING_STATUSES,
  UNRESOLVED_PAYMENT_STATUSES,
} from "../services/checkoutLockService.js";
import {
  verifyAndSettleTestPayment,
  PaymentVerificationError,
} from "../services/paymentSettlementService.js";
import {
  initializePaystackTransaction,
} from "../services/paystackService.js";

const isValidId = (id) =>
  typeof id === "string" &&
  /^[a-fA-F0-9]{24}$/.test(id);

const TRANSACTION_OPTIONS = {
  readPreference: "primary",
  readConcern: { level: "snapshot" },
  writeConcern: { w: "majority" },
};

let paymentIndexesPromise = null;

function ensurePaymentIndexes() {
  if (!paymentIndexesPromise) {
    paymentIndexesPromise = Payment.init().catch((error) => {
      paymentIndexesPromise = null;
      throw error;
    });
  }

  return paymentIndexesPromise;
}

// POST /api/payments/test/bookings/:bookingId/initialize
export const initializeTestPayment = async (req, res) => {
  // Never expose demo checkout in production.
  if (
    process.env.NODE_ENV === "production" ||
    process.env.ENABLE_VERIFICATION_SANDBOX_DEMO !== "true"
  ) {
    return res.status(403).json({
      success: false,
      message: "Test checkout is disabled.",
    });
  }

  if (!isValidId(req.params.bookingId)) {
    return res.status(400).json({
      success: false,
      message: "Invalid booking ID.",
    });
  }

  // The client must never supply the payment amount.
  if (
    req.body &&
    Object.keys(req.body).length > 0
  ) {
    return res.status(400).json({
      success: false,
      message: "This endpoint requires an empty body.",
    });
  }

  if (
    !process.env.PAYSTACK_SECRET_KEY?.startsWith(
      "sk_test_"
    )
  ) {
    return res.status(503).json({
      success: false,
      message: "Authorized Paystack test credentials are required.",
    });
  }

  try {
    const user = req.user;

    if (
      !user?.isActive ||
      (user.accountStatus &&
        user.accountStatus !== "active")
    ) {
      return res.status(403).json({
        success: false,
        message: "Account unavailable.",
      });
    }

    // Retrieve only this customer's booking.
    const booking = await Booking.findOne({
      _id: req.params.bookingId,
      customer: user._id,
    })
      .select(
        "customer vehicle status verificationStatus paymentStatus pricing rentalPeriod holdExpiresAt"
      )
      .lean();

    if (!booking) {
      return res.status(404).json({
        success: false,
        message: "Booking not found.",
      });
    }

    const pickupAt = booking.rentalPeriod?.pickupAt;
    const now = new Date();

    if (
      !(pickupAt instanceof Date) ||
      Number.isNaN(pickupAt.getTime())
    ) {
      return res.status(400).json({
        success: false,
        message: "Booking has invalid rental dates.",
      });
    }

    if (pickupAt <= now) {
      if (EXPIRABLE_BOOKING_STATUSES.includes(booking.status)) {
        const expirySession = await mongoose.startSession();
        let expiredBooking = null;

        try {
          await expirySession.withTransaction(async () => {
            const hasPaymentActivity = await Payment.exists({
              booking: booking._id,
              status: { $in: [...UNRESOLVED_PAYMENT_STATUSES, "success"] },
            }).session(expirySession);

            if (!hasPaymentActivity) {
              expiredBooking = await expireBookingIfPastPickupInSession({
                booking,
                now,
                session: expirySession,
              });
            }
          }, TRANSACTION_OPTIONS);
        } finally {
          await expirySession.endSession();
        }

        if (expiredBooking) {
          return res.status(409).json({
            success: false,
            message: "Booking has expired because the pickup time has passed.",
            booking: expiredBooking,
          });
        }
      }

      return res.status(409).json({
        success: false,
        message: "Rental pickup date must be in the future.",
      });
    }

    // Only admin-approved bookings transitioned to awaiting_payment
    // may initialize a test payment.
    if (
      booking.status !== "awaiting_payment" ||
      !["unpaid", "failed"].includes(booking.paymentStatus)
    ) {
      return res.status(409).json({
        success: false,
        message:
          "Booking must be approved and awaiting payment before initializing test payment.",
      });
    }

    // Validate verification eligibility via shared service.
    const eligibility = await evaluateCheckoutVerificationEligibility({
      user,
      bookingVerificationStatus: booking.verificationStatus,
    });

    if (!eligibility.eligible) {
      return res.status(403).json({
        success: false,
        message: "No valid sandbox demo verification.",
        reason: eligibility.reason,
      });
    }

    // Require an active, unexpired checkout lock owned by this customer.
    const activeLock = await CheckoutLock.findOne({
      booking: booking._id,
      customer: user._id,
      status: "active",
      expiresAt: { $gt: now },
    })
      .select("_id lockToken expiresAt")
      .lean();

    if (!activeLock) {
      return res.status(409).json({
        success: false,
        message:
          "An active checkout lock is required before initializing test payment.",
      });
    }

    // Amount comes from the server's booking record.
    const amountNGN = booking.pricing?.totalAmount;
    const amountKobo = Math.round(amountNGN * 100);

    if (
      booking.pricing?.currency !== "NGN" ||
      !Number.isFinite(amountNGN) ||
      amountNGN <= 0 ||
      !Number.isSafeInteger(amountKobo) ||
      Math.abs(amountKobo / 100 - amountNGN) > 1e-8
    ) {
      return res.status(409).json({
        success: false,
        message: "Booking amount is invalid.",
      });
    }

    // Ensure MongoDB indexes have been initialized once.
    await ensurePaymentIndexes();

    // Do not issue another test charge after success.
    const successfulPayment = await Payment.exists({
      booking: booking._id,
      environment: "test",
      status: "success",
    });

    if (successfulPayment) {
      return res.status(409).json({
        success: false,
        message: "Test payment already completed.",
      });
    }

    const existingPayment = await Payment.findOne({
      booking: booking._id,
      environment: "test",
      status: {
        $in: ["created", "initialized", "pending"],
      },
    }).lean();

    if (existingPayment) {
      const lockTokenMatches =
        !existingPayment.checkoutLockToken ||
        existingPayment.checkoutLockToken === activeLock.lockToken;

      if (
        lockTokenMatches &&
        existingPayment.authorizationUrl &&
        ["initialized", "pending"].includes(
          existingPayment.status
        )
      ) {
        return res.status(200).json({
          success: true,
          reused: true,
          payment: {
            reference: existingPayment.reference,
            amountKobo: existingPayment.amountKobo,
            currency: "NGN",
            authorizationUrl:
              existingPayment.authorizationUrl,
            environment: "test",
            status: existingPayment.status,
          },
          realCheckoutAuthorized: false,
        });
      }

      return res.status(409).json({
        success: false,
        message:
          "An existing payment attempt requires reconciliation.",
        reference: existingPayment.reference,
      });
    }

    const reference = `scouch-test-${randomUUID()}`;

    // Reserve our local payment attempt before
    // contacting Paystack, bound to the exact active checkout lock attempt.
    const payment = await Payment.create({
      booking: booking._id,
      customer: user._id,
      checkoutLock: activeLock._id,
      checkoutLockToken: activeLock.lockToken ?? null,
      reference,
      amountKobo,
      currency: "NGN",
      provider: "paystack",
      environment: "test",
      status: "created",
      settlementStatus: "unsettled",
      reconciliationStatus: "none",
    });

    let transaction;

    try {
      transaction = await initializePaystackTransaction({
        email: user.email,
        amountKobo,
        reference,
      });
    } catch (error) {
      console.error(
        "Paystack initialization failed:",
        error.message
      );

      // Keep the record for reconciliation. An API
      // timeout does not prove Paystack rejected it.
      return res.status(502).json({
        success: false,
        message:
          "Paystack initialization could not be confirmed. Do not create another attempt yet.",
        reference,
      });
    }

    await Payment.updateOne(
      {
        _id: payment._id,
        status: "created",
      },
      {
        $set: {
          status: "initialized",
          initializedAt: new Date(),
          authorizationUrl: transaction.authorizationUrl,
        },
      },
      { runValidators: true }
    );

    return res.status(201).json({
      success: true,
      reused: false,
      payment: {
        reference,
        amountKobo,
        currency: "NGN",
        authorizationUrl:
          transaction.authorizationUrl,
        environment: "test",
        status: "initialized",
      },
      realCheckoutAuthorized: false,
    });
  } catch (error) {
    if (error.code === 11000) {
      return res.status(409).json({
        success: false,
        message: "Payment initiation already in progress.",
      });
    }

    console.error("Payment initialization error:", error);

    return res.status(500).json({
      success: false,
      message: "Unable to initialize test payment.",
    });
  }
};

// GET /api/payments/test/:reference/verify
export const verifyTestPayment = async (req, res) => {
  if (
    process.env.NODE_ENV === "production" ||
    process.env.ENABLE_VERIFICATION_SANDBOX_DEMO !== "true"
  ) {
    return res.status(403).json({
      success: false,
      message: "Test payment verification is disabled.",
    });
  }

  const { reference } = req.params;

  if (
    typeof reference !== "string" ||
    !/^[A-Za-z0-9.=-]{1,100}$/.test(reference)
  ) {
    return res.status(400).json({
      success: false,
      message: "Invalid payment reference.",
    });
  }

  try {
    // Only the payment owner may verify through
    // this customer-facing endpoint.
    const payment = await Payment.findOne({
      reference,
      customer: req.user._id,
      provider: "paystack",
      environment: "test",
    }).select("_id");

    if (!payment) {
      return res.status(404).json({
        success: false,
        message: "Payment not found.",
      });
    }

    const result = await verifyAndSettleTestPayment({
      reference,
      expectedCustomerId: req.user._id,
    });

    return res.status(200).json({
      success: true,
      outcome: result.outcome,
      idempotent: result.idempotent,
      payment: result.payment,
      booking: result.booking,
      lock: result.lock,
      bookingUpdated: result.bookingUpdated,
      bookingConfirmed: result.bookingConfirmed,
      lockConverted: result.lockConverted,
      lockReleased: result.lockReleased,
      reconciliationRequired: result.reconciliationRequired,
      reconciliationReason: result.reconciliationReason,
      realCheckoutAuthorized: false,
    });
  } catch (error) {
    if (error instanceof PaymentVerificationError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }

    console.error(
      "Paystack test payment verification failed:",
      error
    );

    return res.status(502).json({
      success: false,
      message: "Unable to verify Paystack transaction.",
    });
  }
};

export const getMyTestPayments = async (req, res) => {
  if (
    process.env.NODE_ENV === "production" ||
    process.env.ENABLE_VERIFICATION_SANDBOX_DEMO !== "true"
  ) {
    return res.status(403).json({
      success: false,
      message: "Test payment history is disabled.",
    });
  }

  try {
    const payments = await Payment.find({
      customer: req.user._id,
      provider: "paystack",
      environment: "test",
    })
      .sort({ createdAt: -1, _id: -1 })
      .select(
        "reference booking status settlementStatus reconciliationStatus reconciliationReason reconciliationRecordedAt amountKobo currency verifiedAt paidAt settledAt"
      )
      .lean();

    return res.status(200).json({
      success: true,
      payments: payments.map((payment) => ({
        reference: payment.reference,
        bookingId: String(payment.booking),
        status: payment.status,
        settlementStatus: payment.settlementStatus ?? "unsettled",
        reconciliationStatus: payment.reconciliationStatus ?? "none",
        reconciliationReason: payment.reconciliationReason || null,
        reconciliationRecordedAt: payment.reconciliationRecordedAt ?? null,
        amountKobo: payment.amountKobo,
        currency: payment.currency ?? "NGN",
        verifiedAt: payment.verifiedAt,
        paidAt: payment.paidAt ?? null,
        settledAt: payment.settledAt ?? null,
        environment: "test",
      })),
      realCheckoutAuthorized: false,
    });
  } catch (error) {
    console.error("Retrieve test payments failed:", error);

    return res.status(500).json({
      success: false,
      message: "Unable to retrieve test payments.",
    });
  }
};

// GET /api/payments/admin/test
export const getAdminTestPayments = async (req, res) => {
  try {
    const page = Number(req.query.page ?? 1);
    const limit = Number(req.query.limit ?? 20);
    const {
      reconciliationStatus,
      status,
      settlementStatus,
      bookingId,
    } = req.query;

    const skip = (page - 1) * limit;

    if (
      !Number.isSafeInteger(page) ||
      page < 1 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 50 ||
      !Number.isSafeInteger(skip)
    ) {
      return res.status(400).json({
        success: false,
        message: "Invalid pagination parameters.",
      });
    }

    const filter = {
      provider: "paystack",
      environment: "test",
    };

    if (reconciliationStatus !== undefined) {
      const allowedReconciliation =
        Payment.schema.path("reconciliationStatus").enumValues;

      if (
        typeof reconciliationStatus !== "string" ||
        !allowedReconciliation.includes(reconciliationStatus)
      ) {
        return res.status(400).json({
          success: false,
          message: "Invalid reconciliation status.",
        });
      }

      filter.reconciliationStatus = reconciliationStatus;
    }

    if (status !== undefined) {
      const allowedStatuses = Payment.schema.path("status").enumValues;

      if (typeof status !== "string" || !allowedStatuses.includes(status)) {
        return res.status(400).json({
          success: false,
          message: "Invalid payment status.",
        });
      }

      filter.status = status;
    }

    if (settlementStatus !== undefined) {
      const allowedSettlement =
        Payment.schema.path("settlementStatus").enumValues;

      if (
        typeof settlementStatus !== "string" ||
        !allowedSettlement.includes(settlementStatus)
      ) {
        return res.status(400).json({
          success: false,
          message: "Invalid settlement status.",
        });
      }

      filter.settlementStatus = settlementStatus;
    }

    if (bookingId !== undefined) {
      if (!isValidId(bookingId)) {
        return res.status(400).json({
          success: false,
          message: "Invalid booking ID.",
        });
      }

      filter.booking = bookingId;
    }

    const sort =
      reconciliationStatus === "required"
        ? { reconciliationRecordedAt: -1, createdAt: -1 }
        : { createdAt: -1, _id: -1 };

    const [payments, total] = await Promise.all([
      Payment.find(filter)
        .select(
          "reference booking customer provider environment amountKobo currency status providerTransactionId checkoutLock settlementStatus settledAt reconciliationStatus reconciliationReason reconciliationRecordedAt reconciliationContext initializedAt verifiedAt paidAt createdAt"
        )
        .populate({
          path: "booking",
          select:
            "vehicle rentalPeriod status verificationStatus paymentStatus confirmedAt reconciliationStatus reconciliationReason reconciliationRecordedAt",
        })
        .populate({
          path: "customer",
          select: "firstName lastName email",
        })
        .sort(sort)
        .skip(skip)
        .limit(limit)
        .lean(),

      Payment.countDocuments(filter),
    ]);

    return res.status(200).json({
      success: true,
      message: "Admin test payments retrieved successfully.",
      payments: payments.map((payment) => ({
        reference: payment.reference,
        booking: payment.booking,
        customer: payment.customer,
        provider: payment.provider,
        environment: payment.environment,
        amountKobo: payment.amountKobo,
        currency: payment.currency,
        status: payment.status,
        providerTransactionId: payment.providerTransactionId ?? null,
        checkoutLockId: payment.checkoutLock
          ? String(payment.checkoutLock)
          : null,
        settlementStatus: payment.settlementStatus ?? "unsettled",
        settledAt: payment.settledAt ?? null,
        reconciliationStatus: payment.reconciliationStatus ?? "none",
        reconciliationReason: payment.reconciliationReason || null,
        reconciliationRecordedAt: payment.reconciliationRecordedAt ?? null,
        reconciliationContext: payment.reconciliationContext ?? null,
        initializedAt: payment.initializedAt ?? null,
        verifiedAt: payment.verifiedAt ?? null,
        paidAt: payment.paidAt ?? null,
        createdAt: payment.createdAt ?? null,
      })),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
        hasNextPage: skip + payments.length < total,
      },
    });
  } catch (error) {
    console.error("Retrieve admin test payments failed:", error);

    return res.status(500).json({
      success: false,
      message: "Unable to retrieve admin test payments.",
    });
  }
};

// POST /api/payments/admin/test/:reference/reconcile
export const reconcileAdminTestPayment = async (req, res) => {
  if (
    process.env.NODE_ENV === "production" ||
    process.env.ENABLE_VERIFICATION_SANDBOX_DEMO !== "true"
  ) {
    return res.status(403).json({
      success: false,
      message: "Test payment reconciliation is disabled.",
    });
  }

  const { reference } = req.params;

  if (
    typeof reference !== "string" ||
    !/^[A-Za-z0-9.=-]{1,100}$/.test(reference)
  ) {
    return res.status(400).json({
      success: false,
      message: "Invalid payment reference.",
    });
  }

  // Never accept client-supplied payment outcomes.
  if (req.body && Object.keys(req.body).length > 0) {
    return res.status(400).json({
      success: false,
      message: "This endpoint requires an empty body.",
    });
  }

  if (!process.env.PAYSTACK_SECRET_KEY?.startsWith("sk_test_")) {
    return res.status(503).json({
      success: false,
      message: "Authorized Paystack test credentials are required.",
    });
  }

  try {
    const result = await verifyAndSettleTestPayment({ reference });

    return res.status(200).json({
      success: true,
      outcome: result.outcome,
      idempotent: result.idempotent,
      payment: result.payment,
      booking: result.booking,
      lock: result.lock,
      bookingUpdated: result.bookingUpdated,
      bookingConfirmed: result.bookingConfirmed,
      lockConverted: result.lockConverted,
      lockReleased: result.lockReleased,
      reconciliationRequired: result.reconciliationRequired,
      reconciliationReason: result.reconciliationReason,
      realCheckoutAuthorized: false,
    });
  } catch (error) {
    if (error instanceof PaymentVerificationError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }

    console.error("Admin Paystack test payment reconciliation failed:", error);

    return res.status(502).json({
      success: false,
      message: "Unable to verify Paystack transaction.",
    });
  }
};