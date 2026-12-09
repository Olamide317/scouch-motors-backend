import mongoose from "mongoose";

import AvailabilityBlock from "../models/AvailabilityBlock.js";
import Booking from "../models/Booking.js";
import CheckoutLock from "../models/CheckoutLock.js";
import Payment from "../models/Payment.js";
import Vehicle from "../models/Vehicle.js";
import {
  UNRESOLVED_PAYMENT_STATUSES,
  findBlockingCheckoutConflict,
} from "./checkoutLockService.js";
import { verifyPaystackTransaction } from "./paystackService.js";

const REFERENCE_PATTERN = /^[A-Za-z0-9.=-]{1,100}$/;

const TRANSACTION_OPTIONS = {
  readPreference: "primary",
  readConcern: { level: "snapshot" },
  writeConcern: { w: "majority" },
};

export const RECONCILIATION_REASONS = Object.freeze({
  BOOKING_ALREADY_CONFIRMED: "booking_already_confirmed",
  BOOKING_NOT_AWAITING_PAYMENT: "booking_not_awaiting_payment",
  BOOKING_PAYMENT_STATUS_CONFLICT: "booking_payment_status_conflict",
  DUPLICATE_SUCCESSFUL_PAYMENT: "duplicate_successful_payment",
  CONFLICTING_RESERVATION: "conflicting_reservation",
  CONFLICTING_AVAILABILITY_BLOCK: "conflicting_availability_block",
  CONFLICTING_CHECKOUT_LOCK: "conflicting_checkout_lock",
  LOCK_MISSING: "lock_missing",
  LOCK_ASSOCIATION_MISMATCH: "lock_association_mismatch",
  LOCK_ALREADY_CONVERTED: "lock_already_converted",
  LOCK_RELEASED: "lock_released",
  LOCK_NOT_ACTIVE: "lock_not_active",
  LOCK_TOKEN_MISMATCH: "lock_token_mismatch",
  LOCK_EXPIRED: "lock_expired",
  LOCK_PERIOD_MISMATCH: "lock_period_mismatch",
  PICKUP_TIME_PASSED: "pickup_time_passed",
  VEHICLE_UNAVAILABLE: "vehicle_unavailable",
});

