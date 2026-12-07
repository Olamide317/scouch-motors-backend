import "dotenv/config";
import { v2 as cloudinary } from "cloudinary";

const requiredVariables = [
  "CLOUDINARY_CLOUD_NAME",
  "CLOUDINARY_API_KEY",
  "CLOUDINARY_API_SECRET",
];

const missingVariables = requiredVariables.filter(
  (name) => !process.env[name]?.trim()
);

export const isCloudinaryConfigured = missingVariables.length === 0;

if (!isCloudinaryConfigured) {
  const missingList = missingVariables.join(", ");

  if (process.env.NODE_ENV === "production") {
    throw new Error(
      `Missing required Cloudinary environment variable(s) in production: ${missingList}`
    );
  }

  console.warn(
    `[Cloudinary] Missing environment variable(s) (${missingList}) — vehicle image upload, deletion, and cleanup are disabled until configured.`
  );
} else {
  cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME.trim(),
    api_key: process.env.CLOUDINARY_API_KEY.trim(),
    api_secret: process.env.CLOUDINARY_API_SECRET.trim(),
    secure: true,
  });
}

export default cloudinary;