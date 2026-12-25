import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import mongoose from "mongoose";

import AvailabilityBlock from "../models/AvailabilityBlock.js";
import Booking from "../models/Booking.js";
import BusinessSettings from "../models/BusinessSettings.js";
import CheckoutLock from "../models/CheckoutLock.js";
import Payment from "../models/Payment.js";
import User from "../models/User.js";
import Vehicle from "../models/Vehicle.js";
import VerificationCycle from "../modules/verification/models/VerificationCycle.js";
import VerificationSession from "../modules/verification/models/VerificationSession.js";
import { SANDBOX_DEMO_CONSENT_VERSION } from "../modules/verification/services/sandboxEligibilityService.js";
import {
  acquireCheckoutLock,
  CheckoutLockError,
  findBlockingCheckoutConflict,
} from "../services/checkoutLockService.js";
import { checkVehicleAvailability } from "../services/availabilityService.js";
import {
  settleVerifiedPaystackPayment,
  verifyAndSettleTestPayment,
  PaymentSettlementError,
  RECONCILIATION_REASONS,
} from "../services/paymentSettlementService.js";
import {
  initializeTestPayment,
  verifyTestPayment,
  getAdminTestPayments,
  reconcileAdminTestPayment,
} from "../controllers/paymentController.js";
import { handlePaystackTestWebhook } from "../controllers/paymentWebhookController.js";
import { getAdminBookings } from "../controllers/adminBookingController.js";
import { createAvailabilityBlock } from "../controllers/adminAvailabilityController.js";
import {
  deactivateVehicle,
  updateVehicleStatus,
} from "../controllers/vehicleController.js";
import { authorize } from "../middleware/authorize.js";

const oid = () => new mongoose.Types.ObjectId();

function makeQuery(value) {
  const q = {
    select() {
      return q;
    },
    sort() {
      return q;
    },
    skip() {
      return q;
    },
    limit() {
      return q;
    },
    populate() {
      return q;
    },
    session() {
      return q;
    },
    lean() {
      return Promise.resolve(value);
    },
    then(resolve, reject) {
      return Promise.resolve(value).then(resolve, reject);
    },
    catch(reject) {
      return Promise.resolve(value).catch(reject);
    },
  };
  return q;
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
    sendStatus(code) {
      this.statusCode = code;
      this.body = null;
      return this;
    },
  };
}

function fakeMongoSession() {
  return {
    async withTransaction(fn) {
      return fn();
    },
    async endSession() {},
  };
}

async function withStubs(stubs, fn) {
  const originals = stubs.map(([obj, key]) => [obj, key, obj[key]]);
  for (const [obj, key, impl] of stubs) {
    obj[key] = impl;
  }
  try {
    return await fn();
  } finally {
    for (const [obj, key, orig] of originals) {
      obj[key] = orig;
    }
  }
}

async function withEnv(overrides, fn) {
  const keys = Object.keys(overrides);
  const previous = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const k of keys) {
      if (previous[k] === undefined) delete process.env[k];
      else process.env[k] = previous[k];
    }
  }
}

function makeFixtures(overrides = {}) {
  const now = new Date();
  const pickupAt = new Date(now.getTime() + 48 * 60 * 60 * 1000);
  const returnAt = new Date(pickupAt.getTime() + 2 * 24 * 60 * 60 * 1000);
  const customerId = overrides.customerId ?? oid();
  const vehicleId = overrides.vehicleId ?? oid();
  const bookingId = overrides.bookingId ?? oid();
  const lockId = overrides.lockId ?? oid();
  const paymentId = overrides.paymentId ?? oid();
  const lockToken = overrides.lockToken ?? "lock-tok-alpha-1";
  const reference = overrides.reference ?? "scouch-test-ref-001";

  const vehicle = {
    _id: vehicleId,
    brand: "Toyota",
    model: "Camry",
    year: 2024,
    isActive: true,
    operationalStatus: "available",
    availabilityRevision: 1,
    ...(overrides.vehicle ?? {}),
  };

  const booking = {
    _id: bookingId,
    customer: customerId,
    vehicle: vehicleId,
    rentalPeriod: { pickupAt, returnAt },
    pickupLocation: { type: "office", address: "" },
    returnLocation: { type: "office", address: "" },
    pricing: {
      currency: "NGN",
      rentalDays: 2,
      ratePlan: "daily",
      ratesSnapshot: { daily: 85000, weekly: 540000, monthly: 2000000 },
      rentalAmount: 170000,
      pickupFee: 0,
      returnFee: 0,
      totalAmount: 170000,
    },
    status: "awaiting_payment",
    verificationStatus: "sandbox_matched",
    paymentStatus: "unpaid",
    holdExpiresAt: new Date(now.getTime() + 15 * 60 * 1000),
    confirmedAt: null,
    paidAt: null,
    confirmedPaymentReference: null,
    reconciliationStatus: "none",
    reconciliationReason: "",
    reconciliationPaymentReference: null,
    reconciliationRecordedAt: null,
    ...(overrides.booking ?? {}),
  };

  const lock =
    overrides.lock === null
      ? null
      : {
          _id: lockId,
          vehicle: vehicleId,
          booking: bookingId,
          customer: customerId,
          rentalPeriod: { pickupAt, returnAt },
          lockToken,
          expiresAt: new Date(now.getTime() + 15 * 60 * 1000),
          status: "active",
          releasedAt: null,
          convertedAt: null,
          convertedPaymentReference: null,
          ...(overrides.lock ?? {}),
        };

  const payment = {
    _id: paymentId,
    booking: bookingId,
    customer: customerId,
    provider: "paystack",
    environment: "test",
    reference,
    amountKobo: 170000 * 100,
    currency: "NGN",
    status: "initialized",
    checkoutLock: lockId,
    checkoutLockToken: lockToken,
    authorizationUrl: "https://checkout.paystack.com/test-auth",
    providerTransactionId: null,
    initializedAt: new Date(now.getTime() - 60_000),
    verifiedAt: null,
    paidAt: null,
    settlementStatus: "unsettled",
    settledAt: null,
    reconciliationStatus: "none",
    reconciliationReason: "",
    reconciliationRecordedAt: null,
    reconciliationContext: null,
    ...(overrides.payment ?? {}),
  };

  const verifiedSuccess = {
    reference,
    status: "success",
    amountKobo: 170000 * 100,
    currency: "NGN",
    environment: "test",
    paidAt: now.toISOString(),
    providerTransactionId: "9876543210",
    ...(overrides.verifiedSuccess ?? {}),
  };

  return { now, vehicle, booking, lock, payment, verifiedSuccess };
}

/**
 * Builds stateful in-memory Mongoose stubs with serialized transaction lock
 * so sequential and simultaneous settlement attempts behave faithfully offline.
 */
