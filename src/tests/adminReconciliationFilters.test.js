import test from "node:test";
import assert from "node:assert/strict";

import Booking from "../models/Booking.js";
import Payment from "../models/Payment.js";
import { getAdminBookings } from "../controllers/adminBookingController.js";
import { getAdminTestPayments } from "../controllers/paymentController.js";

function matchesMongoFilter(doc, filter) {
  return Object.entries(filter).every(([key, condition]) => {
    if (key === "$or") {
      return condition.some((branch) => matchesMongoFilter(doc, branch));
    }

    if (
      condition &&
      typeof condition === "object" &&
      !Array.isArray(condition) &&
      Object.hasOwn(condition, "$exists")
    ) {
      return Object.hasOwn(doc, key) === condition.$exists;
    }

    return doc[key] === condition;
  });
}

function makeQuery(docs) {
  let skipCount = 0;
  let limitCount = docs.length;

  return {
    select() {
      return this;
    },
    populate() {
      return this;
    },
    sort() {
      return this;
    },
    skip(value) {
      skipCount = value;
      return this;
    },
    limit(value) {
      limitCount = value;
      return this;
    },
    lean: async () => docs.slice(skipCount, skipCount + limitCount),
  };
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

test("getAdminBookings reconciliationStatus=none includes explicit none and missing legacy field while excluding required", async () => {
  const origBookingFind = Booking.find;
  const origBookingCount = Booking.countDocuments;
  const origPaymentFind = Payment.find;

  const fixtureBookings = [
    { _id: "b1", status: "confirmed", reconciliationStatus: "none" },
    { _id: "b2", status: "requested" }, // legacy: field missing
    { _id: "b3", status: "requested" }, // legacy: field missing
    { _id: "b4", status: "awaiting_payment", reconciliationStatus: "required" },
  ];

  let lastFilter = null;

  try {
    Booking.find = (filter) => {
      lastFilter = filter;
      return makeQuery(fixtureBookings.filter((doc) => matchesMongoFilter(doc, filter)));
    };
    Booking.countDocuments = async (filter) =>
      fixtureBookings.filter((doc) => matchesMongoFilter(doc, filter)).length;
    Payment.find = () =>
      makeQuery([
        {
          booking: "b4",
          reference: "scouch-test-flagged",
          status: "success",
          amountKobo: 18000000,
          currency: "NGN",
          settlementStatus: "reconciliation_required",
          reconciliationStatus: "required",
          reconciliationReason: "lock_expired",
        },
      ]);

    // 1. reconciliationStatus=none matches b1, b2, b3 (excludes b4)
    const noneRes = makeRes();
    await getAdminBookings({ query: { reconciliationStatus: "none" } }, noneRes);
    assert.equal(noneRes.statusCode, 200);
    assert.deepEqual(
      noneRes.body.bookings.map((b) => b._id),
      ["b1", "b2", "b3"],
    );
    assert.equal(noneRes.body.pagination.total, 3);
    assert.deepEqual(lastFilter.$or, [
      { reconciliationStatus: "none" },
      { reconciliationStatus: { $exists: false } },
    ]);

    // 2. reconciliationStatus=required matches only b4 and enriches reconciliationPayments
    const reqRes = makeRes();
    await getAdminBookings({ query: { reconciliationStatus: "required" } }, reqRes);
    assert.equal(reqRes.statusCode, 200);
    assert.deepEqual(
      reqRes.body.bookings.map((b) => b._id),
      ["b4"],
    );
    assert.equal(reqRes.body.bookings[0].reconciliationPayments.length, 1);

    // 3. Combined with status=requested and pagination (limit=1, page=2)
    const combinedRes = makeRes();
    await getAdminBookings(
      { query: { reconciliationStatus: "none", status: "requested", page: "2", limit: "1" } },
      combinedRes,
    );
    assert.equal(combinedRes.statusCode, 200);
    assert.deepEqual(
      combinedRes.body.bookings.map((b) => b._id),
      ["b3"],
    );
    assert.deepEqual(combinedRes.body.pagination, {
      page: 2,
      limit: 1,
      total: 2,
      totalPages: 2,
      hasNextPage: false,
    });

    // 4. Invalid reconciliationStatus returns 400
    const badRes = makeRes();
    await getAdminBookings({ query: { reconciliationStatus: "invalid" } }, badRes);
    assert.equal(badRes.statusCode, 400);
  } finally {
    Booking.find = origBookingFind;
    Booking.countDocuments = origBookingCount;
    Payment.find = origPaymentFind;
  }
});

test("getAdminTestPayments reconciliationStatus=none includes explicit none and missing legacy field while excluding required, live, and non-Paystack records", async () => {
  const origPaymentFind = Payment.find;
  const origPaymentCount = Payment.countDocuments;

  const fixturePayments = [
    {
      reference: "p-confirmed",
      provider: "paystack",
      environment: "test",
      status: "success",
      settlementStatus: "confirmed",
      reconciliationStatus: "none",
      amountKobo: 18000000,
    },
    {
      reference: "p-legacy-1",
      provider: "paystack",
      environment: "test",
      status: "success",
      amountKobo: 10000000,
    }, // legacy: reconciliationStatus missing
    {
      reference: "p-legacy-abandoned",
      provider: "paystack",
      environment: "test",
      status: "abandoned",
      amountKobo: 19000000,
    }, // legacy: reconciliationStatus missing
    {
      reference: "p-required",
      provider: "paystack",
      environment: "test",
      status: "success",
      settlementStatus: "reconciliation_required",
      reconciliationStatus: "required",
      amountKobo: 25000000,
    },
    {
      reference: "p-live",
      provider: "paystack",
      environment: "live",
      status: "success",
      settlementStatus: "confirmed",
      reconciliationStatus: "none",
      amountKobo: 99000000,
    },
    {
      reference: "p-other-provider",
      provider: "other",
      environment: "test",
      status: "success",
      settlementStatus: "confirmed",
      reconciliationStatus: "none",
      amountKobo: 88000000,
    },
  ];

  let lastFilter = null;

  try {
    Payment.find = (filter) => {
      lastFilter = filter;
      return makeQuery(fixturePayments.filter((doc) => matchesMongoFilter(doc, filter)));
    };
    Payment.countDocuments = async (filter) =>
      fixturePayments.filter((doc) => matchesMongoFilter(doc, filter)).length;

    // 1. reconciliationStatus=none includes p-confirmed, p-legacy-1, p-legacy-abandoned only
    const noneRes = makeRes();
    await getAdminTestPayments({ query: { reconciliationStatus: "none" } }, noneRes);
    assert.equal(noneRes.statusCode, 200);
    assert.deepEqual(
      noneRes.body.payments.map((p) => p.reference),
      ["p-confirmed", "p-legacy-1", "p-legacy-abandoned"],
    );
    assert.equal(noneRes.body.pagination.total, 3);
    assert.equal(lastFilter.provider, "paystack");
    assert.equal(lastFilter.environment, "test");
    assert.deepEqual(lastFilter.$or, [
      { reconciliationStatus: "none" },
      { reconciliationStatus: { $exists: false } },
    ]);

    // 2. reconciliationStatus=required includes only p-required
    const reqRes = makeRes();
    await getAdminTestPayments({ query: { reconciliationStatus: "required" } }, reqRes);
    assert.equal(reqRes.statusCode, 200);
    assert.deepEqual(
      reqRes.body.payments.map((p) => p.reference),
      ["p-required"],
    );

    // 3. Combined with status=success, settlementStatus=confirmed, and pagination
    const combinedRes = makeRes();
    await getAdminTestPayments(
      {
        query: {
          reconciliationStatus: "none",
          status: "success",
          settlementStatus: "confirmed",
          page: "1",
          limit: "10",
        },
      },
      combinedRes,
    );
    assert.equal(combinedRes.statusCode, 200);
    assert.deepEqual(
      combinedRes.body.payments.map((p) => p.reference),
      ["p-confirmed"],
    );
    assert.equal(combinedRes.body.pagination.total, 1);

    // 4. Invalid reconciliationStatus returns 400
    const badRes = makeRes();
    await getAdminTestPayments({ query: { reconciliationStatus: "bad" } }, badRes);
    assert.equal(badRes.statusCode, 400);
  } finally {
    Payment.find = origPaymentFind;
    Payment.countDocuments = origPaymentCount;
  }
});
