import mongoose from "mongoose";
import { randomUUID } from "node:crypto";

import User from "../models/User.js";
import Vehicle from "../models/Vehicle.js";
import Booking from "../models/Booking.js";
import Payment from "../models/Payment.js";
import AvailabilityBlock from "../models/AvailabilityBlock.js";
import CheckoutLock from "../models/CheckoutLock.js";
import { evaluateCheckoutVerificationEligibility } from "../modules/verification/services/sandboxEligibilityService.js";

const DEFAULT_CHECKOUT_LOCK_MINUTES = 15;
const MIN_CHECKOUT_LOCK_MINUTES = 1;
const MAX_CHECKOUT_LOCK_MINUTES = 60;

export const UNRESOLVED_PAYMENT_STATUSES = [
  "created",
  "initialized",
  "pending",
];

export const EXPIRABLE_BOOKING_STATUSES = [
  "requested",
  "provisionally_approved",
  "awaiting_payment",
];

const TRANSACTION_OPTIONS = {
  readPreference: "primary",
  readConcern: { level: "snapshot" },
  writeConcern: { w: "majority" },
};

const isValidId = (value) =>
  /^[a-fA-F0-9]{24}$/.test(String(value ?? ""));

let checkoutLockIndexesPromise = null;

/**
 * Initializes CheckoutLock indexes once outside active transactions.
 * Resets cached promise on failure so subsequent attempts can recover.
 */
export function ensureCheckoutLockIndexes() {
  if (!checkoutLockIndexesPromise) {
    checkoutLockIndexesPromise = CheckoutLock.init().catch((error) => {
      checkoutLockIndexesPromise = null;
      throw error;
    });
  }

  return checkoutLockIndexesPromise;
}

export function resolveCheckoutLockMinutes(
  rawValue = process.env.CHECKOUT_LOCK_MINUTES,
) {
  if (rawValue === undefined || String(rawValue).trim() === "") {
    return DEFAULT_CHECKOUT_LOCK_MINUTES;
  }

  const trimmed = String(rawValue).trim();

  if (!/^\d+$/.test(trimmed)) {
    throw new Error(
      "CHECKOUT_LOCK_MINUTES must be a whole number between 1 and 60.",
    );
  }

  const parsed = Number(trimmed);

  if (
    !Number.isSafeInteger(parsed) ||
    parsed < MIN_CHECKOUT_LOCK_MINUTES ||
    parsed > MAX_CHECKOUT_LOCK_MINUTES
  ) {
    throw new Error(
      `CHECKOUT_LOCK_MINUTES must be between ${MIN_CHECKOUT_LOCK_MINUTES} and ${MAX_CHECKOUT_LOCK_MINUTES}.`,
    );
  }

  return parsed;
}

// Business errors that a controller can handle.
export class CheckoutLockError extends Error {
  constructor(message, statusCode = 409, details = null) {
    super(message);
    this.name = "CheckoutLockError";
    this.statusCode = statusCode;
    this.details = details;
  }
}

function summarizeBooking(booking) {
  return {
    id: booking._id,
    customer: booking.customer,
    vehicle: booking.vehicle,
    rentalPeriod: booking.rentalPeriod,
    status: booking.status,
    verificationStatus: booking.verificationStatus,
    paymentStatus: booking.paymentStatus,
    holdExpiresAt: booking.holdExpiresAt ?? null,
    cancelledAt: booking.cancelledAt ?? null,
    cancelledBy: booking.cancelledBy ?? null,
    cancellationReason: booking.cancellationReason ?? "",
  };
}

function attachSession(query, session) {
  return session ? query.session(session) : query;
}

/**
 * Checks whether a vehicle (and optional rental period) is currently blocked by
 * either:
 *   1. An active, unexpired CheckoutLock, OR
 *   2. An expired active CheckoutLock whose booking still has an unresolved
 *      Payment ("created", "initialized", or "pending").
 *
 * A lock whose payment remains unresolved must NOT become available to a
 * competing customer merely because its deadline timestamp elapsed.
 */
