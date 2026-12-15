import { ObjectId } from "mongodb";
import bcrypt from "bcryptjs";
import { validateNativeServiceMongoConfig } from "./native-service-mongodb.js";

const failure = (status, message) => ({ status, body: { message } });

export async function signupStagingUser({ env, MongoClient, name, email, password, referralCode: suppliedCode }) {
  const { uri, dbName } = validateNativeServiceMongoConfig(env);
  if (typeof name !== "string" || typeof email !== "string" || typeof password !== "string" ||
      !name.trim() || !email.trim() || !password) return failure(400, "All fields required");
  const normalizedEmail = email.trim().toLowerCase();
  if (name.trim().length > 120 || normalizedEmail.length > 320 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail) ||
      password.length > 1024) return failure(400, "Invalid signup details");
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000, maxPoolSize: 1 });
  try {
    await client.connect();
    const users = client.db(dbName).collection("users");
    // Database-enforced uniqueness protects against simultaneous signup requests.
    await users.createIndex({ email: 1 }, { unique: true });
    if (await users.findOne({ email: normalizedEmail }, { projection: { _id: 1 } })) return failure(400, "User already exists");
    const hashedPassword = await bcrypt.hash(password, 10);
    const now = new Date();
    const trialEndDate = new Date(now.getTime() + 7 * 86400000);
    const user = { _id: new ObjectId(), name: name.trim(), email: normalizedEmail, password: hashedPassword,
      subscriptionStatus: "trial", currentPlan: "trial", trialStartDate: now, trialEndDate, planEndDate: null,
      instagramConnected: false, createdAt: now, updatedAt: now };
    try {
      await users.insertOne(user);
      const { password: omitted, ...safeUser } = user;
      return { status: 201, body: { message: "User created successfully", user: { ...safeUser, _id: String(user._id) } } };
    } catch (error) {
      if (error?.code === 11000 && await users.findOne({ email: normalizedEmail }, { projection: { _id: 1 } }))
        return failure(400, "User already exists");
      throw error;
    }
  } finally { await client.close(); }
}
