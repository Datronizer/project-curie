import { describe, it } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";
import Fastify from "fastify";
import authPlugin from "../src/plugins/auth.plugin";
import authRoutes from "../src/modules/auth/auth.routes";
import deviceRoutes from "../src/modules/device/device.routes";
import { StorageService } from "../src/modules/storage/storage.service";
import { unzipArchive } from "../src/modules/ingest/archive.utils";
import { synthesizeMarkdownNote } from "../src/modules/ingest/note.synthesizer";

describe("Curie Security Regression Suite", () => {
    it("blocks path traversal and sibling-prefix collisions in StorageService", () => {
        const tmpDir = path.join(os.tmpdir(), "curie-sec-storage");
        const storage = new StorageService(tmpDir);

        assert.throws(() => storage.getVaultDir("../../.."), /Invalid vaultId/);
        assert.throws(() => storage.getVaultDir("vault/sub"), /Invalid vaultId/);
        assert.throws(() => storage.resolvePath("abc", "../abc2/secret.md"), /Path traversal/);
        assert.throws(() => storage.resolvePath("abc", "note\0.md"), /Null byte/);

        const valid = storage.resolvePath("vault-123", "Notes/hello.md");
        assert.ok(valid.endsWith(path.join("vaults", "vault-123", "Notes", "hello.md")));
    });

    it("rejects zip archives exceeding maximum entry count", () => {
        const zip = new AdmZip();
        for (let i = 0; i < 501; i++) {
            zip.addFile(`f_${i}.txt`, Buffer.from("x"));
        }
        assert.throws(() => unzipArchive(zip.toBuffer()), /maximum entry count/);
    });

    it("escapes HTML in synthesized transcription text", () => {
        const md = synthesizeMarkdownNote({
            title: "Test Note",
            sourceSdocxPath: "Inbox/Test.sdocx",
            pages: [
                {
                    pageIndex: 1,
                    transcription: {
                        text: '<img src=x onerror="alert(1)">',
                        source: "recognized_text",
                    },
                },
            ],
        });
        assert.ok(!md.includes("<img "));
        assert.ok(md.includes("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;"));
    });

    it("enforces Bearer auth on /ai/* routes", async () => {
        const app = Fastify();
        app.decorate("deviceRepo", { findByTokenHash: async () => null } as any);
        app.decorate("userRepo", { findByTokenHash: async () => null } as any);
        await app.register(authPlugin);
        app.post("/ai/chat", async () => ({ ok: true }));

        const res = await app.inject({
            method: "POST",
            url: "/ai/chat",
            payload: { prompt: "hello" },
        });
        assert.equal(res.statusCode, 401);
        await app.close();
    });

    it("fails closed on default setup key when NODE_ENV=production", async () => {
        const prevEnv = process.env.NODE_ENV;
        const prevKey = process.env.CURIE_SETUP_KEY;
        process.env.NODE_ENV = "production";
        delete process.env.CURIE_SETUP_KEY;

        try {
            const app = Fastify();
            app.decorate("userRepo", {} as any);
            app.decorate("deviceRepo", {} as any);
            await app.register(authRoutes, { prefix: "/auth" });
            await app.register(deviceRoutes, { prefix: "/devices" });

            const userRes = await app.inject({
                method: "POST",
                url: "/auth/users",
                headers: { "x-setup-key": "curie-dev-master-key-secret" },
                payload: { name: "a", email: "a@b.c", password: "pw" },
            });
            assert.equal(userRes.statusCode, 401);

            const devRes = await app.inject({
                method: "POST",
                url: "/devices/register",
                headers: { "x-setup-key": "curie-dev-master-key-secret" },
                payload: { name: "dev" },
            });
            assert.equal(devRes.statusCode, 401);
            await app.close();
        } finally {
            if (prevEnv === undefined) delete process.env.NODE_ENV;
            else process.env.NODE_ENV = prevEnv;
            if (prevKey !== undefined) process.env.CURIE_SETUP_KEY = prevKey;
        }
    });
});