function buildStatefulSettlementStubs(state, options = {}) {
  let txQueue = Promise.resolve();
  const operations = [];

  function matchesFilter(doc, filter) {
    if (!doc) return false;
    for (const [key, cond] of Object.entries(filter)) {
      if (key === "$or") {
        if (!cond.some((branch) => matchesFilter(doc, branch))) return false;
        continue;
      }
      const val = doc[key];
      if (cond && typeof cond === "object" && !(cond instanceof Date) && !(cond instanceof mongoose.Types.ObjectId)) {
        if ("$in" in cond && !cond.$in.includes(val)) return false;
        if ("$ne" in cond && String(val) === String(cond.$ne)) return false;
        if ("$gt" in cond && !(val instanceof Date && val > cond.$gt)) return false;
        if ("$lte" in cond && !(val instanceof Date && val <= cond.$lte)) return false;
        if ("$exists" in cond && (val !== undefined) !== cond.$exists) return false;
      } else if (String(val) !== String(cond)) {
        return false;
      }
    }
    return true;
  }

  const stubs = [
    [
      mongoose,
      "startSession",
      async () => ({
        async withTransaction(fn) {
          const snapshot = {
            payment: state.payment ? { ...state.payment } : null,
            booking: state.booking ? { ...state.booking } : null,
            lock: state.lock ? { ...state.lock } : null,
            vehicle: state.vehicle ? { ...state.vehicle } : null,
          };

          const run = async () => {
            try {
              return await fn();
            } catch (err) {
              // Roll back all mutations on error to mirror MongoDB transaction abort
              state.payment = snapshot.payment;
              state.booking = snapshot.booking;
              state.lock = snapshot.lock;
              state.vehicle = snapshot.vehicle;
              throw err;
            }
          };

          const next = txQueue.then(run, run);
          txQueue = next.then(
            () => {},
            () => {},
          );
          return next;
        },
        async endSession() {},
      }),
    ],
    [
      Payment,
      "findOne",
      (filter) =>
        makeQuery(
          state.payment && matchesFilter(state.payment, filter)
            ? { ...state.payment }
            : null,
        ),
    ],
    [
      Payment,
      "findById",
      (id) =>
        makeQuery(
          state.payment && String(state.payment._id) === String(id)
            ? { ...state.payment }
            : null,
        ),
    ],
    [
      Payment,
      "exists",
      (filter) => {
        if (options.otherSuccessfulPayment && filter.status === "success") {
          return makeQuery({ _id: oid() });
        }
        if (options.otherOpenPayment && filter.status?.$in) {
          return makeQuery({ _id: oid() });
        }
        return makeQuery(null);
      },
    ],
    [
      Payment,
      "findOneAndUpdate",
      (filter, update) => {
        operations.push("Payment.findOneAndUpdate");
        if (!state.payment || !matchesFilter(state.payment, filter)) {
          return makeQuery(null);
        }
        state.payment = { ...state.payment, ...(update.$set ?? {}) };
        return makeQuery({ ...state.payment });
      },
    ],
    [
      Vehicle,
      "findOneAndUpdate",
      (filter, update) => {
        operations.push("Vehicle.findOneAndUpdate");
        if (!state.vehicle || String(state.vehicle._id) !== String(filter._id)) {
          return makeQuery(null);
        }
        if (update?.$inc?.availabilityRevision) {
          state.vehicle = {
            ...state.vehicle,
            availabilityRevision:
              (state.vehicle.availabilityRevision ?? 0) +
              update.$inc.availabilityRevision,
          };
        }
        return makeQuery({ ...state.vehicle });
      },
    ],
    [
      Booking,
      "findById",
      (id) =>
        makeQuery(
          state.booking && String(state.booking._id) === String(id)
            ? { ...state.booking }
            : null,
        ),
    ],
    [
      Booking,
      "exists",
      () => makeQuery(options.conflictingReservation ? { _id: oid() } : null),
    ],
    [
      Booking,
      "findOneAndUpdate",
      (filter, update) => {
        operations.push("Booking.findOneAndUpdate");
        if (options.failBookingConfirm) return makeQuery(null);
        if (!state.booking || !matchesFilter(state.booking, filter)) {
          return makeQuery(null);
        }
        state.booking = { ...state.booking, ...(update.$set ?? {}) };
        return makeQuery({ ...state.booking });
      },
    ],
    [
      AvailabilityBlock,
      "exists",
      () => makeQuery(options.conflictingBlock ? { _id: oid() } : null),
    ],
    [
      CheckoutLock,
      "findOne",
      (filter) =>
        makeQuery(
          state.lock && matchesFilter(state.lock, filter)
            ? { ...state.lock }
            : null,
        ),
    ],
    [
      CheckoutLock,
      "exists",
      () => makeQuery(options.conflictingLock ? { _id: oid() } : null),
    ],
    [
      CheckoutLock,
      "findOneAndUpdate",
      (filter, update) => {
        operations.push("CheckoutLock.findOneAndUpdate");
        if (options.failLockConvert) return makeQuery(null);
        if (!state.lock || !matchesFilter(state.lock, filter)) {
          return makeQuery(null);
        }
        state.lock = { ...state.lock, ...(update.$set ?? {}) };
        return makeQuery({ ...state.lock });
      },
    ],
  ];

  return { stubs, operations };
}

// =====================================================================
// 1. SCHEMA VALIDATION
// =====================================================================

test("Payment, Booking, and CheckoutLock schemas validate Phase 2B settlement and reconciliation fields", async () => {
  const bookingId = oid();
  const customerId = oid();
  const lockId = oid();

  const p = new Payment({
    booking: bookingId,
    customer: customerId,
    checkoutLock: lockId,
    checkoutLockToken: "tok-1",
    reference: "scouch-test-schema-1",
    amountKobo: 8500000,
    settlementStatus: "reconciliation_required",
    reconciliationStatus: "required",
    reconciliationReason: "lock_expired",
    reconciliationRecordedAt: new Date(),
    reconciliationContext: {
      lockId,
      lockStatus: "active",
      lockExpiresAt: new Date(),
      bookingStatus: "awaiting_payment",
    },
  });
  await p.validate();

  const badSettlement = new Payment({
    booking: bookingId,
    customer: customerId,
    reference: "scouch-test-schema-2",
    amountKobo: 8500000,
    settlementStatus: "invalid_state",
  });
  await assert.rejects(() => badSettlement.validate(), /ValidationError/);

  const badRecon = new Payment({
    booking: bookingId,
    customer: customerId,
    reference: "scouch-test-schema-3",
    amountKobo: 8500000,
    reconciliationStatus: "auto_refunded",
  });
  await assert.rejects(() => badRecon.validate(), /ValidationError/);

  const lock = new CheckoutLock({
    vehicle: oid(),
    booking: bookingId,
    customer: customerId,
    rentalPeriod: {
      pickupAt: new Date(Date.now() + 3600_000),
      returnAt: new Date(Date.now() + 7200_000),
    },
    lockToken: "tok-lock-1",
    expiresAt: new Date(Date.now() + 900_000),
    status: "converted",
    convertedAt: new Date(),
    convertedPaymentReference: "scouch-test-schema-1",
  });
  await lock.validate();
});

// =====================================================================
// 2. SUCCESSFUL SETTLEMENT
// =====================================================================

