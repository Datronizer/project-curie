import fastify from "fastify";
import fastifyStatic from "@fastify/static";
import path from "node:path";
import fs from "node:fs";

import { initDatabase } from "./db/init";
import dbPlugin from "./plugins/db.plugin";
import authPlugin from "./plugins/auth.plugin";
import errorPlugin from "./plugins/error.plugin";

import authRoutes from "./modules/auth/auth.routes";
import deviceRoutes from "./modules/device/device.routes";
import fileRoutes from "./modules/file/file.routes";
import syncRoutes from "./modules/sync/sync.routes";
import vaultRoutes from "./modules/vault/vault.routes";
import ingestRoutes from "./modules/ingest/ingest.routes";
import aiRoutes from "./modules/ai/ai.routes";

export function buildApp()
{
    // Ensure SQLite tables exist
    initDatabase();

    const isDevelopment = process.env.NODE_ENV !== "production";

    const app = fastify({
        bodyLimit: 10 * 1024 * 1024,
        logger: isDevelopment
            ? {
                transport: {
                    target: "pino-pretty",
                    options: {
                        colorize: true,
                        translateTime: "yyyy-mm-dd HH:MM:ss.l o",
                        ignore: "pid,hostname",
                        singleLine: false,
                        messageFormat: "{msg}",
                    },
                },
            }
            : true,
    });

    // Baseline HTTP security headers
    app.addHook("onSend", async (_req, reply, payload) => {
        if (!reply.getHeader("X-Content-Type-Options")) {
            reply.header("X-Content-Type-Options", "nosniff");
        }
        if (!reply.getHeader("X-Frame-Options")) {
            reply.header("X-Frame-Options", "DENY");
        }
        if (!reply.getHeader("Referrer-Policy")) {
            reply.header("Referrer-Policy", "no-referrer");
        }
        return payload;
    });

    // Lightweight in-memory rate limiting for authentication & provisioning endpoints
    const authRateBuckets = new Map<string, { count: number; resetAt: number }>();
    const AUTH_RATE_WINDOW_MS = 60_000;
    const AUTH_RATE_MAX = 20;

    app.addHook("onRequest", async (req, reply) => {
        const url = req.raw.url || "";
        const isSensitiveAuth =
            req.method === "POST" &&
            (url.startsWith("/auth/login") ||
                url.startsWith("/auth/users") ||
                url.startsWith("/devices/register"));
        if (!isSensitiveAuth) return;

        const key = `${req.ip}:${url.split("?")[0]}`;
        const now = Date.now();
        const entry = authRateBuckets.get(key);
        if (!entry || now >= entry.resetAt) {
            authRateBuckets.set(key, { count: 1, resetAt: now + AUTH_RATE_WINDOW_MS });
            return;
        }
        entry.count += 1;
        if (entry.count > AUTH_RATE_MAX) {
            return reply.status(429).send({
                success: false,
                error: {
                    message: "Too many authentication requests, please retry later",
                    code: "TOO_MANY_REQUESTS",
                    status: 429,
                },
            });
        }
    });

    // Plugins
    app.register(errorPlugin);
    app.register(dbPlugin);
    app.register(authPlugin);

    // Health check (public)
    app.get("/health", async () => ({ status: "ok", service: "project-curie-api" }));

    // Module routes
    app.register(authRoutes, { prefix: "/auth" });
    app.register(vaultRoutes, { prefix: "/vaults" });
    app.register(fileRoutes, { prefix: "/vaults/:vaultId" });
    app.register(ingestRoutes, { prefix: "/vaults/:vaultId/ingest" });
    app.register(aiRoutes, { prefix: "/vaults/:vaultId/ai" });
    app.register(aiRoutes, { prefix: "/ai" });
    app.register(deviceRoutes, { prefix: "/devices" });
    app.register(syncRoutes, { prefix: "/sync" });

    // Static Web Client & SPA fallback
    const webDistPath = process.env.WEB_DIST_DIR || path.resolve(__dirname, "../../web/dist");
    if (fs.existsSync(webDistPath))
    {
        app.register(fastifyStatic, {
            root: webDistPath,
            prefix: "/",
        });
    }

    return app;
}
