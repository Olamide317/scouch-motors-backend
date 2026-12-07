import BusinessSettings from "../../../models/BusinessSettings.js";
import VerificationSession from "../models/VerificationSession.js";
import VerificationCycle from "../models/VerificationCycle.js";

export const SANDBOX_DEMO_CONSENT_VERSION = "scouch-sandbox-demo-v1";

export function isSandboxVerificationDemoEnabled(env = process.env) {
  return (
    env.NODE_ENV !== "production" &&
    env.ENABLE_VERIFICATION_SANDBOX_DEMO === "true"
  );
}

function isActiveUser(user) {
  return Boolean(
    user &&
      user._id &&
      user.isActive !== false &&
      (!user.accountStatus || user.accountStatus === "active"),
  );
}

function attachSession(query, dbSession) {
  return dbSession ? query.session(dbSession) : query;
}

function buildEligibilityResult({
  eligible,
  mode,
  verificationStatus,
  reason,
  sandbox = false,
  realVerificationSatisfied = false,
  sessionId = null,
  cycleId = null,
}) {
  return {
    eligible,
    mode,
    verificationStatus,
    reason,
    sandbox,
    realVerificationSatisfied,
    sessionId,
    cycleId,
  };
}

/**
 * Pure evaluator for sandbox demo verification eligibility rules.
 *
 * Sandbox matches never satisfy real production identity verification.
 */
export function evaluateSandboxMatchRules({
  user,
  latestSession,
  cycle,
  identityVerificationRequired = true,
  nodeEnv = process.env.NODE_ENV,
  sandboxDemoFlag = process.env.ENABLE_VERIFICATION_SANDBOX_DEMO,
}) {
  if (!isActiveUser(user)) {
    return buildEligibilityResult({
      eligible: false,
      mode: "none",
      verificationStatus: null,
      reason: "account_unavailable",
    });
  }

  if (identityVerificationRequired === false) {
    return buildEligibilityResult({
      eligible: true,
      mode: "not_required",
      verificationStatus: "not_required",
      reason: "verification_not_required",
      sandbox: false,
      realVerificationSatisfied: false,
    });
  }

  if (nodeEnv === "production") {
    return buildEligibilityResult({
      eligible: false,
      mode: "none",
      verificationStatus: null,
      reason: "production_sandbox_disabled",
    });
  }

  if (sandboxDemoFlag !== "true") {
    return buildEligibilityResult({
      eligible: false,
      mode: "none",
      verificationStatus: null,
      reason: "sandbox_demo_disabled",
    });
  }

  if (!latestSession) {
    return buildEligibilityResult({
      eligible: false,
      mode: "none",
      verificationStatus: null,
      reason: "no_verification_session",
    });
  }

  if (String(latestSession.user) !== String(user._id)) {
    return buildEligibilityResult({
      eligible: false,
      mode: "none",
      verificationStatus: null,
      reason: "session_user_mismatch",
    });
  }

  if (latestSession.status !== "sandbox_matched") {
    return buildEligibilityResult({
      eligible: false,
      mode: "none",
      verificationStatus: null,
      reason: "session_not_sandbox_matched",
    });
  }

  if (latestSession.method !== "nin" || latestSession.provider !== "ninja") {
    return buildEligibilityResult({
      eligible: false,
      mode: "none",
      verificationStatus: null,
      reason: "invalid_sandbox_provider_or_method",
    });
  }

  if (
    latestSession.consentVersion !== SANDBOX_DEMO_CONSENT_VERSION ||
    !latestSession.consentedAt ||
    latestSession.consentWithdrawnAt
  ) {
    return buildEligibilityResult({
      eligible: false,
      mode: "none",
      verificationStatus: null,
      reason: "invalid_or_withdrawn_consent",
    });
  }

  if (
    !cycle ||
    String(cycle._id) !== String(latestSession.cycle) ||
    String(cycle.user) !== String(user._id)
  ) {
    return buildEligibilityResult({
      eligible: false,
      mode: "none",
      verificationStatus: null,
      reason: "cycle_not_found",
    });
  }

  if (cycle.status !== "active") {
    return buildEligibilityResult({
      eligible: false,
      mode: "none",
      verificationStatus: null,
      reason: "cycle_not_active",
    });
  }

  const currentIdentityRevision = user.identityRevision ?? 0;
  const currentLifecycleRevision = user.accountLifecycleRevision ?? 0;

  if (
    latestSession.identityRevisionAtStart !== currentIdentityRevision ||
    cycle.identityRevisionAtStart !== currentIdentityRevision
  ) {
    return buildEligibilityResult({
      eligible: false,
      mode: "none",
      verificationStatus: null,
      reason: "identity_revision_changed",
    });
  }

  if (
    latestSession.accountLifecycleRevisionAtStart !==
      currentLifecycleRevision ||
    cycle.accountLifecycleRevisionAtStart !== currentLifecycleRevision
  ) {
    return buildEligibilityResult({
      eligible: false,
      mode: "none",
      verificationStatus: null,
      reason: "account_lifecycle_revision_changed",
    });
  }

  return buildEligibilityResult({
    eligible: true,
    mode: "sandbox_demo",
    verificationStatus: "sandbox_matched",
    reason: "sandbox_matched",
    sandbox: true,
    realVerificationSatisfied: false,
    sessionId: String(latestSession._id),
    cycleId: String(cycle._id),
  });
}

