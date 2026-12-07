import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";

import Booking from "../models/Booking.js";
import Vehicle from "../models/Vehicle.js";
import User from "../models/User.js";
import Payment from "../models/Payment.js";
import CheckoutLock from "../models/CheckoutLock.js";
import AvailabilityBlock from "../models/AvailabilityBlock.js";
import BusinessSettings from "../models/BusinessSettings.js";
import VerificationSession from "../modules/verification/models/VerificationSession.js";
import VerificationCycle from "../modules/verification/models/VerificationCycle.js";

import {
  resolveCheckoutLockMinutes,
  acquireCheckoutLock,
  releaseCheckoutLock,
  CheckoutLockError,
} from "../services/checkoutLockService.js";
import {
  lockBookingCheckout,
  releaseBookingCheckout,
  cancelMyBooking,
} from "../controllers/bookingController.js";
import { cancelAdminBooking } from "../controllers/adminBookingController.js";
import { initializeTestPayment } from "../controllers/paymentController.js";
import {
  deactivateVehicle,
  updateVehicleStatus,
} from "../controllers/vehicleController.js";
import { authorize } from "../middleware/authorize.js";
import { SANDBOX_DEMO_CONSENT_VERSION } from "../modules/verification/services/sandboxEligibilityService.js";

const DAY = 24 * 60 * 60 * 1000;
const oid = () => new mongoose.Types.ObjectId();

function makeQuery(value) {
  const q = {
    select() { return q; },
    sort() { return q; },
    populate() { return q; },
    session() { return q; },
    lean() { return Promise.resolve(value); },
    then(resolve, reject) { return Promise.resolve(value).then(resolve, reject); },
  };
  return q;
}

function makeRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(data) { this.body = data; return this; },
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

function withStubs(stubs, fn) {
  const backups = stubs.map(([obj, key]) => [obj, key, obj[key]]);
  for (const [obj, key, impl] of stubs) {
    obj[key] = impl;
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const [obj, key, orig] of backups) {
        obj[key] = orig;
      }
    });
}

function makeBookingDoc(overrides = {}) {
  const pickupAt = new Date(Date.now() + 7 * DAY);
  const returnAt = new Date(pickupAt.getTime() + 2 * DAY);
  return {
    _id: oid(),
    customer: oid(),
    vehicle: oid(),
    rentalPeriod: { pickupAt, returnAt },
    pickupLocation: { type: "office", address: "" },
    returnLocation: { type: "office", address: "" },
    pricing: {
      currency: "NGN",
      rentalDays: 2,
      ratePlan: "daily",
      ratesSnapshot: { daily: 50000, weekly: 300000, monthly: 1000000 },
      rentalAmount: 100000,
      pickupFee: 0,
      returnFee: 0,
      totalAmount: 100000,
    },
    status: "provisionally_approved",
    verificationStatus: "not_submitted",
    paymentStatus: "unpaid",
    holdExpiresAt: null,
    cancelledAt: null,
    cancelledBy: null,
    cancellationReason: "",
    ...overrides,
  };
}

function makeSandboxStubs(user, { matched = true, verificationRequired = true } = {}) {
  const cycleId = oid();
  return [
    [
      BusinessSettings,
      "findOne",
      () => makeQuery({ verificationPolicy: { identityVerificationRequired: verificationRequired } }),
    ],
    [
      VerificationSession,
      "findOne",
      () =>
        makeQuery(
          matched
            ? {
                _id: oid(),
                user: user._id,
                cycle: cycleId,
                status: "sandbox_matched",
                method: "nin",
                provider: "ninja",
                consentVersion: SANDBOX_DEMO_CONSENT_VERSION,
                consentedAt: new Date(Date.now() - 5000),
                consentWithdrawnAt: null,
                identityRevisionAtStart: user.identityRevision ?? 0,
                accountLifecycleRevisionAtStart: user.accountLifecycleRevision ?? 0,
              }
            : null,
        ),
    ],
    [
      VerificationCycle,
      "findOne",
      () =>
        makeQuery(
          matched
            ? {
                _id: cycleId,
                user: user._id,
                status: "active",
                identityRevisionAtStart: user.identityRevision ?? 0,
                accountLifecycleRevisionAtStart: user.accountLifecycleRevision ?? 0,
              }
            : null,
        ),
    ],
  ];
}

