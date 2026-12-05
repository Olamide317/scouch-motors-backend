import mongoose from "mongoose";

mongoose.set("bufferCommands", false); // Fail fast when MongoDB is offline

const connectDB = async () => {
  if (!process.env.MONGO_URI) {
    console.warn(
      "[AI Studio] MONGO_URI is not set — MongoDB not connected; running with offline fallback"
    );
    return false;
  }

  try {
    await mongoose.connect(process.env.MONGO_URI, {
      serverSelectionTimeoutMS: 3000,
    });

    console.log(
      `MongoDB connected: ${mongoose.connection.name}`
    );
    return true;
  } catch (err) {
    console.warn(
      "[AI Studio] MongoDB not connected — some features may not work:",
      err.message
    );
    return false;
  }
};

export default connectDB;