/**
 * Evaluates whether a customer currently holds a valid Ninja sandbox demo
 * verification match (or whether policy disables required verification).
 *
 * Uses the provided MongoDB session for all reads when run inside a transaction.
 */
export async function evaluateSandboxEligibility({
  user,
  dbSession = null,
}) {
  if (!isActiveUser(user)) {
    return buildEligibilityResult({
      eligible: false,
      mode: "none",
      verificationStatus: null,
      reason: "account_unavailable",
    });
  }

  const settings = await attachSession(
    BusinessSettings.findOne({ key: "primary" }).select(
      "verificationPolicy.identityVerificationRequired",
    ),
    dbSession,
  ).lean();

  const identityVerificationRequired =
    settings?.verificationPolicy?.identityVerificationRequired ?? true;

  if (identityVerificationRequired === false) {
    return buildEligibilityResult({
      eligible: true,
      mode: "not_required",
      verificationStatus: "not_required",
      reason: "verification_not_required",
      sandbox: false,
      realVerificationSatisfied: false,
    });
  }

  if (process.env.NODE_ENV === "production") {
    return buildEligibilityResult({
      eligible: false,
      mode: "none",
      verificationStatus: null,
      reason: "production_sandbox_disabled",
    });
  }

  if (process.env.ENABLE_VERIFICATION_SANDBOX_DEMO !== "true") {
    return buildEligibilityResult({
      eligible: false,
      mode: "none",
      verificationStatus: null,
      reason: "sandbox_demo_disabled",
    });
  }

  const latestSession = await attachSession(
    VerificationSession.findOne({ user: user._id })
      .sort({ createdAt: -1, _id: -1 })
      .select(
        "_id user cycle status method provider consentVersion " +
          "consentedAt consentWithdrawnAt " +
          "identityRevisionAtStart accountLifecycleRevisionAtStart",
      ),
    dbSession,
  ).lean();

  const cycle = latestSession?.cycle
    ? await attachSession(
        VerificationCycle.findOne({
          _id: latestSession.cycle,
          user: user._id,
        }).select(
          "_id user status identityRevisionAtStart accountLifecycleRevisionAtStart",
        ),
        dbSession,
      ).lean()
    : null;

  return evaluateSandboxMatchRules({
    user,
    latestSession,
    cycle,
    identityVerificationRequired,
  });
}

/**
 * Evaluates checkout identity eligibility for a booking:
 * 1. Rejects unavailable accounts.
 * 2. Preserves genuine "approved" booking verification status.
 * 3. Delegates to BusinessSettings policy & sandbox eligibility helper.
 *
 * Synthetic sandbox matches return verificationStatus: "sandbox_matched"
 * and never promote a booking to real "approved" verification.
 */
export async function evaluateCheckoutVerificationEligibility({
  user,
  bookingVerificationStatus = null,
  dbSession = null,
}) {
  if (!isActiveUser(user)) {
    return buildEligibilityResult({
      eligible: false,
      mode: "none",
      verificationStatus: null,
      reason: "account_unavailable",
    });
  }

  if (bookingVerificationStatus === "approved") {
    return buildEligibilityResult({
      eligible: true,
      mode: "approved",
      verificationStatus: "approved",
      reason: "verified_approved",
      sandbox: false,
      realVerificationSatisfied: true,
    });
  }

  return evaluateSandboxEligibility({ user, dbSession });
}
