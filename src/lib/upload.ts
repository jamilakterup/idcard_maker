/** Upload image File or dataURL to /api/uploads, returns permanent public URL or data URL */

export async function uploadImageFile(file: File): Promise<string> {
  const form = new FormData();
  form.append("file", file);
  const res = await fetch("/api/uploads", {
    method: "POST",
    body: form,
    credentials: "include",
  });
  const json = await res.json();
  if (!res.ok || !json.success) {
    throw new Error(json.message || "Upload failed");
  }
  return json.data.url as string;
}

export async function uploadDataUrl(dataUrl: string, filename = "image.png"): Promise<string> {
  // Already a data URL — can return as-is (no re-upload needed on Vercel)
  if (dataUrl.startsWith("data:")) {
    // Still upload so server can normalize / store if filesystem is available
    try {
      const res = await fetch(dataUrl);
      const blob = await res.blob();
      const file = new File([blob], filename, { type: blob.type || "image/png" });
      return await uploadImageFile(file);
    } catch {
      return dataUrl;
    }
  }
  const res = await fetch(dataUrl);
  const blob = await res.blob();
  const file = new File([blob], filename, { type: blob.type || "image/png" });
  return uploadImageFile(file);
}

/** Convert data: or blob: sources in Fabric JSON to permanent URLs (best-effort) */
export async function persistFabricImageSources(
  design: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const clone = JSON.parse(JSON.stringify(design)) as {
    backgroundImage?: { src?: string };
    objects?: Array<{ type?: string; src?: string; fill?: unknown }>;
  };

  const persistSrc = async (src?: string): Promise<string | undefined> => {
    if (!src) return src;
    // Already permanent path or data URL (data URLs are OK — stored in MongoDB)
    if (
      src.startsWith("/uploads/") ||
      src.startsWith("http://") ||
      src.startsWith("https://") ||
      src.startsWith("data:")
    ) {
      return src;
    }
    if (src.startsWith("blob:")) {
      try {
        return await uploadDataUrl(src);
      } catch {
        return src;
      }
    }
    return src;
  };

  if (clone.backgroundImage?.src) {
    clone.backgroundImage.src = await persistSrc(clone.backgroundImage.src);
  }

  if (Array.isArray(clone.objects)) {
    for (const obj of clone.objects) {
      if (obj.type === "image" && obj.src) {
        obj.src = await persistSrc(obj.src);
      }
    }
  }

  return clone as Record<string, unknown>;
}