export async function findBlockingCheckoutConflict({
  vehicleId,
  pickupAt = null,
  returnAt = null,
  excludeBookingId = null,
  now = new Date(),
  session = null,
}) {
  const baseLockFilter = {
    vehicle: vehicleId,
    status: "active",
    ...(excludeBookingId ? { booking: { $ne: excludeBookingId } } : {}),
    ...(pickupAt && returnAt
      ? {
          "rentalPeriod.pickupAt": { $lt: returnAt },
          "rentalPeriod.returnAt": { $gt: pickupAt },
        }
      : {}),
  };

  const unexpiredLock = await attachSession(
    CheckoutLock.exists({
      ...baseLockFilter,
      expiresAt: { $gt: now },
    }),
    session,
  );

  if (unexpiredLock) {
    return {
      blocked: true,
      reason: "active_checkout_lock",
    };
  }

  const expiredActiveLocks = await attachSession(
    CheckoutLock.find({
      ...baseLockFilter,
      expiresAt: { $lte: now },
    }).select("booking"),
    session,
  ).lean();

  if (expiredActiveLocks.length > 0) {
    const expiredBookingIds = expiredActiveLocks.map((item) => item.booking);

    const unresolvedPayment = await attachSession(
      Payment.exists({
        booking: { $in: expiredBookingIds },
        status: { $in: UNRESOLVED_PAYMENT_STATUSES },
      }),
      session,
    );

    if (unresolvedPayment) {
      return {
        blocked: true,
        reason: "unresolved_payment_hold",
      };
    }
  }

  return {
    blocked: false,
    reason: null,
  };
}

/**
 * Releases any active CheckoutLock for a booking inside an existing transaction.
 */
export async function releaseActiveCheckoutLockInSession({
  bookingId,
  now = new Date(),
  session,
}) {
  const released = await CheckoutLock.findOneAndUpdate(
    {
      booking: bookingId,
      status: "active",
    },
    {
      $set: {
        status: "released",
        releasedAt: now,
      },
    },
    {
      session,
      returnDocument: "after",
      runValidators: true,
    },
  );

  return Boolean(released);
}

/**
 * Transitions an unconfirmed booking whose pickup time has passed to "expired",
 * clears holdExpiresAt, and releases any active CheckoutLock inside a transaction.
 */
export async function expireBookingIfPastPickupInSession({
  booking,
  now = new Date(),
  session,
}) {
  const pickupAt = booking?.rentalPeriod?.pickupAt;

  if (
    !booking ||
    !EXPIRABLE_BOOKING_STATUSES.includes(booking.status) ||
    !(pickupAt instanceof Date) ||
    !Number.isFinite(pickupAt.getTime()) ||
    pickupAt > now
  ) {
    return null;
  }

  await releaseActiveCheckoutLockInSession({
    bookingId: booking._id,
    now,
    session,
  });

  const expiredBooking = await Booking.findOneAndUpdate(
    {
      _id: booking._id,
      status: { $in: EXPIRABLE_BOOKING_STATUSES },
    },
    {
      $set: {
        status: "expired",
        holdExpiresAt: null,
      },
    },
    {
      session,
      returnDocument: "after",
      runValidators: true,
    },
  ).select(
    "customer vehicle rentalPeriod status verificationStatus paymentStatus holdExpiresAt cancelledAt cancelledBy cancellationReason",
  );

  return expiredBooking ? summarizeBooking(expiredBooking) : null;
}