export class PaymentVerificationError extends Error {
  constructor(message, statusCode = 409, code = "payment_verification_error") {
    super(message);
    this.name = "PaymentVerificationError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

export class PaymentSettlementError extends PaymentVerificationError {
  constructor(message, statusCode = 409, code = "payment_settlement_error") {
    super(message, statusCode, code);
    this.name = "PaymentSettlementError";
  }
}

export function normalizePaystackStatus(status) {
  switch (status) {
    case "success":
      return "success";

    case "failed":
      return "failed";

    case "abandoned":
      return "abandoned";

    case "ongoing":
    case "pending":
    case "processing":
    case "queued":
      return "pending";

    default:
      // Reversals and unknown provider statuses require explicit reconciliation,
      // never automatic approval or automatic lock release.
      throw new PaymentSettlementError(
        "Transaction requires further reconciliation.",
        409,
        "unsupported_provider_status",
      );
  }
}

function summarizePayment(payment) {
  if (!payment) {
    return null;
  }

  return {
    reference: payment.reference,
    bookingId: String(payment.booking),
    amountKobo: payment.amountKobo,
    currency: payment.currency,
    status: payment.status,
    environment: payment.environment,
    providerTransactionId: payment.providerTransactionId ?? null,
    settlementStatus: payment.settlementStatus ?? "unsettled",
    reconciliationStatus: payment.reconciliationStatus ?? "none",
    reconciliationReason: payment.reconciliationReason || null,
    reconciliationRecordedAt: payment.reconciliationRecordedAt ?? null,
    verifiedAt: payment.verifiedAt ?? null,
    paidAt: payment.paidAt ?? null,
    settledAt: payment.settledAt ?? null,
    checkoutLockId: payment.checkoutLock ? String(payment.checkoutLock) : null,
    realCheckoutAuthorized: false,
  };
}

function summarizeBooking(booking) {
  if (!booking) {
    return null;
  }

  return {
    id: String(booking._id),
    vehicle: String(booking.vehicle),
    rentalPeriod: booking.rentalPeriod ?? null,
    status: booking.status,
    verificationStatus: booking.verificationStatus,
    paymentStatus: booking.paymentStatus,
    holdExpiresAt: booking.holdExpiresAt ?? null,
    confirmedAt: booking.confirmedAt ?? null,
    paidAt: booking.paidAt ?? null,
    confirmedPaymentReference: booking.confirmedPaymentReference ?? null,
    reconciliationStatus: booking.reconciliationStatus ?? "none",
    reconciliationReason: booking.reconciliationReason || null,
    reconciliationPaymentReference:
      booking.reconciliationPaymentReference ?? null,
    reconciliationRecordedAt: booking.reconciliationRecordedAt ?? null,
  };
}

function summarizeLock(lock) {
  if (!lock) {
    return null;
  }

  return {
    id: String(lock._id),
    status: lock.status,
    expiresAt: lock.expiresAt ?? null,
    releasedAt: lock.releasedAt ?? null,
    convertedAt: lock.convertedAt ?? null,
  };
}

function parsePaidAt(rawPaidAt, fallbackDate) {
  if (rawPaidAt) {
    const parsed = new Date(rawPaidAt);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed;
    }
  }

  return fallbackDate;
}

function isValidPaymentRecord(payment) {
  return Boolean(
    payment &&
      payment._id &&
      payment.booking &&
      payment.customer &&
      typeof payment.reference === "string" &&
      REFERENCE_PATTERN.test(payment.reference) &&
      payment.provider === "paystack" &&
      payment.environment === "test" &&
      payment.currency === "NGN" &&
      Number.isSafeInteger(payment.amountKobo) &&
      payment.amountKobo > 0,
  );
}

function assertExpectedAssociations(
  payment,
  { expectedCustomerId = null, expectedBookingId = null },
) {
  if (
    expectedCustomerId !== null &&
    String(payment.customer) !== String(expectedCustomerId)
  ) {
    throw new PaymentSettlementError(
      "Payment does not belong to the specified customer.",
      404,
      "customer_mismatch",
    );
  }

  if (
    expectedBookingId !== null &&
    String(payment.booking) !== String(expectedBookingId)
  ) {
    throw new PaymentSettlementError(
      "Payment does not match the specified booking.",
      409,
      "booking_mismatch",
    );
  }
}

function assertProviderMatchesPayment(payment, verifiedTransaction) {
  if (!verifiedTransaction || typeof verifiedTransaction !== "object") {
    throw new PaymentSettlementError(
      "Missing verified provider transaction data.",
      409,
      "invalid_provider_payload",
    );
  }

  if (
    verifiedTransaction.environment !== "test" ||
    verifiedTransaction.reference !== payment.reference ||
    verifiedTransaction.currency !== payment.currency ||
    !Number.isSafeInteger(verifiedTransaction.amountKobo) ||
    verifiedTransaction.amountKobo <= 0 ||
    verifiedTransaction.amountKobo !== payment.amountKobo
  ) {
    throw new PaymentSettlementError(
      "Provider transaction does not match the payment record.",
      409,
      "transaction_mismatch",
    );
  }
}

function assertBookingMatchesPayment(booking, payment) {
  if (!booking) {
    throw new PaymentSettlementError(
      "Associated booking record not found.",
      409,
      "booking_not_found",
    );
  }

  if (String(booking.customer) !== String(payment.customer)) {
    throw new PaymentSettlementError(
      "Payment customer does not match the associated booking.",
      409,
      "booking_customer_mismatch",
    );
  }

  const totalAmount = booking.pricing?.totalAmount;
  const expectedKobo = Math.round(totalAmount * 100);

  if (
    booking.pricing?.currency !== payment.currency ||
    !Number.isFinite(totalAmount) ||
    totalAmount <= 0 ||
    !Number.isSafeInteger(expectedKobo) ||
    Math.abs(expectedKobo / 100 - totalAmount) > 1e-8 ||
    expectedKobo !== payment.amountKobo
  ) {
    throw new PaymentSettlementError(
      "Payment amount or currency does not match the booking record.",
      409,
      "booking_amount_mismatch",
    );
  }
}

function buildUnsettledSuccessResponse(payment, booking, lock) {
  return {
    outcome: "success_unsettled",
    idempotent: true,
    bookingUpdated: false,
    bookingConfirmed: false,
    lockConverted: false,
    lockReleased: false,
    reconciliationRequired: false,
    reconciliationReason: null,
    payment: summarizePayment(payment),
    booking: summarizeBooking(booking),
    lock: summarizeLock(lock),
    realCheckoutAuthorized: false,
  };
}

function buildAlreadySettledResponse(payment, booking, lock) {
  if (payment.settlementStatus === "confirmed") {
    return {
      outcome: "confirmed",
      idempotent: true,
      bookingUpdated: false,
      bookingConfirmed: true,
      lockConverted: false,
      lockReleased: false,
      reconciliationRequired: false,
      reconciliationReason: null,
      payment: summarizePayment(payment),
      booking: summarizeBooking(booking),
      lock: summarizeLock(lock),
      realCheckoutAuthorized: false,
    };
  }

  return {
    outcome: "reconciliation_required",
    idempotent: true,
    bookingUpdated: false,
    bookingConfirmed: false,
    lockConverted: false,
    lockReleased: false,
    reconciliationRequired: true,
    reconciliationReason: payment.reconciliationReason || "reconciliation_required",
    payment: summarizePayment(payment),
    booking: summarizeBooking(booking),
    lock: summarizeLock(lock),
    realCheckoutAuthorized: false,
  };
}

async function detectReconciliationReason({
  payment,
  booking,
  vehicle,
  lock,
  now,
  session,
}) {
  if (booking.status === "confirmed") {
    return RECONCILIATION_REASONS.BOOKING_ALREADY_CONFIRMED;
  }

  if (booking.status !== "awaiting_payment") {
    return RECONCILIATION_REASONS.BOOKING_NOT_AWAITING_PAYMENT;
  }

  if (booking.paymentStatus === "paid" || booking.paymentStatus === "refunded") {
    return RECONCILIATION_REASONS.BOOKING_PAYMENT_STATUS_CONFLICT;
  }

  const otherSuccessfulPayment = await Payment.exists({
    booking: booking._id,
    _id: { $ne: payment._id },
    status: "success",
  }).session(session);

  if (otherSuccessfulPayment) {
    return RECONCILIATION_REASONS.DUPLICATE_SUCCESSFUL_PAYMENT;
  }

  const pickupAt = booking.rentalPeriod?.pickupAt;
  const returnAt = booking.rentalPeriod?.returnAt;
  const hasValidDates =
    pickupAt instanceof Date &&
    returnAt instanceof Date &&
    !Number.isNaN(pickupAt.getTime()) &&
    !Number.isNaN(returnAt.getTime()) &&
    returnAt > pickupAt;

  if (hasValidDates) {
    const conflictingReservation = await Booking.exists({
      vehicle: booking.vehicle,
      _id: { $ne: booking._id },
      status: { $in: ["confirmed", "in_progress"] },
      "rentalPeriod.pickupAt": { $lt: returnAt },
      "rentalPeriod.returnAt": { $gt: pickupAt },
    }).session(session);

    if (conflictingReservation) {
      return RECONCILIATION_REASONS.CONFLICTING_RESERVATION;
    }

    const conflictingBlock = await AvailabilityBlock.exists({
      vehicle: booking.vehicle,
      isActive: true,
      startAt: { $lt: returnAt },
      endAt: { $gt: pickupAt },
    }).session(session);

    if (conflictingBlock) {
      return RECONCILIATION_REASONS.CONFLICTING_AVAILABILITY_BLOCK;
    }
  }

  if (!lock) {
    return RECONCILIATION_REASONS.LOCK_MISSING;
  }

  if (
    String(lock.customer) !== String(payment.customer) ||
    String(lock.vehicle) !== String(booking.vehicle)
  ) {
    return RECONCILIATION_REASONS.LOCK_ASSOCIATION_MISMATCH;
  }

  if (lock.status === "converted") {
    return RECONCILIATION_REASONS.LOCK_ALREADY_CONVERTED;
  }

  if (lock.status === "released") {
    return RECONCILIATION_REASONS.LOCK_RELEASED;
  }

  if (lock.status !== "active") {
    return RECONCILIATION_REASONS.LOCK_NOT_ACTIVE;
  }

  if (
    payment.checkoutLockToken &&
    lock.lockToken !== payment.checkoutLockToken
  ) {
    return RECONCILIATION_REASONS.LOCK_TOKEN_MISMATCH;
  }

  if (!(lock.expiresAt instanceof Date) || lock.expiresAt <= now) {
    return RECONCILIATION_REASONS.LOCK_EXPIRED;
  }

  if (!hasValidDates || pickupAt <= now) {
    return RECONCILIATION_REASONS.PICKUP_TIME_PASSED;
  }

  const lockPickup = lock.rentalPeriod?.pickupAt;
  const lockReturn = lock.rentalPeriod?.returnAt;

  if (
    !(lockPickup instanceof Date) ||
    !(lockReturn instanceof Date) ||
    lockPickup.getTime() !== pickupAt.getTime() ||
    lockReturn.getTime() !== returnAt.getTime()
  ) {
    return RECONCILIATION_REASONS.LOCK_PERIOD_MISMATCH;
  }

  if (
    !vehicle ||
    !vehicle.isActive ||
    vehicle.operationalStatus !== "available"
  ) {
    return RECONCILIATION_REASONS.VEHICLE_UNAVAILABLE;
  }

  const conflictingLock = await CheckoutLock.exists({
    vehicle: booking.vehicle,
    booking: { $ne: booking._id },
    status: "active",
    expiresAt: { $gt: now },
    "rentalPeriod.pickupAt": { $lt: returnAt },
    "rentalPeriod.returnAt": { $gt: pickupAt },
  }).session(session);

  if (conflictingLock) {
    return RECONCILIATION_REASONS.CONFLICTING_CHECKOUT_LOCK;
  }

  return null;
}

const BOOKING_SELECT =
  "customer vehicle rentalPeriod pricing status verificationStatus paymentStatus holdExpiresAt confirmedAt paidAt confirmedPaymentReference reconciliationStatus reconciliationReason reconciliationPaymentReference reconciliationRecordedAt";

/**
 * Atomically settles a Paystack test transaction that has ALREADY been
 * independently verified against Paystack's API.
 *
 * Callers must NEVER pass unverified client-supplied status fields here.
 */
export async function settleVerifiedPaystackPayment({
  reference,
  verifiedTransaction,
  expectedCustomerId = null,
  expectedBookingId = null,
  now = null,
}) {
  if (process.env.NODE_ENV === "production") {
    throw new PaymentSettlementError(
      "Test payment settlement is disabled in production.",
      403,
      "production_disabled",
    );
  }

  if (typeof reference !== "string" || !REFERENCE_PATTERN.test(reference)) {
    throw new PaymentSettlementError(
      "Invalid payment reference.",
      400,
      "invalid_reference",
    );
  }

  const nextStatus = normalizePaystackStatus(verifiedTransaction?.status);
  const providerTransactionId =
    verifiedTransaction?.providerTransactionId !== undefined &&
    verifiedTransaction?.providerTransactionId !== null
      ? String(verifiedTransaction.providerTransactionId).trim() || null
      : null;

  const session = await mongoose.startSession();

  try {
    return await session.withTransaction(async () => {
      const payment = await Payment.findOne({
        reference,
        provider: "paystack",
        environment: "test",
      })
        .session(session)
        .lean();

      if (!payment) {
        throw new PaymentSettlementError(
          "Payment not found.",
          404,
          "payment_not_found",
        );
      }

      if (!isValidPaymentRecord(payment)) {
        throw new PaymentSettlementError(
          "Payment record is incomplete or invalid.",
          409,
          "incomplete_payment_record",
        );
      }

      assertExpectedAssociations(payment, {
        expectedCustomerId,
        expectedBookingId,
      });

      assertProviderMatchesPayment(payment, verifiedTransaction);

      if (payment.status === "refunded") {
        throw new PaymentSettlementError(
          "Refunded payments cannot be re-settled.",
          409,
          "payment_already_refunded",
        );
      }

      // Idempotent exit for already-settled successful payments (never downgrade
      // or duplicate transitions even if a stale pending/failed reply arrives).
      if (
        payment.status === "success" &&
        (payment.settlementStatus === "confirmed" ||
          payment.settlementStatus === "reconciliation_required")
      ) {
        const [existingBooking, existingLock] = await Promise.all([
          Booking.findById(payment.booking)
            .select(BOOKING_SELECT)
            .session(session)
            .lean(),
          CheckoutLock.findOne({ booking: payment.booking })
            .select("_id status expiresAt releasedAt convertedAt")
            .session(session)
            .lean(),
        ]);

        return buildAlreadySettledResponse(payment, existingBooking, existingLock);
      }

      const effectiveNow = now instanceof Date ? now : new Date();

      // ------------------------------------------------------------------
      // BRANCH 1: Still pending/unresolved at Paystack — preserve the lock
      // ------------------------------------------------------------------
      if (nextStatus === "pending") {
        if (payment.status === "success") {
          const [existingBooking, existingLock] = await Promise.all([
            Booking.findById(payment.booking)
              .select(BOOKING_SELECT)
              .session(session)
              .lean(),
            CheckoutLock.findOne({ booking: payment.booking })
              .select("_id status expiresAt releasedAt convertedAt")
              .session(session)
              .lean(),
          ]);

          return buildUnsettledSuccessResponse(
            payment,
            existingBooking,
            existingLock,
          );
        }

        const updatedPayment = await Payment.findOneAndUpdate(
          {
            _id: payment._id,
            status: { $in: UNRESOLVED_PAYMENT_STATUSES },
          },
          {
            $set: {
              status: "pending",
              verifiedAt: effectiveNow,
              ...(providerTransactionId ? { providerTransactionId } : {}),
            },
          },
          {
            session,
            returnDocument: "after",
            runValidators: true,
          },
        ).lean();

        const currentPayment =
          updatedPayment ??
          (await Payment.findById(payment._id).session(session).lean());

        const [booking, lock] = await Promise.all([
          Booking.findById(payment.booking)
            .select(BOOKING_SELECT)
            .session(session)
            .lean(),
          CheckoutLock.findOne({ booking: payment.booking })
            .select("_id status expiresAt releasedAt convertedAt")
            .session(session)
            .lean(),
        ]);

        return {
          outcome: currentPayment.status,
          idempotent: payment.status === "pending",
          bookingUpdated: false,
          bookingConfirmed: false,
          lockConverted: false,
          lockReleased: false,
          reconciliationRequired: false,
          reconciliationReason: null,
          payment: summarizePayment(currentPayment),
          booking: summarizeBooking(booking),
          lock: summarizeLock(lock),
          realCheckoutAuthorized: false,
        };
      }

      // ------------------------------------------------------------------
      // BRANCH 2: Definitively failed or abandoned — mark terminal &
      //           safely release the matching checkout lock
      // ------------------------------------------------------------------
      if (nextStatus === "failed" || nextStatus === "abandoned") {
        if (payment.status === "success") {
          // Never downgrade an already verified successful payment.
          const [existingBooking, existingLock] = await Promise.all([
            Booking.findById(payment.booking)
              .select(BOOKING_SELECT)
              .session(session)
              .lean(),
            CheckoutLock.findOne({ booking: payment.booking })
              .select("_id status expiresAt releasedAt convertedAt")
              .session(session)
              .lean(),
          ]);

          return buildUnsettledSuccessResponse(
            payment,
            existingBooking,
            existingLock,
          );
        }

        const wasAlreadyTerminal =
          payment.status === "failed" || payment.status === "abandoned";

        const updatedPayment = await Payment.findOneAndUpdate(
          {
            _id: payment._id,
            status: {
              $in: ["created", "initialized", "pending", "failed", "abandoned"],
            },
          },
          {
            $set: {
              status: nextStatus,
              verifiedAt: effectiveNow,
              ...(providerTransactionId ? { providerTransactionId } : {}),
            },
          },
          {
            session,
            returnDocument: "after",
            runValidators: true,
          },
        ).lean();

        const currentPayment =
          updatedPayment ??
          (await Payment.findById(payment._id).session(session).lean());

        const [otherOpenOrSuccessfulPayment, booking] = await Promise.all([
          Payment.exists({
            booking: payment.booking,
            _id: { $ne: payment._id },
            status: { $in: [...UNRESOLVED_PAYMENT_STATUSES, "success"] },
          }).session(session),
          Booking.findById(payment.booking)
            .select(BOOKING_SELECT)
            .session(session)
            .lean(),
        ]);

        let lockReleased = false;
        let currentLock;
        let currentBooking = booking;
        let bookingUpdated = false;

        if (!otherOpenOrSuccessfulPayment) {
          const lockReleaseFilter = {
            booking: payment.booking,
            customer: payment.customer,
            status: "active",
            ...(payment.checkoutLockToken
              ? { lockToken: payment.checkoutLockToken }
              : {}),
          };

          const releasedLock = await CheckoutLock.findOneAndUpdate(
            lockReleaseFilter,
            {
              $set: {
                status: "released",
                releasedAt: effectiveNow,
              },
            },
            {
              session,
              returnDocument: "after",
              runValidators: true,
            },
          ).lean();

          if (releasedLock) {
            lockReleased = true;
            currentLock = releasedLock;
          } else {
            currentLock = await CheckoutLock.findOne({
              booking: payment.booking,
            })
              .select("_id status expiresAt releasedAt convertedAt")
              .session(session)
              .lean();
          }

          if (
            booking &&
            booking.status === "awaiting_payment" &&
            ["unpaid", "pending", "failed"].includes(booking.paymentStatus) &&
            (lockReleased ||
              booking.paymentStatus !== "failed" ||
              booking.holdExpiresAt !== null)
          ) {
            const shouldClearHold =
              lockReleased ||
              !currentLock ||
              currentLock.status !== "active" ||
              currentLock.expiresAt <= effectiveNow;

            const updatedBooking = await Booking.findOneAndUpdate(
              {
                _id: booking._id,
                customer: payment.customer,
                status: "awaiting_payment",
                paymentStatus: { $in: ["unpaid", "pending", "failed"] },
              },
              {
                $set: {
                  paymentStatus: "failed",
                  ...(shouldClearHold ? { holdExpiresAt: null } : {}),
                },
              },
              {
                session,
                returnDocument: "after",
                runValidators: true,
              },
            )
              .select(BOOKING_SELECT)
              .lean();

            if (updatedBooking) {
              currentBooking = updatedBooking;
              bookingUpdated = true;
            }
          }
        } else {
          currentLock = await CheckoutLock.findOne({
            booking: payment.booking,
          })
            .select("_id status expiresAt releasedAt convertedAt")
            .session(session)
            .lean();
        }

        return {
          outcome: nextStatus,
          idempotent: wasAlreadyTerminal && !lockReleased && !bookingUpdated,
          bookingUpdated,
          bookingConfirmed: false,
          lockConverted: false,
          lockReleased,
          reconciliationRequired: false,
          reconciliationReason: null,
          payment: summarizePayment(currentPayment),
          booking: summarizeBooking(currentBooking),
          lock: summarizeLock(currentLock),
          realCheckoutAuthorized: false,
        };
      }

      // ------------------------------------------------------------------
      // BRANCH 3: Authoritatively verified SUCCESSFUL payment
      // ------------------------------------------------------------------
      const booking = await Booking.findById(payment.booking)
        .select(BOOKING_SELECT)
        .session(session)
        .lean();

      assertBookingMatchesPayment(booking, payment);

      const effectivePaidAt = parsePaidAt(
        verifiedTransaction.paidAt,
        payment.paidAt ?? effectiveNow,
      );

      // Recovery/idempotency guard: if this exact payment already confirmed
      // the booking, harmonize the payment document without double-transition.
      if (
        booking.status === "confirmed" &&
        booking.confirmedPaymentReference === payment.reference
      ) {
        const harmonizedPayment = await Payment.findOneAndUpdate(
          { _id: payment._id },
          {
            $set: {
              status: "success",
              settlementStatus: "confirmed",
              reconciliationStatus: "none",
              reconciliationReason: "",
              reconciliationRecordedAt: null,
              verifiedAt: payment.verifiedAt ?? effectiveNow,
              paidAt: effectivePaidAt,
              settledAt: payment.settledAt ?? booking.confirmedAt ?? effectiveNow,
              ...(providerTransactionId ? { providerTransactionId } : {}),
            },
          },
          { session, returnDocument: "after", runValidators: true },
        ).lean();

        const currentLock = await CheckoutLock.findOne({
          booking: booking._id,
        })
          .select("_id status expiresAt releasedAt convertedAt")
          .session(session)
          .lean();

        return buildAlreadySettledResponse(
          harmonizedPayment ?? payment,
          booking,
          currentLock,
        );
      }

      // Serialize on the shared Vehicle document FIRST so concurrent booking
      // confirmations, checkout locks, availability blocks, and status updates
      // cannot produce overlapping confirmed reservations.
      const vehicle = await Vehicle.findOneAndUpdate(
        { _id: booking.vehicle },
        { $inc: { availabilityRevision: 1 } },
        { session, returnDocument: "after" },
      )
        .select("_id isActive operationalStatus")
        .lean();

      const lock = await CheckoutLock.findOne({
        booking: booking._id,
      })
        .session(session)
        .lean();

      const reconciliationReason = await detectReconciliationReason({
        payment,
        booking,
        vehicle,
        lock,
        now: effectiveNow,
        session,
      });

      // --------------------------------------------------------------
      // 3A. Late payment or conflict -> record verified success & flag
      //     for explicit reconciliation without confirming the booking
      // --------------------------------------------------------------
      if (reconciliationReason) {
        const reconciliationContext = {
          lockId: lock?._id ?? null,
          lockStatus: lock?.status ?? "missing",
          lockExpiresAt: lock?.expiresAt ?? null,
          bookingStatus: booking.status,
        };

        const flaggedPayment = await Payment.findOneAndUpdate(
          {
            _id: payment._id,
            $or: [
              { settlementStatus: "unsettled" },
              { settlementStatus: { $exists: false } },
            ],
            status: {
              $in: [
                "created",
                "initialized",
                "pending",
                "failed",
                "abandoned",
                "success",
              ],
            },
          },
          {
            $set: {
              status: "success",
              settlementStatus: "reconciliation_required",
              reconciliationStatus: "required",
              reconciliationReason,
              reconciliationRecordedAt: effectiveNow,
              reconciliationContext,
              verifiedAt: effectiveNow,
              paidAt: effectivePaidAt,
              ...(providerTransactionId ? { providerTransactionId } : {}),
            },
          },
          {
            session,
            returnDocument: "after",
            runValidators: true,
          },
        ).lean();

        if (!flaggedPayment) {
          const latestPayment = await Payment.findById(payment._id)
            .session(session)
            .lean();
          if (
            latestPayment?.status === "success" &&
            (latestPayment.settlementStatus === "confirmed" ||
              latestPayment.settlementStatus === "reconciliation_required")
          ) {
            return buildAlreadySettledResponse(latestPayment, booking, lock);
          }

          throw new PaymentSettlementError(
            "Payment status changed concurrently during settlement.",
            409,
            "concurrent_settlement_conflict",
          );
        }

        // Mark booking for reconciliation visibility without confirming it,
        // converting/releasing locks, or pretending a refund occurred.
        const shouldClearStaleHold =
          booking.status === "awaiting_payment" &&
          (!lock || lock.status !== "active" || lock.expiresAt <= effectiveNow);

        const flaggedBooking = await Booking.findOneAndUpdate(
          {
            _id: booking._id,
            customer: payment.customer,
          },
          {
            $set: {
              reconciliationStatus: "required",
              reconciliationReason,
              reconciliationPaymentReference: payment.reference,
              reconciliationRecordedAt: effectiveNow,
              ...(shouldClearStaleHold ? { holdExpiresAt: null } : {}),
            },
          },
          {
            session,
            returnDocument: "after",
            runValidators: true,
          },
        )
          .select(BOOKING_SELECT)
          .lean();

        return {
          outcome: "reconciliation_required",
          idempotent: false,
          bookingUpdated: false,
          bookingConfirmed: false,
          lockConverted: false,
          lockReleased: false,
          reconciliationRequired: true,
          reconciliationReason,
          payment: summarizePayment(flaggedPayment),
          booking: summarizeBooking(flaggedBooking ?? booking),
          lock: summarizeLock(lock),
          realCheckoutAuthorized: false,
        };
      }

      // --------------------------------------------------------------
      // 3B. Normal successful settlement -> atomically update Payment,
      //     convert CheckoutLock, and confirm Booking
      // --------------------------------------------------------------
      const settledPayment = await Payment.findOneAndUpdate(
        {
          _id: payment._id,
          $or: [
            { settlementStatus: "unsettled" },
            { settlementStatus: { $exists: false } },
          ],
          status: {
            $in: [
              "created",
              "initialized",
              "pending",
              "failed",
              "abandoned",
              "success",
            ],
          },
        },
        {
          $set: {
            status: "success",
            settlementStatus: "confirmed",
            reconciliationStatus: "none",
            reconciliationReason: "",
            reconciliationRecordedAt: null,
            reconciliationContext: null,
            verifiedAt: effectiveNow,
            paidAt: effectivePaidAt,
            settledAt: effectiveNow,
            ...(providerTransactionId ? { providerTransactionId } : {}),
          },
        },
        {
          session,
          returnDocument: "after",
          runValidators: true,
        },
      ).lean();

      if (!settledPayment) {
        const latestPayment = await Payment.findById(payment._id)
          .session(session)
          .lean();
        if (
          latestPayment?.status === "success" &&
          (latestPayment.settlementStatus === "confirmed" ||
            latestPayment.settlementStatus === "reconciliation_required")
        ) {
          return buildAlreadySettledResponse(latestPayment, booking, lock);
        }

        throw new PaymentSettlementError(
          "Payment status changed concurrently during settlement.",
          409,
          "concurrent_settlement_conflict",
        );
      }

      const convertedLock = await CheckoutLock.findOneAndUpdate(
        {
          _id: lock._id,
          booking: booking._id,
          customer: payment.customer,
          lockToken: lock.lockToken,
          status: "active",
          expiresAt: { $gt: effectiveNow },
        },
        {
          $set: {
            status: "converted",
            convertedAt: effectiveNow,
            convertedPaymentReference: payment.reference,
          },
        },
        {
          session,
          returnDocument: "after",
          runValidators: true,
        },
      ).lean();

      if (!convertedLock) {
        throw new PaymentSettlementError(
          "Checkout lock could not be converted atomically.",
          409,
          "lock_conversion_conflict",
        );
      }

      const confirmedBooking = await Booking.findOneAndUpdate(
        {
          _id: booking._id,
          customer: payment.customer,
          status: "awaiting_payment",
          paymentStatus: { $in: ["unpaid", "pending", "failed"] },
        },
        {
          $set: {
            status: "confirmed",
            paymentStatus: "paid",
            confirmedAt: effectiveNow,
            paidAt: effectivePaidAt,
            confirmedPaymentReference: payment.reference,
            holdExpiresAt: null,
            reconciliationStatus: "none",
            reconciliationReason: "",
            reconciliationPaymentReference: null,
            reconciliationRecordedAt: null,
          },
        },
        {
          session,
          returnDocument: "after",
          runValidators: true,
        },
      )
        .select(BOOKING_SELECT)
        .lean();

      if (!confirmedBooking) {
        throw new PaymentSettlementError(
          "Booking could not be confirmed atomically.",
          409,
          "booking_confirmation_conflict",
        );
      }

      return {
        outcome: "confirmed",
        idempotent: false,
        bookingUpdated: true,
        bookingConfirmed: true,
        lockConverted: true,
        lockReleased: false,
        reconciliationRequired: false,
        reconciliationReason: null,
        payment: summarizePayment(settledPayment),
        booking: summarizeBooking(confirmedBooking),
        lock: summarizeLock(convertedLock),
        realCheckoutAuthorized: false,
      };
    }, TRANSACTION_OPTIONS);
  } finally {
    await session.endSession();
  }
}

/**
 * Shared entry point used by BOTH verifyTestPayment (customer verify),
 * handlePaystackTestWebhook (Paystack webhook), and admin reconciliation.
 *
 * Always queries Paystack's API outside any MongoDB transaction before
 * entering the transactional settlement routine, except when the local
 * payment record is already durably settled (idempotent short-circuit).
 */
export async function verifyAndSettleTestPayment({
  reference,
  expectedCustomerId = null,
  expectedBookingId = null,
  verifyTransaction = verifyPaystackTransaction,
  now = null,
}) {
  if (process.env.NODE_ENV === "production") {
    throw new PaymentSettlementError(
      "Test payment verification is disabled in production.",
      403,
      "production_disabled",
    );
  }

  if (typeof reference !== "string" || !REFERENCE_PATTERN.test(reference)) {
    throw new PaymentSettlementError(
      "Invalid payment reference.",
      400,
      "invalid_reference",
    );
  }

  const existingPayment = await Payment.findOne({
    reference,
    provider: "paystack",
    environment: "test",
  }).lean();

  if (!existingPayment) {
    throw new PaymentSettlementError(
      "Payment not found.",
      404,
      "payment_not_found",
    );
  }

  if (!isValidPaymentRecord(existingPayment)) {
    throw new PaymentSettlementError(
      "Payment record is incomplete or invalid.",
      409,
      "incomplete_payment_record",
    );
  }

  assertExpectedAssociations(existingPayment, {
    expectedCustomerId,
    expectedBookingId,
  });

  // Short-circuit repeat calls once a verified successful payment is already
  // durably settled (either confirmed or flagged for reconciliation).
  if (
    existingPayment.status === "success" &&
    (existingPayment.settlementStatus === "confirmed" ||
      existingPayment.settlementStatus === "reconciliation_required")
  ) {
    const [existingBooking, existingLock] = await Promise.all([
      Booking.findById(existingPayment.booking).select(BOOKING_SELECT).lean(),
      CheckoutLock.findOne({ booking: existingPayment.booking })
        .select("_id status expiresAt releasedAt convertedAt")
        .lean(),
    ]);

    return buildAlreadySettledResponse(
      existingPayment,
      existingBooking,
      existingLock,
    );
  }

  // Always verify authoritatively with Paystack outside the MongoDB session.
  // A network timeout or upstream error throws here without modifying DB state
  // or releasing any checkout lock.
  const verifiedTransaction = await verifyTransaction(reference);

  return settleVerifiedPaystackPayment({
    reference,
    verifiedTransaction,
    expectedCustomerId,
    expectedBookingId,
    now,
  });
}

async function detectAdminReconciliationConflict({
  payment,
  booking,
  vehicle,
  lock,
  now,
  session,
}) {
  if (booking.status === "confirmed") {
    return RECONCILIATION_REASONS.BOOKING_ALREADY_CONFIRMED;
  }

  if (booking.status !== "awaiting_payment") {
    return RECONCILIATION_REASONS.BOOKING_NOT_AWAITING_PAYMENT;
  }

  if (booking.paymentStatus === "paid" || booking.paymentStatus === "refunded") {
    return RECONCILIATION_REASONS.BOOKING_PAYMENT_STATUS_CONFLICT;
  }

  const otherSuccessfulPayment = await Payment.exists({
    booking: booking._id,
    _id: { $ne: payment._id },
    status: "success",
  }).session(session);

  if (otherSuccessfulPayment) {
    return RECONCILIATION_REASONS.DUPLICATE_SUCCESSFUL_PAYMENT;
  }

  const pickupAt = booking.rentalPeriod?.pickupAt;
  const returnAt = booking.rentalPeriod?.returnAt;
  const hasValidDates =
    pickupAt instanceof Date &&
    returnAt instanceof Date &&
    !Number.isNaN(pickupAt.getTime()) &&
    !Number.isNaN(returnAt.getTime()) &&
    returnAt > pickupAt;

  if (!hasValidDates || pickupAt <= now) {
    return RECONCILIATION_REASONS.PICKUP_TIME_PASSED;
  }

  const conflictingReservation = await Booking.exists({
    vehicle: booking.vehicle,
    _id: { $ne: booking._id },
    status: { $in: ["confirmed", "in_progress"] },
    "rentalPeriod.pickupAt": { $lt: returnAt },
    "rentalPeriod.returnAt": { $gt: pickupAt },
  }).session(session);

  if (conflictingReservation) {
    return RECONCILIATION_REASONS.CONFLICTING_RESERVATION;
  }

  const conflictingBlock = await AvailabilityBlock.exists({
    vehicle: booking.vehicle,
    isActive: true,
    startAt: { $lt: returnAt },
    endAt: { $gt: pickupAt },
  }).session(session);

  if (conflictingBlock) {
    return RECONCILIATION_REASONS.CONFLICTING_AVAILABILITY_BLOCK;
  }

  if (
    !vehicle ||
    !vehicle.isActive ||
    vehicle.operationalStatus !== "available"
  ) {
    return RECONCILIATION_REASONS.VEHICLE_UNAVAILABLE;
  }

  const blockingConflict = await findBlockingCheckoutConflict({
    vehicleId: booking.vehicle,
    pickupAt,
    returnAt,
    excludeBookingId: booking._id,
    now,
    session,
  });

  if (blockingConflict.blocked) {
    return RECONCILIATION_REASONS.CONFLICTING_CHECKOUT_LOCK;
  }

  if (lock) {
    if (
      String(lock.customer) !== String(payment.customer) ||
      String(lock.vehicle) !== String(booking.vehicle)
    ) {
      return RECONCILIATION_REASONS.LOCK_ASSOCIATION_MISMATCH;
    }

    if (lock.status === "converted") {
      return RECONCILIATION_REASONS.LOCK_ALREADY_CONVERTED;
    }

    if (!["active", "released"].includes(lock.status)) {
      return RECONCILIATION_REASONS.LOCK_NOT_ACTIVE;
    }

    // If a newer unexpired checkout lock exists on this same booking with a
    // different lockToken, refuse to hijack the newer attempt's lock.
    if (
      lock.status === "active" &&
      lock.expiresAt instanceof Date &&
      lock.expiresAt > now &&
      payment.checkoutLockToken &&
      lock.lockToken !== payment.checkoutLockToken
    ) {
      return RECONCILIATION_REASONS.LOCK_TOKEN_MISMATCH;
    }

    const lockPickup = lock.rentalPeriod?.pickupAt;
    const lockReturn = lock.rentalPeriod?.returnAt;

    if (
      !(lockPickup instanceof Date) ||
      !(lockReturn instanceof Date) ||
      lockPickup.getTime() !== pickupAt.getTime() ||
      lockReturn.getTime() !== returnAt.getTime()
    ) {
      return RECONCILIATION_REASONS.LOCK_PERIOD_MISMATCH;
    }
  }

  return null;
}

const VALID_ADMIN_RECONCILIATION_ACTIONS = new Set([
  "confirm_reservation",
  "preserve_unresolved",
]);

/**
 * Auditable administrator reconciliation workflow for test-mode payments.
 *
 * - Always verifies the transaction with Paystack before mutating unresolved
 *   or flagged reconciliation records.
 * - Rechecks booking ownership, amount, vehicle readiness, overlapping
 *   reservations/blocks/locks, and checkout-lock state inside a snapshot txn.
 * - Never confirms a booking solely on admin click; conflicts keep the case
 *   flagged as reconciliation_required and append an audit entry.
 */
export async function reconcilePaymentAsAdmin({
  reference,
  adminId,
  action = "confirm_reservation",
  reason = "",
  verifyTransaction = verifyPaystackTransaction,
  now = null,
}) {
  if (process.env.NODE_ENV === "production") {
    throw new PaymentSettlementError(
      "Test payment reconciliation is disabled in production.",
      403,
      "production_disabled",
    );
  }

  if (typeof reference !== "string" || !REFERENCE_PATTERN.test(reference)) {
    throw new PaymentSettlementError(
      "Invalid payment reference.",
      400,
      "invalid_reference",
    );
  }

  if (!/^[a-fA-F0-9]{24}$/.test(String(adminId ?? ""))) {
    throw new PaymentSettlementError(
      "Valid administrator identity is required.",
      403,
      "invalid_admin",
    );
  }

  if (!VALID_ADMIN_RECONCILIATION_ACTIONS.has(action)) {
    throw new PaymentSettlementError(
      "Invalid reconciliation action. Use confirm_reservation or preserve_unresolved.",
      400,
      "invalid_reconciliation_action",
    );
  }

  if (typeof reason !== "string" || reason.trim().length > 500) {
    throw new PaymentSettlementError(
      "Reconciliation reason must be a string up to 500 characters.",
      400,
      "invalid_reconciliation_reason",
    );
  }

  const trimmedReason = reason.trim();

  const preflightPayment = await Payment.findOne({
    reference,
    provider: "paystack",
    environment: "test",
  }).lean();

  if (!preflightPayment) {
    throw new PaymentSettlementError(
      "Payment not found.",
      404,
      "payment_not_found",
    );
  }

  if (!isValidPaymentRecord(preflightPayment)) {
    throw new PaymentSettlementError(
      "Payment record is incomplete or invalid.",
      409,
      "incomplete_payment_record",
    );
  }

  if (preflightPayment.status === "refunded") {
    throw new PaymentSettlementError(
      "Refunded payments cannot be reconciled into confirmation.",
      409,
      "payment_already_refunded",
    );
  }

  // Idempotent return when this payment was already durably confirmed.
  if (
    preflightPayment.status === "success" &&
    preflightPayment.settlementStatus === "confirmed"
  ) {
    const [existingBooking, existingLock] = await Promise.all([
      Booking.findById(preflightPayment.booking).select(BOOKING_SELECT).lean(),
      CheckoutLock.findOne({ booking: preflightPayment.booking })
        .select("_id status expiresAt releasedAt convertedAt")
        .lean(),
    ]);

    return {
      ...buildAlreadySettledResponse(preflightPayment, existingBooking, existingLock),
      conflictBlockedConfirmation: false,
      auditEntry:
        preflightPayment.reconciliationAudit?.[
          preflightPayment.reconciliationAudit.length - 1
        ] ?? null,
    };
  }

  // Always verify against Paystack outside any MongoDB transaction first.
  const verifiedTransaction = await verifyTransaction(reference);
  assertProviderMatchesPayment(preflightPayment, verifiedTransaction);

  const nextStatus = normalizePaystackStatus(verifiedTransaction.status);

  // If Paystack no longer confirms success on an already-flagged payment,
  // never overwrite local reconciliation evidence.
  if (
    preflightPayment.settlementStatus === "reconciliation_required" &&
    nextStatus !== "success"
  ) {
    throw new PaymentSettlementError(
      "Paystack verification did not return a successful status for this flagged payment.",
      409,
      "provider_status_conflict",
    );
  }

  // For unsettled (created/initialized/pending/failed/abandoned) payments whose
  // authoritative Paystack status is not success, settle via the shared service
  // and record an administrative verification audit entry when state changed.
  if (nextStatus !== "success") {
    const settled = await settleVerifiedPaystackPayment({
      reference,
      verifiedTransaction,
      now,
    });

    const recordedAt = now instanceof Date ? now : new Date();
    const auditEntry = {
      admin: adminId,
      action: "verify_status",
      reason: trimmedReason || "Admin verified unresolved payment status",
      outcome: settled.outcome,
      conflictReason: null,
      previousSettlementStatus: preflightPayment.settlementStatus ?? "unsettled",
      previousBookingStatus: settled.booking?.status ?? null,
      resultingBookingStatus: settled.booking?.status ?? null,
      recordedAt,
    };

    if (!settled.idempotent) {
      await Payment.updateOne(
        { _id: preflightPayment._id },
        { $push: { reconciliationAudit: auditEntry } },
      );
    }

    return {
      ...settled,
      conflictBlockedConfirmation: false,
      auditEntry,
    };
  }

  const session = await mongoose.startSession();

  try {
    return await session.withTransaction(async () => {
      const effectiveNow = now instanceof Date ? now : new Date();

      const payment = await Payment.findOne({
        reference,
        provider: "paystack",
        environment: "test",
      })
        .session(session)
        .lean();

      if (!payment) {
        throw new PaymentSettlementError(
          "Payment not found.",
          404,
          "payment_not_found",
        );
      }

      if (
        payment.status === "success" &&
        payment.settlementStatus === "confirmed"
      ) {
        const [existingBooking, existingLock] = await Promise.all([
          Booking.findById(payment.booking).select(BOOKING_SELECT).session(session).lean(),
          CheckoutLock.findOne({ booking: payment.booking })
            .select("_id status expiresAt releasedAt convertedAt")
            .session(session)
            .lean(),
        ]);

        return {
          ...buildAlreadySettledResponse(payment, existingBooking, existingLock),
          conflictBlockedConfirmation: false,
          auditEntry:
            payment.reconciliationAudit?.[
              payment.reconciliationAudit.length - 1
            ] ?? null,
        };
      }

      const booking = await Booking.findById(payment.booking)
        .select(BOOKING_SELECT)
        .session(session)
        .lean();

      assertBookingMatchesPayment(booking, payment);

      const effectivePaidAt = parsePaidAt(
        verifiedTransaction.paidAt,
        payment.paidAt ?? effectiveNow,
      );

      // Recovery guard if this exact payment already confirmed the booking.
      if (
        booking.status === "confirmed" &&
        booking.confirmedPaymentReference === payment.reference
      ) {
        const harmonizedPayment = await Payment.findOneAndUpdate(
          { _id: payment._id },
          {
            $set: {
              status: "success",
              settlementStatus: "confirmed",
              reconciliationStatus: "none",
              reconciliationReason: "",
              reconciliationRecordedAt: null,
              reconciliationContext: null,
              verifiedAt: payment.verifiedAt ?? effectiveNow,
              paidAt: effectivePaidAt,
              settledAt: payment.settledAt ?? booking.confirmedAt ?? effectiveNow,
              ...(verifiedTransaction.providerTransactionId
                ? { providerTransactionId: String(verifiedTransaction.providerTransactionId) }
                : {}),
            },
          },
          { session, returnDocument: "after", runValidators: true },
        ).lean();

        const currentLock = await CheckoutLock.findOne({
          booking: booking._id,
        })
          .select("_id status expiresAt releasedAt convertedAt")
          .session(session)
          .lean();

        return {
          ...buildAlreadySettledResponse(
            harmonizedPayment ?? payment,
            booking,
            currentLock,
          ),
          conflictBlockedConfirmation: false,
          auditEntry:
            (harmonizedPayment ?? payment).reconciliationAudit?.[
              (harmonizedPayment ?? payment).reconciliationAudit.length - 1
            ] ?? null,
        };
      }

      const vehicle = await Vehicle.findOneAndUpdate(
        { _id: booking.vehicle },
        { $inc: { availabilityRevision: 1 } },
        { session, returnDocument: "after" },
      )
        .select("_id isActive operationalStatus")
        .lean();

      const lock = await CheckoutLock.findOne({
        booking: booking._id,
      })
        .session(session)
        .lean();

      const conflictReason = await detectAdminReconciliationConflict({
        payment,
        booking,
        vehicle,
        lock,
        now: effectiveNow,
        session,
      });

      if (action === "preserve_unresolved" || conflictReason !== null) {
        const finalReason =
          conflictReason ||
          payment.reconciliationReason ||
          "reconciliation_required";

        const latestAudit =
          payment.reconciliationAudit?.[payment.reconciliationAudit.length - 1] ??
          null;

        const isIdempotentPreserve =
          action === "preserve_unresolved" &&
          payment.status === "success" &&
          payment.settlementStatus === "reconciliation_required" &&
          payment.reconciliationStatus === "required" &&
          payment.reconciliationReason === finalReason &&
          latestAudit &&
          String(latestAudit.admin) === String(adminId) &&
          latestAudit.action === "preserve_unresolved" &&
          latestAudit.reason === trimmedReason;

        if (isIdempotentPreserve) {
          return {
            outcome: "reconciliation_required",
            conflictBlockedConfirmation: false,
            idempotent: true,
            bookingUpdated: false,
            bookingConfirmed: false,
            lockConverted: false,
            lockReleased: false,
            reconciliationRequired: true,
            reconciliationReason: finalReason,
            auditEntry: latestAudit,
            payment: summarizePayment(payment),
            booking: summarizeBooking(booking),
            lock: summarizeLock(lock),
            realCheckoutAuthorized: false,
          };
        }

        const auditEntry = {
          admin: adminId,
          action,
          reason: trimmedReason,
          outcome: "preserved_unresolved",
          conflictReason: conflictReason ?? (payment.reconciliationReason || null),
          previousSettlementStatus: payment.settlementStatus ?? "unsettled",
          previousBookingStatus: booking.status,
          resultingBookingStatus: booking.status,
          recordedAt: effectiveNow,
        };

        const reconciliationContext = {
          lockId: lock?._id ?? null,
          lockStatus: lock?.status ?? "missing",
          lockExpiresAt: lock?.expiresAt ?? null,
          bookingStatus: booking.status,
        };

        const preservedPayment = await Payment.findOneAndUpdate(
          {
            _id: payment._id,
            settlementStatus: { $ne: "confirmed" },
          },
          {
            $set: {
              status: "success",
              settlementStatus: "reconciliation_required",
              reconciliationStatus: "required",
              reconciliationReason: finalReason,
              reconciliationRecordedAt:
                payment.reconciliationRecordedAt ?? effectiveNow,
              reconciliationContext,
              verifiedAt: payment.verifiedAt ?? effectiveNow,
              paidAt: effectivePaidAt,
              ...(verifiedTransaction.providerTransactionId
                ? {
                    providerTransactionId: String(
                      verifiedTransaction.providerTransactionId,
                    ),
                  }
                : {}),
            },
            $push: {
              reconciliationAudit: auditEntry,
            },
          },
          { session, returnDocument: "after", runValidators: true },
        ).lean();

        const updatedBooking = await Booking.findOneAndUpdate(
          {
            _id: booking._id,
            customer: payment.customer,
          },
          {
            $set: {
              reconciliationStatus: "required",
              reconciliationReason: finalReason,
              reconciliationPaymentReference: payment.reference,
              reconciliationRecordedAt:
                booking.reconciliationRecordedAt ?? effectiveNow,
            },
          },
          { session, returnDocument: "after", runValidators: true },
        )
          .select(BOOKING_SELECT)
          .lean();

        return {
          outcome: "reconciliation_required",
          conflictBlockedConfirmation:
            action === "confirm_reservation" && conflictReason !== null,
          idempotent: false,
          bookingUpdated: false,
          bookingConfirmed: false,
          lockConverted: false,
          lockReleased: false,
          reconciliationRequired: true,
          reconciliationReason: finalReason,
          auditEntry,
          payment: summarizePayment(preservedPayment ?? payment),
          booking: summarizeBooking(updatedBooking ?? booking),
          lock: summarizeLock(lock),
          realCheckoutAuthorized: false,
        };
      }

      // Safe resolution path: confirm the reservation cleanly.
      let convertedLock = null;
      if (lock) {
        convertedLock = await CheckoutLock.findOneAndUpdate(
          {
            _id: lock._id,
            booking: booking._id,
            customer: payment.customer,
            status: { $in: ["active", "released"] },
          },
          {
            $set: {
              status: "converted",
              convertedAt: effectiveNow,
              convertedPaymentReference: payment.reference,
            },
          },
          { session, returnDocument: "after", runValidators: true },
        ).lean();

        if (!convertedLock) {
          throw new PaymentSettlementError(
            "Checkout lock could not be converted atomically during reconciliation.",
            409,
            "lock_conversion_conflict",
          );
        }
      }

      const auditEntry = {
        admin: adminId,
        action: "confirm_reservation",
        reason: trimmedReason,
        outcome: "confirmed",
        conflictReason: null,
        previousSettlementStatus: payment.settlementStatus ?? "unsettled",
        previousBookingStatus: booking.status,
        resultingBookingStatus: "confirmed",
        recordedAt: effectiveNow,
      };

      const settledPayment = await Payment.findOneAndUpdate(
        {
          _id: payment._id,
          settlementStatus: { $ne: "confirmed" },
        },
        {
          $set: {
            status: "success",
            settlementStatus: "confirmed",
            reconciliationStatus: "none",
            reconciliationReason: "",
            reconciliationRecordedAt: null,
            reconciliationContext: null,
            verifiedAt: payment.verifiedAt ?? effectiveNow,
            paidAt: effectivePaidAt,
            settledAt: effectiveNow,
            ...(verifiedTransaction.providerTransactionId
              ? {
                  providerTransactionId: String(
                    verifiedTransaction.providerTransactionId,
                  ),
                }
              : {}),
          },
          $push: {
            reconciliationAudit: auditEntry,
          },
        },
        { session, returnDocument: "after", runValidators: true },
      ).lean();

      if (!settledPayment) {
        throw new PaymentSettlementError(
          "Payment settlement state changed concurrently during reconciliation.",
          409,
          "concurrent_settlement_conflict",
        );
      }

      const confirmedBooking = await Booking.findOneAndUpdate(
        {
          _id: booking._id,
          customer: payment.customer,
          status: "awaiting_payment",
          paymentStatus: { $in: ["unpaid", "pending", "failed"] },
        },
        {
          $set: {
            status: "confirmed",
            paymentStatus: "paid",
            confirmedAt: effectiveNow,
            paidAt: effectivePaidAt,
            confirmedPaymentReference: payment.reference,
            holdExpiresAt: null,
            reconciliationStatus: "none",
            reconciliationReason: "",
            reconciliationPaymentReference: null,
            reconciliationRecordedAt: null,
          },
        },
        { session, returnDocument: "after", runValidators: true },
      )
        .select(BOOKING_SELECT)
        .lean();

      if (!confirmedBooking) {
        throw new PaymentSettlementError(
          "Booking could not be confirmed atomically during reconciliation.",
          409,
          "booking_confirmation_conflict",
        );
      }

      return {
        outcome: "confirmed",
        conflictBlockedConfirmation: false,
        idempotent: false,
        bookingUpdated: true,
        bookingConfirmed: true,
        lockConverted: Boolean(convertedLock),
        lockReleased: false,
        reconciliationRequired: false,
        reconciliationReason: null,
        auditEntry,
        payment: summarizePayment(settledPayment),
        booking: summarizeBooking(confirmedBooking),
        lock: summarizeLock(convertedLock),
        realCheckoutAuthorized: false,
      };
    }, TRANSACTION_OPTIONS);
  } finally {
    await session.endSession();
  }
}