test("Successful verified payment atomically bumps Vehicle revision, settles Payment, converts CheckoutLock, and confirms Booking", async () => {
  await withEnv({ NODE_ENV: "test", ENABLE_VERIFICATION_SANDBOX_DEMO: "true" }, async () => {
    const state = makeFixtures();
    const { stubs, operations } = buildStatefulSettlementStubs(state);

    await withStubs(stubs, async () => {
      const result = await settleVerifiedPaystackPayment({
        reference: state.payment.reference,
        verifiedTransaction: state.verifiedSuccess,
        expectedCustomerId: state.booking.customer,
      });

      assert.equal(result.outcome, "confirmed");
      assert.equal(result.idempotent, false);
      assert.equal(result.bookingUpdated, true);
      assert.equal(result.bookingConfirmed, true);
      assert.equal(result.lockConverted, true);
      assert.equal(result.reconciliationRequired, false);
      assert.equal(result.reconciliationReason, null);

      // Vehicle revision bumped FIRST before payment/lock/booking writes
      assert.equal(operations[0], "Vehicle.findOneAndUpdate");
      assert.equal(state.vehicle.availabilityRevision, 2);

      // Payment updated
      assert.equal(state.payment.status, "success");
      assert.equal(state.payment.settlementStatus, "confirmed");
      assert.equal(state.payment.reconciliationStatus, "none");
      assert.equal(state.payment.providerTransactionId, "9876543210");
      assert.ok(state.payment.settledAt instanceof Date);
      assert.ok(state.payment.paidAt instanceof Date);

      // CheckoutLock converted
      assert.equal(state.lock.status, "converted");
      assert.ok(state.lock.convertedAt instanceof Date);
      assert.equal(state.lock.convertedPaymentReference, state.payment.reference);

      // Booking confirmed & hold cleared (sandbox_matched preserved, NOT promoted to approved!)
      assert.equal(state.booking.status, "confirmed");
      assert.equal(state.booking.paymentStatus, "paid");
      assert.equal(state.booking.verificationStatus, "sandbox_matched");
      assert.equal(state.booking.holdExpiresAt, null);
      assert.ok(state.booking.confirmedAt instanceof Date);
      assert.ok(state.booking.paidAt instanceof Date);
      assert.equal(state.booking.confirmedPaymentReference, state.payment.reference);
    });
  });
});

test("Failed lock conversion or booking confirmation rolls back all writes atomically", async () => {
  await withEnv({ NODE_ENV: "test" }, async () => {
    for (const opt of [{ failLockConvert: true }, { failBookingConfirm: true }]) {
      const state = makeFixtures();
      const { stubs } = buildStatefulSettlementStubs(state, opt);

      await withStubs(stubs, async () => {
        await assert.rejects(
          () =>
            settleVerifiedPaystackPayment({
              reference: state.payment.reference,
              verifiedTransaction: state.verifiedSuccess,
            }),
          (err) => err instanceof PaymentSettlementError && err.statusCode === 409,
        );

        // Rolled back cleanly
        assert.equal(state.payment.status, "initialized");
        assert.equal(state.payment.settlementStatus, "unsettled");
        assert.equal(state.lock.status, "active");
        assert.equal(state.booking.status, "awaiting_payment");
        assert.equal(state.booking.paymentStatus, "unpaid");
      });
    }
  });
});

// =====================================================================
// 3. IDEMPOTENCY & CONCURRENCY
// =====================================================================

test("Duplicate webhook, browser-then-webhook, webhook-then-browser, and simultaneous settlements produce one consistent confirmation", async () => {
  const TEST_WEBHOOK_SECRET = "whsec_local_phase2b_test";
  const TEST_API_SECRET = "sk_test_local_phase2b_test";

  function signLegacy(rawBuf) {
    return createHmac("sha512", TEST_API_SECRET).update(rawBuf).digest("hex");
  }

  await withEnv(
    {
      NODE_ENV: "test",
      ENABLE_VERIFICATION_SANDBOX_DEMO: "true",
      PAYSTACK_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
      PAYSTACK_SECRET_KEY: TEST_API_SECRET,
    },
    async () => {
      // A. Duplicate webhook & webhook-then-browser
      const stateA = makeFixtures();
      const { stubs: stubsA } = buildStatefulSettlementStubs(stateA);
      let fetchCalls = 0;

      const origFetch = global.fetch;
      global.fetch = async () => {
        fetchCalls += 1;
        return {
          ok: true,
          async json() {
            return {
              status: true,
              data: {
                id: 555111,
                reference: stateA.payment.reference,
                domain: "test",
                status: "success",
                amount: stateA.payment.amountKobo,
                currency: "NGN",
                paid_at: stateA.now.toISOString(),
              },
            };
          },
        };
      };

      try {
        await withStubs(stubsA, async () => {
          const payload = Buffer.from(
            JSON.stringify({
              event: "charge.success",
              data: {
                domain: "test",
                status: "success",
                reference: stateA.payment.reference,
                amount: stateA.payment.amountKobo,
                currency: "NGN",
              },
            }),
          );
          const headers = { "x-paystack-signature": signLegacy(payload) };

          // 1st webhook settles
          const wh1 = makeRes();
          await handlePaystackTestWebhook({ body: payload, headers }, wh1);
          assert.equal(wh1.statusCode, 200);
          assert.equal(stateA.booking.status, "confirmed");
          assert.equal(stateA.lock.status, "converted");
          assert.equal(fetchCalls, 1);

          // 2nd duplicate webhook returns 200 without calling Paystack again
          const wh2 = makeRes();
          await handlePaystackTestWebhook({ body: payload, headers }, wh2);
          assert.equal(wh2.statusCode, 200);
          assert.equal(fetchCalls, 1);
          assert.equal(stateA.vehicle.availabilityRevision, 2);

          // Browser verify after webhook returns idempotent confirmed response
          const browserRes = makeRes();
          await verifyTestPayment(
            {
              params: { reference: stateA.payment.reference },
              user: { _id: stateA.booking.customer },
            },
            browserRes,
          );
          assert.equal(browserRes.statusCode, 200);
          assert.equal(browserRes.body.outcome, "confirmed");
          assert.equal(browserRes.body.idempotent, true);
          assert.equal(browserRes.body.bookingConfirmed, true);
          assert.equal(browserRes.body.bookingUpdated, false);
          assert.equal(fetchCalls, 1);
        });

        // B. Browser-then-webhook
        const stateB = makeFixtures({ reference: "scouch-test-ref-b2w" });
        const { stubs: stubsB } = buildStatefulSettlementStubs(stateB);
        fetchCalls = 0;

        global.fetch = async () => {
          fetchCalls += 1;
          return {
            ok: true,
            async json() {
              return {
                status: true,
                data: {
                  id: 555222,
                  reference: stateB.payment.reference,
                  domain: "test",
                  status: "success",
                  amount: stateB.payment.amountKobo,
                  currency: "NGN",
                  paid_at: stateB.now.toISOString(),
                },
              };
            },
          };
        };

        await withStubs(stubsB, async () => {
          const browserRes = makeRes();
          await verifyTestPayment(
            {
              params: { reference: stateB.payment.reference },
              user: { _id: stateB.booking.customer },
            },
            browserRes,
          );
          assert.equal(browserRes.statusCode, 200);
          assert.equal(browserRes.body.outcome, "confirmed");
          assert.equal(browserRes.body.idempotent, false);
          assert.equal(browserRes.body.bookingUpdated, true);
          assert.equal(browserRes.body.lockConverted, true);

          // Webhook arrives afterward -> 200, no second API call or revision bump
          const payload = Buffer.from(
            JSON.stringify({
              event: "charge.success",
              data: {
                domain: "test",
                status: "success",
                reference: stateB.payment.reference,
                amount: stateB.payment.amountKobo,
                currency: "NGN",
              },
            }),
          );
          const wh = makeRes();
          await handlePaystackTestWebhook(
            { body: payload, headers: { "x-paystack-signature": signLegacy(payload) } },
            wh,
          );
          assert.equal(wh.statusCode, 200);
          assert.equal(fetchCalls, 1);
          assert.equal(stateB.vehicle.availabilityRevision, 2);
        });

        // C. Simultaneous settlement attempts (browser + 2 webhooks racing)
        const stateC = makeFixtures({ reference: "scouch-test-ref-race" });
        const { stubs: stubsC } = buildStatefulSettlementStubs(stateC);

        await withStubs(stubsC, async () => {
          const results = await Promise.all([
            settleVerifiedPaystackPayment({
              reference: stateC.payment.reference,
              verifiedTransaction: stateC.verifiedSuccess,
            }),
            settleVerifiedPaystackPayment({
              reference: stateC.payment.reference,
              verifiedTransaction: stateC.verifiedSuccess,
            }),
            settleVerifiedPaystackPayment({
              reference: stateC.payment.reference,
              verifiedTransaction: stateC.verifiedSuccess,
            }),
          ]);

          const freshWins = results.filter((r) => r.idempotent === false);
          const idempotentReplies = results.filter((r) => r.idempotent === true);

          assert.equal(freshWins.length, 1);
          assert.equal(idempotentReplies.length, 2);
          assert.ok(results.every((r) => r.outcome === "confirmed" && r.bookingConfirmed === true));
          assert.equal(stateC.vehicle.availabilityRevision, 2);
          assert.equal(stateC.booking.status, "confirmed");
          assert.equal(stateC.lock.status, "converted");
        });

        // D. Stale failed/pending response never downgrades already confirmed payment
        await withStubs(stubsC, async () => {
          const staleFail = await settleVerifiedPaystackPayment({
            reference: stateC.payment.reference,
            verifiedTransaction: { ...stateC.verifiedSuccess, status: "failed" },
          });
          assert.equal(staleFail.outcome, "confirmed");
          assert.equal(staleFail.idempotent, true);
          assert.equal(stateC.payment.status, "success");
          assert.equal(stateC.booking.status, "confirmed");
        });
      } finally {
        global.fetch = origFetch;
      }
    },
  );
});

