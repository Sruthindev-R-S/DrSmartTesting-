import "dotenv/config";
import pg from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/prisma/client.js";

const connectionString = process.env.DATABASE_URL;

export const pool = new pg.Pool({ connectionString });
pool.on("error", (error: Error) => {
  console.error("Unexpected PostgreSQL pool error:", error);
});
const adapter = new PrismaPg(pool);

export const prisma = new PrismaClient({ adapter });

export default prisma;