// ========================================
// SCHEMA & CONFIG VALIDATION
// ========================================

test("Booking schema supports sandbox_matched, not_required, approved, and cancellation audit fields", async () => {
  for (const status of ["not_submitted", "pending", "sandbox_matched", "not_required", "approved", "rejected"]) {
    const doc = new Booking(
      makeBookingDoc({
        verificationStatus: status,
        cancelledAt: new Date(),
        cancelledBy: oid(),
        cancellationReason: "Customer changed plans",
      }),
    );
    await doc.validate();
  }

  const badStatus = new Booking(makeBookingDoc({ verificationStatus: "fake_verified" }));
  await assert.rejects(() => badStatus.validate(), /ValidationError/);

  const longReason = new Booking(makeBookingDoc({ cancellationReason: "x".repeat(501) }));
  await assert.rejects(() => longReason.validate(), /ValidationError/);
});

test("resolveCheckoutLockMinutes defaults to 15 and validates integer range 1-60", () => {
  assert.equal(resolveCheckoutLockMinutes(undefined), 15);
  assert.equal(resolveCheckoutLockMinutes(""), 15);
  assert.equal(resolveCheckoutLockMinutes("1"), 1);
  assert.equal(resolveCheckoutLockMinutes("60"), 60);
  assert.equal(resolveCheckoutLockMinutes(" 10 "), 10);

  for (const bad of ["0", "61", "-5", "1.5", "abc", "15m"]) {
    assert.throws(() => resolveCheckoutLockMinutes(bad));
  }
});

// ========================================
// CHECKOUT LOCK SERVICE & REUSE & GUARDS
// ========================================

test("acquireCheckoutLock transitions provisionally_approved -> awaiting_payment with sandbox_matched and caches CheckoutLock.init()", async () => {
  const prevEnv = process.env.NODE_ENV;
  const prevDemo = process.env.ENABLE_VERIFICATION_SANDBOX_DEMO;
  const prevMinutes = process.env.CHECKOUT_LOCK_MINUTES;

  const user = { _id: oid(), isActive: true, accountStatus: "active", identityRevision: 0, accountLifecycleRevision: 0 };
  const booking = makeBookingDoc({ customer: user._id, status: "provisionally_approved" });
  let initCalls = 0;
  let revisionIncrements = 0;
  let storedLock = null;
  let bookingUpdateSet = null;

  process.env.NODE_ENV = "test";
  process.env.ENABLE_VERIFICATION_SANDBOX_DEMO = "true";
  process.env.CHECKOUT_LOCK_MINUTES = "20";

  try {
    await withStubs(
      [
        [CheckoutLock, "init", async () => { initCalls += 1; }],
        [mongoose, "startSession", async () => fakeMongoSession()],
        [Booking, "findById", () => makeQuery(booking)],
        [User, "findById", () => makeQuery(user)],
        [Payment, "exists", () => makeQuery(null)],
        [CheckoutLock, "findOne", () => makeQuery(storedLock)],
        [
          Vehicle,
          "findOneAndUpdate",
          (_filter, update) => {
            if (update?.$inc?.availabilityRevision === 1) revisionIncrements += 1;
            return makeQuery({ _id: booking.vehicle });
          },
        ],
        [Vehicle, "exists", () => makeQuery({ _id: booking.vehicle })],
        [Booking, "exists", () => makeQuery(null)],
        [AvailabilityBlock, "exists", () => makeQuery(null)],
        [CheckoutLock, "exists", () => makeQuery(null)],
        [CheckoutLock, "find", () => makeQuery([])],
        [
          CheckoutLock,
          "create",
          async ([doc]) => {
            storedLock = { _id: oid(), ...doc };
            return [storedLock];
          },
        ],
        [
          Booking,
          "findOneAndUpdate",
          (_filter, update) => {
            bookingUpdateSet = update.$set;
            Object.assign(booking, update.$set);
            return makeQuery({ ...booking });
          },
        ],
        ...makeSandboxStubs(user, { matched: true }),
      ],
      async () => {
        // Fresh lock after admin approval + sandbox match
        const first = await acquireCheckoutLock({
          bookingId: String(booking._id),
          customerId: String(user._id),
        });

        assert.equal(first.reused, false);
        assert.equal(first.booking.status, "awaiting_payment");
        assert.equal(first.booking.verificationStatus, "sandbox_matched");
        assert.ok(first.booking.holdExpiresAt instanceof Date);
        assert.equal(bookingUpdateSet.status, "awaiting_payment");
        assert.equal(revisionIncrements, 1);

        // Lock reuse MUST be idempotent and MUST NOT increment availabilityRevision
        const second = await acquireCheckoutLock({
          bookingId: String(booking._id),
          customerId: String(user._id),
        });

        assert.equal(second.reused, true);
        assert.equal(second.lockToken, first.lockToken);
        assert.equal(revisionIncrements, 1);

        // init() was cached and never rebuilt on second call (may be 0 or 1 depending on test order)
        assert.ok(initCalls <= 1);
      },
    );
  } finally {
    process.env.NODE_ENV = prevEnv;
    process.env.ENABLE_VERIFICATION_SANDBOX_DEMO = prevDemo;
    if (prevMinutes === undefined) delete process.env.CHECKOUT_LOCK_MINUTES;
    else process.env.CHECKOUT_LOCK_MINUTES = prevMinutes;
  }
});

