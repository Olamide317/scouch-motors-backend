import mongoose from "mongoose";

mongoose.set("bufferCommands", false); // Fail fast when MongoDB is disconnected

const DEFAULT_SERVER_SELECTION_TIMEOUT_MS = 30000;
const DEFAULT_PREVIEW_SERVER_SELECTION_TIMEOUT_MS = 3000;
const MIN_SERVER_SELECTION_TIMEOUT_MS = 100;
const MAX_SERVER_SELECTION_TIMEOUT_MS = 300000;

export function isAiStudioPreviewMode() {
  return (
    process.env.AI_STUDIO_PREVIEW === "true" &&
    process.env.NODE_ENV !== "production"
  );
}

export function isDatabaseConnected() {
  return mongoose.connection.readyState === 1;
}

export function resolveServerSelectionTimeoutMs() {
  const rawValue = process.env.MONGO_SERVER_SELECTION_TIMEOUT_MS;

  if (rawValue === undefined || rawValue.trim() === "") {
    return isAiStudioPreviewMode()
      ? DEFAULT_PREVIEW_SERVER_SELECTION_TIMEOUT_MS
      : DEFAULT_SERVER_SELECTION_TIMEOUT_MS;
  }

  const trimmed = rawValue.trim();

  if (!/^\d+$/.test(trimmed)) {
    throw new Error(
      "MONGO_SERVER_SELECTION_TIMEOUT_MS must be a positive integer in milliseconds."
    );
  }

  const parsed = Number(trimmed);

  if (
    !Number.isSafeInteger(parsed) ||
    parsed < MIN_SERVER_SELECTION_TIMEOUT_MS ||
    parsed > MAX_SERVER_SELECTION_TIMEOUT_MS
  ) {
    throw new Error(
      `MONGO_SERVER_SELECTION_TIMEOUT_MS must be between ${MIN_SERVER_SELECTION_TIMEOUT_MS} and ${MAX_SERVER_SELECTION_TIMEOUT_MS} ms.`
    );
  }

  return parsed;
}

const connectDB = async ({ allowOfflineInPreview = true } = {}) => {
  const previewOfflineAllowed =
    allowOfflineInPreview && isAiStudioPreviewMode();

  const serverSelectionTimeoutMS = resolveServerSelectionTimeoutMs();
  const mongoUri = process.env.MONGO_URI?.trim();

  if (!mongoUri) {
    if (previewOfflineAllowed) {
      console.warn(
        "[AI Studio Preview] MONGO_URI is not defined — starting without a MongoDB connection. Database-dependent routes will return HTTP 503."
      );
      return false;
    }

    throw new Error(
      "MONGO_URI is not defined. Set MONGO_URI before starting the application."
    );
  }

  try {
    await mongoose.connect(mongoUri, {
      serverSelectionTimeoutMS,
    });

    console.log(`MongoDB connected: ${mongoose.connection.name}`);
    return true;
  } catch (error) {
    if (previewOfflineAllowed) {
      console.warn(
        `[AI Studio Preview] MongoDB connection failed (${error.message}) — starting without a MongoDB connection. Database-dependent routes will return HTTP 503.`
      );
      return false;
    }

    throw new Error(`MongoDB connection failed: ${error.message}`, {
      cause: error,
    });
  }
};

export default connectDB;