export const acquireCheckoutLock = async ({ bookingId, customerId }) => {
  // 1. Validate identifiers and lock duration configuration
  if (!isValidId(bookingId) || !isValidId(customerId)) {
    throw new CheckoutLockError(
      "Valid booking and customer IDs are required",
      400,
    );
  }

  let lockMinutes;

  try {
    lockMinutes = resolveCheckoutLockMinutes();
  } catch (error) {
    throw new CheckoutLockError(error.message, 500);
  }

  const lockDurationMs = lockMinutes * 60 * 1000;

  // 2. Ensure CheckoutLock indexes exist once, outside any transaction
  await ensureCheckoutLockIndexes();

  const session = await mongoose.startSession();

  try {
    // 3. Execute the entire operation in a snapshot transaction
    const outcome = await session.withTransaction(async () => {
      // A. Retrieve the booking and enforce customer ownership
      const booking = await Booking.findById(bookingId)
        .select(
          "customer vehicle rentalPeriod status verificationStatus paymentStatus holdExpiresAt cancelledAt cancelledBy cancellationReason",
        )
        .session(session)
        .lean();

      if (!booking || String(booking.customer) !== String(customerId)) {
        throw new CheckoutLockError("Booking not found", 404);
      }

      const pickupAt = booking.rentalPeriod?.pickupAt;
      const returnAt = booking.rentalPeriod?.returnAt;

      if (
        !(pickupAt instanceof Date) ||
        !(returnAt instanceof Date) ||
        Number.isNaN(pickupAt.getTime()) ||
        Number.isNaN(returnAt.getTime()) ||
        returnAt <= pickupAt
      ) {
        throw new CheckoutLockError("Booking has invalid rental dates", 400);
      }

      const now = new Date();

      // B. Lazily expire unconfirmed bookings whose pickup time has passed.
      // Return (rather than throw) so the expiration commits cleanly.
      if (EXPIRABLE_BOOKING_STATUSES.includes(booking.status) && pickupAt <= now) {
        const hasPaymentActivity = await Payment.exists({
          booking: booking._id,
          status: { $in: [...UNRESOLVED_PAYMENT_STATUSES, "success"] },
        }).session(session);

        if (!hasPaymentActivity) {
          const expiredBooking = await expireBookingIfPastPickupInSession({
            booking,
            now,
            session,
          });

          return {
            expired: true,
            booking: expiredBooking,
          };
        }

        throw new CheckoutLockError(
          "Rental pickup date must be in the future",
          409,
        );
      }

      // C. Require admin-approved provisionally_approved or awaiting_payment
      if (
        !["provisionally_approved", "awaiting_payment"].includes(booking.status)
      ) {
        throw new CheckoutLockError("Booking is not ready for checkout", 409);
      }

      // D. Validate customer account & identity verification eligibility
      const user = await User.findById(customerId)
        .select(
          "isActive accountStatus identityRevision accountLifecycleRevision",
        )
        .session(session)
        .lean();

      const eligibility = await evaluateCheckoutVerificationEligibility({
        user,
        bookingVerificationStatus: booking.verificationStatus,
        dbSession: session,
      });

      if (!eligibility.eligible) {
        if (eligibility.reason === "account_unavailable") {
          throw new CheckoutLockError("Account unavailable", 403);
        }

        throw new CheckoutLockError(
          "Customer identity verification is required before checkout",
          403,
          { reason: eligibility.reason },
        );
      }

      // E. Reject bookings that already have a completed payment
      const completedPayment = await Payment.exists({
        booking: booking._id,
        status: "success",
      }).session(session);

      if (
        completedPayment ||
        booking.paymentStatus === "paid" ||
        booking.paymentStatus === "refunded"
      ) {
        throw new CheckoutLockError(
          "Booking payment status does not allow checkout",
          409,
        );
      }

      // F. Inspect this booking's existing CheckoutLock before bumping
      //    Vehicle.availabilityRevision so idempotent reuse stays lightweight.
      let lock = await CheckoutLock.findOne({
        booking: booking._id,
      }).session(session);

      if (lock && lock.status === "converted") {
        throw new CheckoutLockError(
          "Checkout lock has already been converted",
          409,
        );
      }

      // G. Idempotent reuse of an existing active, unexpired lock
      //    (does NOT increment Vehicle.availabilityRevision).
      if (lock && lock.status === "active" && lock.expiresAt > now) {
        const vehicleAvailable = await Vehicle.exists({
          _id: booking.vehicle,
          isActive: true,
          operationalStatus: "available",
        }).session(session);

        if (!vehicleAvailable) {
          throw new CheckoutLockError(
            "Vehicle is not available for checkout",
            409,
          );
        }

        let currentBooking = booking;
        const needsBookingSync =
          booking.status !== "awaiting_payment" ||
          booking.verificationStatus !== eligibility.verificationStatus ||
          !booking.holdExpiresAt ||
          booking.holdExpiresAt.getTime() !== lock.expiresAt.getTime();

        if (needsBookingSync) {
          currentBooking = await Booking.findOneAndUpdate(
            {
              _id: booking._id,
              status: { $in: ["provisionally_approved", "awaiting_payment"] },
            },
            {
              $set: {
                status: "awaiting_payment",
                verificationStatus: eligibility.verificationStatus,
                holdExpiresAt: lock.expiresAt,
              },
            },
            {
              session,
              returnDocument: "after",
              runValidators: true,
            },
          )
            .select(
              "customer vehicle rentalPeriod status verificationStatus paymentStatus holdExpiresAt cancelledAt cancelledBy cancellationReason",
            )
            .lean();

          if (!currentBooking) {
            throw new CheckoutLockError(
              "Booking status changed during checkout",
              409,
            );
          }
        }

        return {
          expired: false,
          lockId: lock._id,
          lockToken: lock.lockToken,
          expiresAt: lock.expiresAt,
          reused: true,
          verificationMode: eligibility.mode,
          booking: summarizeBooking(currentBooking),
        };
      }

      // H. Do not issue a fresh lock when an existing payment attempt is unresolved.
      const unresolvedPayment = await Payment.exists({
        booking: booking._id,
        status: { $in: UNRESOLVED_PAYMENT_STATUSES },
      }).session(session);

      if (
        unresolvedPayment ||
        !["unpaid", "failed"].includes(booking.paymentStatus)
      ) {
        throw new CheckoutLockError(
          "An unresolved payment attempt must be reconciled before acquiring a new checkout lock",
          409,
        );
      }

      // I. Update the shared Vehicle document FIRST when acquiring a fresh lock.
      //    Concurrent checkout, maintenance-block, and vehicle-status transactions
      //    must contend on this document.
      const vehicle = await Vehicle.findOneAndUpdate(
        {
          _id: booking.vehicle,
          isActive: true,
          operationalStatus: "available",
        },
        {
          $inc: { availabilityRevision: 1 },
        },
        {
          session,
          returnDocument: "after",
        },
      ).select("_id");

      if (!vehicle) {
        throw new CheckoutLockError(
          "Vehicle is not available for checkout",
          409,
        );
      }

      const freshNow = new Date();

      if (pickupAt <= freshNow) {
        throw new CheckoutLockError(
          "Rental pickup date must be in the future",
          400,
        );
      }

      // J. Shared overlap conditions
      const overlapFilter = {
        vehicle: booking.vehicle,
        "rentalPeriod.pickupAt": { $lt: returnAt },
        "rentalPeriod.returnAt": { $gt: pickupAt },
      };

      // K. Reject conflicting confirmed or ongoing reservations
      const conflictingBooking = await Booking.exists({
        ...overlapFilter,
        status: { $in: ["confirmed", "in_progress"] },
      }).session(session);

      if (conflictingBooking) {
        throw new CheckoutLockError(
          "Vehicle is already reserved for these dates",
          409,
        );
      }

      // L. Reject overlapping active availability blocks
      const conflictingBlock = await AvailabilityBlock.exists({
        vehicle: booking.vehicle,
        isActive: true,
        startAt: { $lt: returnAt },
        endAt: { $gt: pickupAt },
      }).session(session);

      if (conflictingBlock) {
        throw new CheckoutLockError(
          "Vehicle is unavailable during these dates",
          409,
        );
      }

      // M. Reject another booking's active unexpired checkout lock OR an expired
      //    active lock whose associated payment remains unresolved.
      const lockConflict = await findBlockingCheckoutConflict({
        vehicleId: booking.vehicle,
        pickupAt,
        returnAt,
        excludeBookingId: booking._id,
        now: freshNow,
        session,
      });

      if (lockConflict.blocked) {
        throw new CheckoutLockError(
          lockConflict.reason === "unresolved_payment_hold"
            ? "This vehicle is temporarily held while another customer's payment is pending verification"
            : "Another customer is currently checking out this vehicle",
          409,
          { reason: lockConflict.reason },
        );
      }

      // N. Generate and persist the fresh checkout lock
      const expiresAt = new Date(freshNow.getTime() + lockDurationMs);
      const lockToken = randomUUID();

      if (lock) {
        // Safe to reuse only after expiration or explicit release
        // (converted locks were explicitly rejected above).
        lock.vehicle = booking.vehicle;
        lock.customer = booking.customer;
        lock.rentalPeriod = { pickupAt, returnAt };
        lock.lockToken = lockToken;
        lock.expiresAt = expiresAt;
        lock.status = "active";
        lock.releasedAt = null;
        lock.convertedAt = null;
        lock.convertedPaymentReference = null;

        await lock.save({ session });
      } else {
        const [newLock] = await CheckoutLock.create(
          [
            {
              vehicle: booking.vehicle,
              booking: booking._id,
              customer: booking.customer,
              rentalPeriod: { pickupAt, returnAt },
              lockToken,
              expiresAt,
              status: "active",
            },
          ],
          { session },
        );

        lock = newLock;
      }

      // O. Transition booking to awaiting_payment and persist holdExpiresAt
      //    inside the same transaction.
      const updatedBooking = await Booking.findOneAndUpdate(
        {
          _id: booking._id,
          status: { $in: ["provisionally_approved", "awaiting_payment"] },
        },
        {
          $set: {
            status: "awaiting_payment",
            verificationStatus: eligibility.verificationStatus,
            holdExpiresAt: expiresAt,
          },
        },
        {
          session,
          returnDocument: "after",
          runValidators: true,
        },
      )
        .select(
          "customer vehicle rentalPeriod status verificationStatus paymentStatus holdExpiresAt cancelledAt cancelledBy cancellationReason",
        )
        .lean();

      if (!updatedBooking) {
        throw new CheckoutLockError(
          "Booking status changed during checkout",
          409,
        );
      }

      return {
        expired: false,
        lockId: lock._id,
        lockToken,
        expiresAt,
        reused: false,
        verificationMode: eligibility.mode,
        booking: summarizeBooking(updatedBooking),
      };
    }, TRANSACTION_OPTIONS);

    if (outcome.expired) {
      throw new CheckoutLockError(
        "Booking has expired because the pickup time has passed",
        409,
        { expired: true, booking: outcome.booking },
      );
    }

    return {
      lockId: outcome.lockId,
      lockToken: outcome.lockToken,
      expiresAt: outcome.expiresAt,
      reused: outcome.reused,
      verificationMode: outcome.verificationMode,
      booking: outcome.booking,
    };
  } finally {
    await session.endSession();
  }
};

