import { PrismaPg } from "@prisma/adapter-pg"
import cors from "cors"
import dotenv from "dotenv"
import express from "express"
import morgan from "morgan"
import { connectDB } from "./lib/db.js"
import { errorHandler } from "./middleware/error.middleware.js"
import logger from "./middleware/logger.js"
import { PrismaClient } from "./prisma/generated/prisma/client.js"
import { api_router } from "./routes/index.js"
import { extendPrismaClient } from "./lib/extended-db.js"
import { shutdown_posthog } from "./lib/posthog.js"
import { global_rate_limiter } from "./middleware/rate-limiter.middleware.js"

//Configurations
import fs from "fs";
const appEnv = process.env.APP_ENV;
const envFile = appEnv === "prod" ? ".env.prod" : appEnv === "dev" ? ".env.dev" : ".env";
if (fs.existsSync(envFile)) {
    dotenv.config({ path: envFile });
} else {
    dotenv.config();
}
const pool = new PrismaPg({ connectionString: process.env.DATABASE_URL! })
const prisma = new PrismaClient({ adapter: pool })
export const db = extendPrismaClient(prisma)
const app = express()

// Trust reverse proxy (GCP / Nginx / Load Balancer) so req.ip reflects actual client IP
app.set("trust proxy", 1);

//Setting up socket server : later





//Middlewares
app.use(cors())
app.use(express.json());
app.use(express.urlencoded({ extended: true, limit: '10mb' }));
if (process.env.ENVIRONMENT === "dev") {
    app.use(morgan('combined')); //For logging
}

// Global API rate limiter (300 requests / 15 minutes per IP)
app.use("/api", global_rate_limiter);


//Routes
app.use("/api", api_router)


//Error middlware
app.use(errorHandler)


const PORT = process.env.PORT || 8080



const server = app.listen(PORT, async () => {
    logger.debug(`Backend server started on PORT ==> ${PORT}`);
    await connectDB();
    const dbName = process.env.DATABASE_URL?.split("/").pop()?.split("?")[0] || "unknown";
    logger.info(`Server initialized in [${process.env.ENVIRONMENT || 'dev'}] mode, connected to DB: ${dbName}`);
});

// Graceful shutdown
const shutdown = async (signal: any) => {
    logger.warn(`${signal} received. Shutting down gracefully...`);
    try {
        await shutdown_posthog();
    } catch (err) {
        logger.error("Error flushing PostHog during shutdown:", err);
    }
    server.close(() => {
        logger.info("HTTP server closed.");
        process.exit(0);
    });
};

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
