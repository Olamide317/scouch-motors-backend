import mongoose from "mongoose";

mongoose.set("bufferCommands", false); // CRITICAL: fail fast, don't hang

const connectDB = async () => {
  const mongoUri = process.env.MONGO_URI || process.env.MONGODB_URI;

  if (!mongoUri) {
    console.warn(
      "[AI Studio] MONGO_URI is not defined — running in offline mode (some features may not work)"
    );
    return;
  }

  try {
    await mongoose.connect(mongoUri, {
      serverSelectionTimeoutMS: 3000,
    });

    console.log(
      `MongoDB connected: ${mongoose.connection.name}`
    );
  } catch (error) {
    console.warn(
      `[AI Studio] MongoDB not connected — some features may not work (${error.message})`
    );
  }
};

export default connectDB;