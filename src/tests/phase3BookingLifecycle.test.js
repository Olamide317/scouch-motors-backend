/**
 * Phase 3 End-to-End Integration & Regression Test Suite (Offline, Stateful Store)
 *
 * Exercises the coherent 12-step customer booking, sandbox identity verification,
 * checkout lock, Paystack test payment settlement, webhook idempotency,
 * cancellation/availability restoration, and Phase 3 defect regressions against
 * a shared stateful in-memory MongoDB store with real bcryptjs hashing, real
 * HS256 JWT issuance/verification, real authorize("admin") enforcement, real
 * pricingService rate calculation, real HMAC-SHA512 webhook verification, and
 * mocked global.fetch for Ninja sandbox and Paystack test APIs.
 *
 * NOTE: This suite verifies controller/service/middleware integration offline.
 * It does NOT replace MongoDB replica-set transaction/concurrency tests.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import mongoose from "mongoose";
import bcrypt from "bcryptjs";

import AvailabilityBlock from "../models/AvailabilityBlock.js";
import Booking from "../models/Booking.js";
import BusinessSettings from "../models/BusinessSettings.js";
import CheckoutLock from "../models/CheckoutLock.js";
import Payment from "../models/Payment.js";
import User from "../models/User.js";
import Vehicle from "../models/Vehicle.js";
import IdentityVerification from "../modules/verification/models/IdentityVerification.js";
import VerificationAuditEvent from "../modules/verification/models/VerificationAuditEvent.js";
import VerificationCycle from "../modules/verification/models/VerificationCycle.js";
import VerificationSession from "../modules/verification/models/VerificationSession.js";

import {
  registerUser,
  loginUser,
  getCurrentUser,
} from "../controllers/authController.js";
import { authenticate } from "../middleware/authMiddleware.js";
import { authorize } from "../middleware/authorize.js";
import {
  getVehicles,
  getVehicleById,
  deactivateVehicle,
} from "../controllers/vehicleController.js";
import { getVehicleAvailability } from "../controllers/vehicleAvailabilityController.js";
import {
  createBookingRequest,
  getMyBookings,
  lockBookingCheckout,
  cancelMyBooking,
} from "../controllers/bookingController.js";
import {
  getAdminBookings,
  approveBooking,
} from "../controllers/adminBookingController.js";
import {
  startSandboxVerification,
  runSandboxVerification,
  getDemoBookingVerification,
} from "../modules/verification/controllers/verificationController.js";
import {
  initializeTestPayment,
  verifyTestPayment,
  getAdminTestPayments,
} from "../controllers/paymentController.js";
import { handlePaystackTestWebhook } from "../controllers/paymentWebhookController.js";
import {
  settleVerifiedPaystackPayment,
  RECONCILIATION_REASONS,
} from "../services/paymentSettlementService.js";
import {
  acquireCheckoutLock,
  CheckoutLockError,
} from "../services/checkoutLockService.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const oid = () => new mongoose.Types.ObjectId();

const TEST_JWT_SECRET = "phase3-offline-test-jwt-secret-0123456789";
const TEST_PAYSTACK_KEY = "sk_test_phase3_mock_secret_key_0001";
const TEST_NINJA_KEY = "sk_sandbox_phase3_mock_secret_key_0001";
const TEST_CALLBACK_URL = "http://localhost:5173/payments/test/result";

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

function getNested(obj, path) {
  return path.split(".").reduce((acc, part) => (acc == null ? undefined : acc[part]), obj);
}

function setNested(obj, path, value) {
  const parts = path.split(".");
  let cursor = obj;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const key = parts[i];
    if (cursor[key] == null || typeof cursor[key] !== "object") {
      cursor[key] = {};
    }
    cursor = cursor[key];
  }
  cursor[parts[parts.length - 1]] = value;
}

function normalizeComparable(val) {
  if (val instanceof mongoose.Types.ObjectId) return String(val);
  if (val instanceof Date) return val.getTime();
  return val;
}

function matchesFilter(doc, filter = {}) {
  for (const [key, cond] of Object.entries(filter)) {
    if (key === "$or") {
      if (!cond.some((sub) => matchesFilter(doc, sub))) return false;
      continue;
    }
    if (key === "$and") {
      if (!cond.every((sub) => matchesFilter(doc, sub))) return false;
      continue;
    }

    const actual = getNested(doc, key);

    if (
      cond !== null &&
      typeof cond === "object" &&
      !(cond instanceof Date) &&
      !(cond instanceof mongoose.Types.ObjectId) &&
      !(cond instanceof RegExp)
    ) {
      for (const [op, expected] of Object.entries(cond)) {
        const a = normalizeComparable(actual);
        if (op === "$in") {
          const list = expected.map(normalizeComparable);
          if (!list.includes(a)) return false;
        } else if (op === "$nin") {
          const list = expected.map(normalizeComparable);
          if (list.includes(a)) return false;
        } else if (op === "$ne") {
          if (a === normalizeComparable(expected)) return false;
        } else if (op === "$gt") {
          if (!(a > normalizeComparable(expected))) return false;
        } else if (op === "$gte") {
          if (!(a >= normalizeComparable(expected))) return false;
        } else if (op === "$lt") {
          if (!(a < normalizeComparable(expected))) return false;
        } else if (op === "$lte") {
          if (!(a <= normalizeComparable(expected))) return false;
        } else if (op === "$exists") {
          const exists = actual !== undefined;
          if (exists !== expected) return false;
        } else {
          throw new Error(`Unsupported query operator in test store: ${op}`);
        }
      }
      continue;
    }

    if (cond instanceof RegExp) {
      if (typeof actual !== "string" || !cond.test(actual)) return false;
      continue;
    }

    if (normalizeComparable(actual) !== normalizeComparable(cond)) {
      return false;
    }
  }
  return true;
}

function cloneDoc(doc) {
  if (!doc) return doc;
  if (doc instanceof Date) return new Date(doc.getTime());
  if (doc instanceof mongoose.Types.ObjectId) return new mongoose.Types.ObjectId(String(doc));
  if (Array.isArray(doc)) return doc.map(cloneDoc);
  if (typeof doc === "object") {
    const out = {};
    for (const [k, v] of Object.entries(doc)) {
      out[k] = cloneDoc(v);
    }
    return out;
  }
  return doc;
}

function applyUpdate(doc, update) {
  if (update.$set) {
    for (const [k, v] of Object.entries(update.$set)) {
      setNested(doc, k, cloneDoc(v));
    }
  }
  if (update.$inc) {
    for (const [k, delta] of Object.entries(update.$inc)) {
      const current = getNested(doc, k) ?? 0;
      setNested(doc, k, current + delta);
    }
  }
  if (update.$unset) {
    for (const k of Object.keys(update.$unset)) {
      delete doc[k];
    }
  }
  doc.updatedAt = new Date();
  return doc;
}

function sortDocs(docs, sortSpec) {
  if (!sortSpec) return docs;
  const entries = Object.entries(sortSpec);
  return [...docs].sort((a, b) => {
    for (const [field, dir] of entries) {
      const av = normalizeComparable(getNested(a, field)) ?? 0;
      const bv = normalizeComparable(getNested(b, field)) ?? 0;
      if (av < bv) return dir < 0 ? 1 : -1;
      if (av > bv) return dir < 0 ? -1 : 1;
    }
    return 0;
  });
}

function makeChain(resolver) {
  const opts = { sortSpec: null, skipCount: 0, limitCount: null, populates: [] };
  const exec = () => Promise.resolve(resolver(opts));
  const chain = {
    select() {
      return chain;
    },
    session() {
      return chain;
    },
    sort(spec) {
      opts.sortSpec = spec;
      return chain;
    },
    skip(n) {
      opts.skipCount = n;
      return chain;
    },
    limit(n) {
      opts.limitCount = n;
      return chain;
    },
    populate(spec) {
      opts.populates.push(spec);
      return chain;
    },
    collation() {
      return chain;
    },
    lean() {
      return exec();
    },
    then(resolve, reject) {
      return exec().then(resolve, reject);
    },
    catch(reject) {
      return exec().catch(reject);
    },
  };
  return chain;
}

function createMemoryEnv() {
  let seq = 1;
  const nextDate = () => new Date(Date.now() + seq++ * 10);

  const collections = {
    users: [],
    vehicles: [],
    bookings: [],
    locks: [],
    payments: [],
    blocks: [],
    settings: [],
    cycles: [],
    sessions: [],
    audits: [],
    identities: [],
  };

  function populateDoc(doc, populates) {
    if (!doc || !populates.length) return doc;
    const copy = cloneDoc(doc);
    for (const pop of populates) {
      const path = typeof pop === "string" ? pop : pop.path;
      const rawId = copy[path];
      if (!rawId) continue;
      const targetId = String(rawId);
      if (path === "customer") {
        copy[path] = cloneDoc(collections.users.find((u) => String(u._id) === targetId) ?? null);
      } else if (path === "vehicle") {
        copy[path] = cloneDoc(collections.vehicles.find((v) => String(v._id) === targetId) ?? null);
      } else if (path === "booking") {
        copy[path] = cloneDoc(collections.bookings.find((b) => String(b._id) === targetId) ?? null);
      }
    }
    return copy;
  }

  function wrapMutable(arr, rawDoc) {
    if (!rawDoc) return null;
    const copy = cloneDoc(rawDoc);
    copy.save = async () => {
      const idx = arr.findIndex((item) => String(item._id) === String(copy._id));
      const { save: _ignored, ...plain } = copy;
      plain.updatedAt = nextDate();
      if (idx >= 0) {
        arr[idx] = cloneDoc(plain);
      } else {
        arr.push(cloneDoc(plain));
      }
      return copy;
    };
    return copy;
  }

  function bindModel(Model, key, defaultsFn = () => ({})) {
    const arr = collections[key];
    return [
      [
        Model,
        "find",
        (filter = {}) =>
          makeChain(({ sortSpec, skipCount, limitCount, populates }) => {
            let rows = arr.filter((d) => matchesFilter(d, filter));
            rows = sortDocs(rows, sortSpec);
            if (skipCount) rows = rows.slice(skipCount);
            if (limitCount != null) rows = rows.slice(0, limitCount);
            return rows.map((d) => populateDoc(d, populates));
          }),
      ],
      [
        Model,
        "findOne",
        (filter = {}) =>
          makeChain(({ sortSpec, populates }) => {
            let rows = arr.filter((d) => matchesFilter(d, filter));
            rows = sortDocs(rows, sortSpec);
            const first = rows[0] ?? null;
            if (!first) return null;
            if (populates.length) return populateDoc(first, populates);
            return wrapMutable(arr, first);
          }),
      ],
      [
        Model,
        "findById",
        (id) =>
          makeChain(({ populates }) => {
            const first = arr.find((d) => String(d._id) === String(id)) ?? null;
            if (!first) return null;
            if (populates.length) return populateDoc(first, populates);
            return wrapMutable(arr, first);
          }),
      ],
      [
        Model,
        "exists",
        (filter = {}) =>
          makeChain(() => {
            const hit = arr.find((d) => matchesFilter(d, filter));
            return hit ? { _id: hit._id } : null;
          }),
      ],
      [
        Model,
        "countDocuments",
        (filter = {}) =>
          makeChain(() => arr.filter((d) => matchesFilter(d, filter)).length),
      ],
      [
        Model,
        "create",
        async (input) => {
          const isArray = Array.isArray(input);
          const list = isArray ? input : [input];
          const inserted = list.map((item) => {
            const now = nextDate();
            const doc = {
              _id: item._id ?? oid(),
              createdAt: now,
              updatedAt: now,
              ...defaultsFn(),
              ...cloneDoc(item),
            };
            arr.push(doc);
            return wrapMutable(arr, doc);
          });
          return isArray ? inserted : inserted[0];
        },
      ],
      [
        Model,
        "findOneAndUpdate",
        (filter, update, options = {}) =>
          makeChain(() => {
            const idx = arr.findIndex((d) => matchesFilter(d, filter));
            if (idx < 0) {
              if (options.upsert) {
                const now = nextDate();
                const doc = {
                  _id: oid(),
                  createdAt: now,
                  updatedAt: now,
                  ...defaultsFn(),
                  ...cloneDoc(update.$setOnInsert ?? {}),
                };
                applyUpdate(doc, update);
                arr.push(doc);
                return cloneDoc(doc);
              }
              return null;
            }
            const before = cloneDoc(arr[idx]);
            applyUpdate(arr[idx], update);
            const returnAfter = options.returnDocument === "after" || options.new === true;
            return cloneDoc(returnAfter ? arr[idx] : before);
          }),
      ],
      [
        Model,
        "updateOne",
        async (filter, update) => {
          const idx = arr.findIndex((d) => matchesFilter(d, filter));
          if (idx < 0) return { matchedCount: 0, modifiedCount: 0 };
          applyUpdate(arr[idx], update);
          return { matchedCount: 1, modifiedCount: 1 };
        },
      ],
    ];
  }

  function makeSaveStub(key) {
    const arr = collections[key];
    return async function stubbedSave() {
      const plain = this.toObject({ depopulate: true });
      const now = nextDate();
      if (!plain._id) plain._id = oid();
      if (!plain.createdAt) plain.createdAt = now;
      plain.updatedAt = now;
      const idx = arr.findIndex((d) => String(d._id) === String(plain._id));
      if (idx >= 0) {
        arr[idx] = cloneDoc(plain);
      } else {
        arr.push(cloneDoc(plain));
      }
      this._id = plain._id;
      this.createdAt = plain.createdAt;
      this.updatedAt = plain.updatedAt;
      return this;
    };
  }

  const stubs = [
    [
      mongoose,
      "startSession",
      async () => ({
        async withTransaction(fn) {
          return fn();
        },
        async endSession() {},
      }),
    ],
    ...bindModel(User, "users", () => ({
      role: "customer",
      isActive: true,
      accountStatus: "active",
      identityRevision: 0,
      accountLifecycleRevision: 0,
    })),
    ...bindModel(Vehicle, "vehicles", () => ({
      isActive: true,
      operationalStatus: "available",
      availabilityRevision: 0,
      images: [],
      description: "",
      isDemo: false,
    })),
    ...bindModel(Booking, "bookings", () => ({
      status: "requested",
      verificationStatus: "not_submitted",
      paymentStatus: "unpaid",
      holdExpiresAt: null,
      confirmedAt: null,
      paidAt: null,
      confirmedPaymentReference: null,
      reconciliationStatus: "none",
      reconciliationReason: "",
      reconciliationPaymentReference: null,
      reconciliationRecordedAt: null,
    })),
    ...bindModel(CheckoutLock, "locks", () => ({
      status: "active",
      releasedAt: null,
      convertedAt: null,
    })),
    ...bindModel(Payment, "payments", () => ({
      provider: "paystack",
      environment: "test",
      currency: "NGN",
      settlementStatus: "unsettled",
      reconciliationStatus: "none",
      reconciliationReason: "",
      reconciliationRecordedAt: null,
      reconciliationContext: null,
    })),
    ...bindModel(AvailabilityBlock, "blocks"),
    ...bindModel(BusinessSettings, "settings"),
    ...bindModel(VerificationCycle, "cycles", () => ({
      status: "active",
      maxIncorrectSubmissions: 3,
      incorrectAttemptsUsed: 0,
      extraAttemptsGranted: 0,
      policyVersion: 1,
      validityMonthsSnapshot: 12,
      identityRevisionAtStart: 0,
      accountLifecycleRevisionAtStart: 0,
      stateVersion: 0,
    })),
    ...bindModel(VerificationSession, "sessions", () => ({
      status: "created",
      consentWithdrawnAt: null,
      stateVersion: 0,
    })),
    ...bindModel(VerificationAuditEvent, "audits"),
    ...bindModel(IdentityVerification, "identities"),
    [VerificationCycle.prototype, "save", makeSaveStub("cycles")],
    [VerificationSession.prototype, "save", makeSaveStub("sessions")],
    [CheckoutLock, "init", async () => {}],
    [Payment, "init", async () => {}],
  ];

  async function run(envOverrides, fetchImpl, fn) {
    const originals = stubs.map(([obj, prop]) => [obj, prop, obj[prop]]);
    const origFetch = global.fetch;
    const origEnv = {};
    for (const [k, v] of Object.entries(envOverrides)) {
      origEnv[k] = process.env[k];
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }

    for (const [obj, prop, impl] of stubs) {
      obj[prop] = impl;
    }
    if (fetchImpl) {
      global.fetch = fetchImpl;
    }

    try {
      return await fn(collections);
    } finally {
      global.fetch = origFetch;
      for (const [obj, prop, orig] of originals) {
        obj[prop] = orig;
      }
      for (const [k, v] of Object.entries(origEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  }

  return { collections, run };
}

async function runMiddleware(mw, req, res) {
  let nextCalled = false;
  await mw(req, res, () => {
    nextCalled = true;
  });
  return nextCalled;
}

function makeJsonResponse(status, payload) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return payload;
    },
  };
}

// ============================================================================
// TEST 1: Complete 12-Step Coherent Customer Booking & Payment Lifecycle
// ============================================================================
test("Phase 3 E2E: full 12-step booking, sandbox verification, checkout lock, Paystack test settlement, webhook idempotency & cancellation restoration", async () => {
  const mem = createMemoryEnv();

  let paystackInitCalls = 0;
  let paystackVerifyCalls = 0;
  let ninjaVerifyCalls = 0;
  const paystackStatuses = new Map();

  const mockFetch = async (url, options = {}) => {
    const urlStr = String(url);

    if (urlStr.startsWith("https://api.sandbox.ninja.boucloud.io/api/identity/identify")) {
      ninjaVerifyCalls += 1;
      return makeJsonResponse(200, {
        found: true,
        verified: true,
        recommendation: "accept",
        score: 0.99,
        fields: [
          { field: "first_name", match: "exact" },
          { field: "last_name", match: "exact" },
          { field: "date_of_birth", match: "exact" },
        ],
      });
    }

    if (urlStr === "https://api.paystack.co/transaction/initialize") {
      paystackInitCalls += 1;
      const body = JSON.parse(options.body);
      paystackStatuses.set(body.reference, {
        status: "success",
        amount: Number(body.amount),
      });
      return makeJsonResponse(200, {
        status: true,
        data: {
          reference: body.reference,
          authorization_url: `https://checkout.paystack.com/test-${body.reference}`,
          access_code: "acc_test_123",
        },
      });
    }

    if (urlStr.startsWith("https://api.paystack.co/transaction/verify/")) {
      paystackVerifyCalls += 1;
      const ref = decodeURIComponent(urlStr.split("/transaction/verify/")[1]);
      const record = paystackStatuses.get(ref);
      return makeJsonResponse(200, {
        status: true,
        data: {
          id: 9001001,
          reference: ref,
          domain: "test",
          status: record.status,
          amount: record.amount,
          currency: "NGN",
          paid_at: record.status === "success" ? new Date().toISOString() : null,
        },
      });
    }

    throw new Error(`Unexpected outbound fetch URL: ${urlStr}`);
  };

  await mem.run(
    {
      NODE_ENV: "test",
      JWT_SECRET: TEST_JWT_SECRET,
      JWT_EXPIRES_IN: "1d",
      ENABLE_VERIFICATION_SANDBOX_DEMO: "true",
      NINJA_SANDBOX_SECRET_KEY: TEST_NINJA_KEY,
      PAYSTACK_SECRET_KEY: TEST_PAYSTACK_KEY,
      PAYSTACK_TEST_CALLBACK_URL: TEST_CALLBACK_URL,
    },
    mockFetch,
    async (db) => {
      // Seed one active admin + one active vehicle
      const adminPasswordHash = await bcrypt.hash("adm4", 4);
      const adminUser = await User.create({
        firstName: "Ada",
        lastName: "Admin",
        email: "admin@scouch.test",
        phone: "+2348000000001",
        password: adminPasswordHash,
        role: "admin",
        isActive: true,
      });

      const vehicle = await Vehicle.create({
        brand: "Toyota",
        model: "Camry XSE",
        year: 2024,
        category: "sedan",
        registrationNumber: "LAG-301-SM",
        transmission: "automatic",
        fuelType: "petrol",
        seats: 5,
        pricing: { daily: 85000, weekly: 540000, monthly: 2000000, currency: "NGN" },
        isActive: true,
        operationalStatus: "available",
      });

      // ------------------------------------------------------------------
      // STEP 1: Customer registration (4-char min, auto-login JWT) & auth
      // ------------------------------------------------------------------
      const shortPwRes = makeRes();
      await registerUser(
        {
          body: {
            firstName: "Tunde",
            lastName: "Bakare",
            email: "tunde@example.test",
            phone: "+2348011112222",
            password: "123",
          },
        },
        shortPwRes,
      );
      assert.equal(shortPwRes.statusCode, 400);

      const regRes = makeRes();
      await registerUser(
        {
          body: {
            firstName: "Tunde",
            lastName: "Bakare",
            email: "TUNDE@Example.Test",
            phone: "+2348011112222",
            password: "pass", // exact 4-char minimum preserved
          },
        },
        regRes,
      );
      assert.equal(regRes.statusCode, 201);
      assert.equal(regRes.body.success, true);
      assert.equal(typeof regRes.body.token, "string");
      assert.equal(regRes.body.user.email, "tunde@example.test");
      assert.equal(regRes.body.user.role, "customer");
      assert.equal(regRes.body.user.password, undefined);

      // Verify auto-issued JWT authenticates immediately via real authenticate middleware
      const meReq = { headers: { authorization: `Bearer ${regRes.body.token}` } };
      const meRes = makeRes();
      assert.equal(await runMiddleware(authenticate, meReq, meRes), true);
      await getCurrentUser(meReq, meRes);
      assert.equal(meRes.statusCode, 200);
      assert.equal(meRes.body.user.email, "tunde@example.test");

      // Verify bcrypt login works with the 4-char password
      const loginRes = makeRes();
      await loginUser(
        { body: { email: "tunde@example.test", password: "pass" } },
        loginRes,
      );
      assert.equal(loginRes.statusCode, 200);
      assert.equal(typeof loginRes.body.token, "string");

      // Authenticate admin via real login + authenticate middleware
      const adminLoginRes = makeRes();
      await loginUser(
        { body: { email: "admin@scouch.test", password: "adm4" } },
        adminLoginRes,
      );
      assert.equal(adminLoginRes.statusCode, 200);
      const adminAuthReq = {
        headers: { authorization: `Bearer ${adminLoginRes.body.token}` },
      };
      assert.equal(await runMiddleware(authenticate, adminAuthReq, makeRes()), true);

      // Second competing customer for concurrency/conflict checks
      const regBRes = makeRes();
      await registerUser(
        {
          body: {
            firstName: "Bola",
            lastName: "Ojo",
            email: "bola@example.test",
            phone: "+2348033334444",
            password: "9876",
          },
        },
        regBRes,
      );
      assert.equal(regBRes.statusCode, 201);
      const custBAuthReq = { headers: { authorization: `Bearer ${regBRes.body.token}` } };
      assert.equal(await runMiddleware(authenticate, custBAuthReq, makeRes()), true);

      // ------------------------------------------------------------------
      // STEP 2: Vehicle discovery & availability
      // ------------------------------------------------------------------
      const listRes = makeRes();
      await getVehicles({ query: {} }, listRes);
      assert.equal(listRes.statusCode, 200);
      assert.equal(listRes.body.vehicles.length, 1);

      const detailRes = makeRes();
      await getVehicleById({ params: { id: String(vehicle._id) } }, detailRes);
      assert.equal(detailRes.statusCode, 200);

      const pickup1 = new Date(Date.now() + 7 * DAY_MS);
      const return1 = new Date(pickup1.getTime() + 3 * DAY_MS);

      const availBeforeRes = makeRes();
      await getVehicleAvailability(
        {
          params: { id: String(vehicle._id) },
          query: {
            pickupAt: pickup1.toISOString(),
            returnAt: return1.toISOString(),
          },
        },
        availBeforeRes,
      );
      assert.equal(availBeforeRes.statusCode, 200);
      assert.equal(availBeforeRes.body.availability.available, true);

      // ------------------------------------------------------------------
      // STEP 3: Booking creation (server-derived pricing: 3 × 85,000 = 255,000)
      // ------------------------------------------------------------------
      const createRes = makeRes();
      await createBookingRequest(
        {
          user: meReq.user,
          body: {
            vehicleId: String(vehicle._id),
            pickupAt: pickup1.toISOString(),
            returnAt: return1.toISOString(),
            pickupLocation: { type: "office" },
            returnLocation: { type: "office" },
          },
        },
        createRes,
      );
      assert.equal(createRes.statusCode, 201);
      assert.equal(createRes.body.booking.status, "requested");
      assert.equal(createRes.body.booking.verificationStatus, "not_submitted");
      assert.equal(createRes.body.booking.paymentStatus, "unpaid");
      assert.equal(createRes.body.booking.pricing.rentalDays, 3);
      assert.equal(createRes.body.booking.pricing.totalAmount, 255000);
      assert.equal(createRes.body.reservationConfirmed, false);
      const booking1Id = String(createRes.body.booking.id);

      // ------------------------------------------------------------------
      // STEP 4: Admin booking approval (RBAC + anti-self-approval)
      // ------------------------------------------------------------------
      const custApproveRes = makeRes();
      const allowedCust = await runMiddleware(
        authorize("admin"),
        { user: meReq.user },
        custApproveRes,
      );
      assert.equal(allowedCust, false);
      assert.equal(custApproveRes.statusCode, 403);

      // Admin cannot review their own booking request
      const selfBooking = await Booking.create({
        customer: adminUser._id,
        vehicle: vehicle._id,
        rentalPeriod: {
          pickupAt: new Date(Date.now() + 40 * DAY_MS),
          returnAt: new Date(Date.now() + 41 * DAY_MS),
        },
        pickupLocation: { type: "office" },
        returnLocation: { type: "office" },
        pricing: {
          currency: "NGN",
          rentalDays: 1,
          ratePlan: "daily",
          ratesSnapshot: { daily: 85000, weekly: 540000, monthly: 2000000 },
          rentalAmount: 85000,
          pickupFee: 0,
          returnFee: 0,
          totalAmount: 85000,
        },
        status: "requested",
      });
      const selfRes = makeRes();
      await approveBooking(
        { user: adminAuthReq.user, params: { id: String(selfBooking._id) } },
        selfRes,
      );
      assert.equal(selfRes.statusCode, 403);

      // Admin approves customer's booking
      const approveRes = makeRes();
      assert.equal(
        await runMiddleware(authorize("admin"), adminAuthReq, makeRes()),
        true,
      );
      await approveBooking(
        { user: adminAuthReq.user, params: { id: booking1Id } },
        approveRes,
      );
      assert.equal(approveRes.statusCode, 200);
      assert.equal(approveRes.body.booking.status, "provisionally_approved");

      // Customer cannot lock checkout BEFORE sandbox verification match
      const preVerifyLockRes = makeRes();
      await lockBookingCheckout(
        { user: meReq.user, params: { id: booking1Id } },
        preVerifyLockRes,
      );
      assert.equal(preVerifyLockRes.statusCode, 403);

      // ------------------------------------------------------------------
      // STEP 5: Verification eligibility (sandbox_matched != approved)
      // ------------------------------------------------------------------
      const startVerRes = makeRes();
      await startSandboxVerification(
        {
          user: meReq.user,
          body: { method: "nin", consentToDemo: true },
        },
        startVerRes,
      );
      assert.equal(startVerRes.statusCode, 201);
      assert.equal(startVerRes.body.verification.status, "created");

      const runVerRes = makeRes();
      await runSandboxVerification(
        { user: meReq.user, body: {} },
        runVerRes,
      );
      assert.equal(runVerRes.statusCode, 200);
      assert.equal(runVerRes.body.verification.status, "sandbox_matched");
      assert.equal(runVerRes.body.checkoutEligibility.eligibleForCheckout, false);
      assert.equal(ninjaVerifyCalls, 1);
      assert.equal(db.identities.length, 0, "Sandbox match must never create real IdentityVerification");

      const previewRes = makeRes();
      await getDemoBookingVerification(
        { user: meReq.user, params: { bookingId: booking1Id } },
        previewRes,
      );
      assert.equal(previewRes.statusCode, 200);
      assert.equal(previewRes.body.demoVerification.status, "simulated_match");
      assert.equal(previewRes.body.demoVerification.canDisplayDemoMatch, true);
      assert.equal(previewRes.body.realCheckout.authorized, false);

      // ------------------------------------------------------------------
      // STEP 6: Checkout lock creation, conflict blocking & deactivation block
      // ------------------------------------------------------------------
      const lockRes = makeRes();
      await lockBookingCheckout(
        { user: meReq.user, params: { id: booking1Id } },
        lockRes,
      );
      assert.equal(lockRes.statusCode, 201);
      assert.equal(lockRes.body.booking.status, "awaiting_payment");
      assert.equal(lockRes.body.booking.verificationStatus, "sandbox_matched");
      assert.ok(lockRes.body.lock.lockToken);
      assert.ok(lockRes.body.booking.holdExpiresAt);

      // Availability endpoint now reports unavailable for overlapping dates
      const availLockedRes = makeRes();
      await getVehicleAvailability(
        {
          params: { id: String(vehicle._id) },
          query: {
            pickupAt: pickup1.toISOString(),
            returnAt: return1.toISOString(),
          },
        },
        availLockedRes,
      );
      assert.equal(availLockedRes.statusCode, 200);
      assert.equal(availLockedRes.body.availability.available, false);

      // Competing customer B with approved verification cannot lock overlapping dates
      const competingBooking = await Booking.create({
        customer: custBAuthReq.user._id,
        vehicle: vehicle._id,
        rentalPeriod: { pickupAt: pickup1, returnAt: return1 },
        pickupLocation: { type: "office" },
        returnLocation: { type: "office" },
        pricing: {
          currency: "NGN",
          rentalDays: 3,
          ratePlan: "daily",
          ratesSnapshot: { daily: 85000, weekly: 540000, monthly: 2000000 },
          rentalAmount: 255000,
          pickupFee: 0,
          returnFee: 0,
          totalAmount: 255000,
        },
        status: "provisionally_approved",
        verificationStatus: "approved",
        paymentStatus: "unpaid",
      });
      const competeLockRes = makeRes();
      await lockBookingCheckout(
        { user: custBAuthReq.user, params: { id: String(competingBooking._id) } },
        competeLockRes,
      );
      assert.equal(competeLockRes.statusCode, 409);

      // Admin vehicle deactivation blocked while active checkout lock exists
      const deactRes = makeRes();
      await deactivateVehicle({ params: { id: String(vehicle._id) } }, deactRes);
      assert.equal(deactRes.statusCode, 409);

      // ------------------------------------------------------------------
      // STEP 7: Payment initialization (test-only, server-derived amount)
      // ------------------------------------------------------------------
      // Client-supplied body fields (e.g. amount tampering) are rejected
      const tamperRes = makeRes();
      await initializeTestPayment(
        {
          user: meReq.user,
          params: { bookingId: booking1Id },
          body: { amountKobo: 100 },
        },
        tamperRes,
      );
      assert.equal(tamperRes.statusCode, 400);

      // Live Paystack key is rejected (503)
      process.env.PAYSTACK_SECRET_KEY = "sk_live_forbidden_key";
      const liveKeyRes = makeRes();
      await initializeTestPayment(
        { user: meReq.user, params: { bookingId: booking1Id }, body: {} },
        liveKeyRes,
      );
      assert.equal(liveKeyRes.statusCode, 503);
      process.env.PAYSTACK_SECRET_KEY = TEST_PAYSTACK_KEY;

      const initRes = makeRes();
      await initializeTestPayment(
        { user: meReq.user, params: { bookingId: booking1Id }, body: {} },
        initRes,
      );
      assert.equal(initRes.statusCode, 201);
      assert.equal(initRes.body.reused, false);
      assert.equal(initRes.body.payment.amountKobo, 255000 * 100);
      assert.equal(initRes.body.payment.environment, "test");
      assert.equal(initRes.body.payment.status, "initialized");
      assert.equal(paystackInitCalls, 1);
      const ref1 = initRes.body.payment.reference;

      // Duplicate initialization reuses the open payment without another Paystack call
      const initReuseRes = makeRes();
      await initializeTestPayment(
        { user: meReq.user, params: { bookingId: booking1Id }, body: {} },
        initReuseRes,
      );
      assert.equal(initReuseRes.statusCode, 200);
      assert.equal(initReuseRes.body.reused, true);
      assert.equal(initReuseRes.body.payment.reference, ref1);
      assert.equal(paystackInitCalls, 1);

      // Booking cancellation is blocked while payment is unresolved
      const cancelBlockedRes = makeRes();
      await cancelMyBooking(
        { user: meReq.user, params: { id: booking1Id }, body: { reason: "changed mind" } },
        cancelBlockedRes,
      );
      assert.equal(cancelBlockedRes.statusCode, 409);

      // ------------------------------------------------------------------
      // STEPS 8, 9, 10: Paystack test verification, settlement & confirmation
      // ------------------------------------------------------------------
      const verifyRes = makeRes();
      await verifyTestPayment(
        { user: meReq.user, params: { reference: ref1 } },
        verifyRes,
      );
      assert.equal(verifyRes.statusCode, 200);
      assert.equal(verifyRes.body.outcome, "confirmed");
      assert.equal(verifyRes.body.idempotent, false);
      assert.equal(verifyRes.body.bookingConfirmed, true);
      assert.equal(verifyRes.body.lockConverted, true);
      assert.equal(verifyRes.body.reconciliationRequired, false);
      assert.equal(verifyRes.body.realCheckoutAuthorized, false);
      assert.equal(paystackVerifyCalls, 1);

      const persistedBooking = db.bookings.find((b) => String(b._id) === booking1Id);
      const persistedLock = db.locks.find((l) => String(l.booking) === booking1Id);
      const persistedPayment = db.payments.find((p) => p.reference === ref1);

      assert.equal(persistedBooking.status, "confirmed");
      assert.equal(persistedBooking.paymentStatus, "paid");
      assert.equal(persistedBooking.holdExpiresAt, null);
      assert.equal(persistedBooking.confirmedPaymentReference, ref1);
      assert.ok(persistedBooking.confirmedAt instanceof Date);
      assert.ok(persistedBooking.paidAt instanceof Date);
      assert.equal(
        persistedBooking.verificationStatus,
        "sandbox_matched",
        "Sandbox match must NOT be silently promoted to genuine approved",
      );
      assert.equal(persistedLock.status, "converted");
      assert.equal(persistedPayment.status, "success");
      assert.equal(persistedPayment.settlementStatus, "confirmed");

      // Customer sees confirmed status in booking history
      const myBookingsRes = makeRes();
      await getMyBookings({ user: meReq.user, query: {} }, myBookingsRes);
      assert.equal(myBookingsRes.statusCode, 200);
      assert.equal(myBookingsRes.body.bookings[0].status, "confirmed");
      assert.equal(myBookingsRes.body.bookings[0].confirmedPaymentReference, ref1);

      // Confirmed/paid booking cannot be cancelled without refund reconciliation
      const cancelPaidRes = makeRes();
      await cancelMyBooking(
        { user: meReq.user, params: { id: booking1Id }, body: {} },
        cancelPaidRes,
      );
      assert.equal(cancelPaidRes.statusCode, 409);

      // ------------------------------------------------------------------
      // STEP 11: Duplicate webhook & verification handling (idempotent)
      // ------------------------------------------------------------------
      const webhookPayload = Buffer.from(
        JSON.stringify({
          event: "charge.success",
          data: {
            reference: ref1,
            domain: "test",
            status: "success",
            amount: 255000 * 100,
            currency: "NGN",
          },
        }),
      );
      const validSig = createHmac("sha512", TEST_PAYSTACK_KEY)
        .update(webhookPayload)
        .digest("hex");

      // Invalid signature rejected with 401
      const badSigRes = makeRes();
      await handlePaystackTestWebhook(
        {
          headers: { "x-paystack-signature": "0".repeat(128) },
          body: webhookPayload,
        },
        badSigRes,
      );
      assert.equal(badSigRes.statusCode, 401);

      // Duplicate valid webhooks short-circuit without calling Paystack again
      for (let i = 0; i < 2; i += 1) {
        const whRes = makeRes();
        await handlePaystackTestWebhook(
          {
            headers: { "x-paystack-signature": validSig },
            body: webhookPayload,
          },
          whRes,
        );
        assert.equal(whRes.statusCode, 200);
      }
      assert.equal(
        paystackVerifyCalls,
        1,
        "Already-settled payment webhooks must short-circuit without extra Paystack calls",
      );

      // Duplicate browser verification returns idempotent 200 without extra Paystack calls
      const repeatVerifyRes = makeRes();
      await verifyTestPayment(
        { user: meReq.user, params: { reference: ref1 } },
        repeatVerifyRes,
      );
      assert.equal(repeatVerifyRes.statusCode, 200);
      assert.equal(repeatVerifyRes.body.outcome, "confirmed");
      assert.equal(repeatVerifyRes.body.idempotent, true);
      assert.equal(repeatVerifyRes.body.bookingUpdated, false);
      assert.equal(paystackVerifyCalls, 1);

      // ------------------------------------------------------------------
      // STEP 12: Cancellation & availability restoration (before & after failed payment)
      // ------------------------------------------------------------------
      const pickup2 = new Date(Date.now() + 20 * DAY_MS);
      const return2 = new Date(pickup2.getTime() + 2 * DAY_MS);

      const b2Create = makeRes();
      await createBookingRequest(
        {
          user: meReq.user,
          body: {
            vehicleId: String(vehicle._id),
            pickupAt: pickup2.toISOString(),
            returnAt: return2.toISOString(),
            pickupLocation: { type: "office" },
            returnLocation: { type: "office" },
          },
        },
        b2Create,
      );
      assert.equal(b2Create.statusCode, 201);
      const b2Id = String(b2Create.body.booking.id);

      await approveBooking(
        { user: adminAuthReq.user, params: { id: b2Id } },
        makeRes(),
      );
      const b2Lock = makeRes();
      await lockBookingCheckout(
        { user: meReq.user, params: { id: b2Id } },
        b2Lock,
      );
      assert.equal(b2Lock.statusCode, 201);

      // Confirm unavailable while held
      const b2AvailHeld = makeRes();
      await getVehicleAvailability(
        {
          params: { id: String(vehicle._id) },
          query: { pickupAt: pickup2.toISOString(), returnAt: return2.toISOString() },
        },
        b2AvailHeld,
      );
      assert.equal(b2AvailHeld.body.availability.available, false);

      // Cancel booking 2 -> releases lock and restores availability
      const b2Cancel = makeRes();
      await cancelMyBooking(
        { user: meReq.user, params: { id: b2Id }, body: { reason: "Plans changed" } },
        b2Cancel,
      );
      assert.equal(b2Cancel.statusCode, 200);
      assert.equal(b2Cancel.body.booking.status, "cancelled");
      assert.equal(b2Cancel.body.booking.holdExpiresAt, null);
      assert.equal(b2Cancel.body.lockReleased, true);

      const b2AvailRestored = makeRes();
      await getVehicleAvailability(
        {
          params: { id: String(vehicle._id) },
          query: { pickupAt: pickup2.toISOString(), returnAt: return2.toISOString() },
        },
        b2AvailRestored,
      );
      assert.equal(b2AvailRestored.statusCode, 200);
      assert.equal(b2AvailRestored.body.availability.available, true);

      // Also verify cancellation after a definitively failed payment restores availability
      const b3Create = makeRes();
      await createBookingRequest(
        {
          user: meReq.user,
          body: {
            vehicleId: String(vehicle._id),
            pickupAt: pickup2.toISOString(),
            returnAt: return2.toISOString(),
            pickupLocation: { type: "office" },
            returnLocation: { type: "office" },
          },
        },
        b3Create,
      );
      const b3Id = String(b3Create.body.booking.id);
      await approveBooking(
        { user: adminAuthReq.user, params: { id: b3Id } },
        makeRes(),
      );
      await lockBookingCheckout({ user: meReq.user, params: { id: b3Id } }, makeRes());
      const b3Init = makeRes();
      await initializeTestPayment(
        { user: meReq.user, params: { bookingId: b3Id }, body: {} },
        b3Init,
      );
      const ref3 = b3Init.body.payment.reference;
      paystackStatuses.set(ref3, { status: "failed", amount: 170000 * 100 });

      const b3VerifyFail = makeRes();
      await verifyTestPayment({ user: meReq.user, params: { reference: ref3 } }, b3VerifyFail);
      assert.equal(b3VerifyFail.statusCode, 200);
      assert.equal(b3VerifyFail.body.outcome, "failed");
      assert.equal(b3VerifyFail.body.lockReleased, true);

      const b3Cancel = makeRes();
      await cancelMyBooking(
        { user: meReq.user, params: { id: b3Id }, body: { reason: "Card failed" } },
        b3Cancel,
      );
      assert.equal(b3Cancel.statusCode, 200);
      assert.equal(b3Cancel.body.booking.status, "cancelled");

      const b3Avail = makeRes();
      await getVehicleAvailability(
        {
          params: { id: String(vehicle._id) },
          query: { pickupAt: pickup2.toISOString(), returnAt: return2.toISOString() },
        },
        b3Avail,
      );
      assert.equal(b3Avail.body.availability.available, true);
    },
  );
});

// ============================================================================
// TEST 2: Late Successful Payment After Expired/Abandoned Lock + Admin Visibility
// ============================================================================
test("Phase 3 Edge Case: expired lock with unresolved payment blocks competing checkout, abandoned releases it, and late success flags reconciliation without double booking", async () => {
  const mem = createMemoryEnv();

  await mem.run(
    {
      NODE_ENV: "test",
      ENABLE_VERIFICATION_SANDBOX_DEMO: "true",
      PAYSTACK_SECRET_KEY: TEST_PAYSTACK_KEY,
    },
    null,
    async (db) => {
      const custA = await User.create({
        firstName: "Ayo",
        lastName: "One",
        email: "ayo@example.test",
        phone: "+2348000001001",
        password: "hash",
      });
      const custB = await User.create({
        firstName: "Femi",
        lastName: "Two",
        email: "femi@example.test",
        phone: "+2348000001002",
        password: "hash",
      });
      const vehicle = await Vehicle.create({
        brand: "Lexus",
        model: "RX350",
        year: 2023,
        category: "suv",
        registrationNumber: "ABJ-555-SM",
        transmission: "automatic",
        fuelType: "petrol",
        seats: 5,
        pricing: { daily: 100000, weekly: 600000, monthly: 2200000 },
      });

      const pickup = new Date(Date.now() + 14 * DAY_MS);
      const ret = new Date(pickup.getTime() + 2 * DAY_MS);
      const pricing = {
        currency: "NGN",
        rentalDays: 2,
        ratePlan: "daily",
        ratesSnapshot: { daily: 100000, weekly: 600000, monthly: 2200000 },
        rentalAmount: 200000,
        pickupFee: 0,
        returnFee: 0,
        totalAmount: 200000,
      };

      const bookingA = await Booking.create({
        customer: custA._id,
        vehicle: vehicle._id,
        rentalPeriod: { pickupAt: pickup, returnAt: ret },
        pickupLocation: { type: "office" },
        returnLocation: { type: "office" },
        pricing,
        status: "provisionally_approved",
        verificationStatus: "approved",
      });
      const bookingB = await Booking.create({
        customer: custB._id,
        vehicle: vehicle._id,
        rentalPeriod: { pickupAt: pickup, returnAt: ret },
        pickupLocation: { type: "office" },
        returnLocation: { type: "office" },
        pricing,
        status: "provisionally_approved",
        verificationStatus: "approved",
      });

      const lockA = await acquireCheckoutLock({
        bookingId: String(bookingA._id),
        customerId: String(custA._id),
      });

      const refA = "scouch-test-late-A";
      await Payment.create({
        booking: bookingA._id,
        customer: custA._id,
        checkoutLock: lockA.lockId,
        checkoutLockToken: lockA.lockToken,
        reference: refA,
        amountKobo: 200000 * 100,
        status: "initialized",
      });

      // Backdate lockA expiry while paymentA is still unresolved
      await CheckoutLock.updateOne(
        { _id: lockA.lockId },
        { $set: { expiresAt: new Date(Date.now() - 60_000) } },
      );

      // Competing customer B MUST be blocked while paymentA is unresolved
      await assert.rejects(
        () =>
          acquireCheckoutLock({
            bookingId: String(bookingB._id),
            customerId: String(custB._id),
          }),
        (err) => err instanceof CheckoutLockError && err.statusCode === 409,
      );

      // Authoritative abandoned settlement releases lockA safely
      const abandonRes = await settleVerifiedPaystackPayment({
        reference: refA,
        verifiedTransaction: {
          reference: refA,
          status: "abandoned",
          amountKobo: 200000 * 100,
          currency: "NGN",
          environment: "test",
          paidAt: null,
          providerTransactionId: "tx-a-1",
        },
      });
      assert.equal(abandonRes.outcome, "abandoned");
      assert.equal(abandonRes.lockReleased, true);

      // Customer B acquires lock & confirms bookingB
      const lockB = await acquireCheckoutLock({
        bookingId: String(bookingB._id),
        customerId: String(custB._id),
      });
      const refB = "scouch-test-winner-B";
      await Payment.create({
        booking: bookingB._id,
        customer: custB._id,
        checkoutLock: lockB.lockId,
        checkoutLockToken: lockB.lockToken,
        reference: refB,
        amountKobo: 200000 * 100,
        status: "initialized",
      });
      const confirmB = await settleVerifiedPaystackPayment({
        reference: refB,
        verifiedTransaction: {
          reference: refB,
          status: "success",
          amountKobo: 200000 * 100,
          currency: "NGN",
          environment: "test",
          paidAt: new Date().toISOString(),
          providerTransactionId: "tx-b-1",
        },
      });
      assert.equal(confirmB.outcome, "confirmed");

      // Late success arrives for Customer A's payment -> reconciliation_required, NO double booking
      const lateA = await settleVerifiedPaystackPayment({
        reference: refA,
        verifiedTransaction: {
          reference: refA,
          status: "success",
          amountKobo: 200000 * 100,
          currency: "NGN",
          environment: "test",
          paidAt: new Date().toISOString(),
          providerTransactionId: "tx-a-1",
        },
      });
      assert.equal(lateA.outcome, "reconciliation_required");
      assert.equal(lateA.bookingConfirmed, false);
      assert.equal(lateA.reconciliationRequired, true);
      assert.equal(lateA.reconciliationReason, RECONCILIATION_REASONS.CONFLICTING_RESERVATION);

      const confirmedCount = db.bookings.filter((b) => b.status === "confirmed").length;
      assert.equal(confirmedCount, 1);

      // Admin visibility endpoints surface the flagged payment and booking
      const adminPayRes = makeRes();
      await getAdminTestPayments(
        { query: { reconciliationStatus: "required" } },
        adminPayRes,
      );
      assert.equal(adminPayRes.statusCode, 200);
      assert.equal(adminPayRes.body.payments.length, 1);
      assert.equal(adminPayRes.body.payments[0].reference, refA);

      const adminBookingsRes = makeRes();
      await getAdminBookings(
        { query: { reconciliationStatus: "required" } },
        adminBookingsRes,
      );
      assert.equal(adminBookingsRes.statusCode, 200);
      assert.equal(adminBookingsRes.body.bookings.length, 1);
      assert.equal(String(adminBookingsRes.body.bookings[0]._id), String(bookingA._id));
      assert.equal(adminBookingsRes.body.bookings[0].reconciliationPayments[0].reference, refA);
    },
  );
});

// ============================================================================
// TEST 3: Sandbox Verification Retry Policy (retryable vs terminal outcomes)
// ============================================================================
test("Phase 3 Edge Case: sandbox verification allows retry after sandbox_error/sandbox_mismatch and blocks retry after sandbox_review/sandbox_not_found", async () => {
  const mem = createMemoryEnv();
  let nextNinjaResponse = null;

  const mockFetch = async () => nextNinjaResponse();

  await mem.run(
    {
      NODE_ENV: "test",
      ENABLE_VERIFICATION_SANDBOX_DEMO: "true",
      NINJA_SANDBOX_SECRET_KEY: TEST_NINJA_KEY,
    },
    mockFetch,
    async (db) => {
      const cust = await User.create({
        firstName: "Ngozi",
        lastName: "Eze",
        email: "ngozi@example.test",
        phone: "+2348000002001",
        password: "hash",
      });

      // Attempt 1: provider 503 -> sandbox_error -> retry allowed
      const s1 = makeRes();
      await startSandboxVerification(
        { user: cust, body: { method: "nin", consentToDemo: true } },
        s1,
      );
      assert.equal(s1.statusCode, 201);

      nextNinjaResponse = () => makeJsonResponse(503, { error: "upstream outage" });
      const r1 = makeRes();
      await runSandboxVerification({ user: cust, body: {} }, r1);
      assert.equal(r1.statusCode, 200);
      assert.equal(r1.body.verification.status, "sandbox_error");
      assert.equal(db.cycles[0].incorrectAttemptsUsed, 0);

      // Attempt 2: retry allowed after sandbox_error -> mismatch -> retry allowed
      const s2 = makeRes();
      await startSandboxVerification(
        { user: cust, body: { method: "nin", consentToDemo: true } },
        s2,
      );
      assert.equal(s2.statusCode, 201);

      nextNinjaResponse = () =>
        makeJsonResponse(200, {
          found: true,
          verified: false,
          recommendation: "reject",
          score: 0.2,
          fields: [{ field: "first_name", match: "mismatch" }],
        });
      const r2 = makeRes();
      await runSandboxVerification({ user: cust, body: {} }, r2);
      assert.equal(r2.statusCode, 200);
      assert.equal(r2.body.verification.status, "sandbox_mismatch");

      // Attempt 3: retry allowed after sandbox_mismatch -> not_found -> retry blocked
      const s3 = makeRes();
      await startSandboxVerification(
        { user: cust, body: { method: "nin", consentToDemo: true } },
        s3,
      );
      assert.equal(s3.statusCode, 201);

      nextNinjaResponse = () =>
        makeJsonResponse(200, {
          found: false,
          verified: false,
          recommendation: "reject",
          score: 0,
          fields: [],
        });
      const r3 = makeRes();
      await runSandboxVerification({ user: cust, body: {} }, r3);
      assert.equal(r3.statusCode, 200);
      assert.equal(r3.body.verification.status, "sandbox_not_found");

      const s4Blocked = makeRes();
      await startSandboxVerification(
        { user: cust, body: { method: "nin", consentToDemo: true } },
        s4Blocked,
      );
      assert.equal(s4Blocked.statusCode, 409);

      // Second customer hitting sandbox_review is also blocked from blind retry
      const cust2 = await User.create({
        firstName: "Chidi",
        lastName: "Obi",
        email: "chidi@example.test",
        phone: "+2348000002002",
        password: "hash",
      });
      await startSandboxVerification(
        { user: cust2, body: { method: "nin", consentToDemo: true } },
        makeRes(),
      );
      nextNinjaResponse = () =>
        makeJsonResponse(200, {
          found: true,
          verified: false,
          recommendation: "review",
          score: 0.72,
          fields: [{ field: "first_name", match: "exact" }],
        });
      const revRun = makeRes();
      await runSandboxVerification({ user: cust2, body: {} }, revRun);
      assert.equal(revRun.statusCode, 200);
      assert.equal(revRun.body.verification.status, "sandbox_review");

      const revRetry = makeRes();
      await startSandboxVerification(
        { user: cust2, body: { method: "nin", consentToDemo: true } },
        revRetry,
      );
      assert.equal(revRetry.statusCode, 409);
    },
  );
});

// ============================================================================
// REGRESSION 1: Legacy unsettled successful payment + stale failed/abandoned reply
// ============================================================================
test("Phase 3 Regression: stale failed/abandoned reply for legacy success+unsettled payment returns success_unsettled without false reconciliation_required", async () => {
  const mem = createMemoryEnv();

  await mem.run({ NODE_ENV: "test" }, null, async (db) => {
    const cust = await User.create({
      firstName: "Legacy",
      lastName: "User",
      email: "legacy@example.test",
      phone: "+2348000003001",
      password: "hash",
    });
    const vehicle = await Vehicle.create({
      brand: "Honda",
      model: "Accord",
      year: 2022,
      category: "sedan",
      registrationNumber: "LAG-777-SM",
      transmission: "automatic",
      fuelType: "petrol",
      seats: 5,
      pricing: { daily: 70000, weekly: 450000, monthly: 1700000 },
    });
    const booking = await Booking.create({
      customer: cust._id,
      vehicle: vehicle._id,
      rentalPeriod: {
        pickupAt: new Date(Date.now() + 5 * DAY_MS),
        returnAt: new Date(Date.now() + 6 * DAY_MS),
      },
      pickupLocation: { type: "office" },
      returnLocation: { type: "office" },
      pricing: {
        currency: "NGN",
        rentalDays: 1,
        ratePlan: "daily",
        ratesSnapshot: { daily: 70000, weekly: 450000, monthly: 1700000 },
        rentalAmount: 70000,
        pickupFee: 0,
        returnFee: 0,
        totalAmount: 70000,
      },
      status: "awaiting_payment",
      verificationStatus: "sandbox_matched",
      paymentStatus: "unpaid",
    });

    const ref = "scouch-test-legacy-unsettled";
    await Payment.create({
      booking: booking._id,
      customer: cust._id,
      reference: ref,
      amountKobo: 70000 * 100,
      status: "success",
      settlementStatus: "unsettled",
      reconciliationStatus: "none",
    });

    for (const staleStatus of ["failed", "abandoned", "pending"]) {
      const result = await settleVerifiedPaystackPayment({
        reference: ref,
        verifiedTransaction: {
          reference: ref,
          status: staleStatus,
          amountKobo: 70000 * 100,
          currency: "NGN",
          environment: "test",
          paidAt: null,
          providerTransactionId: "tx-legacy",
        },
      });
      assert.equal(result.outcome, "success_unsettled");
      assert.equal(result.idempotent, true);
      assert.equal(result.reconciliationRequired, false);
      assert.equal(result.reconciliationReason, null);
      assert.equal(result.bookingUpdated, false);
      assert.equal(result.lockReleased, false);
    }

    assert.equal(db.payments[0].status, "success");
    assert.equal(db.payments[0].settlementStatus, "unsettled");
    assert.equal(db.payments[0].reconciliationStatus, "none");
  });
});

// ============================================================================
// REGRESSION 2: startSandboxVerification rejects stale cycle revision drift
// ============================================================================
test("Phase 3 Regression: startSandboxVerification rejects active cycle when identityRevision or accountLifecycleRevision drifted without creating orphaned sessions", async () => {
  const mem = createMemoryEnv();

  await mem.run(
    {
      NODE_ENV: "test",
      ENABLE_VERIFICATION_SANDBOX_DEMO: "true",
    },
    null,
    async (db) => {
      const user = await User.create({
        firstName: "Drift",
        lastName: "Check",
        email: "drift@example.test",
        phone: "+2348000004001",
        password: "hash",
        identityRevision: 2,
        accountLifecycleRevision: 0,
      });

      await VerificationCycle.create({
        user: user._id,
        purpose: "initial",
        status: "active",
        identityRevisionAtStart: 1, // stale compared to user.identityRevision = 2
        accountLifecycleRevisionAtStart: 0,
      });

      const res1 = makeRes();
      await startSandboxVerification(
        { user, body: { method: "nin", consentToDemo: true } },
        res1,
      );
      assert.equal(res1.statusCode, 409);
      assert.equal(res1.body.message, "Verification cycle or account has changed.");
      assert.equal(db.sessions.length, 0, "Must not persist an unrunnable session");
      assert.equal(db.audits.length, 0, "Must not persist a session_created audit event");

      // Also test accountLifecycleRevision drift
      db.cycles[0].identityRevisionAtStart = 2;
      db.users[0].accountLifecycleRevision = 1;

      const res2 = makeRes();
      await startSandboxVerification(
        { user, body: { method: "nin", consentToDemo: true } },
        res2,
      );
      assert.equal(res2.statusCode, 409);
      assert.equal(db.sessions.length, 0);
    },
  );
});

// ============================================================================
// REGRESSION 3: testPhase2bReplicaSet.js fixture schema validation
// ============================================================================
test("Phase 3 Regression: seeded Vehicle/User/Booking/Payment payloads matching testPhase2bReplicaSet pass Mongoose validation", async () => {
  const runTag = "p2b-1700000000000-abcd1234";

  const user = new User({
    firstName: "Phase2B",
    lastName: "CustomerA",
    email: `${runTag}-a@example.test`,
    phone: "+2348000000101",
    password: "hashed-test-password-placeholder",
    role: "customer",
    isActive: true,
  });
  await user.validate();

  const vehicle = new Vehicle({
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
  await vehicle.validate();

  const pickup = new Date(Date.now() + 10 * DAY_MS);
  const ret = new Date(pickup.getTime() + 2 * DAY_MS);
  const booking = new Booking({
    customer: user._id,
    vehicle: vehicle._id,
    rentalPeriod: { pickupAt: pickup, returnAt: ret },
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
  await booking.validate();

  const payment = new Payment({
    booking: booking._id,
    customer: user._id,
    checkoutLock: oid(),
    checkoutLockToken: "tok-phase2b-validation",
    reference: `scouch-test-${runTag}-1`,
    amountKobo: 170000 * 100,
    currency: "NGN",
    provider: "paystack",
    environment: "test",
    status: "initialized",
    initializedAt: new Date(),
    authorizationUrl: "https://checkout.paystack.com/test-race-1",
  });
  await payment.validate();
});
