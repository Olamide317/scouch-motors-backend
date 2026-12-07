import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";

import BusinessSettings from "../../../models/BusinessSettings.js";
import VerificationSession from "../models/VerificationSession.js";
import VerificationCycle from "../models/VerificationCycle.js";
import VerificationAuditEvent from "../models/VerificationAuditEvent.js";
import {
  SANDBOX_DEMO_CONSENT_VERSION,
  evaluateSandboxMatchRules,
  evaluateSandboxEligibility,
  evaluateCheckoutVerificationEligibility,
} from "../services/sandboxEligibilityService.js";
import {
  STALE_PROCESSING_TIMEOUT_MS,
  assessSandboxRetryPolicy,
  recoverStaleProcessingSession,
} from "../controllers/verificationController.js";
import {
  assertSessionTransition,
  assertSandboxSessionTransition,
} from "../services/stateRules.js";

const oid = () => new mongoose.Types.ObjectId();

function makeUser(overrides = {}) {
  return {
    _id: oid(),
    isActive: true,
    accountStatus: "active",
    identityRevision: 2,
    accountLifecycleRevision: 1,
    ...overrides,
  };
}

function makeCycle(userId, overrides = {}) {
  return {
    _id: oid(),
    user: userId,
    status: "active",
    policyVersion: 1,
    maxIncorrectSubmissions: 3,
    incorrectAttemptsUsed: 0,
    extraAttemptsGranted: 0,
    identityRevisionAtStart: 2,
    accountLifecycleRevisionAtStart: 1,
    ...overrides,
  };
}

function makeSession(userId, cycleId, overrides = {}) {
  return {
    _id: oid(),
    user: userId,
    cycle: cycleId,
    status: "sandbox_matched",
    method: "nin",
    provider: "ninja",
    consentVersion: SANDBOX_DEMO_CONSENT_VERSION,
    consentedAt: new Date(Date.now() - 10_000),
    consentWithdrawnAt: null,
    identityRevisionAtStart: 2,
    accountLifecycleRevisionAtStart: 1,
    stateVersion: 1,
    updatedAt: new Date(Date.now() - 120_000),
    ...overrides,
  };
}

// ========================================
// SANDBOX ELIGIBILITY RULES
// ========================================

test("evaluateSandboxMatchRules accepts valid sandbox_matched session without satisfying real verification", () => {
  const user = makeUser();
  const cycle = makeCycle(user._id);
  const session = makeSession(user._id, cycle._id);

  const result = evaluateSandboxMatchRules({
    user,
    latestSession: session,
    cycle,
    identityVerificationRequired: true,
    nodeEnv: "development",
    sandboxDemoFlag: "true",
  });

  assert.equal(result.eligible, true);
  assert.equal(result.mode, "sandbox_demo");
  assert.equal(result.verificationStatus, "sandbox_matched");
  assert.equal(result.sandbox, true);
  assert.equal(result.realVerificationSatisfied, false);
  assert.equal(result.sessionId, String(session._id));
  assert.equal(result.cycleId, String(cycle._id));
});

test("evaluateSandboxMatchRules blocks sandbox in production and when demo flag is off", () => {
  const user = makeUser();
  const cycle = makeCycle(user._id);
  const session = makeSession(user._id, cycle._id);

  const prodResult = evaluateSandboxMatchRules({
    user,
    latestSession: session,
    cycle,
    nodeEnv: "production",
    sandboxDemoFlag: "true",
  });
  assert.equal(prodResult.eligible, false);
  assert.equal(prodResult.reason, "production_sandbox_disabled");

  const offResult = evaluateSandboxMatchRules({
    user,
    latestSession: session,
    cycle,
    nodeEnv: "development",
    sandboxDemoFlag: "false",
  });
  assert.equal(offResult.eligible, false);
  assert.equal(offResult.reason, "sandbox_demo_disabled");
});

test("evaluateSandboxMatchRules returns explicit not_required when policy disables verification", () => {
  const user = makeUser();

  const result = evaluateSandboxMatchRules({
    user,
    latestSession: null,
    cycle: null,
    identityVerificationRequired: false,
    nodeEnv: "production",
    sandboxDemoFlag: "false",
  });

  assert.equal(result.eligible, true);
  assert.equal(result.mode, "not_required");
  assert.equal(result.verificationStatus, "not_required");
  assert.equal(result.realVerificationSatisfied, false);
});

