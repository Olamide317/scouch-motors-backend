import { randomUUID } from "node:crypto";
import mongoose from "mongoose";

import Vehicle from "../models/Vehicle.js";
import VehicleImageCleanupJob from "../models/VehicleImageCleanupJob.js";
import cloudinary, { isCloudinaryConfigured } from "../config/cloudinary.js";

const WORKER_INTERVAL_MS = 60 * 1000;
const LEASE_DURATION_MS = 5 * 60 * 1000;
const QUEUED_GRACE_PERIOD_MS = 15 * 60 * 1000;
const ASSET_STILL_REFERENCED_REASON =
  "The image is still referenced by a vehicle.";

const BASE_BACKOFF_MS = 30 * 1000;
const MAX_BACKOFF_MS = 6 * 60 * 60 * 1000;

const MAX_JOBS_PER_RUN = 5;
const STALE_QUEUE_BATCH_SIZE = 20;

let workerTimer = null;
let workerIsRunning = false;
let loggedCloudinaryPause = false;

function getExpectedPublicIdPrefix(vehicleId) {
  return `scouch-motors/vehicles/${vehicleId}/`;
}

function getErrorMessage(error) {
  return String(error?.message || error || "Unknown cleanup error").slice(
    0,
    1000,
  );
}

// Check every vehicle, including inactive vehicles.
// An asset must not be deleted while any vehicle still references it.
async function isAssetStillReferenced(job) {
  const vehicle = await Vehicle.exists({
    $or: [
      { images: job.imageUrl },
      { "imageAssets.url": job.imageUrl },
      { "imageAssets.publicId": job.publicId },
    ],
  });

  return Boolean(vehicle);
}

// Save the job before removing the image from the vehicle.
// The worker ignores queued jobs until the controller activates them.
export async function queueVehicleImageCleanupJob({
  vehicleId,
  imageUrl,
  publicId,
}) {
  if (!isCloudinaryConfigured) {
    throw new Error(
      "Cloudinary is not configured; cannot create a vehicle image cleanup job.",
    );
  }

  if (
    typeof vehicleId !== "string" ||
    !/^[a-fA-F0-9]{24}$/.test(vehicleId) ||
    typeof imageUrl !== "string" ||
    !imageUrl.startsWith("https://") ||
    imageUrl.length > 2048 ||
    typeof publicId !== "string" ||
    !publicId
  ) {
    throw new Error("Invalid vehicle image cleanup details.");
  }

  const expectedPrefix = getExpectedPublicIdPrefix(vehicleId);

  if (!publicId.startsWith(expectedPrefix)) {
    throw new Error("Cloudinary public ID does not belong to this vehicle.");
  }

  const existingJob = await VehicleImageCleanupJob.findOne({ publicId });

  if (existingJob) {
    if (["cancelled", "failed"].includes(existingJob.status)) {
      const requeuedJob = await VehicleImageCleanupJob.findOneAndUpdate(
        {
          _id: existingJob._id,
          status: { $in: ["cancelled", "failed"] },
        },
        {
          $set: {
            vehicleId,
            imageUrl,
            status: "queued",
            attempts: 0,
            nextAttemptAt: new Date(),
            leaseUntil: null,
            leaseToken: null,
            lastError: "",
            completedAt: null,
          },
        },
        { returnDocument: "after" },
      );

      if (requeuedJob) {
        return requeuedJob;
      }

      return VehicleImageCleanupJob.findById(existingJob._id);
    }

    return existingJob;
  }

  try {
    return await VehicleImageCleanupJob.create({
      vehicleId,
      imageUrl,
      publicId,
      status: "queued",
    });
  } catch (error) {
    // Another request may have created this job concurrently.
    if (error.code === 11000) {
      const duplicateJob = await VehicleImageCleanupJob.findOne({ publicId });

      if (duplicateJob) {
        return duplicateJob;
      }
    }

    throw error;
  }
}

// Called only after the vehicle's image reference has been removed.
export async function activateVehicleImageCleanupJob(jobId) {
  const job = await VehicleImageCleanupJob.findOneAndUpdate(
    {
      _id: jobId,
      $or: [
        { status: "queued" },
        {
          status: "cancelled",
          lastError: ASSET_STILL_REFERENCED_REASON,
        },
      ],
    },
    {
      $set: {
        status: "pending",
        nextAttemptAt: new Date(),
        leaseUntil: null,
        leaseToken: null,
        lastError: "",
      },
    },
    { returnDocument: "after" },
  );

  if (job) {
    return job;
  }

  // Another worker may already have activated or completed the job.
  const existingJob = await VehicleImageCleanupJob.findById(jobId);

  if (
    existingJob &&
    ["pending", "processing", "completed"].includes(existingJob.status)
  ) {
    return existingJob;
  }

  throw new Error("Unable to activate the vehicle image cleanup job.");
}

