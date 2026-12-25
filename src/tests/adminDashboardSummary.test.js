import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";

import app from "../app.js";
import Vehicle from "../models/Vehicle.js";
import Booking from "../models/Booking.js";
import Payment from "../models/Payment.js";
import ContactEnquiry from "../models/ContactEnquiry.js";
import RepairEnquiry from "../models/RepairEnquiry.js";
import User from "../models/User.js";
import {
  BOOKING_STATUS_KEYS,
  CONFIRMED_TEST_PAYMENT_MATCH,
  buildAdminDashboardSummary,
  getAdminDashboardSummary,
  koboToNaira,
} from "../controllers/adminDashboardController.js";

function matchesFilter(doc, filter) {
  return Object.entries(filter).every(([key, condition]) => {
    const value = doc[key];
    if (
      condition &&
      typeof condition === "object" &&
      !Array.isArray(condition) &&
      Object.hasOwn(condition, "$ne")
    ) {
      return value !== condition.$ne;
    }
    return value === condition;
  });
}

function makeRecentQuery(docs) {
  const query = {
    selectFields: null,
    populateArgs: null,
    limitCount: null,
    select(fields) {
      this.selectFields = fields;
      return this;
    },
    populate(args) {
      this.populateArgs = args;
      return this;
    },
    sort() {
      return this;
    },
    limit(count) {
      this.limitCount = count;
      return this;
    },
    lean: async () => docs,
  };
  return query;
}

function makeRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}

test("buildAdminDashboardSummary aggregates vehicles, bookings, enquiries, and recent bookings without customer PII", async () => {
  const origVehicleAggregate = Vehicle.aggregate;
  const origBookingAggregate = Booking.aggregate;
  const origBookingFind = Booking.find;
  const origPaymentAggregate = Payment.aggregate;
  const origPaymentCount = Payment.countDocuments;
  const origContactCount = ContactEnquiry.countDocuments;
  const origRepairCount = RepairEnquiry.countDocuments;

  let capturedRecentQuery = null;

  try {
    Vehicle.aggregate = async () => [
      { _id: { isActive: true, operationalStatus: "available" }, count: 4 },
      { _id: { isActive: true, operationalStatus: "maintenance" }, count: 2 },
      { _id: { isActive: true, operationalStatus: "out_of_service" }, count: 1 },
      { _id: { isActive: false, operationalStatus: "available" }, count: 3 },
    ];
    Booking.aggregate = async () => [
      { _id: "requested", count: 3 },
      { _id: "provisionally_approved", count: 1 },
      { _id: "confirmed", count: 2 },
      { _id: "in_progress", count: 1 },
      { _id: "completed", count: 4 },
      { _id: "rejected", count: 1 },
      { _id: "cancelled", count: 2 },
      { _id: "expired", count: 1 },
    ];
    Booking.find = () => {
      capturedRecentQuery = makeRecentQuery([
        {
          _id: "6b2e731d8fc2d7fa74993483",
          vehicle: {
            _id: "6afd87065e29b6a1f08dce8c",
            brand: "Lexus",
            model: "LS",
            year: 2022,
            category: "sedan",
          },
          rentalPeriod: {
            pickupAt: new Date("2026-12-26T09:00:00.000Z"),
            returnAt: new Date("2026-12-28T09:00:00.000Z"),
          },
          pricing: {
            totalAmount: 180000,
            currency: "NGN",
            rentalDays: 2,
          },
          status: "confirmed",
          paymentStatus: "paid",
          verificationStatus: "sandbox_matched",
          createdAt: new Date("2026-12-25T13:00:00.000Z"),
          // Simulate unexpected leaked customer fields to ensure mapper omits them.
          customer: {
            firstName: "Private",
            lastName: "Customer",
            email: "private@example.com",
            phone: "08000000000",
          },
        },
      ]);
      return capturedRecentQuery;
    };
    Payment.aggregate = async () => [
      { _id: null, confirmedCount: 1, totalConfirmedAmountKobo: 18000000 },
    ];
    Payment.countDocuments = async () => 2;
    ContactEnquiry.countDocuments = async () => 5;
    RepairEnquiry.countDocuments = async () => 3;

    const summary = await buildAdminDashboardSummary();

    assert.deepEqual(summary.vehicles, {
      total: 10,
      active: 7,
      available: 4,
      maintenance: 2,
      outOfService: 1,
      inactive: 3,
    });

    assert.equal(summary.bookings.total, 15);
    assert.deepEqual(summary.bookings.byStatus, {
      requested: 3,
      provisionally_approved: 1,
      awaiting_payment: 0,
      confirmed: 2,
      in_progress: 1,
      completed: 4,
      rejected: 1,
      cancelled: 2,
      expired: 1,
    });

    assert.equal(capturedRecentQuery.limitCount, 5);
    assert.doesNotMatch(capturedRecentQuery.selectFields, /\bcustomer\b/);
    assert.equal(summary.bookings.recent.length, 1);
    const recent = summary.bookings.recent[0];
    assert.equal(recent.id, "6b2e731d8fc2d7fa74993483");
    assert.equal(recent.totalAmount, 180000);
    assert.equal(recent.currency, "NGN");
    assert.equal(recent.status, "confirmed");
    assert.equal(recent.paymentStatus, "paid");
    assert.equal(Object.hasOwn(recent, "customer"), false);
    assert.equal(Object.hasOwn(recent, "email"), false);
    assert.equal(Object.hasOwn(recent, "phone"), false);
    assert.equal(Object.hasOwn(recent, "firstName"), false);
    assert.equal(Object.hasOwn(recent, "lastName"), false);

    assert.deepEqual(summary.paystackTestMode, {
      isTestModeOnly: true,
      currency: "NGN",
      confirmedCount: 1,
      totalConfirmedAmountKobo: 18000000,
      totalConfirmedAmountNGN: 180000,
      reconciliationRequiredCount: 2,
    });
    assert.deepEqual(summary.enquiries, { contact: 5, repair: 3 });
  } finally {
    Vehicle.aggregate = origVehicleAggregate;
    Booking.aggregate = origBookingAggregate;
    Booking.find = origBookingFind;
    Payment.aggregate = origPaymentAggregate;
    Payment.countDocuments = origPaymentCount;
    ContactEnquiry.countDocuments = origContactCount;
    RepairEnquiry.countDocuments = origRepairCount;
  }
});