test("evaluateSandboxMatchRules rejects account unavailable, wrong user, wrong status, bad consent, inactive cycle, and revision drift", () => {
  const user = makeUser();
  const cycle = makeCycle(user._id);
  const session = makeSession(user._id, cycle._id);

  const base = {
    user,
    latestSession: session,
    cycle,
    identityVerificationRequired: true,
    nodeEnv: "test",
    sandboxDemoFlag: "true",
  };

  assert.equal(
    evaluateSandboxMatchRules({ ...base, user: makeUser({ isActive: false }) }).reason,
    "account_unavailable",
  );
  assert.equal(
    evaluateSandboxMatchRules({ ...base, user: makeUser({ accountStatus: "suspended" }) }).reason,
    "account_unavailable",
  );
  assert.equal(
    evaluateSandboxMatchRules({ ...base, latestSession: makeSession(oid(), cycle._id) }).reason,
    "session_user_mismatch",
  );
  assert.equal(
    evaluateSandboxMatchRules({ ...base, latestSession: makeSession(user._id, cycle._id, { status: "sandbox_review" }) }).reason,
    "session_not_sandbox_matched",
  );
  assert.equal(
    evaluateSandboxMatchRules({ ...base, latestSession: makeSession(user._id, cycle._id, { consentVersion: "wrong-v1" }) }).reason,
    "invalid_or_withdrawn_consent",
  );
  assert.equal(
    evaluateSandboxMatchRules({ ...base, latestSession: makeSession(user._id, cycle._id, { consentWithdrawnAt: new Date() }) }).reason,
    "invalid_or_withdrawn_consent",
  );
  assert.equal(
    evaluateSandboxMatchRules({ ...base, cycle: makeCycle(user._id) }).reason,
    "cycle_not_found",
  );
  assert.equal(
    evaluateSandboxMatchRules({ ...base, cycle: makeCycle(user._id, { _id: cycle._id, status: "exhausted" }) }).reason,
    "cycle_not_active",
  );
  assert.equal(
    evaluateSandboxMatchRules({ ...base, cycle: makeCycle(user._id, { _id: cycle._id, status: "verified" }) }).reason,
    "cycle_not_active",
  );
  // Session revision drift
  assert.equal(
    evaluateSandboxMatchRules({ ...base, latestSession: makeSession(user._id, cycle._id, { identityRevisionAtStart: 1 }) }).reason,
    "identity_revision_changed",
  );
  // Cycle revision drift
  assert.equal(
    evaluateSandboxMatchRules({ ...base, cycle: makeCycle(user._id, { _id: cycle._id, identityRevisionAtStart: 1 }) }).reason,
    "identity_revision_changed",
  );
  // Lifecycle revision drift (session & cycle)
  assert.equal(
    evaluateSandboxMatchRules({ ...base, latestSession: makeSession(user._id, cycle._id, { accountLifecycleRevisionAtStart: 0 }) }).reason,
    "account_lifecycle_revision_changed",
  );
  assert.equal(
    evaluateSandboxMatchRules({ ...base, cycle: makeCycle(user._id, { _id: cycle._id, accountLifecycleRevisionAtStart: 0 }) }).reason,
    "account_lifecycle_revision_changed",
  );
});

