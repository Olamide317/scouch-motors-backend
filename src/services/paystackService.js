const PAYSTACK_API_URL = "https://api.paystack.co";

export const DEFAULT_LOCAL_PAYSTACK_TEST_CALLBACK_URL =
  "http://localhost:5173/payments/test/result";

const LOCAL_CALLBACK_HOSTS = new Set(["localhost", "127.0.0.1"]);

function normalizeCallbackUrlEntry(rawUrl, label) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    throw new Error(`${label} must be a non-empty URL.`);
  }

  let parsed;

  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`${label} is not a valid URL.`);
  }

  if (parsed.username || parsed.password || parsed.hash) {
    throw new Error(
      `${label} must not contain embedded credentials or URL fragments.`,
    );
  }

  const isLocalHost = LOCAL_CALLBACK_HOSTS.has(parsed.hostname);

  if (parsed.protocol === "http:") {
    if (!isLocalHost) {
      throw new Error(
        `${label} must use https:// for non-local hosts.`,
      );
    }
  } else if (parsed.protocol !== "https:") {
    throw new Error(`${label} must use http:// (localhost) or https://.`);
  }

  return `${parsed.origin}${parsed.pathname}${parsed.search}`;
}

export function buildPaystackTestCallbackAllowlist(
  allowlistRaw = process.env.PAYSTACK_TEST_CALLBACK_ALLOWLIST,
) {
  const allowed = new Set([DEFAULT_LOCAL_PAYSTACK_TEST_CALLBACK_URL]);

  if (typeof allowlistRaw === "string" && allowlistRaw.trim()) {
    const entries = allowlistRaw
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);

    for (const entry of entries) {
      allowed.add(
        normalizeCallbackUrlEntry(entry, "PAYSTACK_TEST_CALLBACK_ALLOWLIST entry"),
      );
    }
  }

  return allowed;
}

export function resolvePaystackTestCallbackUrl({
  callbackUrl = process.env.PAYSTACK_TEST_CALLBACK_URL,
  allowlistRaw = process.env.PAYSTACK_TEST_CALLBACK_ALLOWLIST,
  nodeEnv = process.env.NODE_ENV,
} = {}) {
  if (nodeEnv === "production") {
    throw new Error("Paystack test callback configuration is disabled in production.");
  }

  const allowlist = buildPaystackTestCallbackAllowlist(allowlistRaw);

  if (typeof callbackUrl !== "string" || !callbackUrl.trim()) {
    throw new Error("PAYSTACK_TEST_CALLBACK_URL is required.");
  }

  const normalizedCallback = normalizeCallbackUrlEntry(
    callbackUrl,
    "PAYSTACK_TEST_CALLBACK_URL",
  );

  if (!allowlist.has(normalizedCallback)) {
    throw new Error(
      "PAYSTACK_TEST_CALLBACK_URL is not in the permitted callback allowlist.",
    );
  }

  return normalizedCallback;
}

export function validatePaystackTestCallbackConfig() {
  // Always validate explicit allowlist syntax even when demo checkout is off.
  buildPaystackTestCallbackAllowlist();

  const hasCallback = Boolean(process.env.PAYSTACK_TEST_CALLBACK_URL?.trim());
  const testModeActive =
    process.env.NODE_ENV !== "production" &&
    process.env.ENABLE_VERIFICATION_SANDBOX_DEMO === "true" &&
    Boolean(process.env.PAYSTACK_SECRET_KEY?.trim());

  if (hasCallback || testModeActive) {
    return resolvePaystackTestCallbackUrl();
  }

  return null;
}

function getPaystackKey() {
  const key = process.env.PAYSTACK_SECRET_KEY;

  // Development integration only until production
  // merchant eligibility and verification are ready.
  if (process.env.NODE_ENV === "production" || !key?.startsWith("sk_test_")) {
    throw new Error("An authorized Paystack test configuration is required.");
  }

  return key;
}

async function paystackRequest(path, { method = "GET", body } = {}) {
  const response = await fetch(`${PAYSTACK_API_URL}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${getPaystackKey()}`,
      "Content-Type": "application/json",
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(15000),
    redirect: "error",
  });

  if (!response.ok) {
    throw new Error(`Paystack API request failed: HTTP ${response.status}`);
  }

  const result = await response.json();

  if (result?.status !== true || !result.data) {
    throw new Error("Invalid Paystack API response");
  }

  return result.data;
}

export async function initializePaystackTransaction({
  email,
  amountKobo,
  reference,
}) {
  if (typeof email !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error("Valid customer email required");
  }

  if (!Number.isSafeInteger(amountKobo) || amountKobo <= 0) {
    throw new Error("Invalid payment amount");
  }

  if (typeof reference !== "string" || !/^[A-Za-z0-9.=-]+$/.test(reference)) {
    throw new Error("Invalid payment reference");
  }

  const callbackUrl = resolvePaystackTestCallbackUrl();

  const data = await paystackRequest("/transaction/initialize", {
    method: "POST",
    body: {
      email,
      amount: String(amountKobo),
      currency: "NGN",
      reference,
      callback_url: callbackUrl,
    },
  });

  if (
    data.reference !== reference ||
    typeof data.authorization_url !== "string" ||
    new URL(data.authorization_url).hostname !== "checkout.paystack.com"
  ) {
    throw new Error("Invalid Paystack checkout response");
  }

  return {
    reference: data.reference,
    authorizationUrl: data.authorization_url,
    accessCode: data.access_code,
    environment: "test",
  };
}

export async function verifyPaystackTransaction(reference) {
  if (typeof reference !== "string" || !/^[A-Za-z0-9.=-]+$/.test(reference)) {
    throw new Error("Invalid payment reference");
  }

  const data = await paystackRequest(
    `/transaction/verify/${encodeURIComponent(reference)}`,
  );

  if (data.reference !== reference || data.domain !== "test") {
    throw new Error("Unexpected Paystack transaction");
  }

  return {
    reference: data.reference,
    status: data.status,
    amountKobo: data.amount,
    currency: data.currency,
    environment: data.domain,
    paidAt: data.paid_at ?? null,
    providerTransactionId:
      data.id !== undefined && data.id !== null ? String(data.id) : null,
  };
}