// =====================================================================
// 4. INVALID TRANSACTIONS
// =====================================================================

test("Invalid transactions (amount, currency, domain, booking/customer mismatch, bad reference, unsupported status, production) are rejected", async () => {
  // Production mode blocked
  await withEnv({ NODE_ENV: "production" }, async () => {
    await assert.rejects(
      () =>
        settleVerifiedPaystackPayment({
          reference: "scouch-test-prod",
          verifiedTransaction: { status: "success", environment: "test" },
        }),
      (err) => err instanceof PaymentSettlementError && err.statusCode === 403,
    );
  });

  await withEnv({ NODE_ENV: "test", ENABLE_VERIFICATION_SANDBOX_DEMO: "true" }, async () => {
    // Invalid reference format
    await assert.rejects(
      () =>
        verifyAndSettleTestPayment({
          reference: "bad ref with spaces!",
          verifyTransaction: async () => {
            throw new Error("should not call provider");
          },
        }),
      (err) => err instanceof PaymentSettlementError && err.statusCode === 400,
    );

    // Unknown reference -> 404
    const emptyState = makeFixtures();
    emptyState.payment = null;
    await withStubs(buildStatefulSettlementStubs(emptyState).stubs, async () => {
      await assert.rejects(
        () =>
          settleVerifiedPaystackPayment({
            reference: "scouch-test-missing",
            verifiedTransaction: emptyState.verifiedSuccess,
          }),
        (err) => err instanceof PaymentSettlementError && err.statusCode === 404,
      );
    });

    // Amount mismatch -> 409
    const amountState = makeFixtures();
    await withStubs(buildStatefulSettlementStubs(amountState).stubs, async () => {
      await assert.rejects(
        () =>
          settleVerifiedPaystackPayment({
            reference: amountState.payment.reference,
            verifiedTransaction: { ...amountState.verifiedSuccess, amountKobo: 100 },
          }),
        (err) => err instanceof PaymentSettlementError && err.statusCode === 409,
      );
      assert.equal(amountState.booking.status, "awaiting_payment");
      assert.equal(amountState.payment.status, "initialized");
    });

    // Currency mismatch -> 409
    const currencyState = makeFixtures();
    await withStubs(buildStatefulSettlementStubs(currencyState).stubs, async () => {
      await assert.rejects(
        () =>
          settleVerifiedPaystackPayment({
            reference: currencyState.payment.reference,
            verifiedTransaction: { ...currencyState.verifiedSuccess, currency: "USD" },
          }),
        (err) => err instanceof PaymentSettlementError && err.statusCode === 409,
      );
    });

    // Live provider domain -> 409
    const liveState = makeFixtures();
    await withStubs(buildStatefulSettlementStubs(liveState).stubs, async () => {
      await assert.rejects(
        () =>
          settleVerifiedPaystackPayment({
            reference: liveState.payment.reference,
            verifiedTransaction: { ...liveState.verifiedSuccess, environment: "live" },
          }),
        (err) => err instanceof PaymentSettlementError && err.statusCode === 409,
      );
    });

    // Wrong customer association -> 404
    const customerState = makeFixtures();
    await withStubs(buildStatefulSettlementStubs(customerState).stubs, async () => {
      await assert.rejects(
        () =>
          settleVerifiedPaystackPayment({
            reference: customerState.payment.reference,
            verifiedTransaction: customerState.verifiedSuccess,
            expectedCustomerId: oid(),
          }),
        (err) => err instanceof PaymentSettlementError && err.statusCode === 404,
      );
    });

    // Wrong booking association -> 409
    const bookingState = makeFixtures();
    await withStubs(buildStatefulSettlementStubs(bookingState).stubs, async () => {
      await assert.rejects(
        () =>
          settleVerifiedPaystackPayment({
            reference: bookingState.payment.reference,
            verifiedTransaction: bookingState.verifiedSuccess,
            expectedBookingId: oid(),
          }),
        (err) => err instanceof PaymentSettlementError && err.statusCode === 409,
      );
    });

    // Booking customer mismatch -> 409
    const mismatchedOwner = makeFixtures();
    mismatchedOwner.booking.customer = oid();
    await withStubs(buildStatefulSettlementStubs(mismatchedOwner).stubs, async () => {
      await assert.rejects(
        () =>
          settleVerifiedPaystackPayment({
            reference: mismatchedOwner.payment.reference,
            verifiedTransaction: mismatchedOwner.verifiedSuccess,
          }),
        (err) => err instanceof PaymentSettlementError && err.statusCode === 409,
      );
    });

    // Booking pricing mismatch -> 409
    const mismatchedPrice = makeFixtures();
    mismatchedPrice.booking.pricing.totalAmount = 999999;
    await withStubs(buildStatefulSettlementStubs(mismatchedPrice).stubs, async () => {
      await assert.rejects(
        () =>
          settleVerifiedPaystackPayment({
            reference: mismatchedPrice.payment.reference,
            verifiedTransaction: mismatchedPrice.verifiedSuccess,
          }),
        (err) => err instanceof PaymentSettlementError && err.statusCode === 409,
      );
    });

    // Unsupported provider status ("reversed") -> 409, preserves payment & lock
    const revState = makeFixtures();
    await withStubs(buildStatefulSettlementStubs(revState).stubs, async () => {
      await assert.rejects(
        () =>
          settleVerifiedPaystackPayment({
            reference: revState.payment.reference,
            verifiedTransaction: { ...revState.verifiedSuccess, status: "reversed" },
          }),
        (err) => err instanceof PaymentSettlementError && err.statusCode === 409,
      );
      assert.equal(revState.payment.status, "initialized");
      assert.equal(revState.lock.status, "active");
    });

    // Pending provider transaction -> marks payment pending, preserves active lock
    const pendingState = makeFixtures();
    await withStubs(buildStatefulSettlementStubs(pendingState).stubs, async () => {
      const res = await settleVerifiedPaystackPayment({
        reference: pendingState.payment.reference,
        verifiedTransaction: { ...pendingState.verifiedSuccess, status: "ongoing" },
      });
      assert.equal(res.outcome, "pending");
      assert.equal(res.bookingConfirmed, false);
      assert.equal(res.lockReleased, false);
      assert.equal(pendingState.payment.status, "pending");
      assert.equal(pendingState.lock.status, "active");
      assert.equal(pendingState.booking.status, "awaiting_payment");
    });

    // Client-supplied body rejected on admin reconcile endpoint (never trust client status)
    const badBodyRes = makeRes();
    await reconcileAdminTestPayment(
      {
        params: { reference: "scouch-test-1" },
        body: { status: "success" },
      },
      badBodyRes,
    );
    assert.equal(badBodyRes.statusCode, 400);
  });
});