test("evaluateSandboxEligibility forwards supplied MongoDB session to all queries", async () => {
  const prevNodeEnv = process.env.NODE_ENV;
  const prevFlag = process.env.ENABLE_VERIFICATION_SANDBOX_DEMO;
  const origSettings = BusinessSettings.findOne;
  const origSession = VerificationSession.findOne;
  const origCycle = VerificationCycle.findOne;

  const user = makeUser();
  const cycle = makeCycle(user._id);
  const verSession = makeSession(user._id, cycle._id);
  const fakeDbSession = { id: "tx-session-1" };
  const receivedSessions = [];

  const chainable = (value) => ({
    sort() { return this; },
    select() { return this; },
    session(s) { receivedSessions.push(s); return this; },
    lean: async () => value,
  });

  try {
    process.env.NODE_ENV = "test";
    process.env.ENABLE_VERIFICATION_SANDBOX_DEMO = "true";

    BusinessSettings.findOne = () =>
      chainable({ verificationPolicy: { identityVerificationRequired: true } });
    VerificationSession.findOne = () => chainable(verSession);
    VerificationCycle.findOne = () => chainable(cycle);

    const res = await evaluateSandboxEligibility({
      user,
      dbSession: fakeDbSession,
    });

    assert.equal(res.eligible, true);
    assert.equal(res.verificationStatus, "sandbox_matched");
    assert.equal(receivedSessions.length, 3);
    assert.ok(receivedSessions.every((s) => s === fakeDbSession));

    // Genuine approved verification bypasses sandbox flags & remains realVerificationSatisfied
    process.env.NODE_ENV = "production";
    process.env.ENABLE_VERIFICATION_SANDBOX_DEMO = "false";
    const approved = await evaluateCheckoutVerificationEligibility({
      user,
      bookingVerificationStatus: "approved",
      dbSession: fakeDbSession,
    });
    assert.equal(approved.eligible, true);
    assert.equal(approved.verificationStatus, "approved");
    assert.equal(approved.realVerificationSatisfied, true);
  } finally {
    process.env.NODE_ENV = prevNodeEnv;
    process.env.ENABLE_VERIFICATION_SANDBOX_DEMO = prevFlag;
    BusinessSettings.findOne = origSettings;
    VerificationSession.findOne = origSession;
    VerificationCycle.findOne = origCycle;
  }
});

// ========================================
// RETRY POLICY & ATTEMPT LIMITS
// ========================================

test("assessSandboxRetryPolicy enforces attempt limits and preserves review outcomes", () => {
  const userId = oid();
  const activeCycle = makeCycle(userId, { incorrectAttemptsUsed: 1 });

  assert.equal(
    assessSandboxRetryPolicy({ sessionStatus: "sandbox_error", cycle: activeCycle }).allowed,
    true,
  );
  assert.equal(
    assessSandboxRetryPolicy({ sessionStatus: "sandbox_mismatch", cycle: activeCycle }).allowed,
    true,
  );
  assert.equal(
    assessSandboxRetryPolicy({ sessionStatus: "sandbox_not_found", cycle: activeCycle }).allowed,
    false,
  );
  assert.equal(
    assessSandboxRetryPolicy({ sessionStatus: "sandbox_review", cycle: activeCycle }).allowed,
    false,
  );
  assert.equal(
    assessSandboxRetryPolicy({ sessionStatus: "sandbox_matched", cycle: activeCycle }).allowed,
    false,
  );
  assert.equal(
    assessSandboxRetryPolicy({ sessionStatus: "cancelled", cycle: activeCycle }).allowed,
    true,
  );
  assert.equal(
    assessSandboxRetryPolicy({ sessionStatus: "incorrect_credentials", cycle: activeCycle }).allowed,
    true,
  );

  // At attempt limit: blocks even retryable outcomes
  const limitReachedCycle = makeCycle(userId, {
    status: "active",
    maxIncorrectSubmissions: 3,
    incorrectAttemptsUsed: 3,
  });
  const limitRes = assessSandboxRetryPolicy({
    sessionStatus: "sandbox_error",
    cycle: limitReachedCycle,
  });
  assert.equal(limitRes.allowed, false);
  assert.equal(limitRes.reason, "attempt_limit_reached");

  // Extra admin-granted attempt allows retry again
  const extendedCycle = makeCycle(userId, {
    status: "active",
    maxIncorrectSubmissions: 3,
    incorrectAttemptsUsed: 3,
    extraAttemptsGranted: 1,
  });
  assert.equal(
    assessSandboxRetryPolicy({ sessionStatus: "sandbox_error", cycle: extendedCycle }).allowed,
    true,
  );

  // Exhausted cycle blocks retry
  const exhaustedCycle = makeCycle(userId, { status: "exhausted", incorrectAttemptsUsed: 3 });
  assert.equal(
    assessSandboxRetryPolicy({ sessionStatus: "sandbox_error", cycle: exhaustedCycle }).allowed,
    false,
  );
});

