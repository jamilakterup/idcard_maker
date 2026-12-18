"use client";

import { useRef, useState, useCallback, useEffect } from "react";
import { useSearchParams, useRouter } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { Header } from "@/components/layout/header";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Type, Image as ImageIcon, QrCode, Square, Circle, Minus, Upload,
  ZoomIn, ZoomOut, Save, Eye, Undo, Redo, Trash2, MousePointer2,
  Bold, Italic, Underline, AlignLeft, AlignCenter, AlignRight,
  FileUp, Download, Table, Layers, CircleDot, SquareIcon,
  ChevronDown, Triangle, Star, MoveRight, Lock, Unlock,
} from "lucide-react";
import { toast } from "sonner";
import dynamic from "next/dynamic";

const IdCanvas = dynamic(
  () => import("@/components/editor/id-canvas").then((m) => m.IdCanvas),
  {
    ssr: false,
    loading: () => (
      <div className="flex h-full items-center justify-center bg-muted/20">
        <div className="h-8 w-8 animate-spin rounded-full border-2 border-primary border-t-transparent" />
      </div>
    ),
  }
);
import { SizeSetup } from "@/components/editor/size-setup";
import { useEditorStore, EditorTool } from "@/stores/editor-store";
import { templateService } from "@/services/template.service";
import { uploadImageFile, persistFabricImageSources } from "@/lib/upload";
import { extractFieldsFromDesign } from "@/lib/bulk/mapping";
import { FONT_FAMILIES } from "@/lib/editor/constants";
import { cn } from "@/lib/utils";

const primaryTools: { id: EditorTool; icon: React.ElementType; label: string }[] = [
  { id: "select", icon: MousePointer2, label: "Select" },
  { id: "text", icon: Type, label: "Text" },
  { id: "image", icon: ImageIcon, label: "Image" },
  { id: "qr", icon: QrCode, label: "QR" },
];

const shapeTools: { id: EditorTool; icon: React.ElementType; label: string }[] = [
  { id: "rect", icon: Square, label: "Rectangle" },
  { id: "circle", icon: Circle, label: "Circle" },
  { id: "ellipse", icon: CircleDot, label: "Ellipse" },
  { id: "triangle", icon: Triangle, label: "Triangle" },
  { id: "star", icon: Star, label: "Star" },
];

const lineTools: { id: EditorTool; icon: React.ElementType; label: string }[] = [
  { id: "line", icon: Minus, label: "Line" },
  { id: "arrow", icon: MoveRight, label: "Arrow" },
];

function getCanvasJson(): Promise<string> {
  return new Promise((resolve) => {
    window.dispatchEvent(
      new CustomEvent("editor:force-json", { detail: { resolve } })
    );
    setTimeout(() => resolve(""), 1500);
  });
}