test("acquireCheckoutLock rejects unapproved booking (even if sandbox verified before approval), supports verification-not-required policy, rejects converted lock, unresolved payment, overlapping lock/block, and wrong customer", async () => {
  const prevEnv = process.env.NODE_ENV;
  const prevDemo = process.env.ENABLE_VERIFICATION_SANDBOX_DEMO;
  process.env.NODE_ENV = "test";
  process.env.ENABLE_VERIFICATION_SANDBOX_DEMO = "true";

  const user = { _id: oid(), isActive: true, accountStatus: "active", identityRevision: 0, accountLifecycleRevision: 0 };
  const otherCustomerId = oid();

  try {
    // 1. Sandbox verified BEFORE admin approval: blocked while "requested"
    const requestedBooking = makeBookingDoc({ customer: user._id, status: "requested" });
    await withStubs(
      [
        [CheckoutLock, "init", async () => {}],
        [mongoose, "startSession", async () => fakeMongoSession()],
        [Booking, "findById", () => makeQuery(requestedBooking)],
        ...makeSandboxStubs(user, { matched: true }),
      ],
      async () => {
        await assert.rejects(
          () => acquireCheckoutLock({ bookingId: String(requestedBooking._id), customerId: String(user._id) }),
          (e) => e instanceof CheckoutLockError && e.statusCode === 409,
        );
        // Wrong customer gets 404
        await assert.rejects(
          () => acquireCheckoutLock({ bookingId: String(requestedBooking._id), customerId: String(otherCustomerId) }),
          (e) => e instanceof CheckoutLockError && e.statusCode === 404,
        );
      },
    );

    // 2. Converted lock rejected
    const approvedBooking = makeBookingDoc({ customer: user._id, status: "awaiting_payment" });
    await withStubs(
      [
        [CheckoutLock, "init", async () => {}],
        [mongoose, "startSession", async () => fakeMongoSession()],
        [Booking, "findById", () => makeQuery(approvedBooking)],
        [User, "findById", () => makeQuery(user)],
        [Payment, "exists", () => makeQuery(null)],
        [CheckoutLock, "findOne", () => makeQuery({ _id: oid(), status: "converted", expiresAt: new Date(Date.now() + 60000) })],
        ...makeSandboxStubs(user, { matched: true }),
      ],
      async () => {
        await assert.rejects(
          () => acquireCheckoutLock({ bookingId: String(approvedBooking._id), customerId: String(user._id) }),
          (e) => e instanceof CheckoutLockError && e.statusCode === 409 && /converted/i.test(e.message),
        );
      },
    );

    // 3. Fresh lock blocked when unresolved payment exists (expired prior lock)
    await withStubs(
      [
        [CheckoutLock, "init", async () => {}],
        [mongoose, "startSession", async () => fakeMongoSession()],
        [Booking, "findById", () => makeQuery(approvedBooking)],
        [User, "findById", () => makeQuery(user)],
        [
          Payment,
          "exists",
          (filter) => makeQuery(filter.status === "success" ? null : { _id: oid() }),
        ],
        [CheckoutLock, "findOne", () => makeQuery({ _id: oid(), status: "active", expiresAt: new Date(Date.now() - 1000) })],
        ...makeSandboxStubs(user, { matched: true }),
      ],
      async () => {
        await assert.rejects(
          () => acquireCheckoutLock({ bookingId: String(approvedBooking._id), customerId: String(user._id) }),
          (e) => e instanceof CheckoutLockError && e.statusCode === 409 && /unresolved/i.test(e.message),
        );
      },
    );

    // 4. Competing overlapping CheckoutLock & AvailabilityBlock rejected with 409
    for (const conflictType of ["lock", "block"]) {
      await withStubs(
        [
          [CheckoutLock, "init", async () => {}],
          [mongoose, "startSession", async () => fakeMongoSession()],
          [Booking, "findById", () => makeQuery(approvedBooking)],
          [User, "findById", () => makeQuery(user)],
          [Payment, "exists", () => makeQuery(null)],
          [CheckoutLock, "findOne", () => makeQuery(null)],
          [Vehicle, "findOneAndUpdate", () => makeQuery({ _id: approvedBooking.vehicle })],
          [Booking, "exists", () => makeQuery(null)],
          [AvailabilityBlock, "exists", () => makeQuery(conflictType === "block" ? { _id: oid() } : null)],
          [CheckoutLock, "exists", () => makeQuery(conflictType === "lock" ? { _id: oid() } : null)],
          [CheckoutLock, "find", () => makeQuery([])],
          ...makeSandboxStubs(user, { matched: true }),
        ],
        async () => {
          await assert.rejects(
            () => acquireCheckoutLock({ bookingId: String(approvedBooking._id), customerId: String(user._id) }),
            (e) => e instanceof CheckoutLockError && e.statusCode === 409,
          );
        },
      );
    }

    // 5. identityVerificationRequired: false writes explicit "not_required"
    const noVerifyBooking = makeBookingDoc({ customer: user._id, status: "provisionally_approved" });
    await withStubs(
      [
        [CheckoutLock, "init", async () => {}],
        [mongoose, "startSession", async () => fakeMongoSession()],
        [Booking, "findById", () => makeQuery(noVerifyBooking)],
        [User, "findById", () => makeQuery(user)],
        [Payment, "exists", () => makeQuery(null)],
        [CheckoutLock, "findOne", () => makeQuery(null)],
        [Vehicle, "findOneAndUpdate", () => makeQuery({ _id: noVerifyBooking.vehicle })],
        [Booking, "exists", () => makeQuery(null)],
        [AvailabilityBlock, "exists", () => makeQuery(null)],
        [CheckoutLock, "exists", () => makeQuery(null)],
        [CheckoutLock, "find", () => makeQuery([])],
        [CheckoutLock, "create", async ([doc]) => [{ _id: oid(), ...doc }]],
        [
          Booking,
          "findOneAndUpdate",
          (_f, u) => makeQuery({ ...noVerifyBooking, ...u.$set }),
        ],
        ...makeSandboxStubs(user, { matched: false, verificationRequired: false }),
      ],
      async () => {
        const res = await acquireCheckoutLock({
          bookingId: String(noVerifyBooking._id),
          customerId: String(user._id),
        });
        assert.equal(res.booking.verificationStatus, "not_required");
        assert.equal(res.booking.status, "awaiting_payment");
      },
    );

    // 6. Expired lock is overwritten with a fresh lockToken
    const expiredLockDoc = {
      _id: oid(),
      status: "active",
      lockToken: "old-token",
      expiresAt: new Date(Date.now() - 5000),
      async save() {},
    };
    const retryBooking = makeBookingDoc({ customer: user._id, status: "awaiting_payment" });
    await withStubs(
      [
        [CheckoutLock, "init", async () => {}],
        [mongoose, "startSession", async () => fakeMongoSession()],
        [Booking, "findById", () => makeQuery(retryBooking)],
        [User, "findById", () => makeQuery(user)],
        [Payment, "exists", () => makeQuery(null)],
        [CheckoutLock, "findOne", () => makeQuery(expiredLockDoc)],
        [Vehicle, "findOneAndUpdate", () => makeQuery({ _id: retryBooking.vehicle })],
        [Booking, "exists", () => makeQuery(null)],
        [AvailabilityBlock, "exists", () => makeQuery(null)],
        [CheckoutLock, "exists", () => makeQuery(null)],
        [CheckoutLock, "find", () => makeQuery([])],
        [Booking, "findOneAndUpdate", (_f, u) => makeQuery({ ...retryBooking, ...u.$set })],
        ...makeSandboxStubs(user, { matched: true }),
      ],
      async () => {
        const res = await acquireCheckoutLock({
          bookingId: String(retryBooking._id),
          customerId: String(user._id),
        });
        assert.equal(res.reused, false);
        assert.notEqual(res.lockToken, "old-token");
        assert.equal(expiredLockDoc.status, "active");
      },
    );
  } finally {
    process.env.NODE_ENV = prevEnv;
    process.env.ENABLE_VERIFICATION_SANDBOX_DEMO = prevDemo;
  }
});