// ========================================
// STALE PROCESSING RECOVERY
// ========================================

test("STALE_PROCESSING_TIMEOUT_MS exceeds Ninja 15s provider request timeout", () => {
  assert.ok(STALE_PROCESSING_TIMEOUT_MS > 15_000);
});

test("recoverStaleProcessingSession skips fresh sessions and atomically recovers stale ones with audit event", async () => {
  const origUpdate = VerificationSession.findOneAndUpdate;
  const origAudit = VerificationAuditEvent.create;

  const userId = oid();
  const cycle = makeCycle(userId);
  const now = new Date();

  try {
    let updateCalled = false;
    VerificationSession.findOneAndUpdate = async () => {
      updateCalled = true;
      return null;
    };

    const freshSession = makeSession(userId, cycle._id, {
      status: "processing",
      updatedAt: new Date(now.getTime() - 10_000),
    });

    const freshRes = await recoverStaleProcessingSession({
      sessionRecord: freshSession,
      cycle,
      now,
    });
    assert.equal(freshRes.recovered, false);
    assert.equal(updateCalled, false);

    // Stale session recovered with stateVersion check & increment + audit log
    const staleSession = makeSession(userId, cycle._id, {
      status: "processing",
      stateVersion: 4,
      updatedAt: new Date(now.getTime() - STALE_PROCESSING_TIMEOUT_MS - 1_000),
    });

    let capturedFilter = null;
    let capturedUpdate = null;
    let capturedAudit = null;

    VerificationSession.findOneAndUpdate = async (filter, update) => {
      capturedFilter = filter;
      capturedUpdate = update;
      return { ...staleSession, status: "sandbox_error", stateVersion: 5 };
    };
    VerificationAuditEvent.create = async (docs) => {
      capturedAudit = docs[0];
      return docs;
    };

    const staleRes = await recoverStaleProcessingSession({
      sessionRecord: staleSession,
      cycle,
      now,
    });

    assert.equal(staleRes.recovered, true);
    assert.equal(staleRes.session.status, "sandbox_error");
    assert.equal(staleRes.session.stateVersion, 5);
    assert.equal(capturedFilter.status, "processing");
    assert.equal(capturedFilter.stateVersion, 4);
    assert.ok(capturedFilter.updatedAt.$lte instanceof Date);
    assert.equal(capturedUpdate.$set.status, "sandbox_error");
    assert.equal(capturedUpdate.$inc.stateVersion, 1);
    assert.equal(capturedAudit.details.reasonCode, "stale_processing_recovered");
    assert.equal(capturedAudit.details.previousStatus, "processing");
    assert.equal(capturedAudit.details.nextStatus, "sandbox_error");

    // Concurrent finalization prevents overwrite & duplicate audit event
    capturedAudit = null;
    VerificationSession.findOneAndUpdate = async () => null;
    const concurrentRes = await recoverStaleProcessingSession({
      sessionRecord: staleSession,
      cycle,
      now,
    });
    assert.equal(concurrentRes.recovered, false);
    assert.equal(concurrentRes.concurrentChange, true);
    assert.equal(capturedAudit, null);
  } finally {
    VerificationSession.findOneAndUpdate = origUpdate;
    VerificationAuditEvent.create = origAudit;
  }
});

// ========================================
// STATE RULES ALIGNMENT
// ========================================

test("stateRules align with direct created -> processing and sandbox terminal outcomes", () => {
  assert.equal(assertSessionTransition("created", "processing"), true);
  assert.throws(
    () => assertSessionTransition("processing", "sandbox_matched"),
    /Invalid VerificationSession transition/,
  );
  assert.throws(
    () => assertSessionTransition("sandbox_matched", "created"),
    /Invalid VerificationSession transition/,
  );

  assert.equal(assertSandboxSessionTransition("created", "processing"), true);
  for (const outcome of [
    "sandbox_matched",
    "sandbox_mismatch",
    "sandbox_not_found",
    "sandbox_review",
    "sandbox_error",
  ]) {
    assert.equal(assertSandboxSessionTransition("processing", outcome), true);
    assert.throws(
      () => assertSandboxSessionTransition(outcome, "processing"),
      /Invalid SandboxVerificationSession transition/,
    );
  }
});