export default function CreatePage() {
  const imageRef = useRef<HTMLInputElement>(null);
  const bgRef = useRef<HTMLInputElement>(null);
  const pdfRef = useRef<HTMLInputElement>(null);
  const excelRef = useRef<HTMLInputElement>(null);
  const shapeImageRef = useRef<HTMLInputElement>(null);
  const [saving, setSaving] = useState(false);
  const [qrText, setQrText] = useState("https://idstudio.app");
  const [excelRows, setExcelRows] = useState<Record<string, string>[]>([]);
  const [excelHeaders, setExcelHeaders] = useState<string[]>([]);
  const [generating, setGenerating] = useState(false);
  const [shapeMenuOpen, setShapeMenuOpen] = useState(false);
  const [lineMenuOpen, setLineMenuOpen] = useState(false);
  const [activeShape, setActiveShape] = useState<EditorTool>("rect");
  const [activeLine, setActiveLine] = useState<EditorTool>("line");
  const [showBulk, setShowBulk] = useState(false);
  const [newField, setNewField] = useState("");
  const [propsOpen, setPropsOpen] = useState(true);
  /** Background image locked (default true) — drives top toolbar icon */
  const [bgLocked, setBgLocked] = useState(true);
  const [canGroup, setCanGroup] = useState(false);
  const [canUngroup, setCanUngroup] = useState(false);

  const {
    side, tool, zoom, selectedId, selectedType, selectedText,
    selectedMeta,
    canUndo, canRedo, templateName, templateId, frontJson, backJson,
    setupDone, canvas, textStyle, dynamicFields,
    setSide, setTool, setZoom, setTemplateName, setTemplateId, setDirty,
    setTextStyle, setSetupDone, setSelectedText,
    setSelectedMeta, addDynamicField, removeDynamicField,
    syncDynamicFieldsFromDesigns, setHydrating, setHydrateError, isHydrating, hydrateError,
    setSideJson, pushSideHistory,
  } = useEditorStore();

  const searchParams = useSearchParams();
  const router = useRouter();
  const queryClient = useQueryClient();
  const [loadingTemplate, setLoadingTemplate] = useState(false);
  /** Card corner radius in px for export/preview (0 = square) */
  const [cornerRadius, setCornerRadius] = useState(16);

  // When a QR is selected on canvas, fill the QR Content input
  useEffect(() => {
    const onQrSelected = (e: Event) => {
      const content = (e as CustomEvent).detail?.content;
      if (typeof content === "string" && content) setQrText(content);
    };
    window.addEventListener("editor:qr-selected", onQrSelected);
    return () => window.removeEventListener("editor:qr-selected", onQrSelected);
  }, []);

  // Keep top lock icon in sync with canvas bg lock state
  useEffect(() => {
    const onLock = (e: Event) => {
      const locked = (e as CustomEvent).detail?.locked;
      if (typeof locked === "boolean") setBgLocked(locked);
    };
    window.addEventListener("editor:bg-lock-changed", onLock);
    return () => window.removeEventListener("editor:bg-lock-changed", onLock);
  }, []);

  // Group / Ungroup toolbar button enable state
  useEffect(() => {
    const onSel = (e: Event) => {
      const d = (e as CustomEvent).detail || {};
      setCanGroup(!!d.canGroup);
      setCanUngroup(!!d.canUngroup);
    };
    window.addEventListener("editor:selection-meta", onSel);
    return () => window.removeEventListener("editor:selection-meta", onSel);
  }, []);

  // Single reliable load path for Edit/Use — set JSON before mounting canvas
  useEffect(() => {
    const tid = searchParams.get("template") || searchParams.get("use");
    const isUse = !!searchParams.get("use");
    if (!tid) return;
    if (setupDone && templateId === tid && !isUse) return;
    if (setupDone && isUse && templateName.includes("(copy)")) return;

    let cancelled = false;
    (async () => {
      setLoadingTemplate(true);
      setHydrating(true);
      setHydrateError(null);
      try {
        const res = await templateService.getById(tid);
        const tpl = res.data?.template;
        if (!tpl || cancelled) return;

        const cc = (tpl.canvasConfig || {}) as {
          widthPx?: number; heightPx?: number; widthMm?: number; heightMm?: number;
          dpi?: number; orientation?: string; unit?: string; preset?: string;
        };

        if (cc.widthPx && cc.heightPx) {
          useEditorStore.getState().setCanvas({
            widthPx: cc.widthPx,
            heightPx: cc.heightPx,
            widthMm: cc.widthMm || 85.6,
            heightMm: cc.heightMm || 53.98,
            dpi: cc.dpi || 300,
            orientation: (cc.orientation as "landscape" | "portrait" | "custom") || "portrait",
            unit: (cc.unit as "mm" | "px" | "cm" | "in") || "mm",
            preset: cc.preset || "custom",
          });
        }

        const front = tpl.frontDesign && Object.keys(tpl.frontDesign).length
          ? JSON.stringify(tpl.frontDesign)
          : null;
        const back = tpl.backDesign && Object.keys(tpl.backDesign).length
          ? JSON.stringify(tpl.backDesign)
          : null;

        // Critical: write JSON into store BEFORE setupDone so IdCanvas mounts with data
        if (front) {
          useEditorStore.getState().initSideHistory("front", front);
        }
        if (back) {
          useEditorStore.getState().initSideHistory("back", back);
        } else {
          useEditorStore.getState().initSideHistory(
            "back",
            JSON.stringify({ version: "5.3.0", objects: [], background: "#ffffff" })
          );
        }

        setTemplateId(isUse ? null : tpl._id);
        setTemplateName(isUse ? `${tpl.templateName} (copy)` : tpl.templateName);
        useEditorStore.getState().setSide("front");
        useEditorStore.getState().syncDynamicFieldsFromDesigns(front, back);
        useEditorStore.getState().setSetupDone(true);
        toast.success(isUse ? "Template loaded as copy" : "Template loaded for editing");
        router.replace("/create");
      } catch (err) {
        console.error(err);
        setHydrateError("Failed to load template. It may have been deleted.");
        toast.error("Failed to load template");
      } finally {
        if (!cancelled) {
          setLoadingTemplate(false);
          setHydrating(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams]);


  const applyTextStyle = (partial: Partial<typeof textStyle> & { text?: string; defaultText?: string; fieldTitle?: string; isDynamic?: boolean }) => {
    if (partial.text !== undefined) setSelectedText(partial.text);
    setTextStyle(partial);
    window.dispatchEvent(new CustomEvent("editor:apply-style", { detail: partial }));
  };

  const handleTool = useCallback(async (t: EditorTool) => {
    if (t === "image") { imageRef.current?.click(); return; }
    if (t === "qr") {
      try {
        const QRCode = (await import("qrcode")).default;
        const dataUrl = await QRCode.toDataURL(qrText || "ID Studio", {
          width: 256, margin: 1, color: { dark: "#000000", light: "#ffffff" },
        });
        window.dispatchEvent(new CustomEvent("editor:add-qr", {
          detail: { dataUrl, content: qrText, fieldTitle: "QR" },
        }));
      } catch { toast.error("QR failed"); }
      return;
    }
    // Premiere-style: only switch tool mode; place on canvas click
    setTool(t);
    if (shapeTools.some((s) => s.id === t)) setActiveShape(t);
    if (lineTools.some((s) => s.id === t)) setActiveLine(t);
    setShapeMenuOpen(false);
    setLineMenuOpen(false);
  }, [qrText, setTool]);

  const readDataUrl = (file: File) =>
    new Promise<string>((res, rej) => {
      const r = new FileReader();
      r.onload = () => res(r.result as string);
      r.onerror = rej;
      r.readAsDataURL(file);
    });

  const handleImage = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    if (!f?.type.startsWith("image/")) return;
    try {
      toast.info("Uploading image…");
      const url = await uploadImageFile(f);
      const abs = url.startsWith("http") || url.startsWith("data:") ? url : `${window.location.origin}${url}`;
      window.dispatchEvent(new CustomEvent("editor:add-image", { detail: { dataUrl: abs } }));
      toast.success("Image added");
    } catch (err) {
      console.error(err);
      toast.error(err instanceof Error ? err.message : "Upload failed");
    }
    e.target.value = "";
  };

  const handleBg = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    if (!f?.type.startsWith("image/")) { toast.error("Image only — use PDF button for PDF"); return; }
    try {
      toast.info("Uploading background…");
      const url = await uploadImageFile(f);
      const abs = url.startsWith("http") || url.startsWith("data:") ? url : `${window.location.origin}${url}`;
      window.dispatchEvent(new CustomEvent("editor:set-bg", { detail: { dataUrl: abs } }));
      toast.success("Background applied");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Upload failed");
    }
    e.target.value = "";
  };

  const handlePdf = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    if (!f || f.type !== "application/pdf") { toast.error("Select a PDF"); return; }
    try {
      toast.info("Rendering PDF…");
      const pdfjs = await import("pdfjs-dist");
      pdfjs.GlobalWorkerOptions.workerSrc =
        `https://cdnjs.cloudflare.com/ajax/libs/pdf.js/${pdfjs.version}/pdf.worker.min.mjs`;
      const doc = await pdfjs.getDocument({ data: await f.arrayBuffer() }).promise;
      const page = await doc.getPage(1);
      const viewport = page.getViewport({ scale: 2.5 });
      const el = document.createElement("canvas");
      el.width = viewport.width;
      el.height = viewport.height;
      const context = el.getContext("2d");

      if (!context) {
        throw new Error("Unable to create canvas context");
      }

      await page.render({
        canvasContext: context,
        viewport,
      }).promise;
      // Upload rendered PNG so it persists
      const dataUrl = el.toDataURL("image/png");
      try {
        const permanent = await uploadImageFile(
          new File([await (await fetch(dataUrl)).blob()], "bg-pdf.png", { type: "image/png" })
        );
        const abs = permanent.startsWith("http") || permanent.startsWith("data:") ? permanent : `${window.location.origin}${permanent}`;
        window.dispatchEvent(new CustomEvent("editor:set-bg", { detail: { dataUrl: abs } }));
      } catch {
        window.dispatchEvent(new CustomEvent("editor:set-bg", { detail: { dataUrl } }));
      }
      toast.success("PDF background applied");
    } catch (err) {
      console.error(err);
      toast.error("PDF render failed");
    }
    e.target.value = "";
  };

  const handleSave = async () => {
    if (!templateName.trim()) { toast.error("Enter template name"); return; }
    setSaving(true);
    try {
      const currentJson = await getCanvasJson();
      let front = frontJson;
      let back = backJson;
      if (currentJson) {
        if (side === "front") {
          front = currentJson;
          setSideJson("front", currentJson);
        } else {
          back = currentJson;
          setSideJson("back", currentJson);
        }
      }

      const parseSafe = (s: string | null) => {
        if (!s) return {};
        try { return JSON.parse(s); } catch { return {}; }
      };

      toast.info("Saving images & template…");
      let frontDesign = parseSafe(front);
      let backDesign = parseSafe(back);
      try {
        frontDesign = await persistFabricImageSources(frontDesign);
        backDesign = await persistFabricImageSources(backDesign);
      } catch (e) {
        console.warn("Image persist partial", e);
      }

      const thumbnail: string = await new Promise((resolve) => {
        window.dispatchEvent(
          new CustomEvent("editor:export-png", {
            detail: { rounded: cornerRadius > 0, radiusPx: cornerRadius, resolve },
          })
        );
        setTimeout(() => resolve(""), 2000);
      });

      const autoFields = [
        ...extractFieldsFromDesign(frontDesign, "front"),
        ...extractFieldsFromDesign(backDesign, "back"),
      ]
        .filter((f) => f.isDynamic)
        .map((f) => f.fieldTitle);

      const payload = {
        templateName: templateName.trim(),
        frontDesign,
        backDesign,
        elements: Array.from(new Set(autoFields)),
        canvasConfig: {
          widthPx: canvas.widthPx,
          heightPx: canvas.heightPx,
          widthMm: canvas.widthMm,
          heightMm: canvas.heightMm,
          dpi: canvas.dpi,
          orientation: canvas.orientation,
          unit: canvas.unit,
        },
        thumbnail: thumbnail || null,
      };

      if (templateId) {
        await templateService.update(templateId, payload);
        toast.success("Template saved ✓");
      } else {
        const res = await templateService.create(payload);
        const id = res.data?.template?._id;
        if (id) setTemplateId(id);
        toast.success("Template saved ✓");
      }
      // Refresh templates list so new/updated template appears without manual refresh
      await queryClient.invalidateQueries({ queryKey: ["templates"] });
      syncDynamicFieldsFromDesigns(front, back);
      setDirty(false);
    } catch (err: unknown) {
      console.error(err);
      const e = err as { message?: string; response?: { data?: { message?: string } } };
      toast.error(e.response?.data?.message || e.message || "Save failed");
    } finally {
      setSaving(false);
    }
  };

  const downloadPng = () => {
    window.dispatchEvent(
      new CustomEvent("editor:export-png", {
        detail: {
          rounded: cornerRadius > 0,
          radiusPx: cornerRadius,
          resolve: (url: string) => {
            if (!url) return;
            const a = document.createElement("a");
            a.href = url;
            a.download = `${templateName || "id-card"}-${side}.png`;
            a.click();
          },
        },
      })
    );
  };

  const downloadDemoCsv = () => {
    const frontFields = extractFieldsFromDesign(
      frontJson ? JSON.parse(frontJson) : {},
      "front"
    ).filter((f) => f.isDynamic);
    const backFields = extractFieldsFromDesign(
      backJson ? JSON.parse(backJson) : {},
      "back"
    ).filter((f) => f.isDynamic);
    const headers = Array.from(
      new Set([...frontFields, ...backFields].map((f) => f.fieldTitle))
    );
    const cols = headers.length ? headers : ["Name", "ID", "Email"];
    const sample = cols.map((h, i) => (i === 0 ? "John Doe" : i === 1 ? "STU-001" : `sample_${h}`));
    const csv = [cols.join(","), sample.join(",")].join("\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "id-studio-demo.csv";
    a.click();
    URL.revokeObjectURL(a.href);
    toast.success("Demo CSV downloaded");
  };

  const handleExcel = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    if (!f) return;
    try {
      const XLSX = await import("xlsx");
      const wb = XLSX.read(await f.arrayBuffer());
      const rows = XLSX.utils.sheet_to_json<Record<string, string>>(wb.Sheets[wb.SheetNames[0]], { defval: "" });
      if (!rows.length) { toast.error("Empty file"); return; }
      setExcelHeaders(Object.keys(rows[0]));
      setExcelRows(rows.slice(0, 500));
      setShowBulk(true);
      toast.success(`${rows.length} rows loaded`);
    } catch { toast.error("Parse failed"); }
    e.target.value = "";
  };

  const generateBulkPdf = async () => {
    if (!excelRows.length) { toast.error("Upload Excel/CSV first"); return; }
    setGenerating(true);
    try {
      const png: string = await new Promise((resolve) => {
        window.dispatchEvent(
          new CustomEvent("editor:export-png", {
            detail: { rounded: cornerRadius > 0, radiusPx: cornerRadius, resolve },
          })
        );
        setTimeout(() => resolve(""), 2500);
      });
      if (!png) { toast.error("Export failed"); setGenerating(false); return; }

      const { jsPDF } = await import("jspdf");
      const pdf = new jsPDF({
        orientation: canvas.widthPx >= canvas.heightPx ? "landscape" : "portrait",
        unit: "mm",
        format: [canvas.widthMm, canvas.heightMm],
      });

      const max = Math.min(excelRows.length, 100);
      for (let i = 0; i < max; i++) {
        if (i > 0) {
          pdf.addPage(
            [canvas.widthMm, canvas.heightMm],
            canvas.widthPx >= canvas.heightPx ? "landscape" : "portrait"
          );
        }
        pdf.addImage(png, "PNG", 0, 0, canvas.widthMm, canvas.heightMm);
        const row = excelRows[i];
        pdf.setFontSize(7);
        pdf.setTextColor(80);
        pdf.text(
          `#${i + 1} ${Object.values(row).slice(0, 4).join(" · ")}`.slice(0, 80),
          2,
          canvas.heightMm - 1.5
        );
      }
      pdf.save(`${templateName || "id-cards"}-bulk.pdf`);
      toast.success(`PDF ready · ${max} cards`);
    } catch (err) {
      console.error(err);
      toast.error("Bulk PDF failed");
    } finally {
      setGenerating(false);
    }
  };


  const loadTid = searchParams.get("template") || searchParams.get("use");
  const isText = selectedType === "i-text" || selectedType === "text";
  const isImage = selectedType === "image";
  const isQrObj = isImage && !!selectedMeta.isQr;
  const isPhotoImg = isImage && !selectedMeta.isQr && !selectedMeta.isBackground;
  const isShape =
    selectedType === "rect" ||
    selectedType === "circle" ||
    selectedType === "ellipse" ||
    selectedType === "triangle" ||
    selectedType === "polygon" ||
    selectedType === "line" ||
    selectedType === "group";

  // Edit/Use: show skeleton until JSON is in the store and setupDone
  if (loadTid && (loadingTemplate || isHydrating || !setupDone)) {
    return (
      <div className="flex h-full flex-col overflow-hidden">
        <Header title="ID Card Editor" />
        <div className="flex flex-1 flex-col items-center justify-center gap-3 bg-background">
          <div className="h-10 w-10 animate-spin rounded-full border-2 border-primary border-t-transparent" />
          <p className="text-sm text-muted-foreground">Loading saved design…</p>
          <div className="mt-4 w-56 space-y-2">
            <div className="h-3 rounded bg-muted animate-pulse" />
            <div className="h-28 rounded bg-muted animate-pulse" />
            <div className="h-3 w-2/3 rounded bg-muted animate-pulse" />
          </div>
        </div>
      </div>
    );
  }

  if (hydrateError) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-8">
        <p className="text-destructive">{hydrateError}</p>
        <Button onClick={() => { setHydrateError(null); router.push("/templates"); }}>Back to templates</Button>
      </div>
    );
  }

  if (!setupDone) {
    return (
      <div className="flex h-full flex-col overflow-hidden">
        <Header title="ID Card Editor" />
        <div className="flex-1 overflow-y-auto">
          <SizeSetup onDone={() => { }} />
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <Header title="ID Card Editor" />
      <div className="flex flex-1 min-h-0 overflow-hidden">
        {/* Tools rail + flyout cards */}
        <div className="flex w-12 shrink-0 flex-col items-center gap-1 border-r border-border bg-card/80 py-2 overflow-visible relative z-30">
          {primaryTools.map((t) => {
            const Icon = t.icon;
            return (
              <Button key={t.id} variant="ghost" size="icon" title={t.label}
                className={cn(
                  "h-9 w-9 rounded-lg",
                  tool === t.id && "bg-primary text-primary-foreground hover:bg-primary/90 hover:text-primary-foreground"
                )}
                onClick={() => { setShapeMenuOpen(false); setLineMenuOpen(false); handleTool(t.id); }}>
                <Icon className="h-4 w-4" />
              </Button>
            );
          })}

          {/* Shapes flyout card */}
          <div className="relative">
            <Button
              variant="ghost"
              size="icon"
              title="Shapes — drag to draw"
              className={cn(
                "h-9 w-9 rounded-lg",
                shapeTools.some((s) => s.id === tool) && "bg-primary text-primary-foreground hover:bg-primary/90 hover:text-primary-foreground"
              )}
              onClick={() => { setShapeMenuOpen((o) => !o); setLineMenuOpen(false); }}
            >
              {(() => {
                const active = shapeTools.find((s) => s.id === activeShape) || shapeTools[0];
                const Icon = active.icon;
                return <Icon className="h-4 w-4" />;
              })()}
            </Button>
            {shapeMenuOpen && (
              <div className="absolute left-[calc(100%+6px)] top-1/2 -translate-y-1/2 z-50 w-44 rounded-xl border border-border bg-card p-2 shadow-xl ring-1 ring-black/5">
                <p className="px-1.5 pb-1.5 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">Shapes · drag to size</p>
                <div className="grid grid-cols-1 gap-0.5">
                  {shapeTools.map((s) => {
                    const Icon = s.icon;
                    return (
                      <button
                        key={s.id}
                        type="button"
                        className={cn(
                          "flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-xs transition hover:bg-muted",
                          tool === s.id && "bg-primary/15 text-primary font-medium"
                        )}
                        onClick={() => handleTool(s.id)}
                      >
                        <span className="flex h-7 w-7 items-center justify-center rounded-md bg-muted">
                          <Icon className="h-3.5 w-3.5" />
                        </span>
                        {s.label}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          {/* Line flyout card */}
          <div className="relative">
            <Button
              variant="ghost"
              size="icon"
              title="Line / Arrow — drag to draw"
              className={cn(
                "h-9 w-9 rounded-lg",
                lineTools.some((s) => s.id === tool) && "bg-primary text-primary-foreground hover:bg-primary/90 hover:text-primary-foreground"
              )}
              onClick={() => { setLineMenuOpen((o) => !o); setShapeMenuOpen(false); }}
            >
              {(() => {
                const active = lineTools.find((s) => s.id === activeLine) || lineTools[0];
                const Icon = active.icon;
                return <Icon className="h-4 w-4" />;
              })()}
            </Button>
            {lineMenuOpen && (
              <div className="absolute left-[calc(100%+6px)] top-1/2 -translate-y-1/2 z-50 w-40 rounded-xl border border-border bg-card p-2 shadow-xl ring-1 ring-black/5">
                <p className="px-1.5 pb-1.5 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">Lines · drag</p>
                <div className="grid grid-cols-1 gap-0.5">
                  {lineTools.map((s) => {
                    const Icon = s.icon;
                    return (
                      <button
                        key={s.id}
                        type="button"
                        className={cn(
                          "flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-xs transition hover:bg-muted",
                          tool === s.id && "bg-primary/15 text-primary font-medium"
                        )}
                        onClick={() => handleTool(s.id)}
                      >
                        <span className="flex h-7 w-7 items-center justify-center rounded-md bg-muted">
                          <Icon className="h-3.5 w-3.5" />
                        </span>
                        {s.label}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          <div className="my-1 h-px w-6 bg-border" />
          <Button variant="ghost" size="icon" title="Background image" className="h-9 w-9 rounded-lg" onClick={() => bgRef.current?.click()}>
            <Upload className="h-4 w-4" />
          </Button>
          <Button variant="ghost" size="icon" title="Background PDF" className="h-9 w-9 rounded-lg" onClick={() => pdfRef.current?.click()}>
            <FileUp className="h-4 w-4" />
          </Button>
          <Button variant="ghost" size="icon" title="Delete" className="h-9 w-9 rounded-lg text-destructive"
            onClick={() => window.dispatchEvent(new Event("editor:delete"))}>
            <Trash2 className="h-4 w-4" />
          </Button>
        </div>

        {/* Center */}
        <div className="flex flex-1 flex-col min-w-0 min-h-0">
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-1 border-b border-border px-2 py-1.5">
            <Tabs
              value={side}
              onValueChange={async (v) => {
                const next = v as "front" | "back";
                if (next === side) return;
                // Always persist current canvas before switching so nothing is lost
                try {
                  const currentJson = await getCanvasJson();
                  if (currentJson) {
                    pushSideHistory(side, currentJson);
                  }
                } catch {
                  /* ignore — still switch */
                }
                setSide(next);
              }}
            >
              <TabsList className="h-8">
                <TabsTrigger value="front" className="text-xs px-2 h-7">Front</TabsTrigger>
                <TabsTrigger value="back" className="text-xs px-2 h-7">Back</TabsTrigger>
              </TabsList>
            </Tabs>
            <div className="flex flex-wrap items-center gap-0.5">
              <Button variant="ghost" size="icon" className="h-8 w-8" onClick={() => setZoom(Math.max(25, zoom - 10))}><ZoomOut className="h-3.5 w-3.5" /></Button>
              <span className="w-9 text-center text-[11px] text-muted-foreground">{zoom}%</span>
              <Button variant="ghost" size="icon" className="h-8 w-8" onClick={() => setZoom(Math.min(200, zoom + 10))}><ZoomIn className="h-3.5 w-3.5" /></Button>
              <Button variant="ghost" size="icon" className="h-8 w-8" title="Undo (Ctrl+Z)" disabled={!canUndo} onClick={() => window.dispatchEvent(new Event("editor:undo"))}><Undo className="h-3.5 w-3.5" /></Button>
              <Button variant="ghost" size="icon" className="h-8 w-8" title="Redo (Ctrl+Y)" disabled={!canRedo} onClick={() => window.dispatchEvent(new Event("editor:redo"))}><Redo className="h-3.5 w-3.5" /></Button>
              <Button
                variant="ghost"
                size="icon"
                className="h-8 w-8"
                title={bgLocked ? "Unlock background" : "Lock background"}
                onClick={() => window.dispatchEvent(new Event("editor:toggle-bg-lock"))}
              >
                {bgLocked ? <Lock className="h-3.5 w-3.5" /> : <Unlock className="h-3.5 w-3.5" />}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                className="h-8 px-2 text-xs"
                title="Group selected (Ctrl+G)"
                disabled={!canGroup}
                onClick={() => window.dispatchEvent(new Event("editor:group"))}
              >
                Group
              </Button>
              <Button
                variant="ghost"
                size="sm"
                className="h-8 px-2 text-xs"
                title="Ungroup (Ctrl+Shift+G)"
                disabled={!canUngroup}
                onClick={() => window.dispatchEvent(new Event("editor:ungroup"))}
              >
                Ungroup
              </Button>

              <Button
                variant="outline"
                size="sm"
                className="h-8 text-xs"
                onClick={() =>
                  window.dispatchEvent(
                    new CustomEvent("editor:preview", {
                      detail: { rounded: cornerRadius > 0, radiusPx: cornerRadius },
                    })
                  )
                }
              >
                <Eye className="mr-1 h-3 w-3" />Preview
              </Button>
              <Button variant="outline" size="sm" className="h-8 text-xs" onClick={downloadPng}>
                <Download className="mr-1 h-3 w-3" />PNG
              </Button>
              <Button size="sm" className="h-8 text-xs" onClick={handleSave} disabled={saving}>
                <Save className="mr-1 h-3 w-3" />{saving ? "…" : "Save"}
              </Button>
              <Button variant="ghost" size="sm" className="h-8 text-xs lg:hidden" onClick={() => setPropsOpen((o) => !o)}>
                Props
              </Button>
            </div>
          </div>
          <div className="flex-1 min-h-0 overflow-hidden">
            <IdCanvas />
          </div>
        </div>

        {/* Properties — simplified */}
        <div className={cn(
          "w-full sm:w-64 shrink-0 flex-col border-l border-border bg-card overflow-y-auto",
          propsOpen ? "flex absolute right-0 top-16 bottom-0 z-20 sm:static sm:top-auto" : "hidden lg:flex"
        )}>
          <div className="border-b border-border px-3 py-2.5 flex items-center justify-between sticky top-0 bg-card z-10">
            <h3 className="text-sm font-semibold tracking-tight">Properties</h3>
            <Button variant="ghost" size="sm" className="lg:hidden h-7" onClick={() => setPropsOpen(false)}>Close</Button>
          </div>
          <div className="space-y-4 p-3 pb-10">
            <div className="space-y-1.5">
              <Label className="text-[11px] text-muted-foreground uppercase tracking-wide">Template</Label>
              <Input className="h-8 text-sm" value={templateName} onChange={(e) => setTemplateName(e.target.value)} />
              <p className="text-[11px] text-muted-foreground">
                {canvas.widthMm}×{canvas.heightMm} mm ·{" "}
                <button type="button" className="text-primary hover:underline" onClick={() => setSetupDone(false)}>Change size</button>
              </p>
            </div>

            {!selectedId && (
              <div className="space-y-3">
                <div className="rounded-lg border border-dashed border-border bg-muted/30 p-3 text-[11px] text-muted-foreground leading-relaxed">
                  <p className="font-medium text-foreground mb-1">How to use</p>
                  <ul className="list-disc pl-3.5 space-y-1">
                    <li><b>Text</b> — click canvas to place</li>
                    <li><b>Multi-select</b> — drag a box, or Shift+click</li>
                    <li>Then use Align (Top / V Center…) for same height</li>
                    <li>Front / Back tabs keep designs separate</li>
                    <li>Select an object to edit its options here</li>
                  </ul>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-8 text-[11px] w-full"
                  onClick={() => window.dispatchEvent(new Event("editor:select-bg"))}
                >
                  Select background
                </Button>
                <p className="text-[10px] text-muted-foreground -mt-1">
                  Background stays locked by default so you can multi-select text freely.
                </p>
              </div>
            )}

            {/* Text — simple */}
            {isText && (
              <div className="space-y-3 border-t border-border pt-3">
                <p className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Text</p>
                <div className="space-y-1">
                  <Label className="text-xs">CSV column name</Label>
                  <Input
                    className="h-8 text-sm"
                    value={selectedMeta.fieldTitle}
                    placeholder="Name, Roll, Department…"
                    onChange={(e) => {
                      const fieldTitle = e.target.value;
                      setSelectedMeta({ fieldTitle });
                      window.dispatchEvent(
                        new CustomEvent("editor:apply-style", {
                          detail: { fieldTitle, isDynamic: selectedMeta.isDynamic },
                        })
                      );
                      if (fieldTitle.trim()) addDynamicField(fieldTitle.trim());
                    }}
                  />
                </div>
                <label className="flex items-center gap-2 text-xs cursor-pointer">
                  <input
                    type="checkbox"
                    className="rounded"
                    checked={selectedMeta.isDynamic}
                    onChange={(e) => {
                      const isDynamic = e.target.checked;
                      setSelectedMeta({ isDynamic });
                      window.dispatchEvent(
                        new CustomEvent("editor:apply-style", {
                          detail: { isDynamic, fieldTitle: selectedMeta.fieldTitle },
                        })
                      );
                    }}
                  />
                  Fill from CSV (dynamic)
                </label>
                <textarea
                  className="w-full min-h-[52px] rounded-md border border-input bg-background px-2 py-1.5 text-sm"
                  value={selectedText}
                  onChange={(e) => applyTextStyle({ text: e.target.value, defaultText: e.target.value })}
                  placeholder="Preview text"
                />
                <div className="grid grid-cols-1 gap-2">
                  <div className="space-y-1">
                    <Label className="text-xs">Font</Label>
                    <select className="flex h-8 w-full rounded-md border border-input bg-background px-1.5 text-[11px]"
                      value={textStyle.fontFamily}
                      onChange={(e) => applyTextStyle({ fontFamily: e.target.value })}>
                      {FONT_FAMILIES.map((f) => (
                        <option key={f} value={f}>{f.split(",")[0]}</option>
                      ))}
                    </select>
                  </div>
                  <div className="space-y-1">
                    <Label className="text-xs">Size</Label>
                    <Input className="h-8" type="number" min={8} max={200} value={textStyle.fontSize}
                      onChange={(e) => applyTextStyle({ fontSize: parseInt(e.target.value) || 16 })} />
                  </div>
                </div>
                <div className="flex gap-2">
                  <div className="flex gap-1">
                    <Button type="button" size="icon" className="h-8 w-8" variant={textStyle.fontWeight === "bold" ? "default" : "outline"}
                      onClick={() => applyTextStyle({ fontWeight: textStyle.fontWeight === "bold" ? "normal" : "bold" })}>
                      <Bold className="h-3.5 w-3.5" />
                    </Button>
                    <Button type="button" size="icon" className="h-8 w-8" variant={textStyle.fontStyle === "italic" ? "default" : "outline"}
                      onClick={() => applyTextStyle({ fontStyle: textStyle.fontStyle === "italic" ? "normal" : "italic" })}>
                      <Italic className="h-3.5 w-3.5" />
                    </Button>
                    <Button type="button" size="icon" className="h-8 w-8" variant={textStyle.underline ? "default" : "outline"}
                      onClick={() => applyTextStyle({ underline: !textStyle.underline })}>
                      <Underline className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                  <div className="flex gap-1">
                    <Button type="button" size="icon" className="h-8 w-8" variant={textStyle.textAlign === "left" ? "default" : "outline"}
                      onClick={() => applyTextStyle({ textAlign: "left" })}><AlignLeft className="h-3.5 w-3.5" /></Button>
                    <Button type="button" size="icon" className="h-8 w-8" variant={textStyle.textAlign === "center" ? "default" : "outline"}
                      onClick={() => applyTextStyle({ textAlign: "center" })}><AlignCenter className="h-3.5 w-3.5" /></Button>
                    <Button type="button" size="icon" className="h-8 w-8" variant={textStyle.textAlign === "right" ? "default" : "outline"}
                      onClick={() => applyTextStyle({ textAlign: "right" })}><AlignRight className="h-3.5 w-3.5" /></Button>
                  </div>
                </div>
                <div className="flex gap-2 items-center">
                  <input type="color" className="h-8 w-10 cursor-pointer rounded border border-input"
                    value={textStyle.fill.startsWith("#") ? textStyle.fill : "#111111"}
                    onChange={(e) => applyTextStyle({ fill: e.target.value })} />
                  <Input className="h-8 text-xs" value={textStyle.fill} onChange={(e) => applyTextStyle({ fill: e.target.value })} />
                </div>
              </div>
            )}

            {/* QR selected — no CSV photo type needed */}
            {isQrObj && (
              <div className="space-y-2 border-t border-border pt-3">
                <p className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">QR Code</p>
                <div className="rounded-md border border-primary/30 bg-primary/5 px-3 py-2 text-[11px] leading-relaxed">
                  <span className="font-semibold text-primary">QR</span>
                  <span className="text-muted-foreground"> — data is filled from the QR Content template below (CSV columns in the template, not a photo field).</span>
                </div>
              </div>
            )}

            {/* Image — simple modes (not QR, not background) */}
            {isPhotoImg && (
              <div className="space-y-3 border-t border-border pt-3">
                <p className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Image</p>
                <div className="space-y-1.5">
                  <Label className="text-xs">Type</Label>
                  <div className="grid grid-cols-2 gap-1.5">
                    <button
                      type="button"
                      className={cn(
                        "rounded-md border px-2 py-2 text-left text-[11px] transition",
                        !selectedMeta.isDynamic
                          ? "border-primary bg-primary/10 text-primary"
                          : "border-border hover:bg-muted"
                      )}
                      onClick={() => {
                        setSelectedMeta({ isDynamic: false, fieldTitle: selectedMeta.fieldTitle || "Logo" });
                        window.dispatchEvent(
                          new CustomEvent("editor:apply-style", {
                            detail: { isDynamic: false, fieldTitle: selectedMeta.fieldTitle || "Logo", photoFit: "contain" },
                          })
                        );
                      }}
                    >
                      <span className="font-semibold block">Same on all</span>
                      <span className="text-muted-foreground">Logo / signature</span>
                    </button>
                    <button
                      type="button"
                      className={cn(
                        "rounded-md border px-2 py-2 text-left text-[11px] transition",
                        selectedMeta.isDynamic
                          ? "border-primary bg-primary/10 text-primary"
                          : "border-border hover:bg-muted"
                      )}
                      onClick={() => {
                        setSelectedMeta({ isDynamic: true, fieldTitle: selectedMeta.fieldTitle || "Photo" });
                        window.dispatchEvent(
                          new CustomEvent("editor:apply-style", {
                            detail: { isDynamic: true, fieldTitle: selectedMeta.fieldTitle || "Photo", photoFit: "contain" },
                          })
                        );
                      }}
                    >
                      <span className="font-semibold block">Per card</span>
                      <span className="text-muted-foreground">Photo from files</span>
                    </button>
                  </div>
                </div>
                {selectedMeta.isDynamic && (
                  <div className="space-y-1 rounded-md bg-muted/40 p-2">
                    <Label className="text-xs">Match key (CSV column)</Label>
                    <Input
                      className="h-8 text-sm"
                      value={selectedMeta.fieldTitle}
                      placeholder="Photo or ID or Name"
                      onChange={(e) => {
                        const fieldTitle = e.target.value;
                        setSelectedMeta({ fieldTitle });
                        window.dispatchEvent(
                          new CustomEvent("editor:apply-style", {
                            detail: { fieldTitle, isDynamic: true },
                          })
                        );
                        if (fieldTitle.trim()) addDynamicField(fieldTitle.trim());
                      }}
                    />
                    <p className="text-[10px] text-muted-foreground leading-snug pt-0.5">
                      Bulk: upload photos named like <code className="text-foreground">ID.jpg</code> or{" "}
                      <code className="text-foreground">Name.png</code> matching this CSV column value.
                      Or put image URL in that CSV column. Full photo is scaled to fit the box (no crop).
                    </p>
                  </div>
                )}
                <div className="space-y-1">
                  <Label className="text-xs">Corner roundness</Label>
                  <input
                    type="range"
                    min={0}
                    max={100}
                    defaultValue={0}
                    className="w-full accent-primary"
                    onChange={(e) => {
                      const ratio = parseInt(e.target.value, 10) / 100;
                      window.dispatchEvent(
                        new CustomEvent("editor:corner-radius", { detail: ratio })
                      );
                    }}
                  />
                </div>
              </div>
            )}

            {/* Shape style */}
            {isShape && (
              <div className="space-y-2 border-t border-border pt-2">
                <p className="text-xs font-medium text-muted-foreground">Shape</p>
                {(selectedType === "rect" || selectedType === "circle" || selectedType === "ellipse" || selectedType === "triangle" || selectedType === "polygon") && (
                  <>
                    <div className="flex gap-2 items-center">
                      <Label className="text-xs w-12">Fill</Label>
                      <input
                        type="color"
                        className="h-8 w-10 cursor-pointer rounded border border-input"
                        defaultValue="#3b82f6"
                        onChange={(e) =>
                          window.dispatchEvent(
                            new CustomEvent("editor:shape-style", {
                              detail: { fill: e.target.value },
                            })
                          )
                        }
                      />
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="w-full h-8 text-xs"
                      onClick={() => shapeImageRef.current?.click()}
                    >
                      Fill with image
                    </Button>
                    <p className="text-[10px] text-muted-foreground">
                      Image fills the shape and stays clipped inside
                    </p>
                    <p className="text-xs font-medium text-muted-foreground pt-1">Image position</p>
                    <div className="grid grid-cols-3 gap-1 place-items-center">
                      <span />
                      <Button type="button" size="icon" variant="outline" className="h-8 w-8"
                        onClick={() => window.dispatchEvent(new CustomEvent("editor:pan-shape-image", { detail: { dx: 0, dy: -8 } }))}>↑</Button>
                      <span />
                      <Button type="button" size="icon" variant="outline" className="h-8 w-8"
                        onClick={() => window.dispatchEvent(new CustomEvent("editor:pan-shape-image", { detail: { dx: -8, dy: 0 } }))}>←</Button>
                      <Button type="button" size="icon" variant="outline" className="h-8 w-8"
                        onClick={() => window.dispatchEvent(new CustomEvent("editor:pan-shape-image", { detail: { dx: 0, dy: 0 } }))}
                        title="Reset">·</Button>
                      <Button type="button" size="icon" variant="outline" className="h-8 w-8"
                        onClick={() => window.dispatchEvent(new CustomEvent("editor:pan-shape-image", { detail: { dx: 8, dy: 0 } }))}>→</Button>
                      <span />
                      <Button type="button" size="icon" variant="outline" className="h-8 w-8"
                        onClick={() => window.dispatchEvent(new CustomEvent("editor:pan-shape-image", { detail: { dx: 0, dy: 8 } }))}>↓</Button>
                      <span />
                    </div>
                    <p className="text-[10px] text-muted-foreground">Arrow keys also nudge the selected shape</p>
                  </>
                )}
                {selectedType === "rect" && (
                  <div className="space-y-1">
                    <Label className="text-xs">Corner radius</Label>
                    <input
                      type="range"
                      min={0}
                      max={100}
                      defaultValue={0}
                      className="w-full accent-primary"
                      onChange={(e) => {
                        const ratio = parseInt(e.target.value, 10) / 100;
                        window.dispatchEvent(
                          new CustomEvent("editor:corner-radius", { detail: ratio })
                        );
                      }}
                    />
                  </div>
                )}
                <div className="flex gap-2 items-center">
                  <Label className="text-xs w-12">Stroke</Label>
                  <input
                    type="color"
                    className="h-8 w-10 cursor-pointer rounded border border-input"
                    defaultValue="#111111"
                    onChange={(e) =>
                      window.dispatchEvent(
                        new CustomEvent("editor:shape-style", {
                          detail: { stroke: e.target.value, strokeWidth: 2 },
                        })
                      )
                    }
                  />
                </div>
              </div>
            )}


            {/* Position X Y W H — canvas coordinates */}
            {selectedId && (
              <div className="space-y-2 border-t border-border pt-2">
                <p className="text-xs font-medium text-muted-foreground">Position & size</p>
                <div className="grid grid-cols-2 gap-2">
                  {(["left", "top", "width", "height"] as const).map((key) => (
                    <div key={key} className="space-y-0.5">
                      <Label className="text-[10px] uppercase text-muted-foreground">
                        {key === "left" ? "X" : key === "top" ? "Y" : key === "width" ? "W" : "H"}
                      </Label>
                      <Input
                        className="h-8 text-xs"
                        type="number"
                        placeholder={key}
                        onFocus={(e) => {
                          // seed from active object via export is hard; user types values
                          e.target.select();
                        }}
                        onKeyDown={(e) => {
                          if (e.key !== "Enter") return;
                          const v = parseFloat((e.target as HTMLInputElement).value);
                          if (Number.isNaN(v)) return;
                          window.dispatchEvent(
                            new CustomEvent("editor:set-position", {
                              detail: { [key]: v },
                            })
                          );
                        }}
                        onBlur={(e) => {
                          const v = parseFloat(e.target.value);
                          if (Number.isNaN(v)) return;
                          window.dispatchEvent(
                            new CustomEvent("editor:set-position", {
                              detail: { [key]: v },
                            })
                          );
                        }}
                      />
                    </div>
                  ))}
                </div>
                <p className="text-[10px] text-muted-foreground">Enter + blur applies. Arrow keys nudge 1px (Shift=10).</p>
                <p className="text-[10px] text-muted-foreground pt-1">
                  Align — single: to card · multi-select: to each other (same top / center)
                </p>
                <div className="grid grid-cols-3 gap-1">
                  {[
                    ["left", "Left"],
                    ["hcenter", "H Center"],
                    ["right", "Right"],
                    ["top", "Top"],
                    ["vcenter", "V Center"],
                    ["bottom", "Bottom"],
                    ["center", "Center"],
                  ].map(([id, label]) => (
                    <Button
                      key={id}
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-7 text-[10px] px-1"
                      onClick={() =>
                        window.dispatchEvent(new CustomEvent("editor:align", { detail: id }))
                      }
                    >
                      {label}
                    </Button>
                  ))}
                </div>
              </div>
            )}

            {/* Layers */}
            {selectedId && (
              <div className="space-y-1 border-t border-border pt-2">
                <p className="text-xs font-medium text-muted-foreground flex items-center gap-1">
                  <Layers className="h-3 w-3" /> Layers
                </p>
                <div className="grid grid-cols-2 gap-1">
                  <Button type="button" size="sm" variant="outline" className="text-xs h-8"
                    onClick={() => window.dispatchEvent(new Event("editor:bring-front"))}>Bring front</Button>
                  <Button type="button" size="sm" variant="outline" className="text-xs h-8"
                    onClick={() => window.dispatchEvent(new Event("editor:send-back"))}>Send back</Button>
                  <Button type="button" size="sm" variant="outline" className="text-xs h-8"
                    onClick={() => window.dispatchEvent(new Event("editor:bring-forward"))}>Forward</Button>
                  <Button type="button" size="sm" variant="outline" className="text-xs h-8"
                    onClick={() => window.dispatchEvent(new Event("editor:send-backward"))}>Backward</Button>
                </div>
              </div>
            )}

            <div className="space-y-1 border-t border-border pt-2">
              <Label className="text-xs">QR Content</Label>
              <Input
                className="h-8 text-xs"
                value={qrText}
                onChange={(e) => setQrText(e.target.value)}
                placeholder="name: , roll: , address:  OR  https://..."
              />
              <div className="flex gap-1">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-7 text-[11px] flex-1"
                  onClick={async () => {
                    try {
                      const QRCode = (await import("qrcode")).default;
                      const dataUrl = await QRCode.toDataURL(qrText || "ID Studio", {
                        width: 256,
                        margin: 1,
                        color: { dark: "#000000", light: "#ffffff" },
                      });
                      window.dispatchEvent(
                        new CustomEvent("editor:update-qr", {
                          detail: { dataUrl, content: qrText },
                        })
                      );
                      toast.success("Selected QR updated");
                    } catch {
                      toast.error("QR update failed — select a QR first");
                    }
                  }}
                >
                  Update selected QR
                </Button>
              </div>
              <p className="text-[10px] text-muted-foreground">
                Link/text, or dynamic: name: , roll: , address: — bulk fills values from CSV columns.
              </p>
            </div>

            {/* Detected CSV fields — Front / Back separate */}
            <div className="space-y-3 border-t border-border pt-3">
              <p className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">CSV fields</p>
              {(() => {
                try {
                  const frontFields = extractFieldsFromDesign(
                    frontJson ? JSON.parse(frontJson) : {},
                    "front"
                  ).filter((f) => f.isDynamic && f.type !== "qr");
                  const backFields = extractFieldsFromDesign(
                    backJson ? JSON.parse(backJson) : {},
                    "back"
                  ).filter((f) => f.isDynamic && f.type !== "qr");
                  const frontNames = Array.from(new Set(frontFields.map((f) => f.fieldTitle)));
                  const backNames = Array.from(new Set(backFields.map((f) => f.fieldTitle)));
                  if (!frontNames.length && !backNames.length) {
                    return (
                      <p className="text-[11px] text-muted-foreground">
                        Select text → set “CSV column name”. Those names become Excel headers.
                      </p>
                    );
                  }
                  return (
                    <div className="space-y-2.5">
                      <div>
                        <p className="text-[10px] font-medium text-muted-foreground mb-1 flex items-center gap-1">
                          <span className={side === "front" ? "text-primary" : ""}>Front</span>
                          {side === "front" && (
                            <span className="rounded bg-primary/15 text-primary px-1 py-px text-[9px]">editing</span>
                          )}
                        </p>
                        {frontNames.length ? (
                          <div className="flex flex-wrap gap-1">
                            {frontNames.map((f) => (
                              <span key={`f-${f}`} className="rounded-full bg-blue-500/15 text-blue-600 dark:text-blue-400 px-2 py-0.5 text-[11px]">{f}</span>
                            ))}
                          </div>
                        ) : (
                          <p className="text-[10px] text-muted-foreground/70">No fields on front</p>
                        )}
                      </div>
                      <div>
                        <p className="text-[10px] font-medium text-muted-foreground mb-1 flex items-center gap-1">
                          <span className={side === "back" ? "text-primary" : ""}>Back</span>
                          {side === "back" && (
                            <span className="rounded bg-primary/15 text-primary px-1 py-px text-[9px]">editing</span>
                          )}
                        </p>
                        {backNames.length ? (
                          <div className="flex flex-wrap gap-1">
                            {backNames.map((f) => (
                              <span key={`b-${f}`} className="rounded-full bg-violet-500/15 text-violet-600 dark:text-violet-400 px-2 py-0.5 text-[11px]">{f}</span>
                            ))}
                          </div>
                        ) : (
                          <p className="text-[10px] text-muted-foreground/70">No fields on back</p>
                        )}
                      </div>
                    </div>
                  );
                } catch {
                  return null;
                }
              })()}
            </div>

            {showBulk && (
              <div className="space-y-2 border-t border-border pt-2">
                <p className="text-xs font-medium">Bulk generate</p>
                <Button variant="outline" className="w-full h-8 text-xs" size="sm" onClick={downloadDemoCsv}>
                  Download demo CSV
                </Button>
                <Button variant="outline" className="w-full h-8 text-xs" size="sm" onClick={() => excelRef.current?.click()}>
                  <FileUp className="mr-1 h-3.5 w-3.5" />Upload Excel / CSV
                </Button>
                {excelRows.length > 0 && (
                  <>
                    <p className="text-[11px] text-muted-foreground">{excelRows.length} rows</p>
                    <div className="max-h-28 overflow-auto rounded border border-border text-[10px]">
                      <table className="w-full">
                        <thead>
                          <tr className="bg-muted sticky top-0">
                            {excelHeaders.slice(0, 4).map((h) => (
                              <th key={h} className="p-1 text-left font-medium">{h}</th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {excelRows.slice(0, 6).map((r, i) => (
                            <tr key={i} className="border-t border-border">
                              {excelHeaders.slice(0, 4).map((h) => (
                                <td key={h} className="p-1 truncate max-w-[70px]">{r[h]}</td>
                              ))}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                    <Button className="w-full h-8 text-xs" size="sm" disabled={generating} onClick={generateBulkPdf}>
                      {generating ? "Generating…" : "Download bulk PDF"}
                    </Button>
                  </>
                )}
              </div>
            )}

            <p className="text-[10px] text-muted-foreground">Selected: {selectedId || "None"}</p>
          </div>
        </div>
      </div>

      <input ref={imageRef} type="file" accept="image/*" className="hidden" onChange={handleImage} />
      <input ref={bgRef} type="file" accept="image/png,image/jpeg,image/webp" className="hidden" onChange={handleBg} />
      <input ref={pdfRef} type="file" accept="application/pdf" className="hidden" onChange={handlePdf} />
      <input
        ref={shapeImageRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={async (e) => {
          const f = e.target.files?.[0];
          if (!f) return;
          try {
            toast.info("Uploading…");
            const url = await uploadImageFile(f);
            const abs = url.startsWith("http") || url.startsWith("data:") ? url : `${window.location.origin}${url}`;
            window.dispatchEvent(
              new CustomEvent("editor:fill-shape", { detail: { dataUrl: abs } })
            );
            toast.success("Image applied inside shape");
          } catch (err) {
            toast.error(err instanceof Error ? err.message : "Upload failed");
          }
          e.target.value = "";
        }}
      />
      <input ref={excelRef} type="file" accept=".xlsx,.xls,.csv" className="hidden" onChange={handleExcel} />
    </div>
  );
}