test("acquireCheckoutLock lazily expires past-pickup unconfirmed bookings and clears holdExpiresAt", async () => {
  const user = { _id: oid(), isActive: true, accountStatus: "active" };
  const pastBooking = makeBookingDoc({
    customer: user._id,
    status: "awaiting_payment",
    holdExpiresAt: new Date(Date.now() + 60_000),
    rentalPeriod: {
      pickupAt: new Date(Date.now() - 60_000),
      returnAt: new Date(Date.now() + DAY),
    },
  });

  let bookingExpiredSet = null;
  let lockReleased = false;

  await withStubs(
    [
      [CheckoutLock, "init", async () => {}],
      [mongoose, "startSession", async () => fakeMongoSession()],
      [Booking, "findById", () => makeQuery(pastBooking)],
      [Payment, "exists", () => makeQuery(null)],
      [
        CheckoutLock,
        "findOneAndUpdate",
        () => {
          lockReleased = true;
          return makeQuery({ _id: oid(), status: "released" });
        },
      ],
      [
        Booking,
        "findOneAndUpdate",
        (_f, u) => {
          bookingExpiredSet = u.$set;
          return makeQuery({ ...pastBooking, ...u.$set });
        },
      ],
    ],
    async () => {
      const req = { params: { id: String(pastBooking._id) }, user };
      const res = makeRes();
      await lockBookingCheckout(req, res);

      assert.equal(res.statusCode, 409);
      assert.equal(lockReleased, true);
      assert.equal(bookingExpiredSet.status, "expired");
      assert.equal(bookingExpiredSet.holdExpiresAt, null);
      assert.equal(res.body.booking.status, "expired");
    },
  );
});

