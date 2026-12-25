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
  reconcilePaymentAsAdmin,
  PaymentVerificationError,
} from "../services/paymentSettlementService.js";
import {
  initializePaystackTransaction,
  resolvePaystackTestCallbackUrl,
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

export function ensurePaymentIndexes() {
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
    // may initialize a test payment. ("pending" is permitted here so an
    // existing open payment attempt can still be reused cleanly.)
    if (
      booking.status !== "awaiting_payment" ||
      !["unpaid", "pending", "failed"].includes(booking.paymentStatus)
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

    // Validate the configured test callback URL before reserving any Payment record.
    try {
      resolvePaystackTestCallbackUrl();
    } catch (_error) {
      return res.status(503).json({
        success: false,
        message: "Authorized Paystack test callback configuration is required.",
      });
    }

    // Ensure MongoDB indexes have been initialized once.
    await ensurePaymentIndexes();

    const reference = `scouch-test-${randomUUID()}`;
    const reservationSession = await mongoose.startSession();
    let reservationOutcome;

    try {
      reservationOutcome = await reservationSession.withTransaction(async () => {
        const txnNow = new Date();

        const currentBooking = await Booking.findOne({
          _id: booking._id,
          customer: user._id,
        })
          .select("status paymentStatus rentalPeriod")
          .session(reservationSession)
          .lean();

        if (
          !currentBooking ||
          currentBooking.status !== "awaiting_payment" ||
          !["unpaid", "pending", "failed"].includes(currentBooking.paymentStatus)
        ) {
          return {
            statusCode: 409,
            body: {
              success: false,
              message:
                "Booking is no longer awaiting payment.",
            },
          };
        }

        if (
          !(currentBooking.rentalPeriod?.pickupAt instanceof Date) ||
          currentBooking.rentalPeriod.pickupAt <= txnNow
        ) {
          return {
            statusCode: 409,
            body: {
              success: false,
              message: "Rental pickup date must be in the future.",
            },
          };
        }

        // Do not issue another test charge after success.
        const successfulPayment = await Payment.exists({
          booking: booking._id,
          environment: "test",
          status: "success",
        }).session(reservationSession);

        if (successfulPayment) {
          return {
            statusCode: 409,
            body: {
              success: false,
              message: "Test payment already completed.",
            },
          };
        }

        const existingPayment = await Payment.findOne({
          booking: booking._id,
          environment: "test",
          status: {
            $in: UNRESOLVED_PAYMENT_STATUSES,
          },
        })
          .session(reservationSession)
          .lean();

        const currentLock = await CheckoutLock.findOne({
          _id: activeLock._id,
          booking: booking._id,
          customer: user._id,
          status: "active",
          expiresAt: { $gt: txnNow },
        })
          .select("_id lockToken expiresAt")
          .session(reservationSession)
          .lean();

        if (existingPayment) {
          const lockTokenMatches =
            currentLock &&
            (!existingPayment.checkoutLockToken ||
              existingPayment.checkoutLockToken === currentLock.lockToken);

          if (
            lockTokenMatches &&
            existingPayment.authorizationUrl &&
            ["initialized", "pending"].includes(existingPayment.status)
          ) {
            return {
              statusCode: 200,
              body: {
                success: true,
                reused: true,
                payment: {
                  reference: existingPayment.reference,
                  amountKobo: existingPayment.amountKobo,
                  currency: "NGN",
                  authorizationUrl: existingPayment.authorizationUrl,
                  environment: "test",
                  status: existingPayment.status,
                },
                realCheckoutAuthorized: false,
              },
            };
          }

          return {
            statusCode: 409,
            body: {
              success: false,
              message:
                "An existing payment attempt requires reconciliation.",
              reference: existingPayment.reference,
            },
          };
        }

        if (!currentLock) {
          return {
            statusCode: 409,
            body: {
              success: false,
              message:
                "An active checkout lock is required before initializing test payment.",
            },
          };
        }

        // Serialize against concurrent cancel/release transactions by claiming
        // both the Booking paymentStatus and the active CheckoutLock document.
        const claimedBooking = await Booking.findOneAndUpdate(
          {
            _id: booking._id,
            customer: user._id,
            status: "awaiting_payment",
            paymentStatus: { $in: ["unpaid", "failed"] },
          },
          {
            $set: { paymentStatus: "pending" },
          },
          {
            session: reservationSession,
            returnDocument: "after",
            runValidators: true,
          },
        ).lean();

        if (!claimedBooking) {
          return {
            statusCode: 409,
            body: {
              success: false,
              message:
                "Booking payment state changed concurrently. Refresh and try again.",
            },
          };
        }

        const touchedLock = await CheckoutLock.findOneAndUpdate(
          {
            _id: currentLock._id,
            booking: booking._id,
            customer: user._id,
            status: "active",
            expiresAt: { $gt: txnNow },
          },
          {
            $set: { updatedAt: txnNow },
          },
          {
            session: reservationSession,
            returnDocument: "after",
          },
        ).lean();

        if (!touchedLock) {
          return {
            statusCode: 409,
            body: {
              success: false,
              message:
                "Checkout lock is no longer active.",
            },
          };
        }

        const [createdPayment] = await Payment.create(
          [
            {
              booking: booking._id,
              customer: user._id,
              checkoutLock: currentLock._id,
              checkoutLockToken: currentLock.lockToken ?? null,
              reference,
              amountKobo,
              currency: "NGN",
              provider: "paystack",
              environment: "test",
              status: "created",
              settlementStatus: "unsettled",
              reconciliationStatus: "none",
            },
          ],
          { session: reservationSession },
        );

        return { payment: createdPayment };
      }, TRANSACTION_OPTIONS);
    } finally {
      await reservationSession.endSession();
    }

    if (reservationOutcome.statusCode) {
      return res
        .status(reservationOutcome.statusCode)
        .json(reservationOutcome.body);
    }

    const payment = reservationOutcome.payment;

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

      if (reconciliationStatus === "none") {
        filter.$or = [
          { reconciliationStatus: "none" },
          { reconciliationStatus: { $exists: false } },
        ];
      } else {
        filter.reconciliationStatus = reconciliationStatus;
      }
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
          "reference booking customer provider environment amountKobo currency status providerTransactionId checkoutLock settlementStatus settledAt reconciliationStatus reconciliationReason reconciliationRecordedAt reconciliationContext reconciliationAudit initializedAt verifiedAt paidAt createdAt"
        )
        .populate({
          path: "booking",
          select:
            "vehicle rentalPeriod pricing status verificationStatus paymentStatus confirmedAt startedAt completedAt reconciliationStatus reconciliationReason reconciliationRecordedAt",
          populate: {
            path: "vehicle",
            select: "brand model year category isActive operationalStatus",
          },
        })
        .populate({
          path: "customer",
          select: "firstName lastName email phone",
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
        vehicle:
          payment.booking?.vehicle &&
          typeof payment.booking.vehicle === "object"
            ? payment.booking.vehicle
            : null,
        customer: payment.customer,
        provider: payment.provider,
        environment: payment.environment,
        amountKobo: payment.amountKobo,
        amountNGN: Math.round(payment.amountKobo) / 100,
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
        reconciliationAudit: payment.reconciliationAudit ?? [],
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

// GET /api/payments/admin/test/:reference
export const getAdminTestPaymentDetails = async (req, res) => {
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
    const payment = await Payment.findOne({
      reference,
      provider: "paystack",
      environment: "test",
    })
      .select(
        "reference booking customer provider environment amountKobo currency status providerTransactionId checkoutLock settlementStatus settledAt reconciliationStatus reconciliationReason reconciliationRecordedAt reconciliationContext reconciliationAudit initializedAt verifiedAt paidAt createdAt"
      )
      .populate({
        path: "booking",
        select:
          "vehicle rentalPeriod pricing status verificationStatus paymentStatus holdExpiresAt confirmedAt startedAt completedAt confirmedPaymentReference reconciliationStatus reconciliationReason reconciliationRecordedAt",
        populate: {
          path: "vehicle",
          select: "brand model year category isActive operationalStatus",
        },
      })
      .populate({
        path: "customer",
        select: "firstName lastName email phone",
      })
      .lean();

    if (!payment) {
      return res.status(404).json({
        success: false,
        message: "Payment not found.",
      });
    }

    const bookingId = payment.booking?._id ?? payment.booking;
    const lock = bookingId
      ? await CheckoutLock.findOne({ booking: bookingId })
          .select("_id status expiresAt releasedAt convertedAt")
          .lean()
      : null;

    return res.status(200).json({
      success: true,
      message: "Admin test payment details retrieved successfully.",
      payment: {
        reference: payment.reference,
        booking: payment.booking,
        vehicle:
          payment.booking?.vehicle &&
          typeof payment.booking.vehicle === "object"
            ? payment.booking.vehicle
            : null,
        customer: payment.customer,
        provider: payment.provider,
        environment: payment.environment,
        amountKobo: payment.amountKobo,
        amountNGN: Math.round(payment.amountKobo) / 100,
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
        reconciliationAudit: payment.reconciliationAudit ?? [],
        initializedAt: payment.initializedAt ?? null,
        verifiedAt: payment.verifiedAt ?? null,
        paidAt: payment.paidAt ?? null,
        createdAt: payment.createdAt ?? null,
      },
      lock: lock
        ? {
            id: String(lock._id),
            status: lock.status,
            expiresAt: lock.expiresAt ?? null,
            releasedAt: lock.releasedAt ?? null,
            convertedAt: lock.convertedAt ?? null,
          }
        : null,
      realCheckoutAuthorized: false,
    });
  } catch (error) {
    console.error("Retrieve admin test payment details failed:", error);

    return res.status(500).json({
      success: false,
      message: "Unable to retrieve admin test payment details.",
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

  const body = req.body ?? {};
  const bodyKeys = Object.keys(body);
  const allowedBodyKeys = new Set(["action", "reason"]);

  // Never accept client-supplied payment outcomes, amounts, or statuses.
  if (bodyKeys.some((key) => !allowedBodyKeys.has(key))) {
    return res.status(400).json({
      success: false,
      message: "Unsupported fields in reconciliation request.",
    });
  }

  let action = "confirm_reservation";
  let reason = "Admin reconciliation check";

  if (bodyKeys.length > 0) {
    if (body.action !== undefined) {
      if (
        typeof body.action !== "string" ||
        !["confirm_reservation", "preserve_unresolved"].includes(body.action)
      ) {
        return res.status(400).json({
          success: false,
          message:
            "Invalid reconciliation action. Use confirm_reservation or preserve_unresolved.",
        });
      }

      action = body.action;
    }

    if (
      typeof body.reason !== "string" ||
      !body.reason.trim() ||
      body.reason.trim().length > 500
    ) {
      return res.status(400).json({
        success: false,
        message: "A reconciliation reason of 1 to 500 characters is required.",
      });
    }

    reason = body.reason.trim();
  }

  if (!process.env.PAYSTACK_SECRET_KEY?.startsWith("sk_test_")) {
    return res.status(503).json({
      success: false,
      message: "Authorized Paystack test credentials are required.",
    });
  }

  try {
    const result = await reconcilePaymentAsAdmin({
      reference,
      adminId: req.user._id,
      action,
      reason,
    });

    if (result.conflictBlockedConfirmation) {
      return res.status(409).json({
        success: false,
        message:
          "Cannot confirm reservation because confirmation would conflict with vehicle availability or an existing booking.",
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
        auditEntry: result.auditEntry ?? null,
        realCheckoutAuthorized: false,
      });
    }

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
      auditEntry: result.auditEntry ?? null,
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