// =====================================================================
// 5. LATE PAYMENT & RECONCILIATION CASES
// =====================================================================

test("Late payments (expired/released/missing/converted/token-mismatch lock, competing reservation, availability block, cancelled booking) are recorded as success and flagged for reconciliation without confirming", async () => {
  await withEnv({ NODE_ENV: "test", ENABLE_VERIFICATION_SANDBOX_DEMO: "true" }, async () => {
    const scenarios = [
      {
        name: "expired lock",
        setup: () =>
          makeFixtures({
            lock: { expiresAt: new Date(Date.now() - 60_000), status: "active" },
          }),
        expectedReason: RECONCILIATION_REASONS.LOCK_EXPIRED,
        expectedLockStatus: "active",
      },
      {
        name: "released lock",
        setup: () =>
          makeFixtures({
            lock: { status: "released", releasedAt: new Date(Date.now() - 30_000) },
          }),
        expectedReason: RECONCILIATION_REASONS.LOCK_RELEASED,
        expectedLockStatus: "released",
      },
      {
        name: "missing lock",
        setup: () => makeFixtures({ lock: null }),
        expectedReason: RECONCILIATION_REASONS.LOCK_MISSING,
        expectedLockStatus: null,
      },
      {
        name: "converted lock",
        setup: () =>
          makeFixtures({
            lock: { status: "converted", convertedAt: new Date(Date.now() - 10_000) },
          }),
        expectedReason: RECONCILIATION_REASONS.LOCK_ALREADY_CONVERTED,
        expectedLockStatus: "converted",
      },
      {
        name: "mismatched lock token (re-acquired newer lock)",
        setup: () =>
          makeFixtures({
            lock: { lockToken: "newer-lock-token-2" },
          }),
        expectedReason: RECONCILIATION_REASONS.LOCK_TOKEN_MISMATCH,
        expectedLockStatus: "active",
      },
      {
        name: "another booking secured the rental period",
        setup: () =>
          makeFixtures({
            lock: { expiresAt: new Date(Date.now() - 60_000), status: "active" },
          }),
        options: { conflictingReservation: true },
        expectedReason: RECONCILIATION_REASONS.CONFLICTING_RESERVATION,
        expectedLockStatus: "active",
      },
      {
        name: "overlapping maintenance availability block",
        setup: () => makeFixtures(),
        options: { conflictingBlock: true },
        expectedReason: RECONCILIATION_REASONS.CONFLICTING_AVAILABILITY_BLOCK,
        expectedLockStatus: "active",
      },
      {
        name: "booking already cancelled",
        setup: () => makeFixtures({ booking: { status: "cancelled" } }),
        expectedReason: RECONCILIATION_REASONS.BOOKING_NOT_AWAITING_PAYMENT,
        expectedLockStatus: "active",
      },
    ];

    for (const scenario of scenarios) {
      const state = scenario.setup();
      const initialBookingStatus = state.booking.status;
      const { stubs } = buildStatefulSettlementStubs(state, scenario.options);

      await withStubs(stubs, async () => {
        const res = await settleVerifiedPaystackPayment({
          reference: state.payment.reference,
          verifiedTransaction: state.verifiedSuccess,
        });

        assert.equal(res.outcome, "reconciliation_required", scenario.name);
        assert.equal(res.idempotent, false, scenario.name);
        assert.equal(res.bookingConfirmed, false, scenario.name);
        assert.equal(res.bookingUpdated, false, scenario.name);
        assert.equal(res.lockConverted, false, scenario.name);
        assert.equal(res.reconciliationRequired, true, scenario.name);
        assert.equal(res.reconciliationReason, scenario.expectedReason, scenario.name);

        // Verified payment recorded as success + flagged for reconciliation
        assert.equal(state.payment.status, "success", scenario.name);
        assert.equal(state.payment.settlementStatus, "reconciliation_required", scenario.name);
        assert.equal(state.payment.reconciliationStatus, "required", scenario.name);
        assert.equal(state.payment.reconciliationReason, scenario.expectedReason, scenario.name);
        assert.ok(state.payment.reconciliationRecordedAt instanceof Date, scenario.name);

        // Booking NOT confirmed and NOT refunded
        assert.equal(state.booking.status, initialBookingStatus, scenario.name);
        assert.notEqual(state.booking.paymentStatus, "paid", scenario.name);
        assert.notEqual(state.booking.paymentStatus, "refunded", scenario.name);
        assert.equal(state.booking.reconciliationStatus, "required", scenario.name);
        assert.equal(state.booking.reconciliationPaymentReference, state.payment.reference, scenario.name);

        // Lock NOT converted or overwritten
        if (scenario.expectedLockStatus === null) {
          assert.equal(state.lock, null, scenario.name);
        } else {
          assert.equal(state.lock.status, scenario.expectedLockStatus, scenario.name);
        }

        // Repeat call is idempotent
        const repeat = await settleVerifiedPaystackPayment({
          reference: state.payment.reference,
          verifiedTransaction: state.verifiedSuccess,
        });
        assert.equal(repeat.outcome, "reconciliation_required", `${scenario.name} repeat`);
        assert.equal(repeat.idempotent, true, `${scenario.name} repeat`);
      });
    }
  });
});

