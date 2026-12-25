/**
 * Phase 2B MongoDB Replica-Set Transaction & Concurrency Integration Test
 *
 * Requires a dedicated NON-PRODUCTION MongoDB replica set configured via
 * MONGO_TEST_URI (preferred) or MONGO_URI. Never run against production data.
 *
 * Usage:
 *   NODE_ENV=test ENABLE_VERIFICATION_SANDBOX_DEMO=true node testPhase2bReplicaSet.js
 */
import "dotenv/config";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import mongoose from "mongoose";

import User from "./src/models/User.js";
import Vehicle from "./src/models/Vehicle.js";
import Booking from "./src/models/Booking.js";
import CheckoutLock from "./src/models/CheckoutLock.js";
import Payment from "./src/models/Payment.js";
import {
  acquireCheckoutLock,
  CheckoutLockError,
} from "./src/services/checkoutLockService.js";
import {
  settleVerifiedPaystackPayment,
  verifyAndSettleTestPayment,
  RECONCILIATION_REASONS,
} from "./src/services/paymentSettlementService.js";

if (process.env.NODE_ENV === "production") {
  console.error("Refusing to run Phase 2B replica-set tests in production.");
  process.exit(1);
}

const uri = process.env.MONGO_TEST_URI || process.env.MONGO_URI;

if (!uri) {
  console.error(
    "Set MONGO_TEST_URI (or a dedicated non-production MONGO_URI) pointing to a MongoDB replica set.",
  );
  process.exit(1);
}

const runTag = `p2b-${Date.now()}-${randomUUID().slice(0, 8)}`;
const createdUserIds = [];
const createdVehicleIds = [];
const createdBookingIds = [];
const createdPaymentIds = [];

async function makeApprovedBooking({ customerId, vehicleId, pickupAt, returnAt }) {
  const booking = await Booking.create({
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
    status: "provisionally_approved",
    verificationStatus: "approved",
    paymentStatus: "unpaid",
  });
  createdBookingIds.push(booking._id);
  return booking;
}

