/**
 * Phase 4 Operational Lifecycle & Staging Readiness Test Suite (Offline)
 *
 * Covers:
 * - Task 1: Admin payment reconciliation inspection, Paystack verification, conflict detection, & audit trail
 * - Task 2: Booking operational lifecycle (confirmed -> in_progress -> completed) & availability release
 * - Task 3: Configurable Paystack test callback URL & explicit HTTPS staging allowlist
 * - Task 4: Payment initialization concurrency/race prevention against cancel/release
 * - Task 5: Removal of temporary GET /api/auth/admin-check diagnostic endpoint
 * - Task 6: Verification state test database name <= 38 bytes for MongoDB Atlas compatibility
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import mongoose from "mongoose";

import AvailabilityBlock from "../models/AvailabilityBlock.js";
import Booking from "../models/Booking.js";
import BusinessSettings from "../models/BusinessSettings.js";
import CheckoutLock from "../models/CheckoutLock.js";
import Payment from "../models/Payment.js";
import Vehicle from "../models/Vehicle.js";
import VerificationCycle from "../modules/verification/models/VerificationCycle.js";
import VerificationSession from "../modules/verification/models/VerificationSession.js";
import { SANDBOX_DEMO_CONSENT_VERSION } from "../modules/verification/services/sandboxEligibilityService.js";

import {
  reconcilePaymentAsAdmin,
  RECONCILIATION_REASONS,
} from "../services/paymentSettlementService.js";
import { checkVehicleAvailability } from "../services/availabilityService.js";
import {
  buildPaystackTestCallbackAllowlist,
  resolvePaystackTestCallbackUrl,
  validatePaystackTestCallbackConfig,
} from "../services/paystackService.js";
import {
  initializeTestPayment,
  getAdminTestPayments,
  getAdminTestPaymentDetails,
  reconcileAdminTestPayment,
} from "../controllers/paymentController.js";
import {
  startBooking,
  completeBooking,
  cancelAdminBooking,
} from "../controllers/adminBookingController.js";
import { cancelMyBooking } from "../controllers/bookingController.js";
import { authorize } from "../middleware/authorize.js";
import authRoutes from "../routes/authRoutes.js";
import paymentRoutes from "../routes/paymentRoutes.js";
import adminBookingRoutes from "../routes/adminBookingRoutes.js";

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

function makeReconciliationFixtures(overrides = {}) {
  const now = new Date();
  const pickupAt = new Date(now.getTime() + 48 * 60 * 60 * 1000);
  const returnAt = new Date(pickupAt.getTime() + 2 * 24 * 60 * 60 * 1000);
  const customerId = overrides.customerId ?? oid();
  const adminId = overrides.adminId ?? oid();
  const vehicleId = overrides.vehicleId ?? oid();
  const bookingId = overrides.bookingId ?? oid();
  const lockId = overrides.lockId ?? oid();
  const paymentId = overrides.paymentId ?? oid();
  const reference = overrides.reference ?? "scouch-test-p4-rec-001";
  const lockToken = overrides.lockToken ?? "lock-tok-p4-001";

  const vehicle = {
    _id: vehicleId,
    brand: "Toyota",
    model: "Camry",
    year: 2024,
    category: "sedan",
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
    pricing: { totalAmount: 170000, currency: "NGN" },
    status: "awaiting_payment",
    verificationStatus: "sandbox_matched",
    paymentStatus: "unpaid",
    holdExpiresAt: new Date(now.getTime() - 60_000),
    confirmedAt: null,
    paidAt: null,
    confirmedPaymentReference: null,
    reconciliationStatus: "required",
    reconciliationReason: "lock_expired",
    reconciliationPaymentReference: reference,
    reconciliationRecordedAt: new Date(now.getTime() - 30_000),
    ...(overrides.booking ?? {}),
  };

  const lock =
    overrides.lock === null
      ? null
      : {
          _id: lockId,
          booking: bookingId,
          vehicle: vehicleId,
          customer: customerId,
          lockToken,
          status: "released",
          expiresAt: new Date(now.getTime() - 60_000),
          releasedAt: new Date(now.getTime() - 30_000),
          convertedAt: null,
          rentalPeriod: { pickupAt, returnAt },
          ...(overrides.lock ?? {}),
        };

  const payment = {
    _id: paymentId,
    reference,
    booking: bookingId,
    customer: customerId,
    provider: "paystack",
    environment: "test",
    amountKobo: 170000 * 100,
    currency: "NGN",
    status: "success",
    settlementStatus: "reconciliation_required",
    reconciliationStatus: "required",
    reconciliationReason: "lock_expired",
    reconciliationRecordedAt: new Date(now.getTime() - 30_000),
    reconciliationAudit: [],
    checkoutLock: lockId,
    checkoutLockToken: lockToken,
    authorizationUrl: "https://checkout.paystack.com/secret-url",
    verifiedAt: new Date(now.getTime() - 30_000),
    paidAt: new Date(now.getTime() - 40_000),
    settledAt: null,
    providerTransactionId: "99887766",
    ...(overrides.payment ?? {}),
  };

  return {
    now,
    pickupAt,
    returnAt,
    customerId,
    adminId,
    vehicle,
    booking,
    lock,
    payment,
  };
}

function buildReconciliationStubs(state, conflictOverrides = {}) {
  return [
    [mongoose, "startSession", async () => fakeMongoSession()],
    [
      Payment,
      "findOne",
      () => makeQuery({ ...state.payment }),
    ],
    [
      Payment,
      "exists",
      () => makeQuery(conflictOverrides.otherSuccessfulPayment ? { _id: oid() } : null),
    ],
    [
      Payment,
      "findOneAndUpdate",
      (_filter, update) => {
        if (update.$set) {
          Object.assign(state.payment, update.$set);
        }
        if (update.$push?.reconciliationAudit) {
          state.payment.reconciliationAudit = [
            ...(state.payment.reconciliationAudit ?? []),
            update.$push.reconciliationAudit,
          ];
        }
        return makeQuery({ ...state.payment });
      },
    ],
    [
      Payment,
      "updateOne",
      async (_filter, update) => {
        if (update.$push?.reconciliationAudit) {
          state.payment.reconciliationAudit = [
            ...(state.payment.reconciliationAudit ?? []),
            update.$push.reconciliationAudit,
          ];
        }
        return { modifiedCount: 1 };
      },
    ],
    [
      Booking,
      "findById",
      () => makeQuery({ ...state.booking }),
    ],
    [
      Booking,
      "exists",
      () => makeQuery(conflictOverrides.conflictingReservation ? { _id: oid() } : null),
    ],
    [
      Booking,
      "findOneAndUpdate",
      (_filter, update) => {
        if (update.$set) {
          Object.assign(state.booking, update.$set);
        }
        return makeQuery({ ...state.booking });
      },
    ],
    [
      Vehicle,
      "findOneAndUpdate",
      () => {
        state.vehicle.availabilityRevision += 1;
        return makeQuery({ ...state.vehicle });
      },
    ],
    [
      AvailabilityBlock,
      "exists",
      () => makeQuery(conflictOverrides.conflictingBlock ? { _id: oid() } : null),
    ],
    [
      CheckoutLock,
      "findOne",
      () => makeQuery(state.lock ? { ...state.lock } : null),
    ],
    [
      CheckoutLock,
      "exists",
      () =>
        makeQuery(
          conflictOverrides.competingUnexpiredLock ? { _id: oid() } : null,
        ),
    ],
    [
      CheckoutLock,
      "find",
      () => makeQuery(conflictOverrides.competingLocks ?? []),
    ],
    [
      CheckoutLock,
      "findOneAndUpdate",
      (_filter, update) => {
        if (!state.lock) return makeQuery(null);
        if (update.$set) {
          Object.assign(state.lock, update.$set);
        }
        return makeQuery({ ...state.lock });
      },
    ],
  ];
}

// =====================================================================
// TASK 1: ADMIN PAYMENT RECONCILIATION WORKFLOW
// =====================================================================

test("Task 1: Admin reconciliation routes enforce admin authorization and expose full details without leaking secrets", async () => {
  const guard = authorize("admin");
  const deniedRes = makeRes();
  let nextCalled = false;
  guard({ user: { _id: oid(), role: "customer" } }, deniedRes, () => {
    nextCalled = true;
  });
  assert.equal(nextCalled, false);
  assert.equal(deniedRes.statusCode, 403);

  const routePaths = paymentRoutes.stack
    .filter((layer) => layer.route)
    .map((layer) => ({
      path: layer.route.path,
      methods: Object.keys(layer.route.methods),
    }));

  assert.ok(
    routePaths.some((r) => r.path === "/admin/test" && r.methods.includes("get")),
  );
  assert.ok(
    routePaths.some(
      (r) => r.path === "/admin/test/:reference" && r.methods.includes("get"),
    ),
  );
  assert.ok(
    routePaths.some(
      (r) =>
        r.path === "/admin/test/:reference/reconcile" &&
        r.methods.includes("post"),
    ),
  );

  const state = makeReconciliationFixtures();
  const auditRecord = {
    admin: state.adminId,
    action: "preserve_unresolved",
    reason: "Waiting on fleet team check",
    outcome: "preserved_unresolved",
    conflictReason: "lock_expired",
    previousSettlementStatus: "reconciliation_required",
    previousBookingStatus: "awaiting_payment",
    resultingBookingStatus: "awaiting_payment",
    recordedAt: new Date("2026-12-08T10:00:00Z"),
  };

  const populatedPayment = {
    ...state.payment,
    booking: {
      ...state.booking,
      vehicle: state.vehicle,
    },
    customer: {
      _id: state.customerId,
      firstName: "Ada",
      lastName: "Okafor",
      email: "ada@example.com",
      phone: "08012345678",
    },
    reconciliationAudit: [auditRecord],
  };

  await withStubs(
    [
      [Payment, "find", () => makeQuery([populatedPayment])],
      [Payment, "countDocuments", async () => 1],
      [Payment, "findOne", () => makeQuery(populatedPayment)],
      [CheckoutLock, "findOne", () => makeQuery(state.lock)],
    ],
    async () => {
      const listRes = makeRes();
      await getAdminTestPayments({ query: { reconciliationStatus: "required" } }, listRes);
      assert.equal(listRes.statusCode, 200);
      assert.equal(listRes.body.payments.length, 1);
      assert.equal(listRes.body.payments[0].amountNGN, 170000);
      assert.equal(listRes.body.payments[0].vehicle.model, "Camry");
      assert.equal(listRes.body.payments[0].reconciliationAudit.length, 1);
      assert.equal(listRes.body.payments[0].authorizationUrl, undefined);
      assert.equal(listRes.body.payments[0].checkoutLockToken, undefined);

      const detailRes = makeRes();
      await getAdminTestPaymentDetails(
        { params: { reference: state.payment.reference } },
        detailRes,
      );
      assert.equal(detailRes.statusCode, 200);
      assert.equal(detailRes.body.payment.reference, state.payment.reference);
      assert.equal(detailRes.body.payment.customer.email, "ada@example.com");
      assert.equal(detailRes.body.payment.vehicle.brand, "Toyota");
      assert.equal(detailRes.body.payment.reconciliationAudit.length, 1);
      assert.equal(detailRes.body.lock.status, "released");
      assert.equal(detailRes.body.lock.lockToken, undefined);
      assert.equal(detailRes.body.payment.authorizationUrl, undefined);
    },
  );
});

test("Task 1: reconcileAdminTestPayment enforces validation, verifies Paystack first, confirms eligible reservations cleanly, and is idempotent", async () => {
  await withEnv(
    {
      NODE_ENV: "test",
      ENABLE_VERIFICATION_SANDBOX_DEMO: "true",
      PAYSTACK_SECRET_KEY: "sk_test_reconcile_phase4",
    },
    async () => {
      const adminUser = { _id: oid(), role: "admin" };

      // Reject client-supplied payment outcome override
      const tamperedRes = makeRes();
      await reconcileAdminTestPayment(
        {
          params: { reference: "scouch-test-p4-rec-001" },
          user: adminUser,
          body: { status: "success", reason: "force confirm" },
        },
        tamperedRes,
      );
      assert.equal(tamperedRes.statusCode, 400);

      // Reject missing reason when action payload is supplied
      const missingReasonRes = makeRes();
      await reconcileAdminTestPayment(
        {
          params: { reference: "scouch-test-p4-rec-001" },
          user: adminUser,
          body: { action: "confirm_reservation", reason: "   " },
        },
        missingReasonRes,
      );
      assert.equal(missingReasonRes.statusCode, 400);

      // Reject invalid payment reference
      const badRefRes = makeRes();
      await reconcileAdminTestPayment(
        {
          params: { reference: "bad ref / !" },
          user: adminUser,
          body: {},
        },
        badRefRes,
      );
      assert.equal(badRefRes.statusCode, 400);

      // Verify Paystack is called BEFORE reconciling; if Paystack does not report success on a flagged payment, fail 409 without overwriting local evidence
      const nonSuccessState = makeReconciliationFixtures({ adminId: adminUser._id });
      await withStubs(buildReconciliationStubs(nonSuccessState), async () => {
        await assert.rejects(
          () =>
            reconcilePaymentAsAdmin({
              reference: nonSuccessState.payment.reference,
              adminId: adminUser._id,
              action: "confirm_reservation",
              reason: "Verify provider state",
              verifyTransaction: async () => ({
                reference: nonSuccessState.payment.reference,
                status: "failed",
                amountKobo: nonSuccessState.payment.amountKobo,
                currency: "NGN",
                environment: "test",
                paidAt: null,
                providerTransactionId: "99887766",
              }),
            }),
          (err) => err.statusCode === 409 && err.code === "provider_status_conflict",
        );
        assert.equal(nonSuccessState.payment.settlementStatus, "reconciliation_required");
        assert.equal(nonSuccessState.booking.status, "awaiting_payment");
      });

      // Eligible reconciliation_required payment (expired/released lock, zero overlap) -> confirms atomically with audit trail
      const eligibleState = makeReconciliationFixtures({ adminId: adminUser._id });
      let paystackCalls = 0;
      const origFetch = global.fetch;
      global.fetch = async (url) => {
        paystackCalls += 1;
        assert.match(String(url), /api\.paystack\.co\/transaction\/verify\/scouch-test-p4-rec-001/);
        return {
          ok: true,
          async json() {
            return {
              status: true,
              data: {
                id: 99887766,
                reference: eligibleState.payment.reference,
                domain: "test",
                status: "success",
                amount: eligibleState.payment.amountKobo,
                currency: "NGN",
                paid_at: eligibleState.now.toISOString(),
              },
            };
          },
        };
      };

      try {
        await withStubs(buildReconciliationStubs(eligibleState), async () => {
          const okRes = makeRes();
          await reconcileAdminTestPayment(
            {
              params: { reference: eligibleState.payment.reference },
              user: adminUser,
              body: {
                action: "confirm_reservation",
                reason: "Paystack confirmed charge and calendar is clear",
              },
            },
            okRes,
          );

          assert.equal(paystackCalls, 1);
          assert.equal(okRes.statusCode, 200);
          assert.equal(okRes.body.outcome, "confirmed");
          assert.equal(okRes.body.bookingConfirmed, true);
          assert.equal(okRes.body.lockConverted, true);
          assert.equal(okRes.body.reconciliationRequired, false);
          assert.equal(eligibleState.booking.status, "confirmed");
          assert.equal(eligibleState.booking.paymentStatus, "paid");
          assert.equal(eligibleState.booking.reconciliationStatus, "none");
          assert.equal(eligibleState.lock.status, "converted");
          assert.equal(eligibleState.payment.settlementStatus, "confirmed");
          assert.equal(eligibleState.payment.reconciliationAudit.length, 1);
          assert.equal(
            String(eligibleState.payment.reconciliationAudit[0].admin),
            String(adminUser._id),
          );
          assert.equal(eligibleState.payment.reconciliationAudit[0].outcome, "confirmed");

          // Repeat reconciliation is idempotent (200, no second confirm or Paystack re-query)
          const repeatRes = makeRes();
          await reconcileAdminTestPayment(
            {
              params: { reference: eligibleState.payment.reference },
              user: adminUser,
              body: {
                action: "confirm_reservation",
                reason: "Retry reconciliation",
              },
            },
            repeatRes,
          );
          assert.equal(repeatRes.statusCode, 200);
          assert.equal(repeatRes.body.idempotent, true);
          assert.equal(paystackCalls, 1);
          assert.equal(eligibleState.payment.reconciliationAudit.length, 1);
        });
      } finally {
        global.fetch = origFetch;
      }
    },
  );
});

test("Task 1: Admin reconciliation blocks confirmation on double-booking/availability conflicts and supports idempotent preserve_unresolved", async () => {
  await withEnv(
    {
      NODE_ENV: "test",
      ENABLE_VERIFICATION_SANDBOX_DEMO: "true",
      PAYSTACK_SECRET_KEY: "sk_test_reconcile_conflicts",
    },
    async () => {
      const adminUser = { _id: oid(), role: "admin" };
      const origFetch = global.fetch;

      try {
        // Case A: Conflicting reservation exists -> preserve reconciliation_required and return 409
        const conflictState = makeReconciliationFixtures({ adminId: adminUser._id });
        global.fetch = async () => ({
          ok: true,
          async json() {
            return {
              status: true,
              data: {
                id: 554433,
                reference: conflictState.payment.reference,
                domain: "test",
                status: "success",
                amount: conflictState.payment.amountKobo,
                currency: "NGN",
                paid_at: conflictState.now.toISOString(),
              },
            };
          },
        });

        await withStubs(
          buildReconciliationStubs(conflictState, { conflictingReservation: true }),
          async () => {
            const conflictRes = makeRes();
            await reconcileAdminTestPayment(
              {
                params: { reference: conflictState.payment.reference },
                user: adminUser,
                body: {
                  action: "confirm_reservation",
                  reason: "Attempt confirmation",
                },
              },
              conflictRes,
            );

            assert.equal(conflictRes.statusCode, 409);
            assert.equal(conflictRes.body.success, false);
            assert.equal(conflictRes.body.reconciliationRequired, true);
            assert.equal(
              conflictRes.body.reconciliationReason,
              RECONCILIATION_REASONS.CONFLICTING_RESERVATION,
            );
            assert.equal(conflictState.booking.status, "awaiting_payment");
            assert.equal(conflictState.payment.settlementStatus, "reconciliation_required");
            assert.equal(conflictState.lock.status, "released");
            assert.equal(conflictState.payment.reconciliationAudit.length, 1);
            assert.equal(
              conflictState.payment.reconciliationAudit[0].outcome,
              "preserved_unresolved",
            );
            assert.equal(
              conflictState.payment.reconciliationAudit[0].conflictReason,
              RECONCILIATION_REASONS.CONFLICTING_RESERVATION,
            );

            // Case B: Admin explicitly chooses preserve_unresolved, then repeats identically -> idempotent 200
            const preserveRes1 = makeRes();
            await reconcileAdminTestPayment(
              {
                params: { reference: conflictState.payment.reference },
                user: adminUser,
                body: {
                  action: "preserve_unresolved",
                  reason: "Manual refund queued outside app",
                },
              },
              preserveRes1,
            );
            assert.equal(preserveRes1.statusCode, 200);
            assert.equal(preserveRes1.body.idempotent, false);
            assert.equal(conflictState.payment.reconciliationAudit.length, 2);

            const preserveRes2 = makeRes();
            await reconcileAdminTestPayment(
              {
                params: { reference: conflictState.payment.reference },
                user: adminUser,
                body: {
                  action: "preserve_unresolved",
                  reason: "Manual refund queued outside app",
                },
              },
              preserveRes2,
            );
            assert.equal(preserveRes2.statusCode, 200);
            assert.equal(preserveRes2.body.idempotent, true);
            assert.equal(conflictState.payment.reconciliationAudit.length, 2);
          },
        );

        // Case C: Availability block, inactive vehicle, and cancelled booking all block confirmation
        for (const [label, stateMutator, conflicts] of [
          ["availability_block", () => {}, { conflictingBlock: true }],
          [
            "vehicle_unavailable",
            (s) => {
              s.vehicle.operationalStatus = "maintenance";
            },
            {},
          ],
          [
            "booking_cancelled",
            (s) => {
              s.booking.status = "cancelled";
            },
            {},
          ],
        ]) {
          const s = makeReconciliationFixtures({ adminId: adminUser._id });
          stateMutator(s);
          await withStubs(buildReconciliationStubs(s, conflicts), async () => {
            const result = await reconcilePaymentAsAdmin({
              reference: s.payment.reference,
              adminId: adminUser._id,
              action: "confirm_reservation",
              reason: `Check ${label}`,
              verifyTransaction: async () => ({
                reference: s.payment.reference,
                status: "success",
                amountKobo: s.payment.amountKobo,
                currency: "NGN",
                environment: "test",
                paidAt: s.now.toISOString(),
                providerTransactionId: "554433",
              }),
            });
            assert.equal(result.conflictBlockedConfirmation, true, label);
            assert.equal(result.bookingConfirmed, false, label);
            assert.equal(s.payment.settlementStatus, "reconciliation_required", label);
          });
        }
      } finally {
        global.fetch = origFetch;
      }
    },
  );
});

test("Task 1: Reconciling an unsettled initialized payment when Paystack says abandoned settles and records verify_status audit", async () => {
  await withEnv(
    {
      NODE_ENV: "test",
      ENABLE_VERIFICATION_SANDBOX_DEMO: "true",
      PAYSTACK_SECRET_KEY: "sk_test_reconcile_abandoned",
    },
    async () => {
      const state = makeReconciliationFixtures({
        booking: {
          reconciliationStatus: "none",
          reconciliationReason: "",
          reconciliationPaymentReference: null,
          reconciliationRecordedAt: null,
        },
        lock: {
          status: "active",
          expiresAt: new Date(Date.now() + 10 * 60_000),
          releasedAt: null,
        },
        payment: {
          status: "initialized",
          settlementStatus: "unsettled",
          reconciliationStatus: "none",
          reconciliationReason: "",
          reconciliationRecordedAt: null,
        },
      });

      await withStubs(buildReconciliationStubs(state), async () => {
        const result = await reconcilePaymentAsAdmin({
          reference: state.payment.reference,
          adminId: state.adminId,
          action: "confirm_reservation",
          reason: "Check abandoned attempt",
          verifyTransaction: async () => ({
            reference: state.payment.reference,
            status: "abandoned",
            amountKobo: state.payment.amountKobo,
            currency: "NGN",
            environment: "test",
            paidAt: null,
            providerTransactionId: "998800",
          }),
        });

        assert.equal(result.outcome, "abandoned");
        assert.equal(result.lockReleased, true);
        assert.equal(result.conflictBlockedConfirmation, false);
        assert.equal(state.payment.status, "abandoned");
        assert.equal(state.lock.status, "released");
        assert.equal(state.payment.reconciliationAudit.length, 1);
        assert.equal(state.payment.reconciliationAudit[0].action, "verify_status");
      });
    },
  );
});

// =====================================================================
// TASK 2: BOOKING OPERATIONAL LIFECYCLE
// =====================================================================

test("Task 2: Admin operational transitions (confirmed -> in_progress -> completed) enforce guards, idempotency, and release availability on completion", async () => {
  const adminRoutePaths = adminBookingRoutes.stack
    .filter((layer) => layer.route)
    .map((layer) => ({
      path: layer.route.path,
      methods: Object.keys(layer.route.methods),
    }));

  assert.ok(
    adminRoutePaths.some((r) => r.path === "/:id/start" && r.methods.includes("patch")),
  );
  assert.ok(
    adminRoutePaths.some((r) => r.path === "/:id/complete" && r.methods.includes("patch")),
  );

  const adminUser = { _id: oid(), role: "admin" };
  const customerId = oid();
  const vehicleId = oid();
  const now = new Date();
  const pickupAt = new Date(now.getTime() + 24 * 60 * 60 * 1000);
  const returnAt = new Date(now.getTime() + 72 * 60 * 60 * 1000);

  // Invalid ID -> 400
  const invalidRes = makeRes();
  await startBooking({ params: { id: "bad-id" }, user: adminUser }, invalidRes);
  assert.equal(invalidRes.statusCode, 400);

  // Missing booking -> 404
  await withStubs([[Booking, "findById", () => makeQuery(null)]], async () => {
    const missingRes = makeRes();
    await startBooking({ params: { id: String(oid()) }, user: adminUser }, missingRes);
    assert.equal(missingRes.statusCode, 404);
  });

  // Admin cannot transition their own booking -> 403
  await withStubs(
    [
      [
        Booking,
        "findById",
        () =>
          makeQuery({
            _id: oid(),
            customer: adminUser._id,
            status: "confirmed",
            paymentStatus: "paid",
          }),
      ],
    ],
    async () => {
      const selfRes = makeRes();
      await startBooking({ params: { id: String(oid()) }, user: adminUser }, selfRes);
      assert.equal(selfRes.statusCode, 403);
    },
  );

  // Disallowed statuses & unpaid/refunded bookings -> 409
  for (const badDoc of [
    { status: "requested", paymentStatus: "unpaid" },
    { status: "awaiting_payment", paymentStatus: "unpaid" },
    { status: "cancelled", paymentStatus: "unpaid" },
    { status: "rejected", paymentStatus: "unpaid" },
    { status: "confirmed", paymentStatus: "unpaid" },
    { status: "confirmed", paymentStatus: "refunded" },
  ]) {
    await withStubs(
      [
        [
          Booking,
          "findById",
          () => makeQuery({ _id: oid(), customer: customerId, ...badDoc }),
        ],
        [Payment, "exists", async () => null],
      ],
      async () => {
        const res = makeRes();
        await startBooking({ params: { id: String(oid()) }, user: adminUser }, res);
        assert.equal(res.statusCode, 409);
      },
    );
  }

  // Refunded payment record on confirmed booking -> 409
  await withStubs(
    [
      [
        Booking,
        "findById",
        () =>
          makeQuery({
            _id: oid(),
            customer: customerId,
            status: "confirmed",
            paymentStatus: "paid",
          }),
      ],
      [Payment, "exists", async () => ({ _id: oid() })],
    ],
    async () => {
      const refundedRes = makeRes();
      await startBooking({ params: { id: String(oid()) }, user: adminUser }, refundedRes);
      assert.equal(refundedRes.statusCode, 409);
    },
  );

  // Full confirmed -> in_progress -> completed transition flow + idempotency + cancellation guard + availability release
  const bookingDoc = {
    _id: oid(),
    customer: customerId,
    vehicle: vehicleId,
    rentalPeriod: { pickupAt, returnAt },
    status: "confirmed",
    paymentStatus: "paid",
    startedAt: null,
    startedBy: null,
    completedAt: null,
    completedBy: null,
  };

  await withStubs(
    [
      [mongoose, "startSession", async () => fakeMongoSession()],
      [Booking, "findById", () => makeQuery({ ...bookingDoc })],
      [Booking, "findOne", () => makeQuery({ ...bookingDoc })],
      [Payment, "exists", () => makeQuery(null)],
      [
        Booking,
        "findOneAndUpdate",
        (_filter, update) => {
          if (update.$set) {
            Object.assign(bookingDoc, update.$set);
          }
          return makeQuery({ ...bookingDoc });
        },
      ],
      [
        Vehicle,
        "findById",
        () =>
          makeQuery({
            _id: vehicleId,
            isActive: true,
            operationalStatus: "available",
          }),
      ],
      [
        Booking,
        "exists",
        (filter) => {
          const allowed = filter.status?.$in ?? [];
          const matches = allowed.includes(bookingDoc.status);
          return makeQuery(matches ? { _id: bookingDoc._id } : null);
        },
      ],
      [AvailabilityBlock, "exists", () => makeQuery(null)],
      [CheckoutLock, "exists", () => makeQuery(null)],
      [CheckoutLock, "find", () => makeQuery([])],
    ],
    async () => {
      // Cannot skip confirmed -> completed
      const skipRes = makeRes();
      await completeBooking({ params: { id: String(bookingDoc._id) }, user: adminUser }, skipRes);
      assert.equal(skipRes.statusCode, 409);

      // Start: confirmed -> in_progress
      const startRes = makeRes();
      await startBooking({ params: { id: String(bookingDoc._id) }, user: adminUser }, startRes);
      assert.equal(startRes.statusCode, 200);
      assert.equal(startRes.body.idempotent, false);
      assert.equal(bookingDoc.status, "in_progress");
      assert.ok(bookingDoc.startedAt instanceof Date);
      assert.equal(String(bookingDoc.startedBy), String(adminUser._id));

      // Repeat start is idempotent
      const firstStartedAt = bookingDoc.startedAt;
      const startRepeatRes = makeRes();
      await startBooking({ params: { id: String(bookingDoc._id) }, user: adminUser }, startRepeatRes);
      assert.equal(startRepeatRes.statusCode, 200);
      assert.equal(startRepeatRes.body.idempotent, true);
      assert.equal(bookingDoc.startedAt, firstStartedAt);

      // in_progress blocks overlapping availability and cannot be cancelled
      const activeAvailability = await checkVehicleAvailability({
        vehicleId: String(vehicleId),
        pickupAt,
        returnAt,
      });
      assert.equal(activeAvailability.available, false);

      const cancelDuringProgressRes = makeRes();
      await cancelMyBooking(
        { params: { id: String(bookingDoc._id) }, user: { _id: customerId }, body: {} },
        cancelDuringProgressRes,
      );
      assert.equal(cancelDuringProgressRes.statusCode, 409);

      // Complete: in_progress -> completed
      const completeRes = makeRes();
      await completeBooking({ params: { id: String(bookingDoc._id) }, user: adminUser }, completeRes);
      assert.equal(completeRes.statusCode, 200);
      assert.equal(completeRes.body.idempotent, false);
      assert.equal(bookingDoc.status, "completed");
      assert.ok(bookingDoc.completedAt instanceof Date);
      assert.equal(String(bookingDoc.completedBy), String(adminUser._id));

      // Repeat complete is idempotent
      const completeRepeatRes = makeRes();
      await completeBooking(
        { params: { id: String(bookingDoc._id) }, user: adminUser },
        completeRepeatRes,
      );
      assert.equal(completeRepeatRes.statusCode, 200);
      assert.equal(completeRepeatRes.body.idempotent, true);

      // Cannot regress completed -> in_progress
      const regressRes = makeRes();
      await startBooking({ params: { id: String(bookingDoc._id) }, user: adminUser }, regressRes);
      assert.equal(regressRes.statusCode, 409);

      // Cannot cancel completed booking as admin
      const adminCancelCompleted = makeRes();
      await cancelAdminBooking(
        {
          params: { id: String(bookingDoc._id) },
          user: adminUser,
          body: { reason: "Late change" },
        },
        adminCancelCompleted,
      );
      assert.equal(adminCancelCompleted.statusCode, 409);

      // Completed booking releases vehicle availability
      const afterCompleteAvailability = await checkVehicleAvailability({
        vehicleId: String(vehicleId),
        pickupAt,
        returnAt,
      });
      assert.equal(afterCompleteAvailability.available, true);
    },
  );
});

// =====================================================================
// TASK 3: PAYSTACK TEST CALLBACK CONFIGURATION & ALLOWLIST
// =====================================================================

test("Task 3: Paystack callback URL and allowlist support local + HTTPS staging URLs and reject arbitrary or invalid entries", async () => {
  // Default local callback allowed
  assert.equal(
    resolvePaystackTestCallbackUrl({
      callbackUrl: "http://localhost:5173/payments/test/result",
      allowlistRaw: "",
      nodeEnv: "development",
    }),
    "http://localhost:5173/payments/test/result",
  );

  // Explicit HTTPS staging URL allowed when listed
  assert.equal(
    resolvePaystackTestCallbackUrl({
      callbackUrl: "https://staging.scouchmotors.example/payments/test/result",
      allowlistRaw:
        "https://staging.scouchmotors.example/payments/test/result,http://127.0.0.1:5173/payments/test/result",
      nodeEnv: "staging",
    }),
    "https://staging.scouchmotors.example/payments/test/result",
  );

  // Rejects unlisted callback URL
  assert.throws(() =>
    resolvePaystackTestCallbackUrl({
      callbackUrl: "https://untrusted.example.com/callback",
      allowlistRaw: "https://staging.scouchmotors.example/payments/test/result",
      nodeEnv: "staging",
    }),
  );

  // Rejects non-local http:// URL
  assert.throws(() =>
    buildPaystackTestCallbackAllowlist("http://staging.scouchmotors.example/callback"),
  );

  // Rejects URL with credentials or hash fragment
  assert.throws(() =>
    buildPaystackTestCallbackAllowlist("https://user:pass@staging.scouchmotors.example/cb"),
  );
  assert.throws(() =>
    buildPaystackTestCallbackAllowlist("https://staging.scouchmotors.example/cb#frag"),
  );

  // Rejects production usage
  assert.throws(() =>
    resolvePaystackTestCallbackUrl({
      callbackUrl: "https://staging.scouchmotors.example/payments/test/result",
      allowlistRaw: "https://staging.scouchmotors.example/payments/test/result",
      nodeEnv: "production",
    }),
  );

  // validatePaystackTestCallbackConfig succeeds when test callback env is absent outside active demo mode
  await withEnv(
    {
      NODE_ENV: "test",
      ENABLE_VERIFICATION_SANDBOX_DEMO: "false",
      PAYSTACK_SECRET_KEY: "",
      PAYSTACK_TEST_CALLBACK_URL: "",
      PAYSTACK_TEST_CALLBACK_ALLOWLIST: "",
    },
    async () => {
      assert.equal(validatePaystackTestCallbackConfig(), null);
    },
  );

  // initializeTestPayment rejects unlisted callback URL cleanly (503) before reserving Payment
  await withEnv(
    {
      NODE_ENV: "staging",
      ENABLE_VERIFICATION_SANDBOX_DEMO: "true",
      PAYSTACK_SECRET_KEY: "sk_test_callback_guard",
      PAYSTACK_TEST_CALLBACK_URL: "https://evil.example/cb",
      PAYSTACK_TEST_CALLBACK_ALLOWLIST:
        "https://staging.scouchmotors.example/payments/test/result",
    },
    async () => {
      const state = makeReconciliationFixtures({
        booking: { status: "awaiting_payment", paymentStatus: "unpaid" },
        lock: {
          status: "active",
          expiresAt: new Date(Date.now() + 10 * 60_000),
          releasedAt: null,
        },
      });
      const user = {
        _id: state.customerId,
        email: "customer@example.com",
        isActive: true,
        accountStatus: "active",
        identityRevision: 0,
        accountLifecycleRevision: 0,
      };
      const cycleId = oid();
      let paymentCreated = false;

      await withStubs(
        [
          [Booking, "findOne", () => makeQuery(state.booking)],
          [CheckoutLock, "findOne", () => makeQuery(state.lock)],
          [
            BusinessSettings,
            "findOne",
            () => makeQuery({ verificationPolicy: { identityVerificationRequired: true } }),
          ],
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
          [
            Payment,
            "create",
            async () => {
              paymentCreated = true;
              return [];
            },
          ],
        ],
        async () => {
          const res = makeRes();
          await initializeTestPayment(
            { params: { bookingId: String(state.booking._id) }, user, body: {} },
            res,
          );
          assert.equal(res.statusCode, 503);
          assert.equal(paymentCreated, false);
        },
      );
    },
  );
});

// =====================================================================
// TASK 4: PAYMENT INITIALIZATION RACE SAFEGUARDS
// =====================================================================

test("Task 4: initializeTestPayment blocks concurrent cancellation or lock release inside transaction without calling Paystack or creating Payment, and safely reuses open attempts", async () => {
  await withEnv(
    {
      NODE_ENV: "test",
      ENABLE_VERIFICATION_SANDBOX_DEMO: "true",
      PAYSTACK_SECRET_KEY: "sk_test_init_race_guard",
      PAYSTACK_TEST_CALLBACK_URL: "http://localhost:5173/payments/test/result",
    },
    async () => {
      const state = makeReconciliationFixtures({
        booking: {
          status: "awaiting_payment",
          paymentStatus: "unpaid",
          holdExpiresAt: new Date(Date.now() + 10 * 60_000),
        },
        lock: {
          status: "active",
          expiresAt: new Date(Date.now() + 10 * 60_000),
          releasedAt: null,
        },
      });
      const user = {
        _id: state.customerId,
        email: "customer@example.com",
        isActive: true,
        accountStatus: "active",
        identityRevision: 0,
        accountLifecycleRevision: 0,
      };
      const cycleId = oid();

      const sharedStubs = [
        [mongoose, "startSession", async () => fakeMongoSession()],
        [Payment, "init", async () => {}],
        [Payment, "exists", () => makeQuery(null)],
        [
          BusinessSettings,
          "findOne",
          () => makeQuery({ verificationPolicy: { identityVerificationRequired: true } }),
        ],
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

      let paystackCalls = 0;
      let createdPayments = 0;
      const origFetch = global.fetch;
      global.fetch = async () => {
        paystackCalls += 1;
        return { ok: true, async json() { return { status: true, data: {} }; } };
      };

      try {
        // Case A: Booking was cancelled before reservation transaction sees it -> 409, zero Paystack/Payment creation
        await withStubs(
          [
            ...sharedStubs,
            [
              Booking,
              "findOne",
              (() => {
                let n = 0;
                return () => {
                  n += 1;
                  return makeQuery(
                    n === 1
                      ? state.booking
                      : { ...state.booking, status: "cancelled" },
                  );
                };
              })(),
            ],
            [CheckoutLock, "findOne", () => makeQuery(state.lock)],
            [Payment, "findOne", () => makeQuery(null)],
            [
              Payment,
              "create",
              async () => {
                createdPayments += 1;
                return [];
              },
            ],
          ],
          async () => {
            const res = makeRes();
            await initializeTestPayment(
              { params: { bookingId: String(state.booking._id) }, user, body: {} },
              res,
            );
            assert.equal(res.statusCode, 409);
            assert.equal(createdPayments, 0);
            assert.equal(paystackCalls, 0);
          },
        );

        // Case B: Lock released concurrently during Booking/CheckoutLock claim -> 409, zero Paystack/Payment creation
        await withStubs(
          [
            ...sharedStubs,
            [Booking, "findOne", () => makeQuery(state.booking)],
            [
              Booking,
              "findOneAndUpdate",
              () => makeQuery({ ...state.booking, paymentStatus: "pending" }),
            ],
            [CheckoutLock, "findOne", () => makeQuery(state.lock)],
            [CheckoutLock, "findOneAndUpdate", () => makeQuery(null)],
            [Payment, "findOne", () => makeQuery(null)],
            [
              Payment,
              "create",
              async () => {
                createdPayments += 1;
                return [];
              },
            ],
          ],
          async () => {
            const res = makeRes();
            await initializeTestPayment(
              { params: { bookingId: String(state.booking._id) }, user, body: {} },
              res,
            );
            assert.equal(res.statusCode, 409);
            assert.equal(createdPayments, 0);
            assert.equal(paystackCalls, 0);
          },
        );

        // Case C: Pending booking with matching initialized payment reuses cleanly (200, reused: true)
        const pendingBooking = { ...state.booking, paymentStatus: "pending" };
        await withStubs(
          [
            ...sharedStubs,
            [Booking, "findOne", () => makeQuery(pendingBooking)],
            [CheckoutLock, "findOne", () => makeQuery(state.lock)],
            [
              Payment,
              "findOne",
              () =>
                makeQuery({
                  ...state.payment,
                  status: "initialized",
                  settlementStatus: "unsettled",
                  authorizationUrl: "https://checkout.paystack.com/reuse-me",
                }),
            ],
          ],
          async () => {
            const res = makeRes();
            await initializeTestPayment(
              { params: { bookingId: String(state.booking._id) }, user, body: {} },
              res,
            );
            assert.equal(res.statusCode, 200);
            assert.equal(res.body.reused, true);
            assert.equal(res.body.payment.reference, state.payment.reference);
            assert.equal(paystackCalls, 0);
          },
        );
      } finally {
        global.fetch = origFetch;
      }
    },
  );
});

// =====================================================================
// TASK 5 & TASK 6: DIAGNOSTIC ROUTE REMOVAL & ATLAS TEST DB NAME LIMIT
// =====================================================================

test("Task 5: Temporary GET /api/auth/admin-check route is removed while standard auth routes remain", async () => {
  const registeredPaths = authRoutes.stack
    .filter((layer) => layer.route)
    .map((layer) => ({
      path: layer.route.path,
      methods: Object.keys(layer.route.methods),
    }));

  assert.equal(
    registeredPaths.some((r) => r.path.includes("admin-check")),
    false,
  );
  assert.ok(registeredPaths.some((r) => r.path === "/register" && r.methods.includes("post")));
  assert.ok(registeredPaths.some((r) => r.path === "/login" && r.methods.includes("post")));
  assert.ok(registeredPaths.some((r) => r.path === "/me" && r.methods.includes("get")));

  // Dispatching GET /admin-check through authRoutes passes through unmatched
  await new Promise((resolve, reject) => {
    const req = {
      method: "GET",
      url: "/admin-check",
      originalUrl: "/api/auth/admin-check",
      headers: {},
    };
    const res = makeRes();
    let responded = false;
    res.json = () => {
      responded = true;
      return res;
    };
    authRoutes(req, res, (err) => {
      try {
        assert.equal(err, undefined);
        assert.equal(responded, false);
        resolve();
      } catch (assertionError) {
        reject(assertionError);
      }
    });
  });
});

test("Task 6: Verification state service test uses a database name within MongoDB Atlas 38-byte limit and requires test isolation", async () => {
  const filePath = path.resolve(
    "src/modules/verification/tests/testVerificationStateService.js",
  );
  const source = await fs.readFile(filePath, "utf8");

  const match = source.match(/const TEST_DATABASE = `([^`]+)`;/);
  assert.ok(match, "TEST_DATABASE template should be declared");

  const sampleName = match[1].replace(/\$\{[^}]+\}/, "0123456789abcdef");
  assert.ok(
    Buffer.byteLength(sampleName, "utf8") <= 38,
    `Generated DB name (${sampleName}) exceeds 38 bytes`,
  );
  assert.match(source, /process\.env\.NODE_ENV !== "test"/);
  assert.match(source, /!process\.env\.MONGO_TEST_URI/);
});
