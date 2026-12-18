import { normalizeHeader } from "@/stores/editor-store";

export interface DesignField {
  fieldTitle: string;
  isDynamic: boolean;
  defaultText?: string;
  side: "front" | "back";
  type: "text" | "qr" | "photo" | "other";
}

/**
 * Match uploaded photo files to a CSV row by filename.
 * 1) Filename (no ext) == matchColumn value (case-insensitive)
 * 2) Filename starts with that value + - or _
 * 3) If CSV value is already a URL/path, return it
 * Example: ID=EMP-001 + file EMP-001.jpg → match
 */
export function matchPhotoFileToRow(
  files: { name: string; url: string }[],
  row: Record<string, string>,
  matchColumn: string | null | undefined
): string | null {
  if (!matchColumn) return null;
  const raw = row[matchColumn];
  if (raw === undefined || raw === null) return null;
  const value = String(raw).trim();
  if (!value) return null;
  if (/^(https?:|data:|\/|blob:)/i.test(value)) return value;
  const key = value.toLowerCase().replace(/\s+/g, "");
  for (const f of files) {
    const base = f.name.replace(/\.[^.]+$/, "").toLowerCase().replace(/\s+/g, "");
    if (base === key || base.startsWith(key + "-") || base.startsWith(key + "_")) {
      return f.url;
    }
  }
  return null;
}

/** Extract dynamic field titles from Fabric JSON */
export function extractFieldsFromDesign(
  design: Record<string, unknown> | null | undefined,
  side: "front" | "back"
): DesignField[] {
  if (!design || typeof design !== "object") return [];
  const objects = (design as { objects?: unknown[] }).objects || [];
  const fields: DesignField[] = [];
  for (const raw of objects) {
    const o = raw as {
      type?: string;
      name?: string;
      text?: string;
      data?: {
        fieldTitle?: string;
        isDynamic?: boolean;
        defaultText?: string;
        isQr?: boolean;
        isPhoto?: boolean;
        isBackground?: boolean;
      };
    };
    // Background image is never a CSV / photo field
    if (o.data?.isBackground || o.name === "bg-image") continue;
    const ft = o.data?.fieldTitle?.trim();
    if (!ft) continue;
    const isDynamic = o.data?.isDynamic !== false;
    let type: DesignField["type"] = "other";
    if (o.data?.isQr) type = "qr";
    else if (o.data?.isPhoto || (o.type === "image" && isDynamic)) type = "photo";
    else if (o.type === "i-text" || o.type === "text") type = "text";
    else if (o.type === "image" && !isDynamic) type = "other"; // static logo/signature
    fields.push({
      fieldTitle: ft,
      isDynamic,
      defaultText: o.data?.defaultText || o.text,
      side,
      type,
    });
  }
  return fields;
}

export function autoMapHeaders(
  fieldTitles: string[],
  csvHeaders: string[]
): Record<string, string | null> {
  const map: Record<string, string | null> = {};
  const used = new Set<string>();
  const normHeaders = csvHeaders.map((h) => ({ raw: h, norm: normalizeHeader(h) }));

  for (const ft of fieldTitles) {
    const n = normalizeHeader(ft);
    const exact = normHeaders.find((h) => h.norm === n && !used.has(h.raw));
    if (exact) {
      map[ft] = exact.raw;
      used.add(exact.raw);
      continue;
    }
    map[ft] = null;
  }
  return map;
}

/** Apply row values onto Fabric JSON (text objects with matching fieldTitle) */
export function applyRowToDesign(
  design: Record<string, unknown>,
  row: Record<string, string>,
  mapping: Record<string, string | null>
): Record<string, unknown> {
  const clone = JSON.parse(JSON.stringify(design)) as {
    objects?: Array<{
      type?: string;
      text?: string;
      data?: { fieldTitle?: string; isDynamic?: boolean };
      visible?: boolean;
    }>;
  };
  if (!clone.objects) return clone;

  for (const obj of clone.objects) {
    const ft = obj.data?.fieldTitle?.trim();
    if (!ft) continue;
    if (obj.data?.isDynamic === false) continue;
    const csvCol = mapping[ft];
    if (!csvCol) {
      // hide unmatched dynamic text
      if (obj.type === "i-text" || obj.type === "text") {
        obj.visible = false;
      }
      continue;
    }
    const value = row[csvCol];
    if (value === undefined || value === null || String(value).trim() === "") {
      if (obj.type === "i-text" || obj.type === "text") obj.visible = false;
      continue;
    }
    if (obj.type === "i-text" || obj.type === "text") {
      obj.text = String(value);
      obj.visible = true;
    }
  }
  return clone;
}

/**
 * Fill a QR content template from a CSV row.
 *
 * Template examples:
 *   "name: , roll: , address:"
 *   "name:, roll:, contact:"
 *   "name: \nroll: \naddress:"
 *
 * Becomes (values from CSV columns Name/name, roll, address):
 *   "name: jamil\nroll: 10\naddress: rajshahi"
 *
 * Static links (no "label:" patterns) are returned unchanged.
 * Values already present after ":" are kept if CSV has no matching column.
 */
export function fillQrContentTemplate(
  template: string,
  row: Record<string, string>,
  csvHeaders: string[],
  mapping: Record<string, string | null> = {}
): string {
  if (!template || !template.trim()) return template;

  // Build lowercase header → actual header lookup
  const headerByNorm = new Map<string, string>();
  for (const h of csvHeaders) {
    headerByNorm.set(h.trim().toLowerCase().replace(/\s+/g, ""), h);
  }
  // Also allow mapping values (design field → csv col) as extra aliases
  for (const [ft, col] of Object.entries(mapping)) {
    if (col) {
      headerByNorm.set(ft.trim().toLowerCase().replace(/\s+/g, ""), col);
    }
  }

  const resolveValue = (label: string): string | null => {
    const norm = label.trim().toLowerCase().replace(/\s+/g, "");
    if (!norm) return null;
    // Direct header match
    const col =
      headerByNorm.get(norm) ||
      csvHeaders.find((h) => h.trim().toLowerCase() === label.trim().toLowerCase()) ||
      null;
    if (!col) return null;
    const v = row[col];
    if (v === undefined || v === null) return null;
    const s = String(v).trim();
    return s === "" ? null : s;
  };

  // Detect "label: value" segments (comma or newline separated)
  // If the template has no such pattern, treat as static (link / plain text)
  const hasLabelPattern = /[A-Za-z][A-Za-z0-9_\s]*\s*:/.test(template);
  if (!hasLabelPattern) return template;

  // Prefer splitting on newlines if present, else on commas
  const useNewlines = /\r?\n/.test(template);
  const parts = useNewlines
    ? template.split(/\r?\n/)
    : template.split(",");

  const filled: string[] = [];
  let anyFilled = false;

  for (const part of parts) {
    const m = part.match(/^\s*([^:]+):\s*(.*)$/);
    if (!m) {
      // Keep non label: segments as-is (trim only outer)
      const t = part.trim();
      if (t) filled.push(t);
      continue;
    }
    const label = m[1].trim();
    const existing = (m[2] || "").trim();
    const fromCsv = resolveValue(label);
    if (fromCsv !== null) {
      filled.push(`${label}: ${fromCsv}`);
      anyFilled = true;
    } else if (existing) {
      filled.push(`${label}: ${existing}`);
    } else {
      filled.push(`${label}:`);
    }
  }

  if (!anyFilled && !useNewlines) {
    // Nothing matched CSV — return original template unchanged
    return template;
  }

  // Output one field per line for clean QR payload
  return filled.join("\n");
}