test("Paystack Test Mode match strictly excludes non-confirmed, legacy unsettled, reconciliation-required, and non-test records", async () => {
  const origVehicleAggregate = Vehicle.aggregate;
  const origBookingAggregate = Booking.aggregate;
  const origBookingFind = Booking.find;
  const origPaymentAggregate = Payment.aggregate;
  const origPaymentCount = Payment.countDocuments;
  const origContactCount = ContactEnquiry.countDocuments;
  const origRepairCount = RepairEnquiry.countDocuments;

  const fixturePayments = [
    // SHOULD COUNT (known confirmed test payment)
    {
      provider: "paystack",
      environment: "test",
      status: "success",
      settlementStatus: "confirmed",
      reconciliationStatus: "none",
      amountKobo: 18000000,
    },
    // EXCLUDED: pending, failed, abandoned, created, initialized, refunded
    { provider: "paystack", environment: "test", status: "pending", settlementStatus: "unsettled", reconciliationStatus: "none", amountKobo: 5000000 },
    { provider: "paystack", environment: "test", status: "failed", settlementStatus: "unsettled", reconciliationStatus: "none", amountKobo: 6000000 },
    { provider: "paystack", environment: "test", status: "abandoned", settlementStatus: "unsettled", reconciliationStatus: "none", amountKobo: 19000000 },
    { provider: "paystack", environment: "test", status: "created", settlementStatus: "unsettled", reconciliationStatus: "none", amountKobo: 7000000 },
    { provider: "paystack", environment: "test", status: "initialized", settlementStatus: "unsettled", reconciliationStatus: "none", amountKobo: 8000000 },
    { provider: "paystack", environment: "test", status: "refunded", settlementStatus: "confirmed", reconciliationStatus: "none", amountKobo: 9000000 },
    // EXCLUDED: reconciliation required
    { provider: "paystack", environment: "test", status: "success", settlementStatus: "reconciliation_required", reconciliationStatus: "required", amountKobo: 25000000 },
    { provider: "paystack", environment: "test", status: "success", settlementStatus: "confirmed", reconciliationStatus: "required", amountKobo: 26000000 },
    // EXCLUDED: legacy success records without confirmed settlementStatus
    { provider: "paystack", environment: "test", status: "success", amountKobo: 203000000 },
    { provider: "paystack", environment: "test", status: "success", settlementStatus: "unsettled", reconciliationStatus: "none", amountKobo: 40000000 },
    // EXCLUDED: live environment or non-Paystack provider
    { provider: "paystack", environment: "live", status: "success", settlementStatus: "confirmed", reconciliationStatus: "none", amountKobo: 30000000 },
    { provider: "other", environment: "test", status: "success", settlementStatus: "confirmed", reconciliationStatus: "none", amountKobo: 31000000 },
  ];

  let capturedPipeline = null;
  let capturedReconcileFilter = null;

  try {
    Vehicle.aggregate = async () => [];
    Booking.aggregate = async () => [];
    Booking.find = () => makeRecentQuery([]);
    Payment.aggregate = async (pipeline) => {
      capturedPipeline = pipeline;
      const match = pipeline[0].$match;
      const matched = fixturePayments.filter((doc) => matchesFilter(doc, match));
      if (matched.length === 0) return [];
      return [
        {
          _id: null,
          confirmedCount: matched.length,
          totalConfirmedAmountKobo: matched.reduce((sum, doc) => sum + doc.amountKobo, 0),
        },
      ];
    };
    Payment.countDocuments = async (filter) => {
      capturedReconcileFilter = filter;
      return fixturePayments.filter((doc) => matchesFilter(doc, filter)).length;
    };
    ContactEnquiry.countDocuments = async () => 0;
    RepairEnquiry.countDocuments = async () => 0;

    const summary = await buildAdminDashboardSummary();

    assert.deepEqual(capturedPipeline[0].$match, CONFIRMED_TEST_PAYMENT_MATCH);
    assert.deepEqual(capturedReconcileFilter, {
      provider: "paystack",
      environment: "test",
      reconciliationStatus: "required",
    });
    assert.equal(summary.paystackTestMode.confirmedCount, 1);
    assert.equal(summary.paystackTestMode.totalConfirmedAmountKobo, 18000000);
    assert.equal(summary.paystackTestMode.totalConfirmedAmountNGN, 180000);
    assert.equal(summary.paystackTestMode.reconciliationRequiredCount, 2);

    assert.equal(koboToNaira(0), 0);
    assert.equal(koboToNaira(18000000), 180000);
    assert.equal(koboToNaira(12550), 125.5);
    assert.equal(koboToNaira(100), 1);
    assert.equal(koboToNaira(Number.NaN), 0);
    assert.equal(koboToNaira(-500), 0);
  } finally {
    Vehicle.aggregate = origVehicleAggregate;
    Booking.aggregate = origBookingAggregate;
    Booking.find = origBookingFind;
    Payment.aggregate = origPaymentAggregate;
    Payment.countDocuments = origPaymentCount;
    ContactEnquiry.countDocuments = origContactCount;
    RepairEnquiry.countDocuments = origRepairCount;
  }
});

