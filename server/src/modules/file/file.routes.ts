import { FastifyInstance } from "fastify";
import { FileService } from "./file.service";

function resolveMimeType(filePath: string): string
{
    const ext = filePath.split(".").pop()?.toLowerCase();
    switch (ext)
    {
        case "png": return "image/png";
        case "jpg":
        case "jpeg": return "image/jpeg";
        case "gif": return "image/gif";
        case "webp": return "image/webp";
        case "svg": return "image/svg+xml";
        case "bmp": return "image/bmp";
        case "ico": return "image/x-icon";
        case "pdf": return "application/pdf";
        case "md":
        case "markdown": return "text/markdown; charset=utf-8";
        case "txt": return "text/plain; charset=utf-8";
        case "json": return "application/json";
        case "m4a": return "audio/mp4";
        case "mp3": return "audio/mpeg";
        case "wav": return "audio/wav";
        case "aac": return "audio/aac";
        case "ogg": return "audio/ogg";
        case "sdocx": return "application/octet-stream";
        default: return "application/octet-stream";
    }
}

export default async function fileRoutes(app: FastifyInstance)
{
    const fileService = new FileService(app.fileRepo, app.storageService);

    // Support streaming binary/raw body for any non-JSON content type (images, audio, video, pdf, etc.)
    app.addContentTypeParser(
        /^(?!application\/json).*$/,
        function (request, payload, done)
        {
            done(null, payload);
        }
    );

    // List all files in vault
    const handleListFiles = async (req: any, reply: any) =>
    {
        const vaultId = req.params.vaultId;
        const userId = req.authenticatedUser?.id;

        if (userId)
        {
            const hasAccess = await app.vaultMemberRepo.hasAccess(vaultId, userId, "read");
            if (!hasAccess)
            {
                return reply.status(403).send({
                    success: false,
                    error: { message: "Access denied to this vault", code: "FORBIDDEN", status: 403 },
                });
            }
        }

        return fileService.listFiles(vaultId);
    };

    app.get("/files", handleListFiles);
    app.get("/files/", handleListFiles);

    // Stream download handler
    const handleDownload = async (req: any, reply: any) =>
    {
        const vaultId = req.params.vaultId;
        const relativePath = req.query?.path;
        const userId = req.authenticatedUser?.id;

        if (!relativePath)
        {
            return reply.status(400).send({
                success: false,
                error: { message: "Query parameter 'path' is required", code: "BAD_REQUEST", status: 400 },
            });
        }

        if (userId)
        {
            const hasAccess = await app.vaultMemberRepo.hasAccess(vaultId, userId, "read");
            if (!hasAccess)
            {
                return reply.status(403).send({
                    success: false,
                    error: { message: "Access denied to this vault", code: "FORBIDDEN", status: 403 },
                });
            }
        }

        try
        {
            const { stream, hash, size } = await fileService.getStream(vaultId, relativePath);
            const file = await app.fileRepo.findByVaultAndPath(vaultId, relativePath);
            const effectiveDeviceId = req.authenticatedDevice?.id;
            if (effectiveDeviceId && file)
            {
                await app.syncStateRepo.updateState(effectiveDeviceId, file.id, hash);
            }

            const mime = resolveMimeType(relativePath);
            reply.header("x-curie-hash", hash);
            reply.header("Content-Length", size);
            reply.header("Content-Type", mime);
            reply.header("X-Content-Type-Options", "nosniff");
            if (mime === "image/svg+xml" || mime === "text/html")
            {
                reply.header("Content-Security-Policy", "sandbox; default-src 'none'");
            }
            return reply.send(stream);
        }
        catch (err: any)
        {
            return reply.status(404).send({
                success: false,
                error: { message: err.message || "File not found", code: "NOT_FOUND", status: 404 },
            });
        }
    };

    app.get("/content", handleDownload);
    app.get("/files/content", handleDownload);

    // Stream upload handler
    const handleUpload = async (req: any, reply: any) =>
    {
        const vaultId = req.params.vaultId;
        const relativePath = req.query?.path;
        const isConflict = req.query?.conflict === "true";
        const userId = req.authenticatedUser?.id;
        const deviceName = req.authenticatedDevice?.name || "Client Device";

        if (!relativePath)
        {
            return reply.status(400).send({
                success: false,
                error: { message: "Query parameter 'path' is required", code: "BAD_REQUEST", status: 400 },
            });
        }

        if (userId)
        {
            const hasAccess = await app.vaultMemberRepo.hasAccess(vaultId, userId, "write");
            if (!hasAccess)
            {
                return reply.status(403).send({
                    success: false,
                    error: { message: "Write access denied to this vault", code: "FORBIDDEN", status: 403 },
                });
            }
        }

        const inputStream = req.raw;
        const result = await fileService.uploadStream(vaultId, relativePath, inputStream, {
            isConflict,
            deviceName,
        });

        const effectiveDeviceId = req.authenticatedDevice?.id;
        if (effectiveDeviceId)
        {
            await app.syncStateRepo.updateState(effectiveDeviceId, result.file.id, result.hash);
        }

        // Auto-enqueue ingestion job for Samsung Notes .sdocx archives
        let ingestionJobId: string | undefined;
        if (relativePath.toLowerCase().endsWith(".sdocx") && !relativePath.startsWith(".curie/"))
        {
            try
            {
                const job = await app.ingestService.enqueueJob(vaultId, {
                    existingVaultPath: relativePath,
                    originalFileName: relativePath.split("/").pop() || "note.sdocx",
                });
                ingestionJobId = job.id;
            }
            catch (ingestErr)
            {
                req.log.warn({ err: ingestErr }, "Failed to auto-enqueue ingestion job for sdocx upload");
            }
        }

        return reply.status(200).send({
            success: true,
            file: result.file,
            hash: result.hash,
            size: result.size,
            conflictCopyPath: result.conflictCopyPath,
            ingestionJobId,
        });
    };

    app.put("/content", handleUpload);
    app.put("/files/content", handleUpload);

    // Legacy JSON upsert
    const handleLegacyUpsert = async (req: any, reply: any) =>
    {
        const vaultId = req.params.vaultId;
        const { path, content, hash } = req.body || {};
        const userId = req.authenticatedUser?.id;

        if (userId)
        {
            const hasAccess = await app.vaultMemberRepo.hasAccess(vaultId, userId, "write");
            if (!hasAccess)
            {
                return reply.status(403).send({
                    success: false,
                    error: { message: "Write access denied to this vault", code: "FORBIDDEN", status: 403 },
                });
            }
        }

        const result = await fileService.upsertJson(vaultId, path, content, hash);
        const effectiveDeviceId = req.authenticatedDevice?.id;
        if (effectiveDeviceId && result.file)
        {
            await app.syncStateRepo.updateState(effectiveDeviceId, result.file.id, hash);
        }

        if (path.toLowerCase().endsWith(".sdocx") && !path.startsWith(".curie/"))
        {
            try
            {
                await app.ingestService.enqueueJob(vaultId, {
                    existingVaultPath: path,
                    originalFileName: path.split("/").pop() || "note.sdocx",
                });
            }
            catch (ingestErr)
            {
                req.log.warn({ err: ingestErr }, "Failed to auto-enqueue ingestion job for sdocx upload");
            }
        }

        return result;
    };

    app.put("/files", handleLegacyUpsert);
    app.put("/files/", handleLegacyUpsert);

    // Delete file
    const handleDelete = async (req: any, reply: any) =>
    {
        const vaultId = req.params.vaultId;
        const relativePath = req.query?.path;
        const userId = req.authenticatedUser?.id;

        if (!relativePath)
        {
            return reply.status(400).send({
                success: false,
                error: { message: "Query parameter 'path' is required", code: "BAD_REQUEST", status: 400 },
            });
        }

        if (userId)
        {
            const hasAccess = await app.vaultMemberRepo.hasAccess(vaultId, userId, "write");
            if (!hasAccess)
            {
                return reply.status(403).send({
                    success: false,
                    error: { message: "Write access denied to this vault", code: "FORBIDDEN", status: 403 },
                });
            }
        }

        const deleted = await fileService.deleteFile(vaultId, relativePath);
        return reply.status(200).send({ success: true, deleted });
    };

    app.delete("/content", handleDelete);
    app.delete("/files/content", handleDelete);
    app.delete("/files", handleDelete);
}
