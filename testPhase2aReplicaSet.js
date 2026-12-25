import "dotenv/config";
import assert from "node:assert/strict";
import mongoose from "mongoose";

import connectDB from "./src/config/db.js";
import Vehicle from "./src/models/Vehicle.js";
import User from "./src/models/User.js";
import Booking from "./src/models/Booking.js";
import CheckoutLock from "./src/models/CheckoutLock.js";
import AvailabilityBlock from "./src/models/AvailabilityBlock.js";
import VerificationCycle from "./src/modules/verification/models/VerificationCycle.js";
import VerificationSession from "./src/modules/verification/models/VerificationSession.js";

import {
  acquireCheckoutLock,
  releaseCheckoutLock,
  CheckoutLockError,
} from "./src/services/checkoutLockService.js";
import { deactivateVehicle } from "./src/controllers/vehicleController.js";
import { createAvailabilityBlock } from "./src/controllers/adminAvailabilityController.js";
import { SANDBOX_DEMO_CONSENT_VERSION } from "./src/modules/verification/services/sandboxEligibilityService.js";

const [vehicleId, adminId, customerId] = process.argv.slice(2);
const DAY = 24 * 60 * 60 * 1000;

const createdBookingIds = [];
const createdBlockIds = [];
const createdCycleIds = [];
const createdSessionIds = [];
let restoreVehicleActive = false;

function mockRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(data) { this.body = data; return this; },
  };
}

