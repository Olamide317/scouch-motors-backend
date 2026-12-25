import { StatusCodes } from "http-status-codes";

import Vehicle from "../models/Vehicle.js";
import Booking from "../models/Booking.js";
import Payment from "../models/Payment.js";
import ContactEnquiry from "../models/ContactEnquiry.js";
import RepairEnquiry from "../models/RepairEnquiry.js";

export const BOOKING_STATUS_KEYS = Object.freeze([
  "requested",
  "provisionally_approved",
  "awaiting_payment",
  "confirmed",
  "in_progress",
  "completed",
  "rejected",
  "cancelled",
  "expired",
]);

export const CONFIRMED_TEST_PAYMENT_MATCH = Object.freeze({
  provider: "paystack",
  environment: "test",
  status: "success",
  settlementStatus: "confirmed",
  reconciliationStatus: { $ne: "required" },
});

export function koboToNaira(amountKobo) {
  if (!Number.isFinite(amountKobo) || amountKobo <= 0) {
    return 0;
  }

  return Math.round(amountKobo) / 100;
}

export async function buildAdminDashboardSummary() {
  const [
    vehicleGroups,
    bookingGroups,
    recentBookingDocs,
    paymentTotals,
    reconciliationRequiredCount,
    contactEnquiries,
    repairEnquiries,
  ] = await Promise.all([
    Vehicle.aggregate([
      {
        $group: {
          _id: {
            isActive: "$isActive",
            operationalStatus: "$operationalStatus",
          },
          count: { $sum: 1 },
        },
      },
    ]),
    Booking.aggregate([
      {
        $group: {
          _id: "$status",
          count: { $sum: 1 },
        },
      },
    ]),
    Booking.find({})
      .select(
        "_id vehicle rentalPeriod pricing.totalAmount pricing.currency pricing.rentalDays status paymentStatus verificationStatus createdAt",
      )
      .populate({
        path: "vehicle",
        select: "brand model year category",
      })
      .sort({ createdAt: -1, _id: -1 })
      .limit(5)
      .lean(),
    Payment.aggregate([
      { $match: CONFIRMED_TEST_PAYMENT_MATCH },
      {
        $group: {
          _id: null,
          confirmedCount: { $sum: 1 },
          totalConfirmedAmountKobo: { $sum: "$amountKobo" },
        },
      },
    ]),
    Payment.countDocuments({
      provider: "paystack",
      environment: "test",
      reconciliationStatus: "required",
    }),
    ContactEnquiry.countDocuments({}),
    RepairEnquiry.countDocuments({}),
  ]);

  const vehicles = {
    total: 0,
    active: 0,
    available: 0,
    maintenance: 0,
    outOfService: 0,
    inactive: 0,
  };

  for (const group of vehicleGroups) {
    const count = Number(group?.count) || 0;
    const isActive = group?._id?.isActive === true;
    const operationalStatus = group?._id?.operationalStatus;

    vehicles.total += count;

    if (!isActive) {
      vehicles.inactive += count;
      continue;
    }

    vehicles.active += count;

    if (operationalStatus === "available") {
      vehicles.available += count;
    } else if (operationalStatus === "maintenance") {
      vehicles.maintenance += count;
    } else if (operationalStatus === "out_of_service") {
      vehicles.outOfService += count;
    }
  }

  const byStatus = Object.fromEntries(
    BOOKING_STATUS_KEYS.map((status) => [status, 0]),
  );
  let totalBookings = 0;

  for (const group of bookingGroups) {
    const count = Number(group?.count) || 0;
    const status = group?._id;
    totalBookings += count;

    if (typeof status === "string" && Object.hasOwn(byStatus, status)) {
      byStatus[status] += count;
    }
  }

  const recent = recentBookingDocs.map((booking) => ({
    id: String(booking._id),
    vehicle:
      booking.vehicle && typeof booking.vehicle === "object"
        ? {
            id: String(booking.vehicle._id),
            brand: booking.vehicle.brand ?? "",
            model: booking.vehicle.model ?? "",
            year: booking.vehicle.year ?? null,
            category: booking.vehicle.category ?? "",
          }
        : null,
    rentalPeriod: {
      pickupAt: booking.rentalPeriod?.pickupAt ?? null,
      returnAt: booking.rentalPeriod?.returnAt ?? null,
    },
    rentalDays: booking.pricing?.rentalDays ?? null,
    totalAmount: booking.pricing?.totalAmount ?? 0,
    currency: booking.pricing?.currency ?? "NGN",
    status: booking.status,
    paymentStatus: booking.paymentStatus,
    verificationStatus: booking.verificationStatus,
    createdAt: booking.createdAt ?? null,
  }));

  const paymentSummaryRow = paymentTotals[0] ?? {};
  const confirmedCount = Number(paymentSummaryRow.confirmedCount) || 0;
  const totalConfirmedAmountKobo =
    Number(paymentSummaryRow.totalConfirmedAmountKobo) || 0;

  return {
    vehicles,
    bookings: {
      total: totalBookings,
      byStatus,
      recent,
    },
    paystackTestMode: {
      isTestModeOnly: true,
      currency: "NGN",
      confirmedCount,
      totalConfirmedAmountKobo,
      totalConfirmedAmountNGN: koboToNaira(totalConfirmedAmountKobo),
      reconciliationRequiredCount: Number(reconciliationRequiredCount) || 0,
    },
    enquiries: {
      contact: Number(contactEnquiries) || 0,
      repair: Number(repairEnquiries) || 0,
    },
  };
}

// GET /api/admin/dashboard/summary
export async function getAdminDashboardSummary(req, res) {
  try {
    const summary = await buildAdminDashboardSummary();

    return res.status(StatusCodes.OK).json({
      success: true,
      message: "Admin dashboard summary retrieved successfully.",
      summary,
    });
  } catch (error) {
    console.error("Get admin dashboard summary error:", error);

    return res.status(StatusCodes.INTERNAL_SERVER_ERROR).json({
      success: false,
      message: "Unable to load admin dashboard summary.",
    });
  }
}