async function run() {
  process.env.NODE_ENV = process.env.NODE_ENV || "test";
  process.env.ENABLE_VERIFICATION_SANDBOX_DEMO = "true";

  mongoose.set("bufferCommands", false);
  await mongoose.connect(uri);

  try {
    // Confirm replica-set topology before executing transactions
    const hello = await mongoose.connection.db.admin().command({ hello: 1 });
    if (!hello.setName) {
      throw new Error(
        "Connected MongoDB server is not a replica set. Multi-document transactions require a replica set.",
      );
    }

    await Promise.all([CheckoutLock.init(), Payment.init()]);

    const customerA = await User.create({
      firstName: "Phase2B",
      lastName: "CustomerA",
      email: `${runTag}-a@example.test`,
      phone: "+2348000000101",
      password: "hashed-test-password-placeholder",
      role: "customer",
      isActive: true,
    });
    const customerB = await User.create({
      firstName: "Phase2B",
      lastName: "CustomerB",
      email: `${runTag}-b@example.test`,
      phone: "+2348000000102",
      password: "hashed-test-password-placeholder",
      role: "customer",
      isActive: true,
    });
    createdUserIds.push(customerA._id, customerB._id);

    const vehicle = await Vehicle.create({
      brand: "Toyota",
      model: `Camry-${runTag}`,
      year: 2024,
      category: "sedan",
      registrationNumber: `P2B-${runTag.slice(-8).toUpperCase()}`,
      transmission: "automatic",
      fuelType: "petrol",
      seats: 5,
      pricing: { daily: 85000, weekly: 540000, monthly: 2000000 },
      isActive: true,
      operationalStatus: "available",
    });
    createdVehicleIds.push(vehicle._id);

    const pickup1 = new Date(Date.now() + 10 * 24 * 3600_000);
    const return1 = new Date(pickup1.getTime() + 2 * 24 * 3600_000);

    // ------------------------------------------------------------------
    // 1. Concurrent settlement race (browser + 2 webhooks) -> 1 confirm
    // ------------------------------------------------------------------
    const booking1 = await makeApprovedBooking({
      customerId: customerA._id,
      vehicleId: vehicle._id,
      pickupAt: pickup1,
      returnAt: return1,
    });

    const lock1 = await acquireCheckoutLock({
      bookingId: String(booking1._id),
      customerId: String(customerA._id),
    });

    const ref1 = `scouch-test-${runTag}-1`;
    const payment1 = await Payment.create({
      booking: booking1._id,
      customer: customerA._id,
      checkoutLock: lock1.lockId,
      checkoutLockToken: lock1.lockToken,
      reference: ref1,
      amountKobo: 170000 * 100,
      currency: "NGN",
      provider: "paystack",
      environment: "test",
      status: "initialized",
      initializedAt: new Date(),
      authorizationUrl: "https://checkout.paystack.com/test-race-1",
    });
    createdPaymentIds.push(payment1._id);

    const verified1 = {
      reference: ref1,
      status: "success",
      amountKobo: 170000 * 100,
      currency: "NGN",
      environment: "test",
      paidAt: new Date().toISOString(),
      providerTransactionId: "1001001",
    };

    const raceResults = await Promise.all([
      settleVerifiedPaystackPayment({ reference: ref1, verifiedTransaction: verified1 }),
      settleVerifiedPaystackPayment({ reference: ref1, verifiedTransaction: verified1 }),
      settleVerifiedPaystackPayment({ reference: ref1, verifiedTransaction: verified1 }),
    ]);

    assert.equal(raceResults.filter((r) => !r.idempotent).length, 1);
    assert.equal(raceResults.filter((r) => r.idempotent).length, 2);
    assert.ok(raceResults.every((r) => r.outcome === "confirmed"));

    const persistedBooking1 = await Booking.findById(booking1._id).lean();
    const persistedLock1 = await CheckoutLock.findById(lock1.lockId).lean();
    const persistedPayment1 = await Payment.findById(payment1._id).lean();
    assert.equal(persistedBooking1.status, "confirmed");
    assert.equal(persistedBooking1.paymentStatus, "paid");
    assert.equal(persistedBooking1.holdExpiresAt, null);
    assert.equal(persistedBooking1.confirmedPaymentReference, ref1);
    assert.equal(persistedLock1.status, "converted");
    assert.equal(persistedPayment1.status, "success");
    assert.equal(persistedPayment1.settlementStatus, "confirmed");

    console.log("PASS 1: Simultaneous settlement race produced 1 atomic confirmation.");

    // ------------------------------------------------------------------
    // 2. Expired lock with unresolved payment blocks competing checkout;
    //    definitive abandonment releases lock; late success flags recon
    // ------------------------------------------------------------------
    const pickup2 = new Date(Date.now() + 20 * 24 * 3600_000);
    const return2 = new Date(pickup2.getTime() + 2 * 24 * 3600_000);

    const booking2A = await makeApprovedBooking({
      customerId: customerA._id,
      vehicleId: vehicle._id,
      pickupAt: pickup2,
      returnAt: return2,
    });
    const booking2B = await makeApprovedBooking({
      customerId: customerB._id,
      vehicleId: vehicle._id,
      pickupAt: pickup2,
      returnAt: return2,
    });

    const lock2A = await acquireCheckoutLock({
      bookingId: String(booking2A._id),
      customerId: String(customerA._id),
    });

    const ref2A = `scouch-test-${runTag}-2a`;
    const payment2A = await Payment.create({
      booking: booking2A._id,
      customer: customerA._id,
      checkoutLock: lock2A.lockId,
      checkoutLockToken: lock2A.lockToken,
      reference: ref2A,
      amountKobo: 170000 * 100,
      currency: "NGN",
      provider: "paystack",
      environment: "test",
      status: "initialized",
      initializedAt: new Date(),
      authorizationUrl: "https://checkout.paystack.com/test-expired-2a",
    });
    createdPaymentIds.push(payment2A._id);

    // Backdate lock2A so its deadline has elapsed while payment2A is still initialized
    await CheckoutLock.updateOne(
      { _id: lock2A.lockId },
      { $set: { expiresAt: new Date(Date.now() - 60_000) } },
    );

    // Competing customer B MUST be blocked while payment2A is unresolved
    await assert.rejects(
      () =>
        acquireCheckoutLock({
          bookingId: String(booking2B._id),
          customerId: String(customerB._id),
        }),
      (err) => err instanceof CheckoutLockError && err.statusCode === 409,
    );

    // Authoritative abandoned status releases lock2A
    const abandonResult = await verifyAndSettleTestPayment({
      reference: ref2A,
      verifyTransaction: async () => ({
        reference: ref2A,
        status: "abandoned",
        amountKobo: 170000 * 100,
        currency: "NGN",
        environment: "test",
        paidAt: null,
        providerTransactionId: "1002001",
      }),
    });
    assert.equal(abandonResult.outcome, "abandoned");
    assert.equal(abandonResult.lockReleased, true);

    // Now customer B acquires the lock and confirms booking2B
    const lock2B = await acquireCheckoutLock({
      bookingId: String(booking2B._id),
      customerId: String(customerB._id),
    });
    const ref2B = `scouch-test-${runTag}-2b`;
    const payment2B = await Payment.create({
      booking: booking2B._id,
      customer: customerB._id,
      checkoutLock: lock2B.lockId,
      checkoutLockToken: lock2B.lockToken,
      reference: ref2B,
      amountKobo: 170000 * 100,
      currency: "NGN",
      provider: "paystack",
      environment: "test",
      status: "initialized",
      initializedAt: new Date(),
      authorizationUrl: "https://checkout.paystack.com/test-2b",
    });
    createdPaymentIds.push(payment2B._id);

    const confirm2B = await settleVerifiedPaystackPayment({
      reference: ref2B,
      verifiedTransaction: {
        reference: ref2B,
        status: "success",
        amountKobo: 170000 * 100,
        currency: "NGN",
        environment: "test",
        paidAt: new Date().toISOString(),
        providerTransactionId: "1002002",
      },
    });
    assert.equal(confirm2B.outcome, "confirmed");

    // Late success arrives on ref2A AFTER booking2B already confirmed!
    const late2A = await settleVerifiedPaystackPayment({
      reference: ref2A,
      verifiedTransaction: {
        reference: ref2A,
        status: "success",
        amountKobo: 170000 * 100,
        currency: "NGN",
        environment: "test",
        paidAt: new Date().toISOString(),
        providerTransactionId: "1002001",
      },
    });
    assert.equal(late2A.outcome, "reconciliation_required");
    assert.equal(late2A.bookingConfirmed, false);
    assert.equal(late2A.reconciliationReason, RECONCILIATION_REASONS.CONFLICTING_RESERVATION);

    // Strictly 1 confirmed booking exists for [pickup2, return2]
    const confirmedOverlapCount = await Booking.countDocuments({
      vehicle: vehicle._id,
      status: "confirmed",
      "rentalPeriod.pickupAt": { $lt: return2 },
      "rentalPeriod.returnAt": { $gt: pickup2 },
    });
    assert.equal(confirmedOverlapCount, 1);

    const finalPayment2A = await Payment.findById(payment2A._id).lean();
    assert.equal(finalPayment2A.status, "success");
    assert.equal(finalPayment2A.reconciliationStatus, "required");

    console.log(
      "PASS 2: Expired unresolved hold, safe terminal release, competing confirmation, and late-payment reconciliation verified.",
    );
  } finally {
    if (createdPaymentIds.length > 0) {
      await Payment.deleteMany({ _id: { $in: createdPaymentIds } });
    }
    if (createdBookingIds.length > 0) {
      await CheckoutLock.deleteMany({ booking: { $in: createdBookingIds } });
      await Booking.deleteMany({ _id: { $in: createdBookingIds } });
    }
    if (createdVehicleIds.length > 0) {
      await Vehicle.deleteMany({ _id: { $in: createdVehicleIds } });
    }
    if (createdUserIds.length > 0) {
      await User.deleteMany({ _id: { $in: createdUserIds } });
    }
    await mongoose.disconnect();
  }
}

run().catch((error) => {
  console.error("Phase 2B replica-set test FAILED:", error);
  process.exitCode = 1;
});