test("buildAdminDashboardSummary handles an empty database cleanly", async () => {
  const origVehicleAggregate = Vehicle.aggregate;
  const origBookingAggregate = Booking.aggregate;
  const origBookingFind = Booking.find;
  const origPaymentAggregate = Payment.aggregate;
  const origPaymentCount = Payment.countDocuments;
  const origContactCount = ContactEnquiry.countDocuments;
  const origRepairCount = RepairEnquiry.countDocuments;

  try {
    Vehicle.aggregate = async () => [];
    Booking.aggregate = async () => [];
    Booking.find = () => makeRecentQuery([]);
    Payment.aggregate = async () => [];
    Payment.countDocuments = async () => 0;
    ContactEnquiry.countDocuments = async () => 0;
    RepairEnquiry.countDocuments = async () => 0;

    const summary = await buildAdminDashboardSummary();

    assert.deepEqual(summary.vehicles, {
      total: 0,
      active: 0,
      available: 0,
      maintenance: 0,
      outOfService: 0,
      inactive: 0,
    });
    assert.equal(summary.bookings.total, 0);
    assert.deepEqual(summary.bookings.recent, []);
    for (const key of BOOKING_STATUS_KEYS) {
      assert.equal(summary.bookings.byStatus[key], 0);
    }
    assert.deepEqual(summary.paystackTestMode, {
      isTestModeOnly: true,
      currency: "NGN",
      confirmedCount: 0,
      totalConfirmedAmountKobo: 0,
      totalConfirmedAmountNGN: 0,
      reconciliationRequiredCount: 0,
    });
    assert.deepEqual(summary.enquiries, { contact: 0, repair: 0 });
  } finally {
    Vehicle.aggregate = origVehicleAggregate;
    Booking.aggregate = origBookingAggregate;
    Booking.find = origBookingFind;
    Payment.aggregate = origPaymentAggregate;
    Payment.countDocuments = origPaymentCount;
    ContactEnquiry.countDocuments = origContactCount;
    RepairEnquiry.countDocuments = origRepairCount;
  }
});