// Called when the vehicle update fails.
export async function cancelVehicleImageCleanupJob(jobId) {
  return VehicleImageCleanupJob.updateOne(
    {
      _id: jobId,
      status: "queued",
    },
    {
      $set: {
        status: "cancelled",
        leaseUntil: null,
        leaseToken: null,
        lastError: "Vehicle image removal was not completed.",
      },
    },
  );
}

// Recover jobs left queued if the server stopped between
// saving the job and updating the vehicle.
async function recoverStaleQueuedJobs() {
  const now = new Date();
  const cutoff = new Date(now.getTime() - QUEUED_GRACE_PERIOD_MS);

  const jobs = await VehicleImageCleanupJob.find({
    $or: [
      {
        status: "queued",
        nextAttemptAt: { $lte: cutoff },
      },
      {
        status: "cancelled",
        lastError: ASSET_STILL_REFERENCED_REASON,
        nextAttemptAt: { $lte: now },
      },
    ],
  })
    .select("vehicleId imageUrl publicId status nextAttemptAt")
    .sort({ nextAttemptAt: 1, createdAt: 1 })
    .limit(STALE_QUEUE_BATCH_SIZE)
    .lean();

  for (const job of jobs) {
    const stillReferenced = await isAssetStillReferenced(job);

    const eligibilityCutoff = job.status === "queued" ? cutoff : now;

    // Only update the job if it is still in the state we inspected.
    // This prevents competing recovery workers from overwriting
    // a newer activation or status change.
    const jobFilter = {
      _id: job._id,
      status: job.status,
      nextAttemptAt: {
        $eq: job.nextAttemptAt,
        $lte: eligibilityCutoff,
      },
    };

    if (job.status === "cancelled") {
      jobFilter.lastError = ASSET_STILL_REFERENCED_REASON;
    }

    if (stillReferenced) {
      await VehicleImageCleanupJob.updateOne(jobFilter, {
        $set: {
          status: "cancelled",
          lastError: ASSET_STILL_REFERENCED_REASON,
          nextAttemptAt: new Date(Date.now() + QUEUED_GRACE_PERIOD_MS),
        },
      });

      continue;
    }

    await VehicleImageCleanupJob.updateOne(jobFilter, {
      $set: {
        status: "pending",
        nextAttemptAt: new Date(),
        lastError: "",
        leaseUntil: null,
        leaseToken: null,
      },
    });
  }
}

// Mark expired jobs as failed when they have exhausted their attempts.
async function failExhaustedJobs(now) {
  await VehicleImageCleanupJob.updateMany(
    {
      status: "processing",
      leaseUntil: { $lte: now },
      $expr: {
        $gte: ["$attempts", "$maxAttempts"],
      },
    },
    {
      $set: {
        status: "failed",
        leaseUntil: null,
        leaseToken: null,
        lastError: "Maximum cleanup attempts reached.",
      },
    },
  );
}

// Atomically claim one job. The lease prevents two workers
// from processing the same job simultaneously.
async function claimNextJob() {
  const now = new Date();
  const leaseToken = randomUUID();

  return VehicleImageCleanupJob.findOneAndUpdate(
    {
      $expr: {
        $lt: ["$attempts", "$maxAttempts"],
      },
      $or: [
        {
          status: "pending",
          nextAttemptAt: { $lte: now },
        },
        {
          status: "processing",
          leaseUntil: { $lte: now },
        },
      ],
    },
    {
      $set: {
        status: "processing",
        leaseToken,
        leaseUntil: new Date(now.getTime() + LEASE_DURATION_MS),
        lastError: "",
      },
      $inc: {
        attempts: 1,
      },
    },
    {
      returnDocument: "after",
      sort: {
        nextAttemptAt: 1,
        createdAt: 1,
      },
    },
  ).select("+leaseToken");
}

async function markJobCancelled(job, leaseToken, reason) {
  await VehicleImageCleanupJob.updateOne(
    {
      _id: job._id,
      status: "processing",
      leaseToken,
    },
    {
      $set: {
        status: "cancelled",
        leaseUntil: null,
        leaseToken: null,
        lastError: reason,
      },
    },
  );
}