export const releaseCheckoutLock = async ({
  bookingId,
  customerId,
  lockToken,
}) => {
  // 1. Validate the supplied identifiers
  if (
    !isValidId(bookingId) ||
    !isValidId(customerId) ||
    typeof lockToken !== "string" ||
    !lockToken.trim()
  ) {
    throw new CheckoutLockError(
      "Valid checkout lock details are required",
      400,
    );
  }

  const normalizedToken = lockToken.trim();

  const session = await mongoose.startSession();

  try {
    return await session.withTransaction(async () => {
      // 2. Verify lock existence & ownership first so unresolved-payment checks
      //    do not leak another customer's booking payment state.
      const existingLock = await CheckoutLock.findOne({
        booking: bookingId,
        customer: customerId,
      })
        .select("_id lockToken status")
        .session(session)
        .lean();

      if (!existingLock || existingLock.lockToken !== normalizedToken) {
        throw new CheckoutLockError(
          "Checkout lock not found or no longer valid",
          404,
        );
      }

      if (existingLock.status === "released") {
        return {
          released: false,
          reason: "already_released",
        };
      }

      if (existingLock.status !== "active") {
        throw new CheckoutLockError(
          "Checkout lock cannot be released in its current state",
          409,
        );
      }

      // 3. Do not release an active lock while a payment attempt is unresolved.
      const unresolvedPayment = await Payment.exists({
        booking: bookingId,
        status: { $in: UNRESOLVED_PAYMENT_STATUSES },
      }).session(session);

      if (unresolvedPayment) {
        throw new CheckoutLockError(
          "Cannot release checkout lock while a payment attempt is unresolved",
          409,
        );
      }

      const now = new Date();

      const lock = await CheckoutLock.findOneAndUpdate(
        {
          _id: existingLock._id,
          booking: bookingId,
          customer: customerId,
          lockToken: normalizedToken,
          status: "active",
        },
        {
          $set: {
            status: "released",
            releasedAt: now,
          },
        },
        {
          session,
          returnDocument: "after",
          runValidators: true,
        },
      );

      if (!lock) {
        throw new CheckoutLockError(
          "Checkout lock changed concurrently",
          409,
        );
      }

      await Booking.updateOne(
        {
          _id: bookingId,
          customer: customerId,
        },
        {
          $set: { holdExpiresAt: null },
        },
        { session },
      );

      return {
        released: true,
        lockId: lock._id,
        releasedAt: lock.releasedAt,
      };
    }, TRANSACTION_OPTIONS);
  } finally {
    await session.endSession();
  }
};