// ========================================
// LOCK RELEASE & CANCELLATION & AUTHZ
// ========================================

test("releaseBookingCheckout requires valid token, blocks during unresolved payment, and clears holdExpiresAt on success", async () => {
  const user = { _id: oid() };
  const bookingId = String(oid());

  // Missing token -> 400
  const badRes = makeRes();
  await releaseBookingCheckout({ params: { id: bookingId }, user, body: {} }, badRes);
  assert.equal(badRes.statusCode, 400);

  // Unresolved payment -> 409
  await withStubs(
    [
      [mongoose, "startSession", async () => fakeMongoSession()],
      [CheckoutLock, "findOne", () => makeQuery({ _id: oid(), lockToken: "tok-1", status: "active" })],
      [Payment, "exists", () => makeQuery({ _id: oid() })],
    ],
    async () => {
      const res = makeRes();
      await releaseBookingCheckout({ params: { id: bookingId }, user, body: { lockToken: "tok-1" } }, res);
      assert.equal(res.statusCode, 409);
    },
  );

  // Clean release -> 200 and clears holdExpiresAt
  let holdCleared = false;
  await withStubs(
    [
      [mongoose, "startSession", async () => fakeMongoSession()],
      [CheckoutLock, "findOne", () => makeQuery({ _id: oid(), lockToken: "tok-1", status: "active" })],
      [Payment, "exists", () => makeQuery(null)],
      [CheckoutLock, "findOneAndUpdate", () => makeQuery({ _id: oid(), status: "released", releasedAt: new Date() })],
      [
        Booking,
        "updateOne",
        (_f, u) => {
          holdCleared = u.$set.holdExpiresAt === null;
          return makeQuery({ modifiedCount: 1 });
        },
      ],
    ],
    async () => {
      const res = makeRes();
      await releaseBookingCheckout({ params: { id: bookingId }, user, body: { lockToken: "tok-1" } }, res);
      assert.equal(res.statusCode, 200);
      assert.equal(res.body.released, true);
      assert.equal(holdCleared, true);
    },
  );

  // Wrong token / non-owner -> 404 (even if payment exists)
  await withStubs(
    [
      [mongoose, "startSession", async () => fakeMongoSession()],
      [CheckoutLock, "findOne", () => makeQuery(null)],
    ],
    async () => {
      await assert.rejects(
        () => releaseCheckoutLock({ bookingId, customerId: String(oid()), lockToken: "tok-1" }),
        (e) => e instanceof CheckoutLockError && e.statusCode === 404,
      );
    },
  );
});

