import test from "node:test";
import assert from "node:assert/strict";

import BusinessSettings from "../models/BusinessSettings.js";
import Vehicle from "../models/Vehicle.js";
import AvailabilityBlock from "../models/AvailabilityBlock.js";
import Booking from "../models/Booking.js";
import CheckoutLock from "../models/CheckoutLock.js";
import { getVehicleAvailability } from "../controllers/vehicleAvailabilityController.js";
import { checkVehicleAvailability } from "../services/availabilityService.js";

const VEHICLE_ID = "6afd87035e29b6a1f08dce8b";
const DAY_MS = 24 * 60 * 60 * 1000;

function makeQuery(result) {
  return {
    select() {
      return this;
    },
    lean: async () => result,
    then(resolve, reject) {
      return Promise.resolve(result).then(resolve, reject);
    },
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

async function withStubs(stubs, fn) {
  const originals = stubs.map(([obj, prop]) => [obj, prop, obj[prop]]);
  for (const [obj, prop, impl] of stubs) {
    obj[prop] = impl;
  }
  try {
    return await fn();
  } finally {
    for (const [obj, prop, orig] of originals) {
      obj[prop] = orig;
    }
  }
}

function defaultModelStubs(settingsDoc = null) {
  return [
    [BusinessSettings, "findOne", async () => settingsDoc],
    [
      Vehicle,
      "findById",
      () => makeQuery({ isActive: true, operationalStatus: "available" }),
    ],
    [AvailabilityBlock, "exists", () => makeQuery(null)],
    [Booking, "exists", () => makeQuery(null)],
    [CheckoutLock, "exists", () => makeQuery(null)],
    [CheckoutLock, "find", () => makeQuery([])],
  ];
}

function makeFutureRange(daysOffset, durationDays) {
  const pickupAt = new Date(Date.now() + daysOffset * DAY_MS);
  const returnAt = new Date(pickupAt.getTime() + durationDays * DAY_MS);
  return {
    pickupAt: pickupAt.toISOString(),
    returnAt: returnAt.toISOString(),
  };
}

test("Availability uses default BusinessSettings duration bounds (1..90 days)", async () => {
  await withStubs(defaultModelStubs(null), async () => {
    const exact90 = makeFutureRange(10, 90);
    const res90 = makeRes();
    await getVehicleAvailability(
      { params: { id: VEHICLE_ID }, query: exact90 },
      res90,
    );
    assert.equal(res90.statusCode, 200);
    assert.equal(res90.body.success, true);
    assert.equal(res90.body.availability.available, true);

    const over91 = makeFutureRange(10, 91);
    const res91 = makeRes();
    await getVehicleAvailability(
      { params: { id: VEHICLE_ID }, query: over91 },
      res91,
    );
    assert.equal(res91.statusCode, 400);
    assert.equal(res91.body.success, false);
    assert.equal(
      res91.body.message,
      "Rental duration must be between 1 and 90 days",
    );
  });
});

test("Availability respects custom BusinessSettings duration bounds", async () => {
  const customSettings = {
    pricingPolicy: {
      minimumRentalDays: 2,
      maximumRentalDays: 14,
      weeklyDays: 7,
      monthlyDays: 30,
      allowPackageUpgrade: true,
    },
  };

  await withStubs(defaultModelStubs(customSettings), async () => {
    const res1 = makeRes();
    await getVehicleAvailability(
      { params: { id: VEHICLE_ID }, query: makeFutureRange(10, 1) },
      res1,
    );
    assert.equal(res1.statusCode, 400);
    assert.equal(res1.body.success, false);
    assert.equal(
      res1.body.message,
      "Rental duration must be between 2 and 14 days",
    );

    const res14 = makeRes();
    await getVehicleAvailability(
      { params: { id: VEHICLE_ID }, query: makeFutureRange(10, 14) },
      res14,
    );
    assert.equal(res14.statusCode, 200);
    assert.equal(res14.body.availability.available, true);

    const res15 = makeRes();
    await getVehicleAvailability(
      { params: { id: VEHICLE_ID }, query: makeFutureRange(10, 15) },
      res15,
    );
    assert.equal(res15.statusCode, 400);
    assert.equal(res15.body.success, false);
    assert.equal(
      res15.body.message,
      "Rental duration must be between 2 and 14 days",
    );
  });
});

test("Availability preserves existing invalid, reversed, equal, past, and timezone-less date rejections", async () => {
  await withStubs(defaultModelStubs(null), async () => {
    const start = new Date(Date.now() + 10 * DAY_MS);
    const earlier = new Date(start.getTime() - 2 * DAY_MS);

    const reversedRes = makeRes();
    await getVehicleAvailability(
      {
        params: { id: VEHICLE_ID },
        query: {
          pickupAt: start.toISOString(),
          returnAt: earlier.toISOString(),
        },
      },
      reversedRes,
    );
    assert.equal(reversedRes.statusCode, 400);
    assert.equal(
      reversedRes.body.message,
      "Return date must be after pickup date",
    );

    const equalRes = makeRes();
    await getVehicleAvailability(
      {
        params: { id: VEHICLE_ID },
        query: {
          pickupAt: start.toISOString(),
          returnAt: start.toISOString(),
        },
      },
      equalRes,
    );
    assert.equal(equalRes.statusCode, 400);
    assert.equal(
      equalRes.body.message,
      "Return date must be after pickup date",
    );

    const pastStart = new Date(Date.now() - 5 * DAY_MS);
    const pastEnd = new Date(Date.now() - 2 * DAY_MS);
    const pastRes = makeRes();
    await getVehicleAvailability(
      {
        params: { id: VEHICLE_ID },
        query: {
          pickupAt: pastStart.toISOString(),
          returnAt: pastEnd.toISOString(),
        },
      },
      pastRes,
    );
    assert.equal(pastRes.statusCode, 400);
    assert.equal(pastRes.body.message, "Pickup date must be in the future");

    const noTzRes = makeRes();
    await getVehicleAvailability(
      {
        params: { id: VEHICLE_ID },
        query: {
          pickupAt: "2027-01-10T10:00",
          returnAt: "2027-01-13T10:00",
        },
      },
      noTzRes,
    );
    assert.equal(noTzRes.statusCode, 400);
    assert.equal(
      noTzRes.body.message,
      "Valid pickup and return timestamps with timezones are required",
    );
  });
});

test("Availability does not introduce an advance booking lead-time restriction", async () => {
  await withStubs(defaultModelStubs(null), async () => {
    const farFuture = makeFutureRange(180, 3);
    const res = makeRes();
    await getVehicleAvailability(
      { params: { id: VEHICLE_ID }, query: farFuture },
      res,
    );
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.availability.available, true);
  });
});

test("checkVehicleAvailability remains backwards compatible when pricingPolicy is omitted", async () => {
  await withStubs(defaultModelStubs(null), async () => {
    const range = makeFutureRange(10, 91);
    const result = await checkVehicleAvailability({
      vehicleId: VEHICLE_ID,
      pickupAt: range.pickupAt,
      returnAt: range.returnAt,
    });
    assert.equal(result.available, true);
    assert.equal(result.reason, null);
  });
});
