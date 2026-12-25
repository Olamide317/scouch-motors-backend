import mongoose from "mongoose";
import { StatusCodes } from "http-status-codes";

import Booking from "../models/Booking.js";
import Payment from "../models/Payment.js";
import {
  checkVehicleAvailability,
} from "../services/availabilityService.js";
import {
  releaseActiveCheckoutLockInSession,
  expireBookingIfPastPickupInSession,
  UNRESOLVED_PAYMENT_STATUSES,
  EXPIRABLE_BOOKING_STATUSES,
} from "../services/checkoutLockService.js";

const ADMIN_CANCELLABLE_STATUSES = [
  "requested",
  "provisionally_approved",
  "awaiting_payment",
];

const TRANSACTION_OPTIONS = {
  readPreference: "primary",
  readConcern: { level: "snapshot" },
  writeConcern: { w: "majority" },
};

const isValidId = (id) =>
  typeof id === "string" &&
  /^[a-fA-F0-9]{24}$/.test(id);

// GET /api/admin/bookings
export const getAdminBookings = async (req, res) => {
  try {
    const page = Number(req.query.page ?? 1);
    const limit = Number(req.query.limit ?? 10);
    const { status, reconciliationStatus } = req.query;

    const skip = (page - 1) * limit;

    if (
      !Number.isSafeInteger(page) ||
      page < 1 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 50 ||
      !Number.isSafeInteger(skip)
    ) {
      return res.status(StatusCodes.BAD_REQUEST).json({
        success: false,
        message: "Invalid pagination parameters",
      });
    }

    const filter = {};

    // Optional filtering by booking status
    if (status !== undefined) {
      const allowedStatuses =
        Booking.schema.path("status").enumValues;

      if (
        typeof status !== "string" ||
        !allowedStatuses.includes(status)
      ) {
        return res.status(StatusCodes.BAD_REQUEST).json({
          success: false,
          message: "Invalid booking status",
        });
      }

      filter.status = status;
    }

    // Optional filtering by reconciliation status
    if (reconciliationStatus !== undefined) {
      const allowedReconciliation =
        Booking.schema.path("reconciliationStatus").enumValues;

      if (
        typeof reconciliationStatus !== "string" ||
        !allowedReconciliation.includes(reconciliationStatus)
      ) {
        return res.status(StatusCodes.BAD_REQUEST).json({
          success: false,
          message: "Invalid reconciliation status",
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

    const [bookings, total] = await Promise.all([
      Booking.find(filter)
        .select(
          "customer vehicle rentalPeriod pricing status verificationStatus paymentStatus holdExpiresAt confirmedAt startedAt startedBy completedAt completedBy paidAt confirmedPaymentReference reconciliationStatus reconciliationReason reconciliationPaymentReference reconciliationRecordedAt reviewedBy reviewedAt rejectionReason cancelledAt cancelledBy cancellationReason createdAt"
        )
        .populate({
          path: "customer",
          select: "firstName lastName email phone",
        })
        .populate({
          path: "vehicle",
          select: "brand model year category",
        })
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),

      Booking.countDocuments(filter),
    ]);

    const flaggedBookingIds = bookings
      .filter((booking) => booking.reconciliationStatus === "required")
      .map((booking) => booking._id);

    let enrichedBookings = bookings;

    if (flaggedBookingIds.length > 0) {
      const flaggedPayments = await Payment.find({
        booking: { $in: flaggedBookingIds },
        reconciliationStatus: "required",
      })
        .select(
          "reference booking status amountKobo currency settlementStatus reconciliationStatus reconciliationReason reconciliationRecordedAt verifiedAt paidAt"
        )
        .sort({ reconciliationRecordedAt: -1, createdAt: -1 })
        .lean();

      const paymentsByBooking = new Map();

      for (const payment of flaggedPayments) {
        const key = String(payment.booking);
        if (!paymentsByBooking.has(key)) {
          paymentsByBooking.set(key, []);
        }
        paymentsByBooking.get(key).push({
          reference: payment.reference,
          status: payment.status,
          amountKobo: payment.amountKobo,
          currency: payment.currency,
          settlementStatus: payment.settlementStatus,
          reconciliationStatus: payment.reconciliationStatus,
          reconciliationReason: payment.reconciliationReason || null,
          reconciliationRecordedAt: payment.reconciliationRecordedAt ?? null,
          verifiedAt: payment.verifiedAt ?? null,
          paidAt: payment.paidAt ?? null,
        });
      }

      enrichedBookings = bookings.map((booking) =>
        booking.reconciliationStatus === "required"
          ? {
              ...booking,
              reconciliationPayments:
                paymentsByBooking.get(String(booking._id)) ?? [],
            }
          : booking
      );
    }

    return res.status(StatusCodes.OK).json({
      success: true,
      message: "Admin bookings retrieved successfully",
      bookings: enrichedBookings,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
        hasNextPage: skip + bookings.length < total,
      },
    });
  } catch (error) {
    console.error("Get admin bookings error:", error);

    return res.status(
      StatusCodes.INTERNAL_SERVER_ERROR
    ).json({
      success: false,
      message: "Unable to retrieve bookings",
    });
  }
};

// Shared logic for approving or rejecting a booking
const reviewBooking = (decision) => async (req, res) => {
  try {
    const { id } = req.params;

    if (!isValidId(id)) {
      return res.status(StatusCodes.BAD_REQUEST).json({
        success: false,
        message: "Invalid booking ID",
      });
    }

    // A rejection must include a customer-facing reason.
    let rejectionReason = "";

    if (decision === "reject") {
      const reason = req.body?.reason;

      if (
        typeof reason !== "string" ||
        !reason.trim() ||
        reason.trim().length > 500
      ) {
        return res.status(StatusCodes.BAD_REQUEST).json({
          success: false,
          message:
            "A rejection reason of 1 to 500 characters is required",
        });
      }

      rejectionReason = reason.trim();
    }

    // Find the booking before attempting review
    const booking = await Booking.findById(id)
      .select("customer vehicle rentalPeriod status")
      .lean();

    if (!booking) {
      return res.status(StatusCodes.NOT_FOUND).json({
        success: false,
        message: "Booking not found",
      });
    }

    // Administrators cannot review their own requests.
    if (
      String(booking.customer) ===
      String(req.user._id)
    ) {
      return res.status(StatusCodes.FORBIDDEN).json({
        success: false,
        message:
          "You cannot review your own booking request",
      });
    }

    // Only newly submitted requests may be reviewed.
    if (booking.status !== "requested") {
      return res.status(StatusCodes.CONFLICT).json({
        success: false,
        message: "This booking has already been reviewed",
      });
    }

    // An approval requires valid, future rental dates
    // and currently available vehicle dates.
    if (decision === "approve") {
      const { pickupAt, returnAt } =
        booking.rentalPeriod ?? {};

      if (
        !(pickupAt instanceof Date) ||
        !(returnAt instanceof Date) ||
        !Number.isFinite(pickupAt.getTime()) ||
        !Number.isFinite(returnAt.getTime()) ||
        pickupAt <= new Date() ||
        returnAt <= pickupAt
      ) {
        return res.status(StatusCodes.CONFLICT).json({
          success: false,
          message:
            "Booking dates are no longer valid for approval",
        });
      }

      const availability =
        await checkVehicleAvailability({
          vehicleId: String(booking.vehicle),
          pickupAt,
          returnAt,
        });

      if (!availability.available) {
        return res.status(StatusCodes.CONFLICT).json({
          success: false,
          message:
            "Vehicle is currently unavailable for these dates",
        });
      }
    }

    const nextStatus =
      decision === "approve"
        ? "provisionally_approved"
        : "rejected";

    // Atomically transition only a requested booking.
    const updatedBooking =
      await Booking.findOneAndUpdate(
        {
          _id: id,
          status: "requested",
        },
        {
          $set: {
            status: nextStatus,
            reviewedBy: req.user._id,
            reviewedAt: new Date(),
            rejectionReason,
          },
        },
        {
          returnDocument: "after",
          runValidators: true,
        }
      ).select(
        "customer vehicle rentalPeriod status verificationStatus paymentStatus holdExpiresAt reviewedBy reviewedAt rejectionReason"
      );

    if (!updatedBooking) {
      return res.status(StatusCodes.CONFLICT).json({
        success: false,
        message:
          "Booking status changed during review",
      });
    }

    return res.status(StatusCodes.OK).json({
      success: true,
      message:
        decision === "approve"
          ? "Booking provisionally approved"
          : "Booking request rejected",
      booking: updatedBooking,
      reservationConfirmed: false,
    });
  } catch (error) {
    console.error("Review booking error:", error);

    return res.status(
      StatusCodes.INTERNAL_SERVER_ERROR
    ).json({
      success: false,
      message: "Unable to review booking request",
    });
  }
};

export const approveBooking = reviewBooking("approve");

export const rejectBooking = reviewBooking("reject");

// PATCH /api/admin/bookings/:id/cancel
export const cancelAdminBooking = async (req, res) => {
  const { id } = req.params;
  const reason = req.body?.reason;

  if (!isValidId(id)) {
    return res.status(StatusCodes.BAD_REQUEST).json({
      success: false,
      message: "Invalid booking ID",
    });
  }

  if (
    typeof reason !== "string" ||
    !reason.trim() ||
    reason.trim().length > 500
  ) {
    return res.status(StatusCodes.BAD_REQUEST).json({
      success: false,
      message: "A cancellation reason of 1 to 500 characters is required",
    });
  }

  const cancellationReason = reason.trim();
  const session = await mongoose.startSession();

  try {
    const outcome = await session.withTransaction(async () => {
      const booking = await Booking.findById(id)
        .select(
          "customer vehicle rentalPeriod status verificationStatus paymentStatus holdExpiresAt cancelledAt cancelledBy cancellationReason"
        )
        .session(session)
        .lean();

      if (!booking) {
        return {
          statusCode: StatusCodes.NOT_FOUND,
          body: {
            success: false,
            message: "Booking not found",
          },
        };
      }

      // Administrators cannot administratively cancel their own booking request.
      if (String(booking.customer) === String(req.user._id)) {
        return {
          statusCode: StatusCodes.FORBIDDEN,
          body: {
            success: false,
            message: "You cannot cancel your own booking request as an administrator",
          },
        };
      }

      const [successfulPayment, unresolvedPayment] = await Promise.all([
        Payment.exists({
          booking: booking._id,
          status: "success",
        }).session(session),
        Payment.exists({
          booking: booking._id,
          status: { $in: UNRESOLVED_PAYMENT_STATUSES },
        }).session(session),
      ]);

      if (
        successfulPayment ||
        booking.paymentStatus === "paid" ||
        booking.status === "confirmed"
      ) {
        return {
          statusCode: StatusCodes.CONFLICT,
          body: {
            success: false,
            message:
              "Confirmed or paid bookings cannot be cancelled without a refund workflow",
          },
        };
      }

      if (unresolvedPayment || booking.paymentStatus === "pending") {
        return {
          statusCode: StatusCodes.CONFLICT,
          body: {
            success: false,
            message:
              "Cannot cancel booking while a payment attempt is unresolved",
          },
        };
      }

      if (!ADMIN_CANCELLABLE_STATUSES.includes(booking.status)) {
        return {
          statusCode: StatusCodes.CONFLICT,
          body: {
            success: false,
            message: "Only unconfirmed bookings can be cancelled in this workflow",
          },
        };
      }

      const now = new Date();

      if (
        EXPIRABLE_BOOKING_STATUSES.includes(booking.status) &&
        booking.rentalPeriod?.pickupAt instanceof Date &&
        booking.rentalPeriod.pickupAt <= now
      ) {
        const expiredBooking = await expireBookingIfPastPickupInSession({
          booking,
          now,
          session,
        });

        return {
          statusCode: StatusCodes.CONFLICT,
          body: {
            success: false,
            message: "Booking has expired because the pickup time has passed",
            booking: expiredBooking,
          },
        };
      }

      const lockReleased = await releaseActiveCheckoutLockInSession({
        bookingId: booking._id,
        now,
        session,
      });

      const updatedBooking = await Booking.findOneAndUpdate(
        {
          _id: booking._id,
          status: { $in: ADMIN_CANCELLABLE_STATUSES },
        },
        {
          $set: {
            status: "cancelled",
            holdExpiresAt: null,
            cancelledAt: now,
            cancelledBy: req.user._id,
            cancellationReason,
          },
        },
        {
          session,
          returnDocument: "after",
          runValidators: true,
        }
      )
        .select(
          "customer vehicle rentalPeriod status verificationStatus paymentStatus holdExpiresAt reviewedBy reviewedAt rejectionReason cancelledAt cancelledBy cancellationReason"
        )
        .lean();

      if (!updatedBooking) {
        return {
          statusCode: StatusCodes.CONFLICT,
          body: {
            success: false,
            message: "Booking status changed during cancellation",
          },
        };
      }

      return {
        statusCode: StatusCodes.OK,
        body: {
          success: true,
          message: "Booking cancelled by administrator",
          lockReleased,
          booking: updatedBooking,
        },
      };
    }, TRANSACTION_OPTIONS);

    return res.status(outcome.statusCode).json(outcome.body);
  } catch (error) {
    console.error("Admin cancel booking error:", error);

    return res.status(StatusCodes.INTERNAL_SERVER_ERROR).json({
      success: false,
      message: "Unable to cancel booking",
    });
  } finally {
    await session.endSession();
  }
};

const OPERATIONAL_BOOKING_SELECT =
  "customer vehicle rentalPeriod pricing status verificationStatus paymentStatus holdExpiresAt confirmedAt startedAt startedBy completedAt completedBy paidAt confirmedPaymentReference reconciliationStatus";

const transitionOperationalStatus =
  ({
    expectedFromStatus,
    targetStatus,
    timestampField,
    actorField,
    alreadyMessage,
    invalidTransitionMessage,
    successMessage,
  }) =>
  async (req, res) => {
    const { id } = req.params;

    if (!isValidId(id)) {
      return res.status(StatusCodes.BAD_REQUEST).json({
        success: false,
        message: "Invalid booking ID",
      });
    }

    try {
      const booking = await Booking.findById(id)
        .select(OPERATIONAL_BOOKING_SELECT)
        .lean();

      if (!booking) {
        return res.status(StatusCodes.NOT_FOUND).json({
          success: false,
          message: "Booking not found",
        });
      }

      if (String(booking.customer) === String(req.user._id)) {
        return res.status(StatusCodes.FORBIDDEN).json({
          success: false,
          message:
            "You cannot perform operational transitions on your own booking",
        });
      }

      // Idempotent repeat of an already completed operational transition
      if (booking.status === targetStatus) {
        return res.status(StatusCodes.OK).json({
          success: true,
          idempotent: true,
          message: alreadyMessage,
          booking,
        });
      }

      if (booking.status !== expectedFromStatus) {
        return res.status(StatusCodes.CONFLICT).json({
          success: false,
          message: invalidTransitionMessage,
        });
      }

      if (booking.paymentStatus !== "paid") {
        return res.status(StatusCodes.CONFLICT).json({
          success: false,
          message: "Unpaid or unconfirmed bookings cannot progress operationally",
        });
      }

      const refundedOrUnsuccessful = await Payment.exists({
        booking: booking._id,
        status: "refunded",
      });

      if (refundedOrUnsuccessful) {
        return res.status(StatusCodes.CONFLICT).json({
          success: false,
          message: "Refunded bookings cannot progress operationally",
        });
      }

      const now = new Date();
      const updatedBooking = await Booking.findOneAndUpdate(
        {
          _id: booking._id,
          status: expectedFromStatus,
          paymentStatus: "paid",
        },
        {
          $set: {
            status: targetStatus,
            [timestampField]: now,
            [actorField]: req.user._id,
          },
        },
        {
          returnDocument: "after",
          runValidators: true,
        },
      )
        .select(OPERATIONAL_BOOKING_SELECT)
        .lean();

      if (!updatedBooking) {
        // Check whether a concurrent identical transition succeeded
        const latest = await Booking.findById(booking._id)
          .select(OPERATIONAL_BOOKING_SELECT)
          .lean();

        if (latest?.status === targetStatus) {
          return res.status(StatusCodes.OK).json({
            success: true,
            idempotent: true,
            message: alreadyMessage,
            booking: latest,
          });
        }

        return res.status(StatusCodes.CONFLICT).json({
          success: false,
          message: "Booking status changed concurrently during operational transition",
        });
      }

      return res.status(StatusCodes.OK).json({
        success: true,
        idempotent: false,
        message: successMessage,
        booking: updatedBooking,
      });
    } catch (error) {
      console.error(`Operational transition to ${targetStatus} error:`, error);

      return res.status(StatusCodes.INTERNAL_SERVER_ERROR).json({
        success: false,
        message: "Unable to update operational booking status",
      });
    }
  };

// PATCH /api/admin/bookings/:id/start (confirmed -> in_progress)
export const startBooking = transitionOperationalStatus({
  expectedFromStatus: "confirmed",
  targetStatus: "in_progress",
  timestampField: "startedAt",
  actorField: "startedBy",
  alreadyMessage: "Booking is already in progress",
  invalidTransitionMessage: "Only confirmed, paid bookings can move to in_progress",
  successMessage: "Booking marked as in progress",
});

// PATCH /api/admin/bookings/:id/complete (in_progress -> completed)
export const completeBooking = transitionOperationalStatus({
  expectedFromStatus: "in_progress",
  targetStatus: "completed",
  timestampField: "completedAt",
  actorField: "completedBy",
  alreadyMessage: "Booking is already completed",
  invalidTransitionMessage: "Only in_progress bookings can be marked as completed",
  successMessage: "Booking marked as completed",
});