test("cancelMyBooking enforces ownership, blocks unresolved/paid/confirmed bookings, and cancels cleanly with lock release", async () => {
  const customer = { _id: oid() };
  const booking = makeBookingDoc({ customer: customer._id, status: "awaiting_payment", holdExpiresAt: new Date(Date.now() + 60000) });

  // Unowned booking -> 404
  await withStubs(
    [
      [mongoose, "startSession", async () => fakeMongoSession()],
      [Booking, "findOne", () => makeQuery(null)],
    ],
    async () => {
      const res = makeRes();
      await cancelMyBooking({ params: { id: String(booking._id) }, user: { _id: oid() }, body: {} }, res);
      assert.equal(res.statusCode, 404);
    },
  );

  // Blocked by unresolved payment -> 409
  await withStubs(
    [
      [mongoose, "startSession", async () => fakeMongoSession()],
      [Booking, "findOne", () => makeQuery(booking)],
      [Payment, "exists", (f) => makeQuery(f.status === "success" ? null : { _id: oid() })],
    ],
    async () => {
      const res = makeRes();
      await cancelMyBooking({ params: { id: String(booking._id) }, user: customer, body: {} }, res);
      assert.equal(res.statusCode, 409);
    },
  );

  // Blocked after successful payment -> 409
  await withStubs(
    [
      [mongoose, "startSession", async () => fakeMongoSession()],
      [Booking, "findOne", () => makeQuery(booking)],
      [Payment, "exists", (f) => makeQuery(f.status === "success" ? { _id: oid() } : null)],
    ],
    async () => {
      const res = makeRes();
      await cancelMyBooking({ params: { id: String(booking._id) }, user: customer, body: {} }, res);
      assert.equal(res.statusCode, 409);
    },
  );

  // Success with no payment -> 200, releases lock, clears holdExpiresAt, writes audit fields
  let capturedSet = null;
  await withStubs(
    [
      [mongoose, "startSession", async () => fakeMongoSession()],
      [Booking, "findOne", () => makeQuery(booking)],
      [Payment, "exists", () => makeQuery(null)],
      [CheckoutLock, "findOneAndUpdate", () => makeQuery({ _id: oid(), status: "released" })],
      [
        Booking,
        "findOneAndUpdate",
        (_f, u) => {
          capturedSet = u.$set;
          return makeQuery({ ...booking, ...u.$set });
        },
      ],
    ],
    async () => {
      const res = makeRes();
      await cancelMyBooking(
        { params: { id: String(booking._id) }, user: customer, body: { reason: "  Trip rescheduled  " } },
        res,
      );
      assert.equal(res.statusCode, 200);
      assert.equal(res.body.lockReleased, true);
      assert.equal(capturedSet.status, "cancelled");
      assert.equal(capturedSet.holdExpiresAt, null);
      assert.equal(capturedSet.cancellationReason, "Trip rescheduled");
      assert.equal(String(capturedSet.cancelledBy), String(customer._id));
      assert.ok(capturedSet.cancelledAt instanceof Date);
    },
  );
});

