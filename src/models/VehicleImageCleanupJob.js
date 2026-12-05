import mongoose from "mongoose";

const vehicleImageCleanupJobSchema = new mongoose.Schema(
  {
    vehicleId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Vehicle",
      required: true,
      index: true,
    },

    imageUrl: {
      type: String,
      required: true,
      maxlength: 2048,
    },

    publicId: {
      type: String,
      required: true,
      unique: true,
      trim: true,
    },

    status: {
      type: String,
      enum: [
        "queued",
        "pending",
        "processing",
        "completed",
        "cancelled",
        "failed",
      ],
      default: "queued",
      required: true,
    },

    attempts: {
      type: Number,
      default: 0,
      min: 0,
    },

    maxAttempts: {
      type: Number,
      default: 8,
      min: 1,
    },

    nextAttemptAt: {
      type: Date,
      default: Date.now,
      required: true,
    },

    leaseUntil: {
      type: Date,
      default: null,
    },

    leaseToken: {
      type: String,
      select: false,
    },

    lastError: {
      type: String,
      default: "",
      maxlength: 1000,
    },

    completedAt: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: true,
  },
);

// Find jobs ready for processing.
vehicleImageCleanupJobSchema.index({
  status: 1,
  nextAttemptAt: 1,
});

// Find processing jobs whose worker lease has expired.
vehicleImageCleanupJobSchema.index({
  status: 1,
  leaseUntil: 1,
});

const VehicleImageCleanupJob = mongoose.model(
  "VehicleImageCleanupJob",
  vehicleImageCleanupJobSchema,
);

export default VehicleImageCleanupJob;