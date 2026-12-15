import { NextRequest } from "next/server";
import { writeFile, mkdir } from "fs/promises";
import path from "path";
import { randomUUID } from "crypto";
import { requireAuth } from "@/lib/auth/session";
import { success, error } from "@/lib/http/api-response";

export const runtime = "nodejs";

// Vercel serverless has a read-only filesystem (except /tmp which is ephemeral).
// On Vercel we return a data URL so images persist inside MongoDB template docs.
const IS_VERCEL = !!process.env.VERCEL || process.env.FORCE_DATA_URL_UPLOAD === "true";

const MAX_BYTES = 8 * 1024 * 1024; // 8MB
const ALLOWED = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/gif",
]);

function extFromMime(mime: string): string {
  if (mime === "image/png") return "png";
  if (mime === "image/webp") return "webp";
  if (mime === "image/gif") return "gif";
  return "jpg";
}

export async function POST(req: NextRequest) {
  try {
    const session = await requireAuth();
    const form = await req.formData();
    const file = form.get("file");

    if (!file || !(file instanceof File)) {
      return error("No file provided", 400);
    }
    if (!ALLOWED.has(file.type)) {
      return error("Only PNG, JPEG, WebP, GIF allowed", 400);
    }
    if (file.size > MAX_BYTES) {
      return error("File too large (max 8MB)", 400);
    }

    const buffer = Buffer.from(await file.arrayBuffer());
    const mime = file.type || "image/png";
    const ext = extFromMime(mime);

    // On Vercel (or when forced): return base64 data URL — works everywhere,
    // images are stored inside the template JSON in MongoDB.
    if (IS_VERCEL) {
      const b64 = buffer.toString("base64");
      const dataUrl = `data:${mime};base64,${b64}`;
      return success({
        url: dataUrl,
        filename: `${randomUUID()}.${ext}`,
        size: file.size,
        mime,
        storage: "data-url",
      });
    }

    // Local / self-hosted: write to public/uploads
    try {
      const dir = path.join(process.cwd(), "public", "uploads", session.id);
      await mkdir(dir, { recursive: true });
      const filename = `${randomUUID()}.${ext}`;
      const filepath = path.join(dir, filename);
      await writeFile(filepath, buffer);
      const url = `/uploads/${session.id}/${filename}`;
      return success({ url, filename, size: file.size, mime, storage: "filesystem" });
    } catch (fsErr) {
      // Filesystem failed (e.g. read-only host) — fall back to data URL
      console.warn("Filesystem upload failed, falling back to data URL:", fsErr);
      const b64 = buffer.toString("base64");
      const dataUrl = `data:${mime};base64,${b64}`;
      return success({
        url: dataUrl,
        filename: `${randomUUID()}.${ext}`,
        size: file.size,
        mime,
        storage: "data-url-fallback",
      });
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : "";
    if (msg === "UNAUTHORIZED") return error("Authentication required", 401);
    console.error("Upload error:", err);
    return error("Upload failed", 500);
  }
}
