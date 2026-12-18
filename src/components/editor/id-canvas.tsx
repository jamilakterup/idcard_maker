"use client";

import { useEffect, useRef, useCallback, useState } from "react";
import { useEditorStore } from "@/stores/editor-store";

type FabricCanvas = import("fabric").fabric.Canvas;
type FabricObject = import("fabric").fabric.Object;

interface IdCanvasProps {
  /** If provided, load this JSON instead of default demo objects */
  initialJson?: string | null;
  /** Skip adding default demo text when empty */
  blank?: boolean;
}

export function IdCanvas({ initialJson, blank }: IdCanvasProps) {
  const canvasElRef = useRef<HTMLCanvasElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const fabricRef = useRef<FabricCanvas | null>(null);
  const isRestoringRef = useRef(false);
  /** True while user is dragging/scaling/rotating — skip intermediate history */
  const isTransformingRef = useRef(false);
  /** Snapshot JSON taken right before a transform starts */
  const preTransformJsonRef = useRef<string | null>(null);
  const [ready, setReady] = useState(false);
  const [fitScale, setFitScale] = useState(0.4);
  const [ctxMenu, setCtxMenu] = useState<{
    x: number;
    y: number;
    canGroup: boolean;
    canUngroup: boolean;
  } | null>(null);
  /** Snapshot of multi-selection before right-click can collapse it */
  const selectionSnapRef = useRef<FabricObject[]>([]);
  const sideRef = useRef(useEditorStore.getState().side);

  const {
    side, tool, zoom, canvas: cfg,
    setSelected, setDirty, setTool, setTextStyle, setZoom, setSelectedMeta,
    pushSideHistory, initSideHistory, undoSide, redoSide, setHistoryFlags,
  } = useEditorStore();

  /** Safe toJSON — Fabric crashes if an image object has null element/src */
  const serialize = (c: FabricCanvas): string => {
    try {
      // Drop temporary guide lines and broken images
      const objects = c.getObjects().slice();
      for (const o of objects) {
        if ((o as FabricObject & { excludeFromExport?: boolean }).excludeFromExport) {
          try { c.remove(o); } catch { /* ignore */ }
          continue;
        }
        if (o.type === "image") {
          const img = o as import("fabric").fabric.Image & {
            getSrc?: () => string;
            _element?: HTMLImageElement | null;
            _originalElement?: HTMLImageElement | null;
            src?: string;
          };
          let src = "";
          try {
            src = (typeof img.getSrc === "function" ? img.getSrc() : "") ||
              img._originalElement?.src ||
              img._element?.src ||
              img.src ||
              "";
          } catch {
            src = "";
          }
          if (!src) {
            try {
              c.remove(o);
            } catch {
              /* ignore */
            }
          }
        }
      }

      // Broken backgroundImage also crashes toJSON on .src
      const bg = (c as unknown as { backgroundImage?: unknown }).backgroundImage;
      if (bg && typeof bg === "object") {
        const b = bg as {
          getSrc?: () => string;
          _element?: HTMLImageElement | null;
          _originalElement?: HTMLImageElement | null;
          src?: string;
        };
        let src = "";
        try {
          src = (typeof b.getSrc === "function" ? b.getSrc() : "") ||
            b._originalElement?.src ||
            b._element?.src ||
            b.src ||
            "";
        } catch {
          src = "";
        }
        if (!src) {
          try {
            c.backgroundImage = undefined as unknown as import("fabric").fabric.Image;
          } catch {
            /* ignore */
          }
        }
      }

      return JSON.stringify(c.toJSON(["name", "data", "clipPath", "rx", "ry"]));
    } catch (err) {
      console.warn("Canvas serialize failed, returning empty design:", err);
      return JSON.stringify({
        version: "5.3.0",
        objects: [],
        background: "#ffffff",
      });
    }
  };

  /**
   * Apply lock state on full-card background.
   * Locked (default): evented=false so marquee multi-select & text clicks work freely.
   * Unlocked: full controls for resize/move.
   */
  const applyBgLockState = (
    fo: FabricObject & { data?: { isBackground?: boolean; isBgLocked?: boolean }; name?: string },
    locked: boolean
  ) => {
    fo.data = { ...(fo.data || {}), isBackground: true, isBgLocked: locked };
    if (locked) {
      fo.set({
        selectable: false,
        evented: false,
        hasControls: false,
        hasBorders: false,
        lockMovementX: true,
        lockMovementY: true,
        lockScalingX: true,
        lockScalingY: true,
        lockRotation: true,
        hoverCursor: "default",
        moveCursor: "default",
      });
    } else {
      fo.set({
        selectable: true,
        evented: true,
        hasControls: true,
        hasBorders: true,
        lockMovementX: false,
        lockMovementY: false,
        lockScalingX: false,
        lockScalingY: false,
        lockRotation: false,
        hoverCursor: "move",
        moveCursor: "move",
      });
    }
  };

  const normalizeBgObjects = (c: FabricCanvas) => {
    c.getObjects().forEach((o) => {
      const fo = o as FabricObject & {
        name?: string;
        data?: { isBackground?: boolean; isBgLocked?: boolean };
      };
      if (fo.name === "bg-image" || fo.data?.isBackground) {
        const locked = fo.data?.isBgLocked !== false; // default locked
        applyBgLockState(fo, locked);
        c.sendToBack(fo);
      }
    });
  };

  const pushHistory = useCallback(
    (c: FabricCanvas) => {
      if (isRestoringRef.current) return;
      // Never record mid-drag / mid-scale states — only final positions
      if (isTransformingRef.current) return;
      const json = serialize(c);
      pushSideHistory(useEditorStore.getState().side, json);
      setDirty(true);
    },
    [pushSideHistory, setDirty]
  );

  const computeFit = useCallback(() => {
    const el = containerRef.current;
    if (!el) return 0.4;
    const pad = 32;
    const availW = el.clientWidth - pad;
    const availH = el.clientHeight - pad;
    if (availW <= 0 || availH <= 0) return 0.4;
    return Math.max(0.12, Math.min(availW / cfg.widthPx, availH / cfg.heightPx, 1));
  }, [cfg.widthPx, cfg.heightPx]);

  // Init once per dimension change
  useEffect(() => {
    let disposed = false;
    let fc: FabricCanvas | null = null;

    (async () => {
      const { fabric } = await import("fabric");
      if (disposed || !canvasElRef.current) return;
      if (fabricRef.current) {
        fabricRef.current.dispose();
        fabricRef.current = null;
      }

      fc = new fabric.Canvas(canvasElRef.current, {
        width: cfg.widthPx,
        height: cfg.heightPx,
        backgroundColor: "#ffffff",
        selection: true,
        preserveObjectStacking: true,
        stopContextMenu: true,
        fireRightClick: true,
        // Keep 1 CSS pixel = 1 design pixel so export size matches editor layout
        enableRetinaScaling: false,
      });
      fabricRef.current = fc;

      const fit = computeFit();
      setFitScale(fit);
      setZoom(100);

      const finishInit = (json: string) => {
        initSideHistory(useEditorStore.getState().side, json);
        // also seed the other side if empty
        const st = useEditorStore.getState();
        if (st.side === "front" && !st.backJson) {
          const empty = JSON.stringify({ version: "5.3.0", objects: [], background: "#ffffff" });
          st.initSideHistory("back", empty);
        }
        setReady(true);
      };

      // Prefer saved design from store (Edit/Use) over demo defaults
      const st = useEditorStore.getState();
      const stored =
        initialJson ||
        (st.side === "front" ? st.frontJson : st.backJson);

      if (stored && stored !== "{}" && stored.length > 20) {
        isRestoringRef.current = true;
        fc.loadFromJSON(stored, () => {
          // ensure images load with CORS; drop any that failed to resolve
          fc!.getObjects().slice().forEach((o) => {
            if (o.type === "image") {
              const img = o as import("fabric").fabric.Image & {
                _element?: HTMLImageElement | null;
                getSrc?: () => string;
              };
              try {
                if (img._element) img._element.crossOrigin = "anonymous";
              } catch { /* ignore */ }
              try {
                const src = typeof img.getSrc === "function" ? img.getSrc() : "";
                if (!src && !img._element) {
                  fc!.remove(o);
                }
              } catch {
                try { fc!.remove(o); } catch { /* ignore */ }
              }
            }
          });
          normalizeBgObjects(fc!);
          fc!.renderAll();
          isRestoringRef.current = false;
          finishInit(serialize(fc!));
        });
      } else {
        // Blank canvas — no demo "Your Name" / "ID-001" text
        fc.renderAll();
        finishInit(serialize(fc));
      }

      const syncSelection = (obj: FabricObject | undefined) => {
        if (!obj) {
          setSelected(null, null, "");
          return;
        }
        const o = obj as FabricObject & {
          name?: string; type?: string; text?: string;
          fontFamily?: string; fontSize?: number;
          fontWeight?: string | number; fontStyle?: string;
          fill?: string; textAlign?: string; underline?: boolean; opacity?: number;
          data?: { fieldTitle?: string; isDynamic?: boolean; defaultText?: string; isQr?: boolean; qrContent?: string; isBackground?: boolean };
        };
        const textVal = typeof o.text === "string" ? o.text : "";
        const isBg = !!(o.data?.isBackground || o.name === "bg-image");
        setSelected(o.name || "obj", o.type || null, textVal, {
          fieldTitle: o.data?.fieldTitle || "",
          isDynamic: isBg ? false : o.data?.isDynamic !== false,
          defaultText: o.data?.defaultText || textVal,
          isQr: !!o.data?.isQr,
          qrContent: o.data?.qrContent || "",
          isBackground: isBg,
        });
        // Notify UI when a QR is selected so QR Content field can show its value
        if (o.data?.isQr && o.data.qrContent) {
          window.dispatchEvent(
            new CustomEvent("editor:qr-selected", { detail: { content: o.data.qrContent } })
          );
        }
        if (o.type === "i-text" || o.type === "text") {
          const fs = o.fontStyle;
          const fontStyle: "" | "normal" | "italic" | "oblique" =
            fs === "italic" || fs === "oblique" || fs === "" ? fs : "normal";
          setTextStyle({
            fontFamily: o.fontFamily || "Inter, system-ui, sans-serif",
            fontSize: o.fontSize || 24,
            fontWeight: String(o.fontWeight || "normal"),
            fontStyle,
            fill: typeof o.fill === "string" ? o.fill : "#111111",
            textAlign: o.textAlign || "left",
            underline: !!o.underline,
            opacity: o.opacity ?? 1,
          });
        }
      };

      const emitSelectionMeta = () => {
        const active = fc!.getActiveObject();
        const objs = fc!.getActiveObjects().filter((o) => {
          const fo = o as FabricObject & { name?: string; data?: { isBackground?: boolean } };
          return fo.name !== "bg-image" && !fo.data?.isBackground;
        });
        const canGroup =
          (active?.type === "activeSelection" && objs.length >= 2) || objs.length >= 2;
        const canUngroup =
          active?.type === "group" &&
          !((active as FabricObject & { name?: string }).name || "").startsWith("arrow-");
        window.dispatchEvent(
          new CustomEvent("editor:selection-meta", {
            detail: { canGroup, canUngroup, count: objs.length },
          })
        );
      };

      fc.on("selection:created", (e) => {
        selectionSnapRef.current = fc!.getActiveObjects().slice();
        syncSelection(e.selected?.[0]);
        emitSelectionMeta();
      });
      fc.on("selection:updated", (e) => {
        selectionSnapRef.current = fc!.getActiveObjects().slice();
        syncSelection(e.selected?.[0]);
        emitSelectionMeta();
      });
      fc.on("selection:cleared", () => {
        selectionSnapRef.current = [];
        setSelected(null, null, "");
        window.dispatchEvent(
          new CustomEvent("editor:selection-meta", {
            detail: { canGroup: false, canUngroup: false, count: 0 },
          })
        );
      });

      // --- History: one undo step per completed drag/scale/rotate ---
      // Snapshot on mouse down (before any movement), commit once on modified
      const beginTransform = (opt?: { target?: FabricObject | null }) => {
        if (isRestoringRef.current) return;
        if (isTransformingRef.current) return;
        // Only when interacting with a real object (not empty canvas click)
        const t = opt?.target;
        if (t && (t as FabricObject & { excludeFromExport?: boolean }).excludeFromExport) return;
        isTransformingRef.current = true;
        try {
          preTransformJsonRef.current = serialize(fc!);
        } catch {
          preTransformJsonRef.current = null;
        }
      };
      const endTransform = () => {
        if (!isTransformingRef.current) return;
        isTransformingRef.current = false;
        const side = useEditorStore.getState().side;
        const pre = preTransformJsonRef.current;
        preTransformJsonRef.current = null;
        // pre should already equal stack top (state before drag). Just push final once.
        // If somehow pre differs, put it on stack first so undo lands on true pre-drag.
        if (pre) {
          const hist = side === "front"
            ? useEditorStore.getState().frontHistory
            : useEditorStore.getState().backHistory;
          if (hist.stack[hist.index] !== pre) {
            pushSideHistory(side, pre);
          }
        }
        // Allow pushHistory now that transform flag is clear
        pushHistory(fc!);
      };

      fc.on("mouse:down", (opt: { target?: FabricObject | null }) => {
        if (opt?.target) beginTransform(opt);
      });
      // Click without drag: clear transform flag so history stays clean
      fc.on("mouse:up", () => {
        if (isTransformingRef.current && preTransformJsonRef.current) {
          // modified may still fire after mouse:up; give it a tick
          setTimeout(() => {
            if (isTransformingRef.current) {
              isTransformingRef.current = false;
              preTransformJsonRef.current = null;
            }
          }, 50);
        }
      });
      // Fallback if modified fires without mouse:down path (programmatic)
      fc.on("object:moving", () => beginTransform({ target: fc!.getActiveObject() as FabricObject }));
      fc.on("object:scaling", () => beginTransform({ target: fc!.getActiveObject() as FabricObject }));
      fc.on("object:rotating", () => beginTransform({ target: fc!.getActiveObject() as FabricObject }));
      fc.on("object:modified", endTransform);

      fc.on("object:added", (ev: { target?: FabricObject }) => {
        if (isRestoringRef.current || isTransformingRef.current) return;
        const t = ev?.target as (FabricObject & { excludeFromExport?: boolean }) | undefined;
        if (t?.excludeFromExport) return;
        pushHistory(fc!);
      });
      fc.on("object:removed", (ev: { target?: FabricObject }) => {
        if (isRestoringRef.current || isTransformingRef.current) return;
        const t = ev?.target as (FabricObject & { excludeFromExport?: boolean }) | undefined;
        if (t?.excludeFromExport) return;
        pushHistory(fc!);
      });
      // Typing: only commit history when text editing exits (see editing:exited below)
      fc.on("text:changed", (e) => {
        const t = e.target as { text?: string } | undefined;
        if (t?.text !== undefined) useEditorStore.getState().setSelectedText(t.text);
      });
      fc.on("text:editing:entered", () => {
        if (isRestoringRef.current) return;
        try { preTransformJsonRef.current = serialize(fc!); } catch { preTransformJsonRef.current = null; }
        isTransformingRef.current = true;
      });
      fc.on("text:editing:exited", () => {
        if (!isTransformingRef.current) return;
        isTransformingRef.current = false;
        const side = useEditorStore.getState().side;
        const pre = preTransformJsonRef.current;
        preTransformJsonRef.current = null;
        if (pre) {
          const hist = side === "front"
            ? useEditorStore.getState().frontHistory
            : useEditorStore.getState().backHistory;
          if (hist.stack[hist.index] !== pre) pushSideHistory(side, pre);
        }
        pushHistory(fc!);
      });
    })();

    return () => {
      disposed = true;
      fc?.dispose();
      fabricRef.current = null;
      setReady(false);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cfg.widthPx, cfg.heightPx]);

  useEffect(() => {
    const onResize = () => setFitScale(computeFit());
    onResize();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [computeFit]);

  // Side switch — restore from store, never wipe the other side
  useEffect(() => {
    const c = fabricRef.current;
    if (!c || !ready) return;
    if (sideRef.current === side) return;
    const prevSide = sideRef.current;
    sideRef.current = side;

    // Safety: serialize whatever is on the canvas into the previous side
    // (create/page also saves before setSide; this is a second guard)
    try {
      if (!isRestoringRef.current) {
        const prevJson = serialize(c);
        if (prevJson && prevJson.length > 20) {
          pushSideHistory(prevSide, prevJson);
        }
      }
    } catch {
      /* ignore */
    }

    const st = useEditorStore.getState();
    const json = side === "front" ? st.frontJson : st.backJson;
    isRestoringRef.current = true;
    if (json) {
      c.loadFromJSON(json, () => {
        normalizeBgObjects(c);
        c.renderAll();
        isRestoringRef.current = false;
        const hist = side === "front" ? st.frontHistory : st.backHistory;
        setHistoryFlags(hist.index > 0, hist.index < hist.stack.length - 1);
      });
    } else {
      c.clear();
      c.backgroundColor = "#ffffff";
      c.renderAll();
      isRestoringRef.current = false;
      const empty = serialize(c);
      initSideHistory(side, empty);
    }
  }, [side, ready, setHistoryFlags, initSideHistory, pushSideHistory]);

  // Event handlers
  useEffect(() => {
    const c = fabricRef.current;
    if (!c || !ready) return;

    const placeAt = (detail?: { left?: number; top?: number }) => {
      const left = detail?.left ?? cfg.widthPx / 2 - 40;
      const top = detail?.top ?? cfg.heightPx / 2 - 20;
      return { left, top };
    };

    const addText = async (e?: Event) => {
      const { fabric } = await import("fabric");
      const ts = useEditorStore.getState().textStyle;
      const detail = (e as CustomEvent | undefined)?.detail as
        | { fieldTitle?: string; defaultText?: string; isDynamic?: boolean; left?: number; top?: number }
        | undefined;
      const fieldTitle = detail?.fieldTitle || "Name";
      const defaultText = detail?.defaultText || "Text";
      const isDynamic = detail?.isDynamic !== false;
      const { left, top } = placeAt(detail);
      const fontStyle: "" | "normal" | "italic" | "oblique" =
        ts.fontStyle === "italic" || ts.fontStyle === "oblique" ? ts.fontStyle : "normal";
      const t = new fabric.IText(defaultText, {
        left,
        top,
        fontSize: ts.fontSize,
        fill: ts.fill,
        fontFamily: ts.fontFamily,
        fontWeight: ts.fontWeight as string | number,
        fontStyle,
        name: `text-${Date.now()}`,
        data: { fieldTitle, isDynamic, defaultText },
      });
      c.add(t);
      c.setActiveObject(t);
      c.renderAll();
      setTool("select");
    };

    const addRect = async (e?: Event) => {
      const { fabric } = await import("fabric");
      const detail = (e as CustomEvent | undefined)?.detail as { left?: number; top?: number } | undefined;
      const { left, top } = placeAt(detail);
      const r = new fabric.Rect({
        left, top, width: 100, height: 70,
        fill: "#3b82f6", rx: 4, ry: 4, name: `rect-${Date.now()}`,
      });
      c.add(r); c.setActiveObject(r); c.renderAll(); setTool("select");
    };

    const addCircle = async (e?: Event) => {
      const { fabric } = await import("fabric");
      const detail = (e as CustomEvent | undefined)?.detail as { left?: number; top?: number } | undefined;
      const { left, top } = placeAt(detail);
      const o = new fabric.Circle({
        left, top, radius: 36, fill: "#06b6d4", name: `circle-${Date.now()}`,
        data: { fieldTitle: "Photo", isDynamic: true, isPhoto: true },
      });
      c.add(o); c.setActiveObject(o); c.renderAll(); setTool("select");
    };

    const addEllipse = async (e?: Event) => {
      const { fabric } = await import("fabric");
      const detail = (e as CustomEvent | undefined)?.detail as { left?: number; top?: number } | undefined;
      const { left, top } = placeAt(detail);
      const o = new fabric.Ellipse({
        left, top, rx: 50, ry: 30, fill: "#8b5cf6", name: `ellipse-${Date.now()}`,
      });
      c.add(o); c.setActiveObject(o); c.renderAll(); setTool("select");
    };

    const addTriangle = async (e?: Event) => {
      const { fabric } = await import("fabric");
      const detail = (e as CustomEvent | undefined)?.detail as { left?: number; top?: number } | undefined;
      const { left, top } = placeAt(detail);
      const o = new fabric.Triangle({
        left, top, width: 80, height: 70, fill: "#f59e0b", name: `triangle-${Date.now()}`,
      });
      c.add(o); c.setActiveObject(o); c.renderAll(); setTool("select");
    };

    const addStar = async (e?: Event) => {
      const { fabric } = await import("fabric");
      const detail = (e as CustomEvent | undefined)?.detail as { left?: number; top?: number } | undefined;
      const { left, top } = placeAt(detail);
      // 5-point star via polygon points
      const spikes = 5;
      const outer = 40;
      const inner = 18;
      const points: { x: number; y: number }[] = [];
      for (let i = 0; i < spikes * 2; i++) {
        const r = i % 2 === 0 ? outer : inner;
        const a = (Math.PI / spikes) * i - Math.PI / 2;
        points.push({ x: r * Math.cos(a), y: r * Math.sin(a) });
      }
      const o = new fabric.Polygon(points, {
        left, top, fill: "#ef4444", name: `star-${Date.now()}`,
      });
      c.add(o); c.setActiveObject(o); c.renderAll(); setTool("select");
    };

    const addLine = async (e?: Event) => {
      const { fabric } = await import("fabric");
      const detail = (e as CustomEvent | undefined)?.detail as { left?: number; top?: number } | undefined;
      const { left, top } = placeAt(detail);
      const l = new fabric.Line([left, top, left + 150, top], {
        stroke: "#111", strokeWidth: 2, name: `line-${Date.now()}`,
      });
      c.add(l); c.setActiveObject(l); c.renderAll(); setTool("select");
    };

    const addArrow = async (e?: Event) => {
      const { fabric } = await import("fabric");
      const detail = (e as CustomEvent | undefined)?.detail as { left?: number; top?: number } | undefined;
      const { left, top } = placeAt(detail);
      const x1 = left, y1 = top, x2 = left + 140, y2 = top;
      const line = new fabric.Line([x1, y1, x2, y2], {
        stroke: "#111", strokeWidth: 2, name: `arrow-line-${Date.now()}`,
      });
      // Arrow head as triangle at the end
      const head = new fabric.Triangle({
        left: x2 - 6, top: y2 - 8, width: 16, height: 14,
        fill: "#111", angle: 90, name: `arrow-head-${Date.now()}`,
        originX: "center", originY: "center",
      });
      const group = new fabric.Group([line, head], {
        left, top: top - 8, name: `arrow-${Date.now()}`,
      });
      c.add(group); c.setActiveObject(group); c.renderAll(); setTool("select");
    };

    const addImage = async (e: Event) => {
      const detail = (e as CustomEvent).detail as {
        dataUrl: string;
        fieldTitle?: string;
        isDynamic?: boolean;
        left?: number;
        top?: number;
      };
      const { fabric } = await import("fabric");
      fabric.Image.fromURL(detail.dataUrl, (img) => {
        const max = Math.min(cfg.widthPx * 0.32, cfg.heightPx * 0.38);
        const s = Math.min(max / (img.width || 1), max / (img.height || 1), 1);
        const left = detail.left ?? 36;
        const top = detail.top ?? 50;
        img.set({
          left,
          top,
          scaleX: s,
          scaleY: s,
          name: `img-${Date.now()}`,
          data: {
            fieldTitle: detail.fieldTitle || "",
            // default: static (same on all cards). User can enable dynamic for per-card photos.
            isDynamic: detail.isDynamic === true,
            isPhoto: detail.isDynamic === true,
            // free image (no clip): show full photo scaled to fit (contain), never crop
            photoFit: "contain",
          },
        });
        c.add(img); c.setActiveObject(img);
        // Keep full-card background behind everything
        c.getObjects()
          .filter((o) => (o as FabricObject & { name?: string }).name === "bg-image")
          .forEach((o) => c.sendToBack(o));
        c.renderAll();
        // Sync selection meta so Properties panel shows field title controls
        useEditorStore.getState().setSelected(
          img.name || "img",
          "image",
          "",
          {
            fieldTitle: detail.fieldTitle || "",
            isDynamic: detail.isDynamic === true,
            defaultText: "",
            isBackground: false,
          }
        );
      }, { crossOrigin: "anonymous" });
      setTool("select");
    };

    const addQr = async (e: Event) => {
      const detail = (e as CustomEvent).detail as { dataUrl: string; content?: string; fieldTitle?: string };
      const { fabric } = await import("fabric");
      fabric.Image.fromURL(detail.dataUrl, (img) => {
        const size = Math.min(cfg.widthPx, cfg.heightPx) * 0.15;
        img.set({
          left: cfg.widthPx - size - 12,
          top: cfg.heightPx - size - 12,
          scaleX: size / (img.width || 1),
          scaleY: size / (img.height || 1),
          name: `qr-${Date.now()}`,
          data: {
            isQr: true,
            fieldTitle: detail.fieldTitle || "QR",
            isDynamic: true,
            qrContent: detail.content || "",
          },
        });
        c.add(img); c.setActiveObject(img); c.renderAll();
      });
      setTool("select");
    };

    const setBg = async (e: Event) => {
      const { dataUrl } = (e as CustomEvent).detail as { dataUrl: string };
      const { fabric } = await import("fabric");
      // Remove previous bg objects so only one full-card background remains
      c.getObjects().filter((o) => (o as FabricObject & { name?: string }).name === "bg-image").forEach((o) => c.remove(o));
      c.setBackgroundImage(null as unknown as import("fabric").fabric.Image, () => {});
      fabric.Image.fromURL(dataUrl, (img) => {
        img.set({
          scaleX: cfg.widthPx / (img.width || 1),
          scaleY: cfg.heightPx / (img.height || 1),
          originX: "left",
          originY: "top",
          left: 0,
          top: 0,
          name: "bg-image",
          data: {
            isBackground: true,
            isBgLocked: true,
            isDynamic: false,
            isPhoto: false,
            fieldTitle: "",
          },
        });
        applyBgLockState(img as FabricObject & { data?: { isBackground?: boolean; isBgLocked?: boolean }; name?: string }, true);
        c.add(img);
        c.sendToBack(img);
        // Don't auto-select BG after apply — keep focus on designing text/photos
        c.discardActiveObject();
        c.renderAll();
        pushHistory(c);
        window.dispatchEvent(new CustomEvent("editor:bg-lock-changed", { detail: { locked: true } }));
      }, { crossOrigin: "anonymous" });
    };

    const clearBg = () => {
      c.getObjects().filter((o) => (o as FabricObject & { name?: string }).name === "bg-image").forEach((o) => c.remove(o));
      c.setBackgroundImage(null as unknown as import("fabric").fabric.Image, () => {
        c.discardActiveObject();
        c.renderAll();
        pushHistory(c);
      });
    };

    const updateQr = async (e: Event) => {
      const detail = (e as CustomEvent).detail as { dataUrl: string; content?: string };
      const obj = c.getActiveObject() as (FabricObject & { data?: { isQr?: boolean }; type?: string }) | undefined;
      if (!obj || obj.type !== "image" || !obj.data?.isQr) return;
      const { fabric } = await import("fabric");
      fabric.Image.fromURL(detail.dataUrl, (img) => {
        const w = (obj.width || 1) * (obj.scaleX || 1);
        const h = (obj.height || 1) * (obj.scaleY || 1);
        img.set({
          left: obj.left,
          top: obj.top,
          scaleX: w / (img.width || 1),
          scaleY: h / (img.height || 1),
          angle: obj.angle || 0,
          name: obj.name,
          data: {
            ...(obj.data || {}),
            isQr: true,
            qrContent: detail.content || "",
          },
        });
        c.remove(obj);
        c.add(img);
        c.setActiveObject(img);
        c.renderAll();
        pushHistory(c);
      });
    };

    const undo = () => {
      const json = undoSide(useEditorStore.getState().side);
      if (!json) return;
      isRestoringRef.current = true;
      c.loadFromJSON(json, () => {
        normalizeBgObjects(c);
        c.renderAll();
        isRestoringRef.current = false;
      });
    };

    const redo = () => {
      const json = redoSide(useEditorStore.getState().side);
      if (!json) return;
      isRestoringRef.current = true;
      c.loadFromJSON(json, () => {
        normalizeBgObjects(c);
        c.renderAll();
        isRestoringRef.current = false;
      });
    };

    const del = () => {
      const objs = c.getActiveObjects();
      if (!objs.length) return;
      objs.forEach((o) => c.remove(o));
      c.discardActiveObject();
      c.renderAll();
      // object:removed will push history
    };

    const duplicateSelected = async () => {
      const active = c.getActiveObject();
      if (!active) return;
      const { fabric } = await import("fabric");
      active.clone((cloned: FabricObject) => {
        cloned.set({
          left: (cloned.left || 0) + 16,
          top: (cloned.top || 0) + 16,
          name: `copy-${Date.now()}`,
        });
        if (cloned.type === "activeSelection") {
          const sel = cloned as import("fabric").fabric.ActiveSelection;
          sel.canvas = c;
          sel.forEachObject((o) => c.add(o));
          sel.setCoords();
        } else {
          c.add(cloned);
        }
        c.setActiveObject(cloned);
        c.renderAll();
        pushHistory(c);
      });
    };

    const applyStyle = (e: Event) => {
      const style = (e as CustomEvent).detail as Record<string, unknown>;
      const obj = c.getActiveObject() as (FabricObject & Record<string, unknown> & {
        data?: Record<string, unknown>;
        originX?: string;
        originY?: string;
        left?: number;
        top?: number;
        getBoundingRect?: (a?: boolean, b?: boolean) => { left: number; top: number; width: number; height: number };
        width?: number;
        height?: number;
        scaleX?: number;
        scaleY?: number;
      }) | undefined;
      if (!obj) return;
      if (obj.type === "i-text" || obj.type === "text") {
        // When changing textAlign, lock visual anchor so bulk text of different lengths stays aligned
        if (typeof style.textAlign === "string") {
          const align = style.textAlign as string;
          const bound = obj.getBoundingRect?.(true, true);
          const oldOx = obj.originX || "left";
          const oldOy = obj.originY || "top";
          // current visual center / edges
          const visLeft = bound?.left ?? (obj.left || 0);
          const visTop = bound?.top ?? (obj.top || 0);
          const visW = bound?.width ?? ((obj.width || 0) * (obj.scaleX || 1));
          const visH = bound?.height ?? ((obj.height || 0) * (obj.scaleY || 1));
          let newOx: string = oldOx;
          if (align === "center") newOx = "center";
          else if (align === "right") newOx = "right";
          else newOx = "left";
          // Keep the same visual position after origin change
          let newLeft = obj.left || 0;
          if (newOx === "center") newLeft = visLeft + visW / 2;
          else if (newOx === "right") newLeft = visLeft + visW;
          else newLeft = visLeft;
          obj.set({
            originX: newOx,
            left: newLeft,
            textAlign: align,
          } as never);
          // drop textAlign from generic loop below
          delete style.textAlign;
        }
        Object.entries(style).forEach(([k, v]) => {
          if (k === "text") obj.set("text", v as string);
          else if (k === "fieldTitle" || k === "isDynamic" || k === "defaultText") {
            obj.data = { ...(obj.data || {}), [k]: v };
          } else obj.set(k as keyof FabricObject, v as never);
        });
        obj.setCoords?.();
        c.renderAll();
        pushHistory(c);
        if (typeof style.text === "string") useEditorStore.getState().setSelectedText(style.text);
        if (style.fieldTitle !== undefined || style.isDynamic !== undefined) {
          setSelectedMeta({
            fieldTitle: (style.fieldTitle as string) ?? useEditorStore.getState().selectedMeta.fieldTitle,
            isDynamic: (style.isDynamic as boolean) ?? useEditorStore.getState().selectedMeta.isDynamic,
            defaultText: (style.defaultText as string) ?? useEditorStore.getState().selectedMeta.defaultText,
          });
        }
      } else if (obj.type === "image") {
        // Never turn a full-card background into a per-card photo field
        const isBg =
          !!(obj.data as { isBackground?: boolean } | undefined)?.isBackground ||
          (obj as { name?: string }).name === "bg-image";
        if (isBg) return;
        // Allow fieldTitle / isDynamic on images (photo vs signature/logo)
        // Also store photoFit: free images use contain; shape-clipped use cover
        if (style.fieldTitle !== undefined || style.isDynamic !== undefined || style.photoFit !== undefined) {
          const isDyn = style.isDynamic !== undefined
            ? (style.isDynamic as boolean)
            : !!(obj.data as { isDynamic?: boolean } | undefined)?.isDynamic;
          const hasClip = !!(obj as { clipPath?: unknown }).clipPath;
          const defaultFit = hasClip ? "cover" : "contain";
          obj.data = {
            ...(obj.data || {}),
            ...(style.fieldTitle !== undefined ? { fieldTitle: style.fieldTitle } : {}),
            ...(style.isDynamic !== undefined ? { isDynamic: style.isDynamic, isPhoto: isDyn } : {}),
            photoFit: (style.photoFit as string) || (obj.data as { photoFit?: string } | undefined)?.photoFit || defaultFit,
          };
          c.renderAll();
          pushHistory(c);
          setSelectedMeta({
            fieldTitle: (style.fieldTitle as string) ?? useEditorStore.getState().selectedMeta.fieldTitle,
            isDynamic: (style.isDynamic as boolean) ?? useEditorStore.getState().selectedMeta.isDynamic,
          });
        }
      }
    };

    const setCornerRadius = async (e: Event) => {
      const { fabric } = await import("fabric");
      const ratio = Math.min(1, Math.max(0, (e as CustomEvent).detail as number));
      const obj = c.getActiveObject();
      if (!obj) return;
      if (obj.type === "rect") {
        const rect = obj as import("fabric").fabric.Rect;
        const maxR = Math.min(rect.width || 1, rect.height || 1) / 2;
        rect.set({ rx: maxR * ratio, ry: maxR * ratio });
        c.renderAll();
        pushHistory(c);
        return;
      }
      if (obj.type !== "image") return;
      const img = obj as import("fabric").fabric.Image;
      const iw = img.width || 1;
      const ih = img.height || 1;
      const r = (Math.min(iw, ih) / 2) * ratio;
      if (ratio < 0.01) {
        img.clipPath = undefined;
      } else {
        img.clipPath = new fabric.Rect({
          width: iw, height: ih, rx: r, ry: r,
          originX: "center", originY: "center", left: 0, top: 0,
        });
      }
      img.set("dirty", true);
      c.requestRenderAll();
      pushHistory(c);
    };

    const shapeLocalSize = (obj: FabricObject) => {
      if (obj.type === "circle") {
        const r = (obj as import("fabric").fabric.Circle).radius || 1;
        return { w: r * 2, h: r * 2 };
      }
      if (obj.type === "ellipse") {
        const el = obj as import("fabric").fabric.Ellipse;
        return { w: (el.rx || 1) * 2, h: (el.ry || 1) * 2 };
      }
      return {
        w: (obj as import("fabric").fabric.Rect).width || 1,
        h: (obj as import("fabric").fabric.Rect).height || 1,
      };
    };

    /** Pan relative to center-cover — shared by demo + every bulk photo */
    const computePanFromPattern = (
      obj: FabricObject,
      fill: {
        offsetX?: number;
        offsetY?: number;
        source?: HTMLImageElement;
        patternTransform?: number[];
      }
    ) => {
      const { w: shapeW, h: shapeH } = shapeLocalSize(obj);
      const src = fill.source;
      if (!src) return { panX: 0, panY: 0 };
      const transform = fill.patternTransform || [1, 0, 0, 1, 0, 0];
      const scale = transform[0] || 1;
      const scaledW = (src.width || 1) * scale;
      const scaledH = (src.height || 1) * scale;
      const centerX = (shapeW - scaledW) / 2;
      const centerY = (shapeH - scaledH) / 2;
      return {
        panX: (fill.offsetX || 0) - centerX,
        panY: (fill.offsetY || 0) - centerY,
      };
    };

    const fillShapeWithImage = async (e: Event) => {
      const { dataUrl } = (e as CustomEvent).detail as { dataUrl: string };
      const { fabric } = await import("fabric");
      const obj = c.getActiveObject() as (FabricObject & { data?: Record<string, unknown> }) | undefined;
      if (!obj || (obj.type !== "rect" && obj.type !== "circle" && obj.type !== "ellipse")) return;
      const imgEl = new Image();
      imgEl.crossOrigin = "anonymous";
      imgEl.onload = () => {
        const { w: shapeW, h: shapeH } = shapeLocalSize(obj);
        const prev = (obj.data || {}) as { photoOffsetX?: number; photoOffsetY?: number; fieldTitle?: string };
        // Keep previous framing if user already panned, else center
        let panX = typeof prev.photoOffsetX === "number" ? prev.photoOffsetX : 0;
        let panY = typeof prev.photoOffsetY === "number" ? prev.photoOffsetY : 0;
        // If no saved pan but current fill has one, recover it
        const curFill = obj.fill as {
          offsetX?: number; offsetY?: number; source?: HTMLImageElement; patternTransform?: number[];
        } | string;
        if (
          panX === 0 && panY === 0 &&
          curFill && typeof curFill === "object" && curFill.source
        ) {
          const recovered = computePanFromPattern(obj, curFill);
          panX = recovered.panX;
          panY = recovered.panY;
        }
        const scale = Math.max(shapeW / imgEl.width, shapeH / imgEl.height);
        const scaledW = imgEl.width * scale;
        const scaledH = imgEl.height * scale;
        const pattern = new fabric.Pattern({
          source: imgEl,
          repeat: "no-repeat",
          offsetX: (shapeW - scaledW) / 2 + panX,
          offsetY: (shapeH - scaledH) / 2 + panY,
          patternTransform: [scale, 0, 0, scale, 0, 0],
        });
        obj.set("fill", pattern);
        obj.data = {
          ...(obj.data || {}),
          isPhoto: true,
          isDynamic: true,
          fieldTitle: prev.fieldTitle || "Photo",
          photoOffsetX: panX,
          photoOffsetY: panY,
          photoFit: "cover",
        };
        c.renderAll();
        pushHistory(c);
      };
      imgEl.src = dataUrl;
    };

    const panShapeImage = (e: Event) => {
      const { dx, dy } = (e as CustomEvent).detail as { dx: number; dy: number };
      const obj = c.getActiveObject() as (FabricObject & { data?: Record<string, unknown> }) | undefined;
      if (!obj || (obj.type !== "rect" && obj.type !== "circle" && obj.type !== "ellipse")) return;
      const fill = obj.fill as {
        offsetX?: number;
        offsetY?: number;
        source?: HTMLImageElement;
        patternTransform?: number[];
      } | string;
      if (!fill || typeof fill === "string" || !fill.source) return;

      fill.offsetX = (fill.offsetX || 0) + dx;
      fill.offsetY = (fill.offsetY || 0) + dy;

      const { panX, panY } = computePanFromPattern(obj, fill);
      obj.data = {
        ...(obj.data || {}),
        isPhoto: true,
        isDynamic: true,
        fieldTitle: (obj.data?.fieldTitle as string) || "Photo",
        photoOffsetX: panX,
        photoOffsetY: panY,
        photoFit: "cover",
      };
      obj.set("dirty", true);
      c.requestRenderAll();
      pushHistory(c);
    };

    const applyShapeStyle = (e: Event) => {
      const style = (e as CustomEvent).detail as {
        fill?: string; stroke?: string; strokeWidth?: number; rx?: number; ry?: number;
      };
      const obj = c.getActiveObject();
      if (!obj) return;
      const shapeTypes = new Set(["rect", "circle", "ellipse", "triangle", "polygon", "line", "group"]);
      if (shapeTypes.has(obj.type || "")) {
        if (style.fill !== undefined && obj.type !== "line") obj.set("fill", style.fill);
        if (style.stroke !== undefined) obj.set("stroke", style.stroke);
        if (style.strokeWidth !== undefined) obj.set("strokeWidth", style.strokeWidth);
        if (obj.type === "rect" && style.rx !== undefined) {
          (obj as import("fabric").fabric.Rect).set({ rx: style.rx, ry: style.ry ?? style.rx });
        }
        c.renderAll();
        pushHistory(c);
      }
    };

    const bringFront = () => { const o = c.getActiveObject(); if (o) { c.bringToFront(o); c.renderAll(); pushHistory(c); } };
    const sendBack = () => { const o = c.getActiveObject(); if (o) { c.sendToBack(o); c.renderAll(); pushHistory(c); } };
    const bringForward = () => { const o = c.getActiveObject(); if (o) { c.bringForward(o); c.renderAll(); pushHistory(c); } };
    const sendBackward = () => { const o = c.getActiveObject(); if (o) { c.sendBackwards(o); c.renderAll(); pushHistory(c); } };

    const exportPng = (e: Event) => {
      const detail = (e as CustomEvent).detail as {
        resolve: (url: string) => void;
        rounded?: boolean;
        radiusPx?: number;
      };
      // Export at exact design resolution (widthPx × heightPx) — same layout as editor
      c.setViewportTransform([1, 0, 0, 1, 0, 0]);
      c.setZoom(1);
      c.renderAll();
      const dataUrl = c.toDataURL({
        format: "png",
        multiplier: 1,
        enableRetinaScaling: false,
        left: 0,
        top: 0,
        width: cfg.widthPx,
        height: cfg.heightPx,
      });
      const radiusPx = detail.radiusPx ?? 0;
      if (!detail.rounded || radiusPx <= 0) {
        detail.resolve(dataUrl);
        return;
      }
      const img = new Image();
      img.onload = () => {
        const off = document.createElement("canvas");
        off.width = cfg.widthPx;
        off.height = cfg.heightPx;
        const ctx = off.getContext("2d")!;
        const radius = Math.min(radiusPx, Math.min(cfg.widthPx, cfg.heightPx) / 2);
        const w = cfg.widthPx, h = cfg.heightPx;
        ctx.beginPath();
        ctx.moveTo(radius, 0);
        ctx.lineTo(w - radius, 0);
        ctx.quadraticCurveTo(w, 0, w, radius);
        ctx.lineTo(w, h - radius);
        ctx.quadraticCurveTo(w, h, w - radius, h);
        ctx.lineTo(radius, h);
        ctx.quadraticCurveTo(0, h, 0, h - radius);
        ctx.lineTo(0, radius);
        ctx.quadraticCurveTo(0, 0, radius, 0);
        ctx.closePath();
        ctx.clip();
        ctx.drawImage(img, 0, 0, w, h);
        detail.resolve(off.toDataURL("image/png"));
      };
      img.onerror = () => detail.resolve(dataUrl);
      img.src = dataUrl;
    };

    const preview = (e?: Event) => {
      const pdetail = (e as CustomEvent | undefined)?.detail as {
        rounded?: boolean;
        radiusPx?: number;
      } | undefined;
      const radiusPx = pdetail?.radiusPx ?? (pdetail?.rounded === false ? 0 : 16);
      const useRounded = radiusPx > 0;
      window.dispatchEvent(new CustomEvent("editor:export-png", {
        detail: {
          rounded: useRounded,
          radiusPx,
          resolve: (url: string) => {
            if (!url) return;
            const w = window.open("", "_blank");
            if (!w) return;
            const radiusCss = useRounded ? `border-radius:${Math.min(24, radiusPx)}px;` : "border-radius:0;";
            w.document.write(`<!DOCTYPE html><html><head><title>Preview</title>
<style>*{margin:0;box-sizing:border-box}body{min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0f172a;padding:24px}
img{max-width:min(96vw,900px);max-height:92vh;${radiusCss}box-shadow:0 16px 48px rgba(0,0,0,.5)}</style>
</head><body><img src="${url}" alt="Preview"/></body></html>`);
            w.document.close();
          },
        },
      }));
    };

    const forceSaveJson = (e: Event) => {
      const detail = (e as CustomEvent).detail as { resolve: (json: string) => void };
      const json = serialize(c);
      pushSideHistory(useEditorStore.getState().side, json);
      detail.resolve(json);
    };

    const loadJson = (e: Event) => {
      const detail = (e as CustomEvent).detail as { json: string; resolve?: () => void };
      if (!detail?.json) return;
      isRestoringRef.current = true;
      c.loadFromJSON(detail.json, () => {
        normalizeBgObjects(c);
        c.renderAll();
        isRestoringRef.current = false;
        initSideHistory(useEditorStore.getState().side, serialize(c));
        detail.resolve?.();
      });
    };

    const setPosition = (e: Event) => {
      const detail = (e as CustomEvent).detail as {
        left?: number; top?: number; width?: number; height?: number; angle?: number;
      };
      const obj = c.getActiveObject();
      if (!obj) return;
      if (detail.left !== undefined) obj.set("left", detail.left);
      if (detail.top !== undefined) obj.set("top", detail.top);
      if (detail.angle !== undefined) obj.set("angle", detail.angle);
      if (detail.width !== undefined && obj.type !== "circle") {
        const scaleX = detail.width / Math.max(1, (obj.width || 1));
        obj.set("scaleX", scaleX);
      }
      if (detail.height !== undefined && obj.type !== "circle") {
        const scaleY = detail.height / Math.max(1, (obj.height || 1));
        obj.set("scaleY", scaleY);
      }
      if (detail.width !== undefined && obj.type === "circle") {
        const r = detail.width / 2;
        (obj as import("fabric").fabric.Circle).set("radius", r / (obj.scaleX || 1));
      }
      obj.setCoords();
      c.renderAll();
      pushHistory(c);
    };

    const alignOnCanvas = (e: Event) => {
      const where = (e as CustomEvent).detail as string;
      const active = c.getActiveObject();
      if (!active) return;

      const isText = (o: FabricObject) => o.type === "i-text" || o.type === "text";

      /**
       * For text: lock originX/originY so when dynamic text length changes
       * (bulk cards), the visual anchor stays at the aligned edge/center.
       * Adjust left/top so the visual position does not jump after origin change.
       */
      const lockTextOrigin = (
        obj: FabricObject,
        ox?: "left" | "center" | "right",
        oy?: "top" | "center" | "bottom"
      ) => {
        if (!isText(obj)) return;
        const b = obj.getBoundingRect(true, true);
        const visLeft = b.left;
        const visTop = b.top;
        const visW = b.width;
        const visH = b.height;
        const patch: Record<string, string | number> = {};
        if (ox) {
          patch.originX = ox;
          if (ox === "center") patch.left = visLeft + visW / 2;
          else if (ox === "right") patch.left = visLeft + visW;
          else patch.left = visLeft;
        }
        if (oy) {
          patch.originY = oy;
          if (oy === "center") patch.top = visTop + visH / 2;
          else if (oy === "bottom") patch.top = visTop + visH;
          else patch.top = visTop;
        }
        obj.set(patch as never);
      };

      // Multi-select: align objects relative to each other (same top / same center…)
      if (active.type === "activeSelection") {
        const sel = active as import("fabric").fabric.ActiveSelection;
        const targets = sel.getObjects();
        if (targets.length < 2) return;

        const bounds = targets.map((obj) => ({
          obj,
          b: obj.getBoundingRect(true, true),
        }));
        const minL = Math.min(...bounds.map((x) => x.b.left));
        const maxR = Math.max(...bounds.map((x) => x.b.left + x.b.width));
        const minT = Math.min(...bounds.map((x) => x.b.top));
        const maxB = Math.max(...bounds.map((x) => x.b.top + x.b.height));
        const midX = (minL + maxR) / 2;
        const midY = (minT + maxB) / 2;

        bounds.forEach(({ obj, b }) => {
          if (where === "left") obj.set("left", (obj.left || 0) + (minL - b.left));
          if (where === "right") obj.set("left", (obj.left || 0) + (maxR - (b.left + b.width)));
          if (where === "top") obj.set("top", (obj.top || 0) + (minT - b.top));
          if (where === "bottom") obj.set("top", (obj.top || 0) + (maxB - (b.top + b.height)));
          if (where === "hcenter") obj.set("left", (obj.left || 0) + (midX - (b.left + b.width / 2)));
          if (where === "vcenter") obj.set("top", (obj.top || 0) + (midY - (b.top + b.height / 2)));
          if (where === "center") {
            obj.set("left", (obj.left || 0) + (midX - (b.left + b.width / 2)));
            obj.set("top", (obj.top || 0) + (midY - (b.top + b.height / 2)));
          }
          // After position align, lock text origin so bulk dynamic text stays aligned
          if (where === "left") lockTextOrigin(obj, "left", undefined);
          if (where === "right") lockTextOrigin(obj, "right", undefined);
          if (where === "top") lockTextOrigin(obj, undefined, "top");
          if (where === "bottom") lockTextOrigin(obj, undefined, "bottom");
          if (where === "hcenter") lockTextOrigin(obj, "center", undefined);
          if (where === "vcenter") lockTextOrigin(obj, undefined, "center");
          if (where === "center") lockTextOrigin(obj, "center", "center");
          obj.setCoords();
        });
        sel.setCoords();
        c.renderAll();
        pushHistory(c);
        return;
      }

      // Single object: align to canvas edges / center
      const obj = active;
      const bound = obj.getBoundingRect(true, true);
      if (where === "left") obj.set("left", (obj.left || 0) - bound.left);
      if (where === "right") obj.set("left", (obj.left || 0) + (cfg.widthPx - bound.left - bound.width));
      if (where === "top") obj.set("top", (obj.top || 0) - bound.top);
      if (where === "bottom") obj.set("top", (obj.top || 0) + (cfg.heightPx - bound.top - bound.height));
      if (where === "hcenter") obj.set("left", (obj.left || 0) + (cfg.widthPx / 2 - (bound.left + bound.width / 2)));
      if (where === "vcenter") obj.set("top", (obj.top || 0) + (cfg.heightPx / 2 - (bound.top + bound.height / 2)));
      if (where === "center") {
        obj.set("left", (obj.left || 0) + (cfg.widthPx / 2 - (bound.left + bound.width / 2)));
        obj.set("top", (obj.top || 0) + (cfg.heightPx / 2 - (bound.top + bound.height / 2)));
      }
      // Lock text origin so when dynamic/bulk text length changes, it stays centered (or left/right)
      if (where === "left") lockTextOrigin(obj, "left", undefined);
      if (where === "right") lockTextOrigin(obj, "right", undefined);
      if (where === "top") lockTextOrigin(obj, undefined, "top");
      if (where === "bottom") lockTextOrigin(obj, undefined, "bottom");
      if (where === "hcenter") lockTextOrigin(obj, "center", undefined);
      if (where === "vcenter") lockTextOrigin(obj, undefined, "center");
      if (where === "center") lockTextOrigin(obj, "center", "center");
      obj.setCoords();
      c.renderAll();
      pushHistory(c);
    };

    const selectBg = () => {
      const bg = c.getObjects().find(
        (o) =>
          (o as FabricObject & { name?: string }).name === "bg-image" ||
          (o as FabricObject & { data?: { isBackground?: boolean } }).data?.isBackground
      ) as (FabricObject & { data?: { isBackground?: boolean; isBgLocked?: boolean }; name?: string }) | undefined;
      if (!bg) return;
      // Temporarily make selectable so Fabric can activate it
      const wasLocked = bg.data?.isBgLocked !== false;
      if (wasLocked) {
        applyBgLockState(bg, false);
        // Keep data flag locked until user unlocks explicitly via UI;
        // but allow one-shot select for Delete / unlock toggle
        bg.data = { ...(bg.data || {}), isBackground: true, isBgLocked: true };
        bg.set({
          selectable: true,
          evented: true,
          hasControls: false,
          hasBorders: true,
          lockMovementX: true,
          lockMovementY: true,
          lockScalingX: true,
          lockScalingY: true,
          lockRotation: true,
          hoverCursor: "default",
          moveCursor: "default",
        });
      }
      c.setActiveObject(bg);
      c.renderAll();
      // Sync properties panel
      useEditorStore.getState().setSelected(bg.name || "bg-image", "image", "", {
        fieldTitle: "",
        isDynamic: false,
        defaultText: "",
        isQr: false,
        isBackground: true,
      });
    };

    const toggleBgLock = () => {
      const active = c.getActiveObject() as
        | (FabricObject & { name?: string; data?: { isBackground?: boolean; isBgLocked?: boolean } })
        | undefined;
      const bg =
        active && (active.name === "bg-image" || active.data?.isBackground)
          ? active
          : (c.getObjects().find(
              (o) =>
                (o as FabricObject & { name?: string }).name === "bg-image" ||
                (o as FabricObject & { data?: { isBackground?: boolean } }).data?.isBackground
            ) as (FabricObject & { data?: { isBackground?: boolean; isBgLocked?: boolean }; name?: string }) | undefined);
      if (!bg) return;
      const currentlyLocked = bg.data?.isBgLocked !== false;
      const nextLocked = !currentlyLocked;
      applyBgLockState(bg, nextLocked);
      if (nextLocked) {
        // After locking, deselect so marquee works again
        c.discardActiveObject();
        useEditorStore.getState().setSelected(null, null, "");
      } else {
        c.setActiveObject(bg);
        useEditorStore.getState().setSelected(bg.name || "bg-image", "image", "", {
          fieldTitle: "",
          isDynamic: false,
          defaultText: "",
          isQr: false,
          isBackground: true,
        });
      }
      c.renderAll();
      pushHistory(c);
      window.dispatchEvent(new CustomEvent("editor:bg-lock-changed", { detail: { locked: nextLocked } }));
    };

    const isBgObject = (o: FabricObject) => {
      const fo = o as FabricObject & { name?: string; data?: { isBackground?: boolean } };
      return fo.name === "bg-image" || !!fo.data?.isBackground;
    };

    const groupSelected = async () => {
      try {
        const active = c.getActiveObject();
        let objs: FabricObject[] = [];
        if (active && active.type === "activeSelection") {
          objs = (active as import("fabric").fabric.ActiveSelection)
            .getObjects()
            .filter((o) => !isBgObject(o));
        } else {
          objs = c.getActiveObjects().filter((o) => !isBgObject(o));
        }
        if (objs.length < 2 && selectionSnapRef.current.length >= 2) {
          objs = selectionSnapRef.current.filter((o) => !isBgObject(o));
        }
        // Only objects still present on the canvas
        objs = objs.filter((o) => c.getObjects().includes(o));
        if (objs.length < 2) {
          console.warn("[editor] group: need at least 2 objects");
          return;
        }

        const { fabric } = await import("fabric");

        // Manual group: remove individuals, create Group, re-add
        // This is more reliable than ActiveSelection.toGroup() across fabric builds
        c.discardActiveObject();

        // Capture absolute positions before removing
        const items = objs.map((o) => {
          o.setCoords();
          return o;
        });

        items.forEach((o) => c.remove(o));

        const group = new fabric.Group(items, {
          name: `group-${Date.now()}`,
          subTargetCheck: false,
        });
        group.set({
          selectable: true,
          evented: true,
          hasControls: true,
          hasBorders: true,
          lockUniScaling: false,
        });
        c.add(group);
        c.setActiveObject(group);
        group.setCoords();
        c.requestRenderAll();

        selectionSnapRef.current = [group];
        pushHistory(c);
        useEditorStore.getState().setSelected(group.name || "group", "group", "", {
          fieldTitle: "",
          isDynamic: false,
          defaultText: "",
          isQr: false,
          isBackground: false,
        });
        window.dispatchEvent(
          new CustomEvent("editor:selection-meta", {
            detail: { canGroup: false, canUngroup: true, count: 1 },
          })
        );
      } catch (err) {
        console.error("[editor] group failed", err);
      }
    };

    const ungroupSelected = async () => {
      try {
        const active = c.getActiveObject();
        if (!active || active.type !== "group") {
          console.warn("[editor] ungroup: no group selected");
          return;
        }
        const g = active as import("fabric").fabric.Group & {
          name?: string;
          getObjects: () => FabricObject[];
          toActiveSelection?: () => import("fabric").fabric.ActiveSelection;
          destroy?: () => void;
        };
        if (g.name && g.name.startsWith("arrow-")) return;

        // Prefer Fabric's toActiveSelection when available
        if (typeof g.toActiveSelection === "function") {
          const selection = g.toActiveSelection();
          if (selection) {
            c.setActiveObject(selection);
            selectionSnapRef.current = selection.getObjects().slice();
            c.requestRenderAll();
            pushHistory(c);
            const n = selectionSnapRef.current.length;
            window.dispatchEvent(
              new CustomEvent("editor:selection-meta", {
                detail: { canGroup: n >= 2, canUngroup: false, count: n },
              })
            );
            return;
          }
        }

        // Manual ungroup fallback
        const { fabric } = await import("fabric");
        const children = g.getObjects().slice();
        // Get absolute positions of children while still in group
        const restored: FabricObject[] = [];
        children.forEach((child) => {
          const matrix = child.calcTransformMatrix();
          const options = fabric.util.qrDecompose(matrix);
          const clone = child; // already the object
          g.removeWithUpdate?.(child);
          clone.set({
            left: options.translateX,
            top: options.translateY,
            angle: options.angle,
            scaleX: options.scaleX,
            scaleY: options.scaleY,
            skewX: options.skewX,
            skewY: options.skewY,
            flipX: false,
            flipY: false,
            originX: "center",
            originY: "center",
          });
          clone.setCoords();
          restored.push(clone);
        });
        c.remove(g);
        restored.forEach((o) => {
          o.set({ selectable: true, evented: true });
          c.add(o);
        });
        if (restored.length >= 2) {
          const sel = new fabric.ActiveSelection(restored, { canvas: c });
          c.setActiveObject(sel);
          selectionSnapRef.current = restored.slice();
        } else if (restored[0]) {
          c.setActiveObject(restored[0]);
          selectionSnapRef.current = restored.slice();
        }
        c.requestRenderAll();
        pushHistory(c);
        window.dispatchEvent(
          new CustomEvent("editor:selection-meta", {
            detail: {
              canGroup: restored.length >= 2,
              canUngroup: false,
              count: restored.length,
            },
          })
        );
      } catch (err) {
        console.error("[editor] ungroup failed", err);
      }
    };

    const distributeObjects = (e: Event) => {
      const dir = (e as CustomEvent).detail as string;
      const active = c.getActiveObject();
      if (!active || active.type !== "activeSelection") return;
      const objs = (active as import("fabric").fabric.ActiveSelection).getObjects();
      if (objs.length < 3) return;

      if (dir === "horizontal") {
        const sorted = [...objs].sort(
          (a, b) => a.getBoundingRect(true, true).left - b.getBoundingRect(true, true).left
        );
        const first = sorted[0].getBoundingRect(true, true);
        const last = sorted[sorted.length - 1].getBoundingRect(true, true);
        const totalWidth = sorted.reduce((s, o) => s + o.getBoundingRect(true, true).width, 0);
        const span = last.left + last.width - first.left;
        const gap = (span - totalWidth) / (sorted.length - 1);
        let cursor = first.left;
        sorted.forEach((o) => {
          const b = o.getBoundingRect(true, true);
          const dx = cursor - b.left;
          o.set("left", (o.left || 0) + dx);
          o.setCoords();
          cursor += b.width + gap;
        });
      } else {
        const sorted = [...objs].sort(
          (a, b) => a.getBoundingRect(true, true).top - b.getBoundingRect(true, true).top
        );
        const first = sorted[0].getBoundingRect(true, true);
        const last = sorted[sorted.length - 1].getBoundingRect(true, true);
        const totalHeight = sorted.reduce((s, o) => s + o.getBoundingRect(true, true).height, 0);
        const span = last.top + last.height - first.top;
        const gap = (span - totalHeight) / (sorted.length - 1);
        let cursor = first.top;
        sorted.forEach((o) => {
          const b = o.getBoundingRect(true, true);
          const dy = cursor - b.top;
          o.set("top", (o.top || 0) + dy);
          o.setCoords();
          cursor += b.height + gap;
        });
      }
      c.renderAll();
      pushHistory(c);
    };

    const nudge = (e: Event) => {
      const { dx, dy } = (e as CustomEvent).detail as { dx: number; dy: number };
      const objs = c.getActiveObjects();
      if (!objs.length) return;
      objs.forEach((o) => {
        o.set({ left: (o.left || 0) + dx, top: (o.top || 0) + dy });
        o.setCoords();
      });
      c.renderAll();
      pushHistory(c);
    };

    const list: [string, EventListener][] = [
      ["editor:add-text", addText as EventListener],
      ["editor:add-rect", addRect as EventListener],
      ["editor:add-circle", addCircle as EventListener],
      ["editor:add-ellipse", addEllipse as EventListener],
      ["editor:add-triangle", addTriangle as EventListener],
      ["editor:add-star", addStar as EventListener],
      ["editor:add-line", addLine as EventListener],
      ["editor:add-arrow", addArrow as EventListener],
      ["editor:add-image", addImage as EventListener],
      ["editor:add-qr", addQr as EventListener],
      ["editor:update-qr", updateQr as EventListener],
      ["editor:set-bg", setBg as EventListener],
      ["editor:clear-bg", clearBg],
      ["editor:undo", undo],
      ["editor:redo", redo],
      ["editor:delete", del],
      ["editor:duplicate", (() => { void duplicateSelected(); }) as EventListener],
      ["editor:preview", preview],
      ["editor:apply-style", applyStyle as EventListener],
      ["editor:export-png", exportPng as EventListener],
      ["editor:corner-radius", setCornerRadius as EventListener],
      ["editor:fill-shape", fillShapeWithImage as EventListener],
      ["editor:pan-shape-image", panShapeImage as EventListener],
      ["editor:shape-style", applyShapeStyle as EventListener],
      ["editor:bring-front", bringFront],
      ["editor:send-back", sendBack],
      ["editor:bring-forward", bringForward],
      ["editor:send-backward", sendBackward],
      ["editor:force-json", forceSaveJson as EventListener],
      ["editor:load-json", loadJson as EventListener],
      ["editor:nudge", nudge as EventListener],
      ["editor:set-position", setPosition as EventListener],
      ["editor:align", alignOnCanvas as EventListener],
      ["editor:distribute", distributeObjects as EventListener],
      ["editor:select-bg", selectBg as EventListener],
      ["editor:toggle-bg-lock", toggleBgLock as EventListener],
      ["editor:group", (() => { void groupSelected(); }) as EventListener],
      ["editor:ungroup", (() => { void ungroupSelected(); }) as EventListener],
    ];
    list.forEach(([n, h]) => window.addEventListener(n, h));

    const onKey = (ev: KeyboardEvent) => {
      if (ev.target instanceof HTMLInputElement || ev.target instanceof HTMLTextAreaElement || ev.target instanceof HTMLSelectElement) return;
      const step = ev.shiftKey ? 10 : 1;
      if (ev.key === "ArrowLeft") { ev.preventDefault(); window.dispatchEvent(new CustomEvent("editor:nudge", { detail: { dx: -step, dy: 0 } })); }
      if (ev.key === "ArrowRight") { ev.preventDefault(); window.dispatchEvent(new CustomEvent("editor:nudge", { detail: { dx: step, dy: 0 } })); }
      if (ev.key === "ArrowUp") { ev.preventDefault(); window.dispatchEvent(new CustomEvent("editor:nudge", { detail: { dx: 0, dy: -step } })); }
      if (ev.key === "ArrowDown") { ev.preventDefault(); window.dispatchEvent(new CustomEvent("editor:nudge", { detail: { dx: 0, dy: step } })); }
      // Don't steal keys when typing in inputs/textarea
      const tag = (ev.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || (ev.target as HTMLElement | null)?.isContentEditable) return;
      if ((ev.metaKey || ev.ctrlKey) && (ev.key === "z" || ev.key === "Z")) {
        ev.preventDefault();
        ev.shiftKey ? redo() : undo();
        return;
      }
      if ((ev.metaKey || ev.ctrlKey) && (ev.key === "y" || ev.key === "Y")) {
        ev.preventDefault();
        redo();
        return;
      }
      if ((ev.metaKey || ev.ctrlKey) && (ev.key === "d" || ev.key === "D")) {
        ev.preventDefault();
        void duplicateSelected();
        return;
      }
      if ((ev.metaKey || ev.ctrlKey) && (ev.key === "g" || ev.key === "G")) {
        ev.preventDefault();
        if (ev.shiftKey) void ungroupSelected();
        else void groupSelected();
        return;
      }
      if (ev.key === "Delete" || ev.key === "Backspace") { ev.preventDefault(); del(); }
    };
    window.addEventListener("keydown", onKey);

    return () => {
      list.forEach(([n, h]) => window.removeEventListener(n, h));
      window.removeEventListener("keydown", onKey);
    };
  }, [ready, cfg.widthPx, cfg.heightPx, pushHistory, setTool, undoSide, redoSide, initSideHistory, setSelectedMeta]);

  // Premiere-style tools:
  // - text: click to place
  // - shapes/lines: click-drag to draw size, then can resize with handles
  useEffect(() => {
    const c = fabricRef.current;
    if (!c || !ready) return;

    const shapeTools = new Set([
      "rect", "circle", "ellipse", "triangle", "star", "line", "arrow",
    ]);
    const placingTools = new Set(["text", ...shapeTools]);
    const isPlacingMode = placingTools.has(tool);

    c.selection = !isPlacingMode;
    c.defaultCursor = isPlacingMode ? "crosshair" : "default";
    c.hoverCursor = isPlacingMode ? "crosshair" : "move";
    c.getObjects().forEach((o) => {
      const fo = o as FabricObject & {
        excludeFromExport?: boolean;
        name?: string;
        data?: { isBackground?: boolean; isBgLocked?: boolean };
      };
      if (fo.excludeFromExport) return;
      // Never override locked full-card background — otherwise marquee text select breaks
      if (fo.name === "bg-image" || fo.data?.isBackground) {
        const locked = fo.data?.isBgLocked !== false;
        applyBgLockState(fo, locked);
        return;
      }
      o.selectable = !isPlacingMode;
      o.evented = !isPlacingMode;
    });

    let drawing = false;
    let startX = 0;
    let startY = 0;
    let draft: FabricObject | null = null;
    let fabricMod: typeof import("fabric").fabric | null = null;

    const finishDraft = () => {
      if (!draft) return;
      // Drop tiny accidental clicks
      const b = draft.getBoundingRect(true, true);
      if (b.width < 4 && b.height < 4 && draft.type !== "i-text") {
        c.remove(draft);
      } else {
        draft.setCoords();
        c.setActiveObject(draft);
        pushHistory(c);
      }
      draft = null;
      drawing = false;
      setTool("select");
      c.requestRenderAll();
    };

    const onMouseDown = async (opt: { e?: Event }) => {
      const currentTool = useEditorStore.getState().tool;
      if (!placingTools.has(currentTool)) return;
      const pointer = c.getPointer(opt.e as MouseEvent);
      startX = pointer.x;
      startY = pointer.y;

      // Text: single click place
      if (currentTool === "text") {
        window.dispatchEvent(
          new CustomEvent("editor:add-text", {
            detail: { left: startX, top: startY, fieldTitle: "", defaultText: "Text", isDynamic: true },
          })
        );
        return;
      }

      if (!shapeTools.has(currentTool)) return;
      drawing = true;
      if (!fabricMod) {
        const m = await import("fabric");
        fabricMod = m.fabric;
      }
      const fabric = fabricMod!;

      if (currentTool === "rect") {
        draft = new fabric.Rect({
          left: startX, top: startY, width: 1, height: 1,
          fill: "#3b82f6", rx: 2, ry: 2, name: `rect-${Date.now()}`,
          originX: "left", originY: "top",
        });
      } else if (currentTool === "circle") {
        draft = new fabric.Circle({
          left: startX, top: startY, radius: 1, fill: "#06b6d4",
          name: `circle-${Date.now()}`,
          originX: "left", originY: "top",
          data: { fieldTitle: "Photo", isDynamic: true, isPhoto: true },
        });
      } else if (currentTool === "ellipse") {
        draft = new fabric.Ellipse({
          left: startX, top: startY, rx: 1, ry: 1, fill: "#8b5cf6",
          name: `ellipse-${Date.now()}`,
          originX: "left", originY: "top",
        });
      } else if (currentTool === "triangle") {
        draft = new fabric.Triangle({
          left: startX, top: startY, width: 1, height: 1, fill: "#f59e0b",
          name: `triangle-${Date.now()}`,
          originX: "left", originY: "top",
        });
      } else if (currentTool === "star") {
        const points: { x: number; y: number }[] = [];
        const spikes = 5;
        for (let i = 0; i < spikes * 2; i++) {
          const r = i % 2 === 0 ? 1 : 0.45;
          const a = (Math.PI / spikes) * i - Math.PI / 2;
          points.push({ x: r * Math.cos(a), y: r * Math.sin(a) });
        }
        draft = new fabric.Polygon(points, {
          left: startX, top: startY, fill: "#ef4444",
          name: `star-${Date.now()}`,
          originX: "left", originY: "top",
          scaleX: 1, scaleY: 1,
        });
      } else if (currentTool === "line") {
        draft = new fabric.Line([startX, startY, startX + 1, startY], {
          stroke: "#111111", strokeWidth: 2, name: `line-${Date.now()}`,
        });
      } else if (currentTool === "arrow") {
        draft = new fabric.Line([startX, startY, startX + 1, startY], {
          stroke: "#111111", strokeWidth: 2, name: `arrow-${Date.now()}`,
          data: { isArrow: true },
        });
      }

      if (draft) {
        draft.selectable = false;
        draft.evented = false;
        c.add(draft);
        c.requestRenderAll();
      }
    };

    const onMouseMove = (opt: { e?: Event }) => {
      if (!drawing || !draft) return;
      const pointer = c.getPointer(opt.e as MouseEvent);
      const x = pointer.x;
      const y = pointer.y;
      const w = Math.abs(x - startX);
      const h = Math.abs(y - startY);
      const left = Math.min(startX, x);
      const top = Math.min(startY, y);

      if (draft.type === "rect" || draft.type === "triangle") {
        draft.set({ left, top, width: Math.max(1, w), height: Math.max(1, h) });
      } else if (draft.type === "circle") {
        const r = Math.max(w, h) / 2;
        (draft as import("fabric").fabric.Circle).set({
          left,
          top,
          radius: Math.max(1, r),
        });
      } else if (draft.type === "ellipse") {
        (draft as import("fabric").fabric.Ellipse).set({
          left, top, rx: Math.max(1, w / 2), ry: Math.max(1, h / 2),
        });
      } else if (draft.type === "polygon") {
        // Scale star from drag size
        const s = Math.max(w, h) / 2;
        draft.set({ left, top, scaleX: Math.max(1, s), scaleY: Math.max(1, s) });
      } else if (draft.type === "line") {
        (draft as import("fabric").fabric.Line).set({ x1: startX, y1: startY, x2: x, y2: y });
      }
      draft.setCoords();
      c.requestRenderAll();
    };

    const onMouseUp = async () => {
      if (!drawing || !draft) return;
      // Convert plain line marked as arrow into group with head
      if ((draft as FabricObject & { data?: { isArrow?: boolean } }).data?.isArrow && draft.type === "line") {
        const line = draft as import("fabric").fabric.Line;
        const x1 = line.x1 || 0;
        const y1 = line.y1 || 0;
        const x2 = line.x2 || 0;
        const y2 = line.y2 || 0;
        c.remove(draft);
        if (!fabricMod) {
          const m = await import("fabric");
          fabricMod = m.fabric;
        }
        const fabric = fabricMod!;
        const angle = (Math.atan2(y2 - y1, x2 - x1) * 180) / Math.PI;
        const body = new fabric.Line([x1, y1, x2, y2], { stroke: "#111", strokeWidth: 2 });
        const head = new fabric.Triangle({
          left: x2, top: y2, width: 14, height: 12,
          fill: "#111", angle: angle + 90,
          originX: "center", originY: "center",
        });
        draft = new fabric.Group([body, head], { name: `arrow-${Date.now()}` });
        c.add(draft);
      }
      finishDraft();
    };

    c.on("mouse:down", onMouseDown);
    c.on("mouse:move", onMouseMove);
    c.on("mouse:up", onMouseUp);

    return () => {
      c.off("mouse:down", onMouseDown);
      c.off("mouse:move", onMouseMove);
      c.off("mouse:up", onMouseUp);
      c.selection = true;
      c.defaultCursor = "default";
      c.hoverCursor = "move";
      c.getObjects().forEach((o) => {
        const fo = o as FabricObject & {
          excludeFromExport?: boolean;
          name?: string;
          data?: { isBackground?: boolean; isBgLocked?: boolean };
        };
        if (fo.excludeFromExport) return;
        if (fo.name === "bg-image" || fo.data?.isBackground) {
          const locked = fo.data?.isBgLocked !== false;
          applyBgLockState(fo, locked);
          return;
        }
        o.selectable = true;
        o.evented = true;
      });
    };
  }, [ready, tool, pushHistory, setTool]);

  // Canva/Figma-style alignment guides + spacing labels while dragging (sync — no async lag)
  useEffect(() => {
    const c = fabricRef.current;
    if (!c || !ready) return;

    let disposed = false;
    let guideObjs: FabricObject[] = [];
    const SNAP = 8;
    const SPACING_SHOW = 120;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let fabricMod: any = null;

    const clearGuides = () => {
      if (!guideObjs.length) return;
      guideObjs.forEach((g) => {
        try { c.remove(g); } catch { /* ignore */ }
      });
      guideObjs = [];
    };

    const ensureFabric = async () => {
      if (fabricMod) return fabricMod;
      const m = await import("fabric");
      fabricMod = m.fabric;
      return fabricMod;
    };

    // Preload so first drag is instant
    void ensureFabric();

    const onMoving = (e: { target?: FabricObject }) => {
      const obj = e.target;
      if (!obj || !fabricMod) return;
      const fabric = fabricMod;
      clearGuides();

      let bound = obj.getBoundingRect(true, true);
      let cx = bound.left + bound.width / 2;
      let cy = bound.top + bound.height / 2;

      const others = c.getObjects().filter(
        (o) =>
          o !== obj &&
          !(o as FabricObject & { excludeFromExport?: boolean }).excludeFromExport
      );
      const otherBounds = others.map((o) => o.getBoundingRect(true, true));

      const vTargets: number[] = [0, cfg.widthPx / 2, cfg.widthPx];
      const hTargets: number[] = [0, cfg.heightPx / 2, cfg.heightPx];
      otherBounds.forEach((b) => {
        vTargets.push(b.left, b.left + b.width / 2, b.left + b.width);
        hTargets.push(b.top, b.top + b.height / 2, b.top + b.height);
      });

      let snapDx = 0;
      let snapDy = 0;
      let bestV = SNAP + 1;
      let bestH = SNAP + 1;
      let guideV: number | null = null;
      let guideH: number | null = null;

      for (const t of vTargets) {
        const dLeft = Math.abs(bound.left - t);
        const dCx = Math.abs(cx - t);
        const dRight = Math.abs(bound.left + bound.width - t);
        if (dLeft < bestV) { bestV = dLeft; snapDx = t - bound.left; guideV = t; }
        if (dCx < bestV) { bestV = dCx; snapDx = t - cx; guideV = t; }
        if (dRight < bestV) { bestV = dRight; snapDx = t - (bound.left + bound.width); guideV = t; }
      }
      for (const t of hTargets) {
        const dTop = Math.abs(bound.top - t);
        const dCy = Math.abs(cy - t);
        const dBottom = Math.abs(bound.top + bound.height - t);
        if (dTop < bestH) { bestH = dTop; snapDy = t - bound.top; guideH = t; }
        if (dCy < bestH) { bestH = dCy; snapDy = t - cy; guideH = t; }
        if (dBottom < bestH) { bestH = dBottom; snapDy = t - (bound.top + bound.height); guideH = t; }
      }

      if (bestV <= SNAP) {
        obj.set("left", (obj.left || 0) + snapDx);
        obj.setCoords();
      }
      if (bestH <= SNAP) {
        obj.set("top", (obj.top || 0) + snapDy);
        obj.setCoords();
      }

      bound = obj.getBoundingRect(true, true);
      cx = bound.left + bound.width / 2;
      cy = bound.top + bound.height / 2;

      const mkLine = (x1: number, y1: number, x2: number, y2: number, color: string) => {
        const line = new fabric.Line([x1, y1, x2, y2], {
          stroke: color,
          strokeWidth: 1.5,
          selectable: false,
          evented: false,
          excludeFromExport: true,
          opacity: 0.95,
        });
        c.add(line);
        guideObjs.push(line as unknown as FabricObject);
      };

      const mkLabel = (x: number, y: number, text: string) => {
        const label = new fabric.Text(text, {
          left: x,
          top: y,
          fontSize: Math.max(11, Math.round(cfg.widthPx * 0.02)),
          fill: "#ffffff",
          backgroundColor: "#7c3aed",
          fontFamily: "Inter, system-ui, sans-serif",
          originX: "center",
          originY: "center",
          selectable: false,
          evented: false,
          excludeFromExport: true,
          opacity: 1,
        });
        c.add(label);
        guideObjs.push(label as unknown as FabricObject);
      };

      if (bestV <= SNAP && guideV !== null) {
        mkLine(guideV, 0, guideV, cfg.heightPx, "#a855f7");
      }
      if (bestH <= SNAP && guideH !== null) {
        mkLine(0, guideH, cfg.widthPx, guideH, "#a855f7");
      }

      // Equal-gap distance labels between neighbors
      let bestLeftGap = Infinity, bestRightGap = Infinity, bestTopGap = Infinity, bestBottomGap = Infinity;
      let leftRef: { x: number; y: number; gap: number } | null = null;
      let rightRef: { x: number; y: number; gap: number } | null = null;
      let topRef: { x: number; y: number; gap: number } | null = null;
      let bottomRef: { x: number; y: number; gap: number } | null = null;

      for (const b of otherBounds) {
        const vOverlap =
          Math.min(bound.top + bound.height, b.top + b.height) - Math.max(bound.top, b.top);
        if (vOverlap > -8 || Math.abs(cy - (b.top + b.height / 2)) < 48) {
          const gapL = bound.left - (b.left + b.width);
          if (gapL >= 0 && gapL < bestLeftGap && gapL <= SPACING_SHOW) {
            bestLeftGap = gapL;
            leftRef = { x: b.left + b.width + gapL / 2, y: Math.max(bound.top, b.top) + 10, gap: gapL };
          }
          const gapR = b.left - (bound.left + bound.width);
          if (gapR >= 0 && gapR < bestRightGap && gapR <= SPACING_SHOW) {
            bestRightGap = gapR;
            rightRef = { x: bound.left + bound.width + gapR / 2, y: Math.max(bound.top, b.top) + 10, gap: gapR };
          }
        }
        const hOverlap =
          Math.min(bound.left + bound.width, b.left + b.width) - Math.max(bound.left, b.left);
        if (hOverlap > -8 || Math.abs(cx - (b.left + b.width / 2)) < 48) {
          const gapT = bound.top - (b.top + b.height);
          if (gapT >= 0 && gapT < bestTopGap && gapT <= SPACING_SHOW) {
            bestTopGap = gapT;
            topRef = { x: Math.max(bound.left, b.left) + 12, y: b.top + b.height + gapT / 2, gap: gapT };
          }
          const gapB = b.top - (bound.top + bound.height);
          if (gapB >= 0 && gapB < bestBottomGap && gapB <= SPACING_SHOW) {
            bestBottomGap = gapB;
            bottomRef = { x: Math.max(bound.left, b.left) + 12, y: bound.top + bound.height + gapB / 2, gap: gapB };
          }
        }
      }

      const fmt = (px: number) => {
        const mm = (px / Math.max(1, cfg.widthPx)) * (useEditorStore.getState().canvas.widthMm || 85.6);
        if (mm >= 0.4) return `${mm.toFixed(1)} mm`;
        return `${Math.round(px)} px`;
      };

      if (leftRef && leftRef.gap > 0.5) {
        mkLine(leftRef.x - leftRef.gap / 2, leftRef.y, leftRef.x + leftRef.gap / 2, leftRef.y, "#c084fc");
        mkLabel(leftRef.x, leftRef.y - 12, fmt(leftRef.gap));
      }
      if (rightRef && rightRef.gap > 0.5) {
        mkLine(rightRef.x - rightRef.gap / 2, rightRef.y, rightRef.x + rightRef.gap / 2, rightRef.y, "#c084fc");
        mkLabel(rightRef.x, rightRef.y - 12, fmt(rightRef.gap));
      }
      if (topRef && topRef.gap > 0.5) {
        mkLine(topRef.x, topRef.y - topRef.gap / 2, topRef.x, topRef.y + topRef.gap / 2, "#c084fc");
        mkLabel(topRef.x + 20, topRef.y, fmt(topRef.gap));
      }
      if (bottomRef && bottomRef.gap > 0.5) {
        mkLine(bottomRef.x, bottomRef.y - bottomRef.gap / 2, bottomRef.x, bottomRef.y + bottomRef.gap / 2, "#c084fc");
        mkLabel(bottomRef.x + 20, bottomRef.y, fmt(bottomRef.gap));
      }

      // Also show equal-spacing hint when left and right gaps are nearly equal
      if (leftRef && rightRef && Math.abs(leftRef.gap - rightRef.gap) <= SNAP) {
        // already snapped visually via labels
      }

      c.requestRenderAll();
    };

    const onModified = () => clearGuides();
    const onSelCleared = () => clearGuides();

    c.on("object:moving", onMoving);
    c.on("object:modified", onModified);
    c.on("selection:cleared", onSelCleared);

    return () => {
      disposed = true;
      clearGuides();
      c.off("object:moving", onMoving);
      c.off("object:modified", onModified);
      c.off("selection:cleared", onSelCleared);
    };
  }, [ready, cfg.widthPx, cfg.heightPx]);

  // Right-click context menu: Group / Ungroup
  useEffect(() => {
    const c = fabricRef.current;
    if (!c || !ready) return;

    const isBg = (o: FabricObject) => {
      const fo = o as FabricObject & { name?: string; data?: { isBackground?: boolean } };
      return fo.name === "bg-image" || !!fo.data?.isBackground;
    };

    const openMenu = (clientX: number, clientY: number) => {
      const active = c.getActiveObject();
      let activeObjs = c.getActiveObjects().filter((o) => !isBg(o));
      // Right-click can collapse multi-select — fall back to last snapshot
      if (activeObjs.length < 2 && selectionSnapRef.current.length >= 2) {
        activeObjs = selectionSnapRef.current.filter((o) => !isBg(o));
        // Restore multi-selection so Group acts on the right objects
        if (activeObjs.length >= 2) {
          void import("fabric").then(({ fabric }) => {
            const sel = new fabric.ActiveSelection(activeObjs, { canvas: c });
            c.setActiveObject(sel);
            c.requestRenderAll();
          });
        }
      }
      let canGroup = false;
      let canUngroup = false;
      if (active?.type === "activeSelection" || activeObjs.length >= 2) {
        canGroup = activeObjs.length >= 2;
      }
      if (active?.type === "group") {
        const g = active as import("fabric").fabric.Group & { name?: string };
        canUngroup = !(g.name && g.name.startsWith("arrow-"));
      }
      if (!canGroup && !canUngroup) {
        setCtxMenu(null);
        return;
      }
      const container = containerRef.current;
      if (!container) return;
      const rect = container.getBoundingClientRect();
      setCtxMenu({
        x: Math.min(clientX - rect.left, rect.width - 160),
        y: Math.min(clientY - rect.top, rect.height - 80),
        canGroup,
        canUngroup,
      });
    };

    // Prefer native contextmenu on the upper canvas (more reliable than fabric button codes)
    const el =
      (c as unknown as { upperCanvasEl?: HTMLCanvasElement }).upperCanvasEl ||
      canvasElRef.current;
    if (!el) return;

    const onContextMenu = (ev: MouseEvent) => {
      ev.preventDefault();
      ev.stopPropagation();
      openMenu(ev.clientX, ev.clientY);
    };

    // Also handle fabric mouse:down right-click (button 3 in fabric)
    const onMouseDown = (opt: { e?: Event; button?: number }) => {
      const native = opt.e as MouseEvent | undefined;
      const isRight =
        opt.button === 3 ||
        (native && (native.button === 2 || native.which === 3));
      if (!isRight) {
        // left click closes menu (deferred so menu button clicks still work)
        return;
      }
      if (native) {
        native.preventDefault();
        openMenu(native.clientX, native.clientY);
      }
    };

    let closeTimer: ReturnType<typeof setTimeout> | null = null;
    const close = () => setCtxMenu(null);
    const onWindowPointer = (ev: MouseEvent) => {
      // Ignore the right-click that opened the menu
      if (ev.button === 2) return;
      if (closeTimer) clearTimeout(closeTimer);
      closeTimer = setTimeout(close, 0);
    };

    el.addEventListener("contextmenu", onContextMenu);
    c.on("mouse:down", onMouseDown);
    window.addEventListener("pointerdown", onWindowPointer, true);
    window.addEventListener("scroll", close, true);

    return () => {
      el.removeEventListener("contextmenu", onContextMenu);
      c.off("mouse:down", onMouseDown);
      window.removeEventListener("pointerdown", onWindowPointer, true);
      window.removeEventListener("scroll", close, true);
      if (closeTimer) clearTimeout(closeTimer);
    };
  }, [ready]);

  const scale = fitScale * (zoom / 100);
  const dw = cfg.widthPx * scale;
  const dh = cfg.heightPx * scale;
  const isPlacing =
    tool === "text" ||
    tool === "rect" ||
    tool === "circle" ||
    tool === "ellipse" ||
    tool === "triangle" ||
    tool === "star" ||
    tool === "line" ||
    tool === "arrow";

  return (
    <div
      ref={containerRef}
      className="relative flex h-full w-full items-center justify-center overflow-hidden bg-muted/20 p-3"
      style={{ cursor: isPlacing ? "crosshair" : undefined }}
      onContextMenu={(e) => e.preventDefault()}
    >
      <div
        className="relative shrink-0 bg-white shadow-2xl"
        style={{ width: dw, height: dh, borderRadius: Math.max(4, 12 * scale), overflow: "hidden" }}
      >
        <div style={{ width: cfg.widthPx, height: cfg.heightPx, transform: `scale(${scale})`, transformOrigin: "top left" }}>
          <canvas ref={canvasElRef} />
        </div>
      </div>
      {ctxMenu && (
        <div
          className="absolute z-50 min-w-[160px] rounded-md border border-border bg-card py-1 shadow-lg"
          style={{ left: ctxMenu.x, top: ctxMenu.y }}
          onClick={(e) => e.stopPropagation()}
          onPointerDown={(e) => e.stopPropagation()}
          onContextMenu={(e) => e.preventDefault()}
        >
          {ctxMenu.canGroup && (
            <button
              type="button"
              className="flex w-full items-center px-3 py-1.5 text-left text-xs hover:bg-muted"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                window.dispatchEvent(new Event("editor:group"));
                setCtxMenu(null);
              }}
            >
              Group
              <span className="ml-auto pl-4 text-[10px] text-muted-foreground">Ctrl+G</span>
            </button>
          )}
          {ctxMenu.canUngroup && (
            <button
              type="button"
              className="flex w-full items-center px-3 py-1.5 text-left text-xs hover:bg-muted"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                window.dispatchEvent(new Event("editor:ungroup"));
                setCtxMenu(null);
              }}
            >
              Ungroup
              <span className="ml-auto pl-4 text-[10px] text-muted-foreground">Ctrl+Shift+G</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}