// =====================================================================
// 6. UNRESOLVED PAYMENTS & EXPIRED LOCK PROTECTION
// =====================================================================

test("Expired checkout lock with unresolved payment blocks competing checkout, availability, maintenance block, and vehicle deactivation until definitively reconciled", async () => {
  await withEnv({ NODE_ENV: "test", ENABLE_VERIFICATION_SANDBOX_DEMO: "true" }, async () => {
    const vehicleId = oid();
    const bookingAId = oid();
    const bookingBId = oid();
    const customerB = {
      _id: oid(),
      isActive: true,
      accountStatus: "active",
      identityRevision: 0,
      accountLifecycleRevision: 0,
    };
    const pickupAt = new Date(Date.now() + 48 * 3600_000);
    const returnAt = new Date(pickupAt.getTime() + 24 * 3600_000);
    const bookingB = {
      _id: bookingBId,
      customer: customerB._id,
      vehicle: vehicleId,
      rentalPeriod: { pickupAt, returnAt },
      status: "provisionally_approved",
      verificationStatus: "approved",
      paymentStatus: "unpaid",
      holdExpiresAt: null,
    };

    // Expired active lock for Booking A with unresolved "initialized" payment
    const expiredLockA = { _id: oid(), booking: bookingAId };

    await withStubs(
      [
        [CheckoutLock, "exists", () => makeQuery(null)], // no unexpired lock
        [CheckoutLock, "find", () => makeQuery([expiredLockA])], // expired active lock
        [Payment, "exists", (filter) => makeQuery(filter.booking?.$in ? { _id: oid() } : null)],
      ],
      async () => {
        const conflict = await findBlockingCheckoutConflict({
          vehicleId,
          pickupAt,
          returnAt,
          excludeBookingId: bookingBId,
        });
        assert.equal(conflict.blocked, true);
        assert.equal(conflict.reason, "unresolved_payment_hold");
      },
    );

    // Competing acquireCheckoutLock fails with 409 unresolved_payment_hold
    await withStubs(
      [
        [CheckoutLock, "init", async () => {}],
        [mongoose, "startSession", async () => fakeMongoSession()],
        [Booking, "findById", () => makeQuery(bookingB)],
        [User, "findById", () => makeQuery(customerB)],
        [
          Payment,
          "exists",
          (filter) => makeQuery(filter.booking?.$in ? { _id: oid() } : null),
        ],
        [CheckoutLock, "findOne", () => makeQuery(null)],
        [Vehicle, "findOneAndUpdate", () => makeQuery({ _id: vehicleId })],
        [Booking, "exists", () => makeQuery(null)],
        [AvailabilityBlock, "exists", () => makeQuery(null)],
        [CheckoutLock, "exists", () => makeQuery(null)],
        [CheckoutLock, "find", () => makeQuery([expiredLockA])],
      ],
      async () => {
        await assert.rejects(
          () =>
            acquireCheckoutLock({
              bookingId: String(bookingBId),
              customerId: String(customerB._id),
            }),
          (err) =>
            err instanceof CheckoutLockError &&
            err.statusCode === 409 &&
            err.details?.reason === "unresolved_payment_hold",
        );
      },
    );

    // Public availability check reports unavailable (payment_pending_reconciliation)
    await withStubs(
      [
        [Vehicle, "findById", () => makeQuery({ isActive: true, operationalStatus: "available" })],
        [AvailabilityBlock, "exists", () => makeQuery(null)],
        [Booking, "exists", () => makeQuery(null)],
        [CheckoutLock, "exists", () => makeQuery(null)],
        [CheckoutLock, "find", () => makeQuery([expiredLockA])],
        [Payment, "exists", () => makeQuery({ _id: oid() })],
      ],
      async () => {
        const avail = await checkVehicleAvailability({
          vehicleId: String(vehicleId),
          pickupAt,
          returnAt,
        });
        assert.equal(avail.available, false);
        assert.equal(avail.reason, "payment_pending_reconciliation");
      },
    );

    // Admin maintenance block, vehicle deactivation, and status update all blocked -> 409
    await withStubs(
      [
        [mongoose, "startSession", async () => fakeMongoSession()],
        [
          Vehicle,
          "findOneAndUpdate",
          () =>
            makeQuery({
              _id: vehicleId,
              isActive: true,
              operationalStatus: "available",
              async save() {},
            }),
        ],
        [Booking, "exists", () => makeQuery(null)],
        [AvailabilityBlock, "exists", () => makeQuery(null)],
        [CheckoutLock, "exists", () => makeQuery(null)],
        [CheckoutLock, "find", () => makeQuery([expiredLockA])],
        [Payment, "exists", () => makeQuery({ _id: oid() })],
      ],
      async () => {
        const blockRes = makeRes();
        await createAvailabilityBlock(
          {
            params: { id: String(vehicleId) },
            user: { _id: oid() },
            body: {
              reason: "maintenance",
              startAt: pickupAt.toISOString(),
              endAt: returnAt.toISOString(),
            },
          },
          blockRes,
        );
        assert.equal(blockRes.statusCode, 409);

        const deactRes = makeRes();
        await deactivateVehicle({ params: { id: String(vehicleId) } }, deactRes);
        assert.equal(deactRes.statusCode, 409);

        const statusRes = makeRes();
        await updateVehicleStatus(
          { params: { id: String(vehicleId) }, body: { operationalStatus: "maintenance" } },
          statusRes,
        );
        assert.equal(statusRes.statusCode, 409);
      },
    );
  });
});