test("GET /api/admin/dashboard/summary enforces authentication, active account, and admin role", async () => {
  const originalSecret = process.env.JWT_SECRET;
  const originalReadyState = mongoose.connection.readyState;
  const origUserFindById = User.findById;

  process.env.JWT_SECRET = "test_dashboard_summary_secret_only";
  mongoose.connection.readyState = 1;

  const customerId = "6afd87000000000000000101";
  const inactiveAdminId = "6afd87000000000000000102";

  User.findById = async (id) => {
    if (String(id) === customerId) {
      return { _id: customerId, role: "customer", isActive: true, accountStatus: "active" };
    }
    if (String(id) === inactiveAdminId) {
      return { _id: inactiveAdminId, role: "admin", isActive: false, accountStatus: "active" };
    }
    return null;
  };

  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");

  try {
    const { port } = server.address();
    const url = `http://127.0.0.1:${port}/api/admin/dashboard/summary`;

    const unauth = await fetch(url);
    assert.equal(unauth.status, 401);

    const invalidJwt = await fetch(url, {
      headers: { Authorization: "Bearer invalid.token.value" },
    });
    assert.equal(invalidJwt.status, 401);

    const customerToken = jwt.sign({ userId: customerId }, process.env.JWT_SECRET, {
      algorithm: "HS256",
    });
    const customerRes = await fetch(url, {
      headers: { Authorization: `Bearer ${customerToken}` },
    });
    assert.equal(customerRes.status, 403);

    const inactiveAdminToken = jwt.sign(
      { userId: inactiveAdminId },
      process.env.JWT_SECRET,
      { algorithm: "HS256" },
    );
    const inactiveAdminRes = await fetch(url, {
      headers: { Authorization: `Bearer ${inactiveAdminToken}` },
    });
    assert.equal(inactiveAdminRes.status, 403);
  } finally {
    server.close();
    await once(server, "close");
    User.findById = origUserFindById;
    mongoose.connection.readyState = originalReadyState;
    if (originalSecret === undefined) {
      delete process.env.JWT_SECRET;
    } else {
      process.env.JWT_SECRET = originalSecret;
    }
  }
});

test("getAdminDashboardSummary returns safe HTTP 500 without leaking database errors", async () => {
  const origVehicleAggregate = Vehicle.aggregate;
  const origConsoleError = console.error;

  try {
    console.error = () => {};
    Vehicle.aggregate = async () => {
      throw new Error("Simulated MongoDB topology failure");
    };

    const res = makeRes();
    await getAdminDashboardSummary({}, res);

    assert.equal(res.statusCode, 500);
    assert.deepEqual(res.body, {
      success: false,
      message: "Unable to load admin dashboard summary.",
    });
    assert.doesNotMatch(JSON.stringify(res.body), /topology failure/i);
  } finally {
    Vehicle.aggregate = origVehicleAggregate;
    console.error = origConsoleError;
  }
});