test("authorize('admin') and cancelAdminBooking enforce admin role, reason, self-review protection, and payment guards", async () => {
  // Non-admin rejected by authorize middleware
  const nonAdminRes = makeRes();
  let nextCalled = false;
  authorize("admin")({ user: { role: "customer" } }, nonAdminRes, () => { nextCalled = true; });
  assert.equal(nonAdminRes.statusCode, 403);
  assert.equal(nextCalled, false);

  const admin = { _id: oid(), role: "admin" };
  const customerId = oid();
  const booking = makeBookingDoc({ customer: customerId, status: "provisionally_approved" });

  // Missing reason -> 400
  const noReasonRes = makeRes();
  await cancelAdminBooking({ params: { id: String(booking._id) }, user: admin, body: { reason: "   " } }, noReasonRes);
  assert.equal(noReasonRes.statusCode, 400);

  // Admin self-cancel -> 403
  await withStubs(
    [
      [mongoose, "startSession", async () => fakeMongoSession()],
      [Booking, "findById", () => makeQuery({ ...booking, customer: admin._id })],
    ],
    async () => {
      const res = makeRes();
      await cancelAdminBooking({ params: { id: String(booking._id) }, user: admin, body: { reason: "Self test" } }, res);
      assert.equal(res.statusCode, 403);
    },
  );

  // Confirmed booking rejected -> 409 (no false refunded state)
  await withStubs(
    [
      [mongoose, "startSession", async () => fakeMongoSession()],
      [Booking, "findById", () => makeQuery({ ...booking, status: "confirmed" })],
      [Payment, "exists", () => makeQuery(null)],
    ],
    async () => {
      const res = makeRes();
      await cancelAdminBooking({ params: { id: String(booking._id) }, user: admin, body: { reason: "Ops change" } }, res);
      assert.equal(res.statusCode, 409);
    },
  );

  // Clean admin cancellation -> 200
  let adminSet = null;
  await withStubs(
    [
      [mongoose, "startSession", async () => fakeMongoSession()],
      [Booking, "findById", () => makeQuery(booking)],
      [Payment, "exists", () => makeQuery(null)],
      [CheckoutLock, "findOneAndUpdate", () => makeQuery(null)],
      [
        Booking,
        "findOneAndUpdate",
        (_f, u) => {
          adminSet = u.$set;
          return makeQuery({ ...booking, ...u.$set });
        },
      ],
    ],
    async () => {
      const res = makeRes();
      await cancelAdminBooking({ params: { id: String(booking._id) }, user: admin, body: { reason: "Vehicle recalled" } }, res);
      assert.equal(res.statusCode, 200);
      assert.equal(adminSet.status, "cancelled");
      assert.equal(adminSet.paymentStatus, undefined);
      assert.equal(adminSet.cancellationReason, "Vehicle recalled");
    },
  );
});

// ========================================
// PAYMENT INITIALIZATION SAFEGUARDS
// ========================================

test("initializeTestPayment rejects unapproved bookings, missing/expired checkout lock, and live keys", async () => {
  const prevEnv = process.env.NODE_ENV;
  const prevDemo = process.env.ENABLE_VERIFICATION_SANDBOX_DEMO;
  const prevKey = process.env.PAYSTACK_SECRET_KEY;

  const user = { _id: oid(), email: "test@example.com", isActive: true, accountStatus: "active", identityRevision: 0, accountLifecycleRevision: 0 };

  try {
    process.env.NODE_ENV = "test";
    process.env.ENABLE_VERIFICATION_SANDBOX_DEMO = "true";
    process.env.PAYSTACK_SECRET_KEY = "sk_live_forbidden";

    const liveRes = makeRes();
    await initializeTestPayment({ params: { bookingId: String(oid()) }, user, body: {} }, liveRes);
    assert.equal(liveRes.statusCode, 503);

    process.env.PAYSTACK_SECRET_KEY = "sk_test_dummy_local";

    // Rejects requested & provisionally_approved bookings
    for (const status of ["requested", "provisionally_approved"]) {
      const b = makeBookingDoc({ customer: user._id, status });
      await withStubs(
        [[Booking, "findOne", () => makeQuery(b)]],
        async () => {
          const res = makeRes();
          await initializeTestPayment({ params: { bookingId: String(b._id) }, user, body: {} }, res);
          assert.equal(res.statusCode, 409);
        },
      );
    }

    // Rejects awaiting_payment without active checkout lock
    const awaitingBooking = makeBookingDoc({ customer: user._id, status: "awaiting_payment", verificationStatus: "sandbox_matched" });
    await withStubs(
      [
        [Booking, "findOne", () => makeQuery(awaitingBooking)],
        [CheckoutLock, "findOne", () => makeQuery(null)],
        ...makeSandboxStubs(user, { matched: true }),
      ],
      async () => {
        const res = makeRes();
        await initializeTestPayment({ params: { bookingId: String(awaitingBooking._id) }, user, body: {} }, res);
        assert.equal(res.statusCode, 409);
        assert.match(res.body.message, /checkout lock/i);
      },
    );

    // Rejects awaiting_payment when verification fails
    await withStubs(
      [
        [Booking, "findOne", () => makeQuery(awaitingBooking)],
        ...makeSandboxStubs(user, { matched: false }),
      ],
      async () => {
        const res = makeRes();
        await initializeTestPayment({ params: { bookingId: String(awaitingBooking._id) }, user, body: {} }, res);
        assert.equal(res.statusCode, 403);
      },
    );
  } finally {
    process.env.NODE_ENV = prevEnv;
    process.env.ENABLE_VERIFICATION_SANDBOX_DEMO = prevDemo;
    if (prevKey === undefined) delete process.env.PAYSTACK_SECRET_KEY;
    else process.env.PAYSTACK_SECRET_KEY = prevKey;
  }
});