test("Provider verification outage preserves unresolved payment and active lock; definitive failed/abandoned releases lock safely", async () => {
  await withEnv({ NODE_ENV: "test", ENABLE_VERIFICATION_SANDBOX_DEMO: "true" }, async () => {
    const state = makeFixtures({
      lock: { expiresAt: new Date(Date.now() - 120_000), status: "active" },
    });
    const { stubs } = buildStatefulSettlementStubs(state);

    await withStubs(stubs, async () => {
      // 1. Temporary provider outage -> throws error, keeps payment initialized & lock active
      await assert.rejects(
        () =>
          verifyAndSettleTestPayment({
            reference: state.payment.reference,
            verifyTransaction: async () => {
              throw new Error("ETIMEDOUT: Paystack unreachable");
            },
          }),
        /ETIMEDOUT/,
      );
      assert.equal(state.payment.status, "initialized");
      assert.equal(state.lock.status, "active");
      assert.equal(state.booking.paymentStatus, "unpaid");

      // 2. Definitively abandoned -> marks payment abandoned, releases lock, clears holdExpiresAt
      const res = await verifyAndSettleTestPayment({
        reference: state.payment.reference,
        verifyTransaction: async () => ({
          ...state.verifiedSuccess,
          status: "abandoned",
          paidAt: null,
        }),
      });

      assert.equal(res.outcome, "abandoned");
      assert.equal(res.bookingConfirmed, false);
      assert.equal(res.lockReleased, true);
      assert.equal(state.payment.status, "abandoned");
      assert.equal(state.lock.status, "released");
      assert.ok(state.lock.releasedAt instanceof Date);
      assert.equal(state.booking.status, "awaiting_payment");
      assert.equal(state.booking.paymentStatus, "failed");
      assert.equal(state.booking.holdExpiresAt, null);

      // 3. Re-running abandoned verification is idempotent
      const repeat = await verifyAndSettleTestPayment({
        reference: state.payment.reference,
        verifyTransaction: async () => ({
          ...state.verifiedSuccess,
          status: "abandoned",
          paidAt: null,
        }),
      });
      assert.equal(repeat.outcome, "abandoned");
      assert.equal(repeat.idempotent, true);
      assert.equal(repeat.lockReleased, false);
    });

    // 4. Now a competing checkout finds NO blocking conflict!
    await withStubs(
      [
        [CheckoutLock, "exists", () => makeQuery(null)],
        [CheckoutLock, "find", () => makeQuery([])],
      ],
      async () => {
        const conflict = await findBlockingCheckoutConflict({
          vehicleId: state.vehicle._id,
          pickupAt: state.booking.rentalPeriod.pickupAt,
          returnAt: state.booking.rentalPeriod.returnAt,
          excludeBookingId: oid(),
        });
        assert.equal(conflict.blocked, false);
      },
    );
  });
});

// =====================================================================
// 7. PAYMENT INITIALIZATION LOCK BINDING & UNRESOLVED REUSE
// =====================================================================

test("initializeTestPayment binds Payment to active checkoutLock/lockToken and requires reconciliation for uninitialized or mismatched attempts", async () => {
  await withEnv(
    {
      NODE_ENV: "test",
      ENABLE_VERIFICATION_SANDBOX_DEMO: "true",
      PAYSTACK_SECRET_KEY: "sk_test_dummy_init",
      PAYSTACK_TEST_CALLBACK_URL: "http://localhost:5173/payments/test/result",
    },
    async () => {
      const state = makeFixtures();
      const user = {
        _id: state.booking.customer,
        email: "customer@example.com",
        isActive: true,
        accountStatus: "active",
        identityRevision: 0,
        accountLifecycleRevision: 0,
      };
      const cycleId = oid();
      const sandboxStubs = [
        [BusinessSettings, "findOne", () => makeQuery({ verificationPolicy: { identityVerificationRequired: true } })],
        [
          VerificationSession,
          "findOne",
          () =>
            makeQuery({
              _id: oid(),
              user: user._id,
              cycle: cycleId,
              status: "sandbox_matched",
              method: "nin",
              provider: "ninja",
              consentVersion: SANDBOX_DEMO_CONSENT_VERSION,
              consentedAt: new Date(),
              consentWithdrawnAt: null,
              identityRevisionAtStart: 0,
              accountLifecycleRevisionAtStart: 0,
            }),
        ],
        [
          VerificationCycle,
          "findOne",
          () =>
            makeQuery({
              _id: cycleId,
              user: user._id,
              status: "active",
              identityRevisionAtStart: 0,
              accountLifecycleRevisionAtStart: 0,
            }),
        ],
      ];

      // A. Existing "created" payment -> 409 requiring reconciliation (returns reference)
      await withStubs(
        [
          [mongoose, "startSession", async () => fakeMongoSession()],
          [Booking, "findOne", () => makeQuery(state.booking)],
          [CheckoutLock, "findOne", () => makeQuery(state.lock)],
          [Payment, "init", async () => {}],
          [Payment, "exists", () => makeQuery(null)],
          [Payment, "findOne", () => makeQuery({ ...state.payment, status: "created", authorizationUrl: null })],
          ...sandboxStubs,
        ],
        async () => {
          const res = makeRes();
          await initializeTestPayment({ params: { bookingId: String(state.booking._id) }, user, body: {} }, res);
          assert.equal(res.statusCode, 409);
          assert.equal(res.body.reference, state.payment.reference);
          assert.match(res.body.message, /reconciliation/i);
        },
      );

      // B. Existing open payment with different lockToken -> 409 requiring reconciliation
      await withStubs(
        [
          [mongoose, "startSession", async () => fakeMongoSession()],
          [Booking, "findOne", () => makeQuery(state.booking)],
          [CheckoutLock, "findOne", () => makeQuery(state.lock)],
          [Payment, "exists", () => makeQuery(null)],
          [Payment, "findOne", () => makeQuery({ ...state.payment, checkoutLockToken: "older-token" })],
          ...sandboxStubs,
        ],
        async () => {
          const res = makeRes();
          await initializeTestPayment({ params: { bookingId: String(state.booking._id) }, user, body: {} }, res);
          assert.equal(res.statusCode, 409);
        },
      );

      // C. Fresh initialization binds checkoutLock and checkoutLockToken
      let createdDoc = null;
      const origFetch = global.fetch;
      global.fetch = async (_url, init) => {
        const body = JSON.parse(init.body);
        return {
          ok: true,
          async json() {
            return {
              status: true,
              data: {
                reference: body.reference,
                authorization_url: "https://checkout.paystack.com/fresh-test",
                access_code: "acc_123",
              },
            };
          },
        };
      };

      try {
        await withStubs(
          [
            [mongoose, "startSession", async () => fakeMongoSession()],
            [Booking, "findOne", () => makeQuery(state.booking)],
            [
              Booking,
              "findOneAndUpdate",
              () => makeQuery({ ...state.booking, paymentStatus: "pending" }),
            ],
            [CheckoutLock, "findOne", () => makeQuery(state.lock)],
            [
              CheckoutLock,
              "findOneAndUpdate",
              () => makeQuery({ ...state.lock, updatedAt: new Date() }),
            ],
            [Payment, "exists", () => makeQuery(null)],
            [Payment, "findOne", () => makeQuery(null)],
            [
              Payment,
              "create",
              async (docs) => {
                const list = Array.isArray(docs) ? docs : [docs];
                createdDoc = { _id: oid(), ...list[0] };
                return Array.isArray(docs) ? [createdDoc] : createdDoc;
              },
            ],
            [Payment, "updateOne", async () => ({ modifiedCount: 1 })],
            ...sandboxStubs,
          ],
          async () => {
            const res = makeRes();
            await initializeTestPayment({ params: { bookingId: String(state.booking._id) }, user, body: {} }, res);
            assert.equal(res.statusCode, 201);
            assert.equal(String(createdDoc.checkoutLock), String(state.lock._id));
            assert.equal(createdDoc.checkoutLockToken, state.lock.lockToken);
            assert.equal(createdDoc.amountKobo, 170000 * 100);
            assert.equal(createdDoc.settlementStatus, "unsettled");
            assert.equal(createdDoc.reconciliationStatus, "none");
          },
        );
      } finally {
        global.fetch = origFetch;
      }
    },
  );
});

