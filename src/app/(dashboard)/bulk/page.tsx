"use client";

import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Header } from "@/components/layout/header";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { templateService } from "@/services/template.service";
import {
  extractFieldsFromDesign,
  autoMapHeaders,
  applyRowToDesign,
  fillQrContentTemplate,
} from "@/lib/bulk/mapping";
import { toast } from "sonner";
import { Check, ChevronLeft, ChevronRight, FileUp, Loader2 } from "lucide-react";
import { cn } from "@/lib/utils";

type Step = 1 | 2 | 3 | 4 | 5 | 6;
type GenMode = "both" | "front" | "back";

export default function BulkPage() {
  const [step, setStep] = useState<Step>(1);
  const [templateId, setTemplateId] = useState<string | null>(null);
  const [headers, setHeaders] = useState<string[]>([]);
  const [rows, setRows] = useState<Record<string, string>[]>([]);
  const [fileName, setFileName] = useState("");
  const [mapping, setMapping] = useState<Record<string, string | null>>({});
  const [mode, setMode] = useState<GenMode>("both");
  const [previewIdx, setPreviewIdx] = useState(0);
  const [previewSide, setPreviewSide] = useState<"front" | "back">("front");
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [generating, setGenerating] = useState(false);
  const [progress, setProgress] = useState({ done: 0, total: 0 });
  const [photoMap, setPhotoMap] = useState<Record<string, string>>({}); // normalized name -> dataUrl
  const [zipName, setZipName] = useState("");
  const [photoMatchStats, setPhotoMatchStats] = useState({ matched: 0, missing: 0, extra: 0 });

  const { data, isLoading } = useQuery({
    queryKey: ["templates"],
    queryFn: () => templateService.getAll(),
  });
  const templates = data?.data?.templates || [];

  const selected = useMemo(
    () => templates.find((t) => t._id === templateId) || null,
    [templates, templateId]
  );

  const designFields = useMemo(() => {
    if (!selected) return [];
    return [
      ...extractFieldsFromDesign(selected.frontDesign, "front"),
      ...extractFieldsFromDesign(selected.backDesign, "back"),
    ];
  }, [selected]);

  const uniqueTitles = useMemo(() => {
    const s = new Set<string>();
    designFields.filter((f) => f.isDynamic).forEach((f) => s.add(f.fieldTitle));
    return Array.from(s);
  }, [designFields]);

  const frontTitles = useMemo(
    () =>
      Array.from(
        new Set(
          designFields.filter((f) => f.side === "front" && f.isDynamic).map((f) => f.fieldTitle)
        )
      ),
    [designFields]
  );
  const backTitles = useMemo(
    () =>
      Array.from(
        new Set(
          designFields.filter((f) => f.side === "back" && f.isDynamic).map((f) => f.fieldTitle)
        )
      ),
    [designFields]
  );

  useEffect(() => {
    if (uniqueTitles.length && headers.length) {
      setMapping(autoMapHeaders(uniqueTitles, headers));
    }
  }, [uniqueTitles, headers]);

  useEffect(() => {
    if (mode === "front") setPreviewSide("front");
    if (mode === "back") setPreviewSide("back");
  }, [mode]);

  useEffect(() => {
    if (rows.length && Object.keys(photoMap).length) {
      computePhotoMatches(rows, headers, photoMap, mapping);
    }
  }, [rows, headers, photoMap, mapping]);

  useEffect(() => {
    if (step !== 5 || !selected || !rows[previewIdx]) {
      setPreviewUrl(null);
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const { fabric } = await import("fabric");
        const raw =
          previewSide === "front" ? selected.frontDesign || {} : selected.backDesign || {};
        const design = applyRowToDesign(raw, rows[previewIdx], mapping);
        const cfg = (selected.canvasConfig || {}) as { widthPx?: number; heightPx?: number };
        const w = cfg.widthPx || 638;
        const h = cfg.heightPx || 1011;
        const el = document.createElement("canvas");
        const c = new fabric.Canvas(el, { width: w, height: h, backgroundColor: "#fff" });
        await new Promise<void>((resolve) => {
          c.loadFromJSON(design, () => {
            c.renderAll();
            resolve();
          });
        });
        await applyPhotosToCanvas(c, fabric, rows[previewIdx]);
        await applyQrToCanvas(c, fabric, rows[previewIdx]);
        c.renderAll();
        const url = c.toDataURL({ format: "png", multiplier: 0.5 });
        c.dispose();
        if (!cancelled) setPreviewUrl(url);
      } catch (err) {
        console.error(err);
        if (!cancelled) setPreviewUrl(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [step, selected, rows, previewIdx, mapping, previewSide, photoMap]);

  const onFile = async (file: File) => {
    try {
      const buf = await file.arrayBuffer();
      const XLSX = await import("xlsx");
      const wb = XLSX.read(buf);
      const sheet = wb.Sheets[wb.SheetNames[0]];
      // raw:false so numbers (1,2,3) become strings "1","2","3" for photo filename matching
      const data = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, {
        defval: "",
        raw: false,
      });
      if (!data.length) {
        toast.error("File is empty");
        return;
      }
      // Normalize every cell to string (Excel may still yield mixed types)
      const normalized = data.map((row) => {
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(row)) {
          out[k] = v == null ? "" : String(v).trim();
        }
        return out;
      });
      setHeaders(Object.keys(normalized[0]));
      setRows(normalized);
      setFileName(file.name);
      // Stay on step 2 so user can upload photos and see match results before Next
      toast.success(`${normalized.length} rows loaded — upload photos below if needed`);
    } catch {
      toast.error("Failed to parse file");
    }
  };

  /** Resolve CSV photo column name from mapping or headers */
  const resolvePhotoCol = (
    csvHeaders: string[],
    fieldMap: Record<string, string | null>
  ): string | null => {
    // Prefer explicit design-field mapping for Photo / photo / PHOTO / Image
    for (const key of Object.keys(fieldMap)) {
      if (/^(photo|image|picture|pic)$/i.test(key) && fieldMap[key]) {
        return fieldMap[key];
      }
    }
    // Fallback: any CSV header that looks like a photo column
    return (
      csvHeaders.find((h) => /photo|image|picture|pic/i.test(h)) ||
      null
    );
  };

  /** Normalize a photo value from CSV (e.g. "1", "jamil.jpg", "Jamil") → lookup keys */
  const photoLookupKeys = (raw: string): string[] => {
    const key = String(raw ?? "")
      .trim()
      .toLowerCase()
      .replace(/\s+/g, "");
    if (!key) return [];
    const keyNoExt = key.replace(/\.(jpe?g|png|webp|gif)$/i, "");
    const keys = [key, keyNoExt];
    // Also try common extensions so "1" matches "1.jpg"
    for (const ext of [".jpg", ".jpeg", ".png", ".webp", ".gif"]) {
      if (!key.endsWith(ext)) keys.push(keyNoExt + ext);
    }
    return keys;
  };

  /** Find dataURL in photoMap for a CSV photo value */
  const resolvePhotoSrc = (
    raw: string,
    map: Record<string, string>
  ): string | null => {
    for (const k of photoLookupKeys(raw)) {
      if (map[k]) return map[k];
    }
    return null;
  };

  const computePhotoMatches = (
    rowData: Record<string, string>[],
    csvHeaders: string[],
    map: Record<string, string>,
    fieldMap: Record<string, string | null>
  ) => {
    const photoCol = resolvePhotoCol(csvHeaders, fieldMap);

    const needed = new Set<string>();
    let matched = 0;
    let missing = 0;
    const missingList: string[] = [];

    if (photoCol) {
      for (const row of rowData) {
        const raw = String(row[photoCol] ?? "").trim();
        if (!raw) {
          missing++;
          missingList.push("(empty)");
          continue;
        }
        const src = resolvePhotoSrc(raw, map);
        if (src) {
          matched++;
          for (const k of photoLookupKeys(raw)) needed.add(k);
        } else {
          missing++;
          missingList.push(raw);
        }
      }
    }

    // Extra = photo keys not referenced by any row
    const photoBases = new Set<string>();
    for (const k of Object.keys(map)) {
      const base = k.replace(/\.(jpe?g|png|webp|gif)$/i, "");
      photoBases.add(base);
    }
    let extra = 0;
    const extraList: string[] = [];
    for (const base of photoBases) {
      let used = false;
      for (const n of needed) {
        if (n === base || n.replace(/\.(jpe?g|png|webp|gif)$/i, "") === base) {
          used = true;
          break;
        }
      }
      if (!used) {
        extra++;
        extraList.push(base);
      }
    }

    setPhotoMatchStats({ matched, missing, extra });
    return {
      matched,
      missing,
      extra,
      missingList: missingList.slice(0, 20),
      extraList: extraList.slice(0, 20),
      photoCol,
    };
  };

  const downloadSample = () => {
    const cols = uniqueTitles.length
      ? uniqueTitles
      : ["Photo", "Name", "class", "roll", "session"];
    // Sample: Photo column uses bare names / numbers that match ZIP filenames (jamil.jpg, 1.jpg, …)
    const sample = cols.map((c) => {
      if (/photo|image|picture|pic/i.test(c)) return "jamil";
      if (/name/i.test(c)) return "Jamil Akter";
      if (/class/i.test(c)) return "10";
      if (/roll/i.test(c)) return "101";
      if (/session/i.test(c)) return "2024-25";
      return `Sample ${c}`;
    });
    const csv = [cols.join(","), sample.join(",")].join("\n");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
    a.download = "id-studio-sample.csv";
    a.click();
  };

  /**
   * Apply matched student photos onto photo placeholders on a live Fabric canvas.
   * Placeholders may be: image (src), circle, or rect (isPhoto / fieldTitle Photo).
   */
  const applyPhotosToCanvas = async (
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    canvas: any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    fabricLib: any,
    row: Record<string, string>
  ) => {
    const photoCol = resolvePhotoCol(headers, mapping);
    if (!photoCol) return;
    const rawName = String(row[photoCol] ?? "").trim();
    if (!rawName) return;
    const src = resolvePhotoSrc(rawName, photoMap);
    if (!src) return;

    const objects = canvas.getObjects() as Array<{
      type?: string;
      data?: {
        fieldTitle?: string;
        isPhoto?: boolean;
        photoOffsetX?: number;
        photoOffsetY?: number;
        photoFit?: string;
      };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      set: (key: string, val: unknown) => void;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      [key: string]: any;
    }>;

    const loadImageEl = (url: string) =>
      new Promise<HTMLImageElement>((resolve, reject) => {
        const img = new Image();
        img.crossOrigin = "anonymous";
        img.onload = () => resolve(img);
        img.onerror = reject;
        img.src = url;
      });

    /** Recover user framing (pan from center-cover) from data or live pattern fill */
    const resolvePan = (obj: (typeof objects)[0], localW: number, localH: number) => {
      if (typeof obj.data?.photoOffsetX === "number" || typeof obj.data?.photoOffsetY === "number") {
        return {
          panX: obj.data?.photoOffsetX || 0,
          panY: obj.data?.photoOffsetY || 0,
        };
      }
      const fill = obj.fill;
      if (!fill || typeof fill === "string" || !fill.source) {
        return { panX: 0, panY: 0 };
      }
      try {
        const src = fill.source as HTMLImageElement;
        const sw = src.naturalWidth || src.width || 1;
        const sh = src.naturalHeight || src.height || 1;
        const transform = fill.patternTransform || [1, 0, 0, 1, 0, 0];
        const sc = transform[0] || 1;
        const centerX = (localW - sw * sc) / 2;
        const centerY = (localH - sh * sc) / 2;
        return {
          panX: (fill.offsetX || 0) - centerX,
          panY: (fill.offsetY || 0) - centerY,
        };
      } catch {
        return { panX: 0, panY: 0 };
      }
    };

    for (const obj of objects) {
      const ft = (obj.data?.fieldTitle || "").toLowerCase().trim();
      const isPhotoPlaceholder =
        obj.data?.isPhoto === true ||
        ft === "photo" ||
        ft === "image" ||
        ft === "picture" ||
        ft === "pic";
      if (!isPhotoPlaceholder) continue;

      try {
        if (obj.type === "image") {
          // Fit into the same display box.
          // - shape/clip or photoFit=cover → object-fit: cover (may crop)
          // - free image / photoFit=contain → object-fit: contain (full image, no crop)
          const displayW = (obj.width || 1) * (obj.scaleX || 1);
          const displayH = (obj.height || 1) * (obj.scaleY || 1);
          const left = obj.left;
          const top = obj.top;
          const angle = obj.angle || 0;
          const name = obj.name;
          const data = { ...(obj.data || {}) };
          const panX = typeof data.photoOffsetX === "number" ? data.photoOffsetX : 0;
          const panY = typeof data.photoOffsetY === "number" ? data.photoOffsetY : 0;
          const clipPath = obj.clipPath;
          const fitMode =
            (data.photoFit as string) ||
            (clipPath ? "cover" : "contain");
          await new Promise<void>((resolve, reject) => {
            fabricLib.Image.fromURL(
              src,
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              (img: any) => {
                if (!img) {
                  reject(new Error("photo load failed"));
                  return;
                }
                const iw = img.width || 1;
                const ih = img.height || 1;
                if (fitMode === "contain") {
                  // Full image visible inside the box (uniform scale, letterbox if needed)
                  const contain = Math.min(displayW / iw, displayH / ih);
                  const scaledW = iw * contain;
                  const scaledH = ih * contain;
                  // Center inside the original display box
                  const ox = obj.originX || "left";
                  const oy = obj.originY || "top";
                  let placeLeft = left;
                  let placeTop = top;
                  // Convert box top-left into origin-aware left/top
                  const boxLeft =
                    ox === "center" ? left - displayW / 2 : ox === "right" ? left - displayW : left;
                  const boxTop =
                    oy === "center" ? top - displayH / 2 : oy === "bottom" ? top - displayH : top;
                  const centeredLeft = boxLeft + (displayW - scaledW) / 2;
                  const centeredTop = boxTop + (displayH - scaledH) / 2;
                  if (ox === "center") placeLeft = centeredLeft + scaledW / 2;
                  else if (ox === "right") placeLeft = centeredLeft + scaledW;
                  else placeLeft = centeredLeft;
                  if (oy === "center") placeTop = centeredTop + scaledH / 2;
                  else if (oy === "bottom") placeTop = centeredTop + scaledH;
                  else placeTop = centeredTop;
                  img.set({
                    left: placeLeft,
                    top: placeTop,
                    angle,
                    name,
                    scaleX: contain,
                    scaleY: contain,
                    cropX: 0,
                    cropY: 0,
                    width: iw,
                    height: ih,
                    data: { ...data, photoFit: "contain" },
                    originX: ox,
                    originY: oy,
                    clipPath: undefined,
                  });
                } else {
                  // object-fit: cover — uniform scale, then crop via cropX/cropY
                  const cover = Math.max(displayW / iw, displayH / ih);
                  const scaledW = iw * cover;
                  const scaledH = ih * cover;
                  const cropX = (scaledW - displayW) / 2 - panX;
                  const cropY = (scaledH - displayH) / 2 - panY;
                  img.set({
                    left,
                    top,
                    angle,
                    name,
                    scaleX: cover,
                    scaleY: cover,
                    cropX: Math.max(0, cropX / cover),
                    cropY: Math.max(0, cropY / cover),
                    width: displayW / cover,
                    height: displayH / cover,
                    data: { ...data, photoFit: "cover" },
                    originX: obj.originX || "left",
                    originY: obj.originY || "top",
                    clipPath: clipPath || undefined,
                  });
                }
                canvas.remove(obj);
                canvas.add(img);
                resolve();
              },
              { crossOrigin: "anonymous" }
            );
          });
        } else if (obj.type === "circle" || obj.type === "rect" || obj.type === "ellipse") {
          const imgEl = await loadImageEl(src);
          const localW =
            obj.type === "circle"
              ? (obj.radius || 50) * 2
              : obj.type === "ellipse"
                ? (obj.rx || 50) * 2
                : obj.width || 100;
          const localH =
            obj.type === "circle"
              ? (obj.radius || 50) * 2
              : obj.type === "ellipse"
                ? (obj.ry || 50) * 2
                : obj.height || 100;
          const localCover = Math.max(localW / imgEl.width, localH / imgEl.height);
          // Use framing from editor (data or recovered from current pattern)
          const { panX, panY } = resolvePan(obj, localW, localH);
          const offsetX = (localW - imgEl.width * localCover) / 2 + panX;
          const offsetY = (localH - imgEl.height * localCover) / 2 + panY;
          const pattern = new fabricLib.Pattern({
            source: imgEl,
            repeat: "no-repeat",
            offsetX,
            offsetY,
            patternTransform: [localCover, 0, 0, localCover, 0, 0],
          });
          // Persist recovered pan so later steps stay consistent
          obj.data = {
            ...(obj.data || {}),
            isPhoto: true,
            photoOffsetX: panX,
            photoOffsetY: panY,
            photoFit: "cover",
          };
          obj.set("fill", pattern);
          obj.set("dirty", true);
        }
      } catch (err) {
        console.warn("Failed to apply photo to object", err);
      }
    }
  };

  /**
   * Regenerate QR images on the canvas using template in data.qrContent
   * filled with the current CSV row (e.g. "name: , roll:" → "name: jamil\nroll: 10").
   * IMPORTANT: preserves on-canvas display size so download is not "zoomed".
   */
  const applyQrToCanvas = async (
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    canvas: any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    fabricLib: any,
    row: Record<string, string>
  ) => {
    const objects = [...canvas.getObjects()] as Array<{
      type?: string;
      data?: { isQr?: boolean; qrContent?: string; fieldTitle?: string };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      [key: string]: any;
    }>;

    let QRCode: { toDataURL: (text: string, opts?: object) => Promise<string> };
    try {
      QRCode = (await import("qrcode")).default;
    } catch {
      console.warn("qrcode package not available");
      return;
    }

    for (const obj of objects) {
      if (!obj.data?.isQr || obj.type !== "image") continue;
      const template = (obj.data.qrContent || "").trim();
      if (!template) continue;

      const filled = fillQrContentTemplate(template, row, headers, mapping);
      const payload = filled || template;

      try {
        // Preserve current on-canvas size (scale * width/height)
        const displayW = (obj.width || 1) * (obj.scaleX || 1);
        const displayH = (obj.height || 1) * (obj.scaleY || 1);
        const left = obj.left;
        const top = obj.top;
        const angle = obj.angle || 0;
        const name = obj.name;
        const data = { ...(obj.data || {}), isQr: true, qrContent: template, qrFilled: payload };

        const dataUrl = await QRCode.toDataURL(payload, {
          width: Math.max(256, Math.round(Math.max(displayW, displayH) * 2)),
          margin: 1,
          errorCorrectionLevel: "M",
        });

        await new Promise<void>((resolve, reject) => {
          fabricLib.Image.fromURL(
            dataUrl,
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            (img: any) => {
              if (!img) {
                reject(new Error("QR image load failed"));
                return;
              }
              img.set({
                left,
                top,
                angle,
                name,
                scaleX: displayW / (img.width || 1),
                scaleY: displayH / (img.height || 1),
                data,
                originX: obj.originX || "left",
                originY: obj.originY || "top",
              });
              canvas.remove(obj);
              canvas.add(img);
              resolve();
            },
            { crossOrigin: "anonymous" }
          );
        });
      } catch (err) {
        console.warn("Failed to apply QR content", err);
      }
    }
  };

  const renderSidePng = async (
    fabricMod: { fabric: typeof import("fabric").fabric },
    designRaw: Record<string, unknown>,
    row: Record<string, string>,
    w: number,
    h: number
  ) => {
    const { fabric } = fabricMod;
    const design = applyRowToDesign(designRaw, row, mapping);
    const el = document.createElement("canvas");
    // Match editor export: logical pixels, no retina doubling (avoids "zoomed" output)
    const c = new fabric.Canvas(el, {
      width: w,
      height: h,
      backgroundColor: "#fff",
      enableRetinaScaling: false,
      // @ts-expect-error fabric option
      devicePixelRatio: 1,
    });
    await new Promise<void>((resolve) => {
      c.loadFromJSON(design, () => {
        c.renderAll();
        resolve();
      });
    });
    // Apply student photos onto circle/rect/image photo placeholders
    await applyPhotosToCanvas(c, fabric, row);
    // Fill dynamic QR content from CSV row and regenerate QR images (size-preserving)
    await applyQrToCanvas(c, fabric, row);
    c.renderAll();
    const png = c.toDataURL({ format: "png", multiplier: 1, enableRetinaScaling: false });
    c.dispose();
    return png;
  };

  const generate = async () => {
    if (!selected) return;
    setGenerating(true);
    const max = Math.min(rows.length, 200);
    setProgress({ done: 0, total: max });
    try {
      const fabricMod = await import("fabric");
      const cfg = (selected.canvasConfig || {}) as {
        widthPx?: number;
        heightPx?: number;
        widthMm?: number;
        heightMm?: number;
        dpi?: number;
      };
      const w = cfg.widthPx || 638;
      const h = cfg.heightPx || 1011;
      // Prefer stored mm; if aspect ratio drifts from pixels, derive mm from px @ dpi
      const dpi = cfg.dpi || 300;
      let wMm = cfg.widthMm || 53.98;
      let hMm = cfg.heightMm || 85.6;
      if (w > 0 && h > 0) {
        const pxRatio = w / h;
        const mmRatio = wMm / hMm;
        if (Math.abs(pxRatio - mmRatio) > 0.02) {
          // Keep widthMm, fix heightMm to match canvas aspect (prevents stretched/zoomed look)
          hMm = Math.round(((wMm * h) / w) * 100) / 100;
        }
      }
      const orient = w >= h ? "landscape" : "portrait";
      const { jsPDF } = await import("jspdf");
      const pdf = new jsPDF({ orientation: orient, unit: "mm", format: [wMm, hMm] });

      let page = 0;
      for (let i = 0; i < max; i++) {
        const row = rows[i];
        if (mode === "both" || mode === "front") {
          if (page > 0) pdf.addPage([wMm, hMm], orient);
          const png = await renderSidePng(
            fabricMod,
            (selected.frontDesign || {}) as Record<string, unknown>,
            row,
            w,
            h
          );
          pdf.addImage(png, "PNG", 0, 0, wMm, hMm);
          page++;
        }
        if (mode === "both" || mode === "back") {
          if (page > 0) pdf.addPage([wMm, hMm], orient);
          const png = await renderSidePng(
            fabricMod,
            (selected.backDesign || {}) as Record<string, unknown>,
            row,
            w,
            h
          );
          pdf.addImage(png, "PNG", 0, 0, wMm, hMm);
          page++;
        }
        setProgress({ done: i + 1, total: max });
        await new Promise((r) => setTimeout(r, 0));
      }

      const suffix = mode === "both" ? "front-back" : mode === "front" ? "front-only" : "back-only";
      pdf.save(`${selected.templateName}-${suffix}.pdf`);
      toast.success(`Generated ${max} record(s) · mode: ${suffix}`);
      setStep(6);
    } catch (err) {
      console.error(err);
      toast.error("Generation failed");
    } finally {
      setGenerating(false);
    }
  };

  return (
    <div>
      <Header title="Bulk Generation" />
      <div className="p-6 max-w-5xl mx-auto space-y-6">
        <div className="flex flex-wrap gap-2">
          {([1, 2, 3, 4, 5, 6] as Step[]).map((s) => (
            <div
              key={s}
              className={cn(
                "flex items-center gap-2 rounded-full px-3 py-1 text-xs font-medium",
                step === s
                  ? "bg-primary text-primary-foreground"
                  : step > s
                    ? "bg-primary/20 text-primary"
                    : "bg-muted text-muted-foreground"
              )}
            >
              {step > s ? <Check className="h-3 w-3" /> : s}.{" "}
              {s === 1
                ? "Template"
                : s === 2
                  ? "Upload"
                  : s === 3
                    ? "Mapping"
                    : s === 4
                      ? "Mode"
                      : s === 5
                        ? "Preview"
                        : "Done"}
            </div>
          ))}
        </div>

        {step === 1 && (
          <Card>
            <CardHeader>
              <CardTitle>Select template</CardTitle>
              <CardDescription>Field Titles on the design become CSV headers automatically</CardDescription>
            </CardHeader>
            <CardContent>
              {isLoading ? (
                <div className="flex justify-center py-12">
                  <Loader2 className="h-8 w-8 animate-spin text-primary" />
                </div>
              ) : (
                <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
                  {templates.map((t) => (
                    <button
                      key={t._id}
                      type="button"
                      onClick={() => setTemplateId(t._id)}
                      className={cn(
                        "rounded-lg border p-3 text-left transition-colors",
                        templateId === t._id ? "border-primary bg-primary/10" : "border-border hover:bg-muted"
                      )}
                    >
                      <div className="aspect-[1] max-h-36 mb-2 rounded bg-muted flex items-center justify-center overflow-hidden">
                        {t.thumbnail ? (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img src={t.thumbnail} alt="" className="h-full w-full object-contain" />
                        ) : (
                          <span className="text-xs text-muted-foreground">No preview</span>
                        )}
                      </div>
                      <p className="font-medium text-sm truncate">{t.templateName}</p>
                    </button>
                  ))}
                </div>
              )}
              <div className="mt-4 flex justify-end">
                <Button disabled={!templateId} onClick={() => setStep(2)}>
                  Next
                </Button>
              </div>
            </CardContent>
          </Card>
        )}

        {step === 2 && (
          <Card>
            <CardHeader>
              <CardTitle>Upload CSV / Excel</CardTitle>
              <CardDescription>
                FRONT: {frontTitles.join(", ") || "—"} · BACK: {backTitles.join(", ") || "—"}
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <Button variant="outline" onClick={downloadSample}>
                Download sample CSV (all fields)
              </Button>
              <label className="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed p-12 cursor-pointer hover:bg-muted/50">
                <FileUp className="h-8 w-8 text-muted-foreground" />
                <span className="text-sm text-muted-foreground">Drop file or click to browse</span>
                <input
                  type="file"
                  accept=".csv,.xlsx,.xls"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) onFile(f);
                  }}
                />
              </label>
              {fileName && (
                <p className="text-sm">
                  {fileName} · {rows.length} rows
                </p>
              )}

              <div className="space-y-2 pt-4 border-t border-border">
                <p className="text-sm font-medium">Student Photos (ZIP)</p>
                <p className="text-xs text-muted-foreground">
                  Filenames must match the Photo column in CSV — e.g. CSV has 1 / jamil → ZIP has 1.jpg / jamil.jpg (extension optional in CSV)
                </p>
                                <label className="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed p-8 cursor-pointer hover:bg-muted/50">
                  <FileUp className="h-6 w-6 text-muted-foreground" />
                  <span className="text-sm text-muted-foreground">
                    Upload photos (multiple images or .zip)
                  </span>
                  <input
                    type="file"
                    accept=".zip,image/jpeg,image/png,image/webp,image/gif"
                    multiple
                    className="hidden"
                    onChange={async (e) => {
                      const files = Array.from(e.target.files || []);
                      if (!files.length) return;
                      const map: Record<string, string> = { ...photoMap };
                      try {
                        for (const f of files) {
                          if (f.name.toLowerCase().endsWith(".zip") || f.type === "application/zip") {
                            try {
                              const JSZip = (await import("jszip")).default;
                              const zip = await JSZip.loadAsync(await f.arrayBuffer());
                              for (const path of Object.keys(zip.files)) {
                                const entry = zip.files[path];
                                if (entry.dir || path.includes("..")) continue;
                                const base = path.split("/").pop() || path;
                                if (!/\.(jpe?g|png|webp|gif)$/i.test(base)) continue;
                                const blob = await entry.async("blob");
                                if (blob.size > 5 * 1024 * 1024) continue;
                                const dataUrl = await new Promise<string>((res, rej) => {
                                  const r = new FileReader();
                                  r.onload = () => res(r.result as string);
                                  r.onerror = rej;
                                  r.readAsDataURL(blob);
                                });
                                const key = base.toLowerCase().replace(/\s+/g, "");
                                map[key] = dataUrl;
                                map[key.replace(/\.(jpe?g|png|webp|gif)$/i, "")] = dataUrl;
                              }
                              setZipName(f.name);
                            } catch {
                              toast.error("Install jszip: run npm install jszip — or upload images directly");
                            }
                          } else if (f.type.startsWith("image/")) {
                            const dataUrl = await new Promise<string>((res, rej) => {
                              const r = new FileReader();
                              r.onload = () => res(r.result as string);
                              r.onerror = rej;
                              r.readAsDataURL(f);
                            });
                            const key = f.name.toLowerCase().replace(/\s+/g, "");
                            map[key] = dataUrl;
                            map[key.replace(/\.(jpe?g|png|webp|gif)$/i, "")] = dataUrl;
                            setZipName((prev) => prev || `${files.length} image(s)`);
                          }
                        }
                        setPhotoMap(map);
                        const stats = computePhotoMatches(rows, headers, map, mapping);
                        toast.success(
                          `${Object.keys(map).length} photo keys ready · matched ${stats.matched}, missing ${stats.missing}`
                        );
                      } catch (err) {
                        console.error(err);
                        toast.error("Photo load failed");
                      }
                      e.target.value = "";
                    }}
                  />
                </label>
                {(zipName || Object.keys(photoMap).length > 0) && (
                  <div className="space-y-2 rounded-md border border-border bg-muted/30 p-3 text-sm">
                    <p className="text-xs text-muted-foreground">
                      {zipName || "Photos"} · {Object.keys(photoMap).length} keys loaded
                    </p>
                    <div className="flex flex-wrap gap-3 text-xs">
                      <span className="font-medium text-green-600 dark:text-green-400">
                        Matched: {photoMatchStats.matched}
                      </span>
                      <span className="font-medium text-amber-600 dark:text-amber-400">
                        Missing: {photoMatchStats.missing}
                      </span>
                      <span className="font-medium text-muted-foreground">
                        Extra: {photoMatchStats.extra}
                      </span>
                    </div>
                    {photoMatchStats.missing > 0 && (
                      <p className="text-[11px] text-amber-700 dark:text-amber-300">
                        Some CSV rows have no matching photo filename. Check Photo column vs uploaded names.
                      </p>
                    )}
                    {photoMatchStats.matched === 0 && rows.length > 0 && Object.keys(photoMap).length > 0 && (
                      <p className="text-[11px] text-destructive">
                        No matches. Filenames must match the Photo column value (e.g. jamil.jpg or jamil).
                      </p>
                    )}
                  </div>
                )}
              </div>

              <div className="flex justify-between">
                <Button variant="outline" onClick={() => setStep(1)}>
                  Back
                </Button>
                <Button disabled={!rows.length} onClick={() => setStep(3)}>
                  Next
                </Button>
              </div>
            </CardContent>
          </Card>
        )}

        {step === 3 && (
          <Card>
            <CardHeader>
              <CardTitle>Field mapping</CardTitle>
              <CardDescription>Matched by Field Title (case-insensitive)</CardDescription>
            </CardHeader>
            <CardContent>
              <div className="overflow-x-auto rounded border">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="bg-muted text-left">
                      <th className="p-2">Template Field</th>
                      <th className="p-2">Side</th>
                      <th className="p-2">CSV Header</th>
                      <th className="p-2">Sample</th>
                      <th className="p-2">Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {uniqueTitles.map((ft) => {
                      const sides = designFields
                        .filter((f) => f.fieldTitle === ft)
                        .map((f) => f.side)
                        .join("+");
                      const col = mapping[ft];
                      const sample = col && rows[0] ? rows[0][col] : "";
                      return (
                        <tr key={ft} className="border-t border-border">
                          <td className="p-2 font-medium">{ft}</td>
                          <td className="p-2 text-xs text-muted-foreground">{sides}</td>
                          <td className="p-2">
                            <select
                              className="h-8 w-full rounded border border-input bg-background px-2 text-xs"
                              value={col || ""}
                              onChange={(e) =>
                                setMapping((m) => ({ ...m, [ft]: e.target.value || null }))
                              }
                            >
                              <option value="">— Skip —</option>
                              {headers.map((h) => (
                                <option key={h} value={h}>
                                  {h}
                                </option>
                              ))}
                            </select>
                          </td>
                          <td className="p-2 text-muted-foreground truncate max-w-[120px]">{sample}</td>
                          <td className="p-2">
                            {col ? (
                              <span className="text-xs text-emerald-500">Matched</span>
                            ) : (
                              <span className="text-xs text-amber-500">Unmapped</span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <div className="mt-4 flex justify-between">
                <Button variant="outline" onClick={() => setStep(2)}>
                  Back
                </Button>
                <Button onClick={() => setStep(4)}>Next — Generation mode</Button>
              </div>
            </CardContent>
          </Card>
        )}

        {step === 4 && (
          <Card>
            <CardHeader>
              <CardTitle>Generation mode</CardTitle>
              <CardDescription>
                Template designs are never modified — mode only controls what is exported
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="grid gap-3 sm:grid-cols-3">
                {(
                  [
                    { id: "both" as GenMode, title: "Front + Back", desc: "Both sides per record (paired)" },
                    { id: "front" as GenMode, title: "Front Only", desc: "Only front pages" },
                    { id: "back" as GenMode, title: "Back Only", desc: "Only back pages" },
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setMode(opt.id)}
                    className={cn(
                      "rounded-xl border p-4 text-left transition-colors",
                      mode === opt.id ? "border-primary bg-primary/10 ring-2 ring-primary/30" : "hover:bg-muted"
                    )}
                  >
                    <p className="font-semibold">{opt.title}</p>
                    <p className="text-xs text-muted-foreground mt-1">{opt.desc}</p>
                  </button>
                ))}
              </div>
              <div className="flex justify-between">
                <Button variant="outline" onClick={() => setStep(3)}>
                  Back
                </Button>
                <Button onClick={() => setStep(5)}>Next — Preview</Button>
              </div>
            </CardContent>
          </Card>
        )}

        {step === 5 && (
          <Card>
            <CardHeader>
              <CardTitle>Live preview</CardTitle>
              <CardDescription>
                Record {previewIdx + 1} / {rows.length} · Mode: {mode}
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              {mode === "both" && (
                <div className="flex gap-2 justify-center">
                  <Button
                    size="sm"
                    variant={previewSide === "front" ? "default" : "outline"}
                    onClick={() => setPreviewSide("front")}
                  >
                    Front
                  </Button>
                  <Button
                    size="sm"
                    variant={previewSide === "back" ? "default" : "outline"}
                    onClick={() => setPreviewSide("back")}
                  >
                    Back
                  </Button>
                </div>
              )}
              <div className="flex items-center justify-center gap-3">
                <Button
                  variant="outline"
                  size="icon"
                  disabled={previewIdx <= 0}
                  onClick={() => setPreviewIdx((i) => i - 1)}
                >
                  <ChevronLeft className="h-4 w-4" />
                </Button>
                <div className="min-h-[280px] flex items-center justify-center rounded-lg bg-muted/40 p-4">
                  {previewUrl ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={previewUrl} alt="Preview" className="max-h-[320px] rounded shadow-lg" />
                  ) : (
                    <Loader2 className="h-8 w-8 animate-spin text-primary" />
                  )}
                </div>
                <Button
                  variant="outline"
                  size="icon"
                  disabled={previewIdx >= rows.length - 1}
                  onClick={() => setPreviewIdx((i) => i + 1)}
                >
                  <ChevronRight className="h-4 w-4" />
                </Button>
              </div>
              <div className="flex justify-between">
                <Button variant="outline" onClick={() => setStep(4)}>
                  Back
                </Button>
                <Button onClick={generate} disabled={generating}>
                  {generating
                    ? `Generating ${progress.done}/${progress.total}…`
                    : "Generate PDF"}
                </Button>
              </div>
            </CardContent>
          </Card>
        )}

        {step === 6 && (
          <Card>
            <CardHeader>
              <CardTitle>Done</CardTitle>
              <CardDescription>PDF downloaded. Template designs were not modified.</CardDescription>
            </CardHeader>
            <CardContent className="flex gap-2">
              <Button onClick={() => setStep(5)}>Generate again</Button>
              <Button
                variant="outline"
                onClick={() => {
                  setStep(1);
                  setTemplateId(null);
                  setRows([]);
                }}
              >
                Start over
              </Button>
            </CardContent>
          </Card>
        )}
      </div>
    </div>
  );
}