async function markJobCompleted(job, leaseToken) {
  const updated = await VehicleImageCleanupJob.updateOne(
    {
      _id: job._id,
      status: "processing",
      leaseToken,
    },
    {
      $set: {
        status: "completed",
        completedAt: new Date(),
        leaseUntil: null,
        leaseToken: null,
        lastError: "",
      },
    },
  );

  if (updated.modifiedCount === 0) {
    console.warn(
      "Cloudinary cleanup completed, but the job lease was no longer owned:",
      job._id.toString(),
    );
  }
}

async function recordJobFailure(job, leaseToken, error) {
  const attempts = job.attempts;
  const maxAttempts = job.maxAttempts;
  const isFinalAttempt = attempts >= maxAttempts;

  const backoffMs = Math.min(
    BASE_BACKOFF_MS * 2 ** Math.max(attempts - 1, 0),
    MAX_BACKOFF_MS,
  );

  await VehicleImageCleanupJob.updateOne(
    {
      _id: job._id,
      status: "processing",
      leaseToken,
    },
    {
      $set: {
        status: isFinalAttempt ? "failed" : "pending",
        nextAttemptAt: isFinalAttempt
          ? job.nextAttemptAt
          : new Date(Date.now() + backoffMs),
        leaseUntil: null,
        leaseToken: null,
        lastError: getErrorMessage(error),
      },
    },
  );

  if (isFinalAttempt) {
    console.error(
      "Vehicle image cleanup permanently failed:",
      job.publicId,
      getErrorMessage(error),
    );
  } else {
    console.warn(
      "Vehicle image cleanup failed; retry scheduled:",
      job.publicId,
      getErrorMessage(error),
    );
  }
}

async function processCleanupJob(job) {
  const leaseToken = job.leaseToken;
  const expectedPrefix = getExpectedPublicIdPrefix(job.vehicleId.toString());

  try {
    if (!job.publicId.startsWith(expectedPrefix)) {
      await markJobCancelled(
        job,
        leaseToken,
        "Cloudinary public ID failed the vehicle-folder safety check.",
      );

      return;
    }

    // A final safety check immediately before contacting Cloudinary.
    const stillReferenced = await isAssetStillReferenced(job);

    if (stillReferenced) {
      await markJobCancelled(job, leaseToken, ASSET_STILL_REFERENCED_REASON);

      return;
    }

    const result = await cloudinary.uploader.destroy(job.publicId, {
      resource_type: "image",
      invalidate: true,
    });

    // "not found" is also successful from a cleanup perspective:
    // the Cloudinary asset is already absent.
    if (result?.result !== "ok" && result?.result !== "not found") {
      throw new Error(
        `Unexpected Cloudinary response: ${result?.result || "unknown"}`,
      );
    }

    await markJobCompleted(job, leaseToken);
  } catch (error) {
    await recordJobFailure(job, leaseToken, error);
  }
}

export async function runVehicleImageCleanupWorker({
  cloudinaryConfigured = isCloudinaryConfigured,
} = {}) {
  if (workerIsRunning || mongoose.connection.readyState !== 1) {
    return {
      skipped: true,
      reason: workerIsRunning ? "already_running" : "database_offline",
    };
  }

  // Pause before recovering, expiring, or claiming jobs so temporary
  // Cloudinary unavailability preserves queued jobs and retry counters.
  if (!cloudinaryConfigured) {
    if (!loggedCloudinaryPause) {
      console.warn(
        "[Cloudinary] Vehicle image cleanup worker paused because Cloudinary is not configured. Queued jobs are preserved.",
      );
      loggedCloudinaryPause = true;
    }

    return {
      skipped: true,
      reason: "cloudinary_unavailable",
    };
  }

  loggedCloudinaryPause = false;
  workerIsRunning = true;

  try {
    await recoverStaleQueuedJobs();

    const now = new Date();
    await failExhaustedJobs(now);

    for (let index = 0; index < MAX_JOBS_PER_RUN; index += 1) {
      const job = await claimNextJob();

      if (!job) {
        break;
      }

      await processCleanupJob(job);
    }

    return {
      skipped: false,
      reason: null,
    };
  } finally {
    workerIsRunning = false;
  }
}

export function startVehicleImageCleanupWorker() {
  if (workerTimer) {
    return;
  }

  const runSafely = () => {
    runVehicleImageCleanupWorker().catch((error) => {
      console.error("Vehicle image cleanup worker failed:", error);
    });
  };

  // Run once at startup, then periodically.
  runSafely();

  workerTimer = setInterval(runSafely, WORKER_INTERVAL_MS);
  workerTimer.unref?.();

  console.log("Vehicle image cleanup worker started.");
}