// =====================================================================
// 8. ADMIN RECONCILIATION VISIBILITY & AUTHORIZATION
// =====================================================================

test("Admin payment & booking retrieval expose reconciliation fields cleanly without leaking secrets and enforce admin role", async () => {
  // Non-admin blocked by authorize('admin')
  const guard = authorize("admin");
  const deniedRes = makeRes();
  let nextCalled = false;
  guard({ user: { _id: oid(), role: "customer" } }, deniedRes, () => {
    nextCalled = true;
  });
  assert.equal(nextCalled, false);
  assert.equal(deniedRes.statusCode, 403);

  // Invalid reconciliationStatus filter rejected with 400 (blocks NoSQL injection)
  const badFilterRes = makeRes();
  await getAdminTestPayments({ query: { reconciliationStatus: { $ne: "none" } } }, badFilterRes);
  assert.equal(badFilterRes.statusCode, 400);

  const badBookingFilterRes = makeRes();
  await getAdminBookings({ query: { reconciliationStatus: "refunded_fake" } }, badBookingFilterRes);
  assert.equal(badBookingFilterRes.statusCode, 400);

  const state = makeFixtures({
    payment: {
      status: "success",
      settlementStatus: "reconciliation_required",
      reconciliationStatus: "required",
      reconciliationReason: "lock_expired",
      reconciliationRecordedAt: new Date("2026-12-07T09:00:00Z"),
      reconciliationContext: {
        lockId: oid(),
        lockStatus: "active",
        lockExpiresAt: new Date("2026-12-07T08:45:00Z"),
        bookingStatus: "awaiting_payment",
      },
    },
    booking: {
      reconciliationStatus: "required",
      reconciliationReason: "lock_expired",
      reconciliationPaymentReference: "scouch-test-ref-001",
      reconciliationRecordedAt: new Date("2026-12-07T09:00:00Z"),
    },
  });

  // GET /api/payments/admin/test?reconciliationStatus=required
  let capturedFilter = null;
  await withStubs(
    [
      [
        Payment,
        "find",
        (filter) => {
          capturedFilter = filter;
          return makeQuery([state.payment]);
        },
      ],
      [Payment, "countDocuments", async () => 1],
    ],
    async () => {
      const res = makeRes();
      await getAdminTestPayments({ query: { reconciliationStatus: "required" } }, res);
      assert.equal(res.statusCode, 200);
      assert.equal(capturedFilter.reconciliationStatus, "required");
      assert.equal(res.body.payments.length, 1);

      const item = res.body.payments[0];
      assert.equal(item.reference, state.payment.reference);
      assert.equal(item.reconciliationStatus, "required");
      assert.equal(item.reconciliationReason, "lock_expired");
      assert.ok(item.reconciliationRecordedAt instanceof Date);
      assert.equal(item.authorizationUrl, undefined);
      assert.equal(item.checkoutLockToken, undefined);
    },
  );

  // GET /api/admin/bookings?reconciliationStatus=required attaches reconciliationPayments
  await withStubs(
    [
      [Booking, "find", () => makeQuery([state.booking])],
      [Booking, "countDocuments", async () => 1],
      [Payment, "find", () => makeQuery([state.payment])],
    ],
    async () => {
      const res = makeRes();
      await getAdminBookings({ query: { reconciliationStatus: "required" } }, res);
      assert.equal(res.statusCode, 200);
      assert.equal(res.body.bookings.length, 1);
      assert.equal(res.body.bookings[0].reconciliationStatus, "required");
      assert.equal(res.body.bookings[0].reconciliationPayments.length, 1);
      assert.equal(
        res.body.bookings[0].reconciliationPayments[0].reference,
        state.payment.reference,
      );
      assert.equal(
        res.body.bookings[0].reconciliationPayments[0].reconciliationReason,
        "lock_expired",
      );
    },
  );
});

// =====================================================================
// 9. WEBHOOK LATE PAYMENT ACKNOWLEDGEMENT & MISMATCH HANDLING
// =====================================================================

test("Webhook returns 200 on durable reconciliation_required and 409 on payload amount mismatch", async () => {
  const TEST_API_SECRET = "sk_test_local_wh_phase2b";
  function signLegacy(rawBuf) {
    return createHmac("sha512", TEST_API_SECRET).update(rawBuf).digest("hex");
  }

  await withEnv(
    {
      NODE_ENV: "test",
      ENABLE_VERIFICATION_SANDBOX_DEMO: "true",
      PAYSTACK_SECRET_KEY: TEST_API_SECRET,
    },
    async () => {
      const state = makeFixtures({
        lock: { expiresAt: new Date(Date.now() - 60_000), status: "active" },
      });
      const { stubs } = buildStatefulSettlementStubs(state);

      // Amount mismatch in webhook payload -> 409
      await withStubs(stubs, async () => {
        const badPayload = Buffer.from(
          JSON.stringify({
            event: "charge.success",
            data: {
              domain: "test",
              status: "success",
              reference: state.payment.reference,
              amount: 100,
              currency: "NGN",
            },
          }),
        );
        const res = makeRes();
        await handlePaystackTestWebhook(
          { body: badPayload, headers: { "x-paystack-signature": signLegacy(badPayload) } },
          res,
        );
        assert.equal(res.statusCode, 409);
      });

      // Late payment webhook -> settles as reconciliation_required and returns 200
      const origFetch = global.fetch;
      global.fetch = async () => ({
        ok: true,
        async json() {
          return {
            status: true,
            data: {
              id: 777888,
              reference: state.payment.reference,
              domain: "test",
              status: "success",
              amount: state.payment.amountKobo,
              currency: "NGN",
              paid_at: state.now.toISOString(),
            },
          };
        },
      });

      try {
        await withStubs(stubs, async () => {
          const payload = Buffer.from(
            JSON.stringify({
              event: "charge.success",
              data: {
                domain: "test",
                status: "success",
                reference: state.payment.reference,
                amount: state.payment.amountKobo,
                currency: "NGN",
              },
            }),
          );
          const res = makeRes();
          await handlePaystackTestWebhook(
            { body: payload, headers: { "x-paystack-signature": signLegacy(payload) } },
            res,
          );
          assert.equal(res.statusCode, 200);
          assert.equal(state.payment.status, "success");
          assert.equal(state.payment.reconciliationStatus, "required");
          assert.equal(state.payment.reconciliationReason, "lock_expired");
          assert.equal(state.booking.status, "awaiting_payment");
        });
      } finally {
        global.fetch = origFetch;
      }
    },
  );
});