// ========================================
// VEHICLE AVAILABILITY CONCURRENCY GUARDS
// ========================================

test("deactivateVehicle and updateVehicleStatus serialize via availabilityRevision and reject active lock or confirmed booking", async () => {
  const vehicleId = String(oid());

  for (const conflict of ["lock", "booking"]) {
    let revBumped = false;
    await withStubs(
      [
        [mongoose, "startSession", async () => fakeMongoSession()],
        [
          Vehicle,
          "findOneAndUpdate",
          (_f, u) => {
            if (u?.$inc?.availabilityRevision === 1) revBumped = true;
            return makeQuery({
              _id: vehicleId,
              brand: "Toyota",
              model: "Camry",
              isActive: true,
              operationalStatus: "available",
              async save() {},
            });
          },
        ],
        [CheckoutLock, "exists", () => makeQuery(conflict === "lock" ? { _id: oid() } : null)],
        [CheckoutLock, "find", () => makeQuery([])],
        [Booking, "exists", () => makeQuery(conflict === "booking" ? { _id: oid() } : null)],
      ],
      async () => {
        const deactRes = makeRes();
        await deactivateVehicle({ params: { id: vehicleId } }, deactRes);
        assert.equal(deactRes.statusCode, 409);
        assert.equal(revBumped, true);

        revBumped = false;
        const statusRes = makeRes();
        await updateVehicleStatus({ params: { id: vehicleId }, body: { operationalStatus: "maintenance" } }, statusRes);
        assert.equal(statusRes.statusCode, 409);
        assert.equal(revBumped, true);
      },
    );
  }

  // Succeeds when no active locks or upcoming confirmed bookings exist
  const savedStates = [];
  await withStubs(
    [
      [mongoose, "startSession", async () => fakeMongoSession()],
      [
        Vehicle,
        "findOneAndUpdate",
        () =>
          makeQuery({
            _id: vehicleId,
            brand: "Toyota",
            model: "Camry",
            isActive: true,
            operationalStatus: "available",
            async save() {
              savedStates.push({ isActive: this.isActive, operationalStatus: this.operationalStatus });
            },
          }),
      ],
      [CheckoutLock, "exists", () => makeQuery(null)],
      [CheckoutLock, "find", () => makeQuery([])],
      [Booking, "exists", () => makeQuery(null)],
    ],
    async () => {
      const deactRes = makeRes();
      await deactivateVehicle({ params: { id: vehicleId } }, deactRes);
      assert.equal(deactRes.statusCode, 200);
      assert.equal(deactRes.body.vehicle.isActive, false);

      const statusRes = makeRes();
      await updateVehicleStatus({ params: { id: vehicleId }, body: { operationalStatus: "out_of_service" } }, statusRes);
      assert.equal(statusRes.statusCode, 200);
      assert.equal(statusRes.body.vehicle.operationalStatus, "out_of_service");
      assert.equal(savedStates.length, 2);
    },
  );
});