async function run() {
  try {
    if (process.env.NODE_ENV === "production") {
      throw new Error("Never run replica-set integration tests against production.");
    }

    if (process.env.ENABLE_VERIFICATION_SANDBOX_DEMO !== "true") {
      throw new Error("Set ENABLE_VERIFICATION_SANDBOX_DEMO=true for sandbox checkout integration test.");
    }

    if (!vehicleId || !adminId || !customerId) {
      throw new Error("Usage: node testPhase2aReplicaSet.js VEHICLE_ID ADMIN_ID CUSTOMER_ID");
    }

    await connectDB();

    const [vehicle, admin, customer] = await Promise.all([
      Vehicle.findOne({ _id: vehicleId, isActive: true, operationalStatus: "available" }),
      User.findOne({ _id: adminId, role: "admin", isActive: true }),
      User.findOne({ _id: customerId, isActive: true }),
    ]);

    assert.ok(vehicle, "Active available test vehicle not found");
    assert.ok(admin, "Active admin user not found");
    assert.ok(customer, "Active customer user not found");

    // Seed an isolated sandbox_matched verification record if none exists
    const existingCycle = await VerificationCycle.findOne({ user: customer._id, status: "active" });
    let cycle = existingCycle;

    if (!cycle) {
      cycle = await VerificationCycle.create({
        user: customer._id,
        purpose: "initial",
        status: "active",
        identityRevisionAtStart: customer.identityRevision ?? 0,
        accountLifecycleRevisionAtStart: customer.accountLifecycleRevision ?? 0,
      });
      createdCycleIds.push(cycle._id);
    }

    const verSession = await VerificationSession.create({
      user: customer._id,
      cycle: cycle._id,
      method: "nin",
      provider: "ninja",
      status: "sandbox_matched",
      consentVersion: SANDBOX_DEMO_CONSENT_VERSION,
      consentedAt: new Date(),
      completedAt: new Date(),
      identityRevisionAtStart: customer.identityRevision ?? 0,
      accountLifecycleRevisionAtStart: customer.accountLifecycleRevision ?? 0,
    });
    createdSessionIds.push(verSession._id);

    const makeBooking = async (offsetDays, status = "provisionally_approved") => {
      const pickupAt = new Date(Date.now() + offsetDays * DAY);
      const returnAt = new Date(pickupAt.getTime() + 2 * DAY);
      const daily = vehicle.pricing.daily;

      const doc = await Booking.create({
        customer: customer._id,
        vehicle: vehicle._id,
        rentalPeriod: { pickupAt, returnAt },
        pickupLocation: { type: "office" },
        returnLocation: { type: "office" },
        pricing: {
          currency: "NGN",
          rentalDays: 2,
          ratePlan: "daily",
          ratesSnapshot: {
            daily: vehicle.pricing.daily,
            weekly: vehicle.pricing.weekly,
            monthly: vehicle.pricing.monthly,
          },
          rentalAmount: daily * 2,
          pickupFee: 0,
          returnFee: 0,
          totalAmount: daily * 2,
        },
        status,
        verificationStatus: "not_submitted",
        paymentStatus: "unpaid",
      });
      createdBookingIds.push(doc._id);
      return doc;
    };

    // 1. Concurrent overlapping provisionally_approved bookings -> 1 wins & transitions
    const bookingA = await makeBooking(90);
    const bookingB = await makeBooking(90);

    const race = await Promise.allSettled([
      acquireCheckoutLock({ bookingId: String(bookingA._id), customerId: String(customer._id) }),
      acquireCheckoutLock({ bookingId: String(bookingB._id), customerId: String(customer._id) }),
    ]);

    const winners = race.filter((r) => r.status === "fulfilled");
    const losers = race.filter((r) => r.status === "rejected");
    assert.equal(winners.length, 1, "Exactly one booking lock must win");
    assert.equal(losers.length, 1);
    assert.ok(losers[0].reason instanceof CheckoutLockError && losers[0].reason.statusCode === 409);
    assert.equal(winners[0].value.booking.status, "awaiting_payment");
    assert.equal(winners[0].value.booking.verificationStatus, "sandbox_matched");

    // 2. Concurrent deactivateVehicle blocked while active lock exists
    const deactBlocked = mockRes();
    await deactivateVehicle({ params: { id: String(vehicle._id) } }, deactBlocked);
    assert.equal(deactBlocked.statusCode, 409);

    // 3. Idempotent reuse does not bump availabilityRevision
    const revBefore = (await Vehicle.findById(vehicle._id).select("+availabilityRevision").lean()).availabilityRevision;
    const winningBookingId = String(winners[0].value.booking.id);
    const reused = await acquireCheckoutLock({ bookingId: winningBookingId, customerId: String(customer._id) });
    assert.equal(reused.reused, true);
    const revAfter = (await Vehicle.findById(vehicle._id).select("+availabilityRevision").lean()).availabilityRevision;
    assert.equal(revAfter, revBefore, "Idempotent lock reuse must not increment availabilityRevision");

    await releaseCheckoutLock({
      bookingId: winningBookingId,
      customerId: String(customer._id),
      lockToken: reused.lockToken,
    });

    // 4. Checkout lock vs vehicle deactivation race -> exactly one wins
    const bookingC = await makeBooking(100);
    const deactRes = mockRes();
    const [lockRace, deactRace] = await Promise.allSettled([
      acquireCheckoutLock({ bookingId: String(bookingC._id), customerId: String(customer._id) }),
      deactivateVehicle({ params: { id: String(vehicle._id) } }, deactRes).then(() => deactRes),
    ]);

    const lockWon = lockRace.status === "fulfilled";
    const deactWon = deactRace.status === "fulfilled" && deactRace.value.statusCode === 200;
    if (deactWon) restoreVehicleActive = true;
    assert.equal(Number(lockWon) + Number(deactWon), 1, "Exactly one of lock or deactivate must succeed");

    if (restoreVehicleActive) {
      await Vehicle.updateOne({ _id: vehicle._id }, { $set: { isActive: true } });
      restoreVehicleActive = false;
    }

    // 5. Checkout lock vs availability block race -> exactly one wins
    const bookingD = await makeBooking(110);
    const blockRes = mockRes();
    const [lockRace2, blockRace] = await Promise.allSettled([
      acquireCheckoutLock({ bookingId: String(bookingD._id), customerId: String(customer._id) }),
      createAvailabilityBlock(
        {
          params: { id: String(vehicle._id) },
          user: { _id: admin._id },
          body: {
            reason: "maintenance",
            startAt: bookingD.rentalPeriod.pickupAt.toISOString(),
            endAt: bookingD.rentalPeriod.returnAt.toISOString(),
          },
        },
        blockRes,
      ).then(() => {
        if (blockRes.statusCode === 201 && blockRes.body?.block?.id) {
          createdBlockIds.push(blockRes.body.block.id);
        }
        return blockRes;
      }),
    ]);

    const lock2Won = lockRace2.status === "fulfilled";
    const blockWon = blockRace.status === "fulfilled" && blockRace.value.statusCode === 201;
    assert.equal(Number(lock2Won) + Number(blockWon), 1, "Exactly one of lock or availability block must succeed");

    console.log("PASS: All Phase 2A replica-set concurrency tests succeeded");
  } catch (error) {
    console.error("TEST FAILED:", error);
    process.exitCode = 1;
  } finally {
    if (mongoose.connection.readyState === 1) {
      if (restoreVehicleActive && vehicleId) {
        await Vehicle.updateOne({ _id: vehicleId }, { $set: { isActive: true } });
      }
      if (createdBookingIds.length) {
        await CheckoutLock.deleteMany({ booking: { $in: createdBookingIds } });
        await Booking.deleteMany({ _id: { $in: createdBookingIds } });
      }
      if (createdBlockIds.length) {
        await AvailabilityBlock.deleteMany({ _id: { $in: createdBlockIds } });
      }
      if (createdSessionIds.length) {
        await VerificationSession.deleteMany({ _id: { $in: createdSessionIds } });
      }
      if (createdCycleIds.length) {
        await VerificationCycle.deleteMany({ _id: { $in: createdCycleIds } });
      }
    }
    await mongoose.disconnect();
  }
}

run();
