import type { BranchId, ContractAnalysis, ExtractedCase, ExtractedField } from "./types";
import { BRANCHES } from "./branches";
import { DOC_LABELS, type DocKind } from "./generators";
import { authHeaders } from "./supabase";

/**
 * Sends a dropped document to the local /api/analizar proxy (which calls Claude
 * server-side). Returns a structured ExtractedCase, or null when Anthropic isn't
 * configured / the file type is unsupported / any error — so callers fall back to
 * the demo responder. The API key never reaches the browser.
 */
const IMG_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];
const DOCX_TYPE =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
// Claude lee PDF escaneado (OCR nativo por visión). Pero base64 infla ~33% y la
// API tope ~32 MB de request, así que acotamos el archivo original a 24 MB.
const MAX_MEDIA_BYTES = 24 * 1024 * 1024;

function isDocx(file: File): boolean {
  return file.type === DOCX_TYPE || /\.docx$/i.test(file.name);
}

/**
 * Extracts the plain text of a Word (.docx) document in the browser via mammoth,
 * so it can be analyzed through the text path. Returns null if there's no usable
 * text (e.g. an empty or image-only doc). Old binary .doc is not supported.
 */
async function extractDocxText(file: File): Promise<string | null> {
  try {
    const mammoth = await import("mammoth/mammoth.browser.js");
    const { value } = await mammoth.extractRawText({ arrayBuffer: await file.arrayBuffer() });
    const text = value.trim();
    return text.length ? text : null;
  } catch (e) {
    console.error("docx extract failed:", e);
    return null;
  }
}

function mediaTypeFor(file: File): string {
  if (file.type) return file.type;
  const ext = file.name.split(".").pop()?.toLowerCase();
  if (ext === "pdf") return "application/pdf";
  if (ext === "png") return "image/png";
  if (["jpg", "jpeg"].includes(ext ?? "")) return "image/jpeg";
  if (["txt", "md"].includes(ext ?? "")) return "text/plain";
  return "application/octet-stream";
}

async function toBase64(file: File): Promise<string> {
  const buf = await file.arrayBuffer();
  let binary = "";
  const bytes = new Uint8Array(buf);
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

async function buildPayload(file: File) {
  // Word (.docx): extract the text in-browser and analyze it through the text path.
  if (isDocx(file)) {
    const text = await extractDocxText(file);
    return text ? { name: file.name, mediaType: "text/plain", text } : null;
  }
  const mediaType = mediaTypeFor(file);
  if (mediaType === "text/plain") {
    return { name: file.name, mediaType, text: await file.text() };
  }
  if (mediaType === "application/pdf" || IMG_TYPES.includes(mediaType)) {
    if (file.size > MAX_MEDIA_BYTES) {
      console.warn(
        `[analyzeDocument] "${file.name}" pesa ${(file.size / 1048576).toFixed(1)} MB — excede el límite de ${MAX_MEDIA_BYTES / 1048576} MB para análisis con IA. Divide el expediente o comprime el escaneado.`,
      );
      return null;
    }
    return { name: file.name, mediaType, base64: await toBase64(file) };
  }
  return null; // unsupported (e.g. old binary .doc) → fall back to demo
}

export interface Despacho {
  ciudad?: string | null;
  entidad?: string | null;
  domicilio?: string | null;
}

export interface DocGenContext {
  kind: DocKind;
  branch: BranchId;
  caseName: string;
  parties: ExtractedField[];
  facts: string[];
  despacho?: Despacho;
}

export async function generateDocumentAI(ctx: DocGenContext): Promise<string | null> {
  try {
    const b = BRANCHES[ctx.branch];
    // El RAG (consulta vectorial al corpus legal) lo hace el backend en
    // /api/generar-documento con los términos del expediente — server-side, sin CORS.
    console.log("[Generación AI Contexto]", { kind: ctx.kind, parties: ctx.parties, factsCount: ctx.facts?.length });
    const res = await fetch("/api/generar-documento", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(await authHeaders()) },
      body: JSON.stringify({
        kind: ctx.kind,
        kindLabel: DOC_LABELS[ctx.kind],
        branch: ctx.branch,
        branchName: b.name,
        caseName: ctx.caseName,
        parties: ctx.parties,
        facts: ctx.facts,
        lawName: b.laws[0]?.name ?? "",
        despacho: ctx.despacho ?? null,
      }),
    });
    if (!res.ok) return null;
    const json = await res.json();
    return json?.html ? stripDocumentChrome(json.html) : null;
  } catch {
    return null;
  }
}

/**
 * Defense-in-depth before the generated HTML is inserted via innerHTML: ensure it
 * is a body fragment, never a full document. A returned `<style>` with a `body{}`
 * rule would otherwise leak and restyle the whole app. Mirrors the server cleanup.
 */
function stripDocumentChrome(html: string): string {
  const body = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  const s = body ? body[1] : html;
  return s
    .replace(/<!DOCTYPE[^>]*>/gi, "")
    .replace(/<\/?(?:html|head|body|meta|title|link|base)\b[^>]*>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .trim();
}

/** Resultado de la auditoría: o el análisis REAL, o el motivo del fallo. */
export type ResultadoAuditoria =
  | { ok: true; data: ContractAnalysis }
  | { ok: false; motivo: string };

/**
 * Auditoría de contrato vía /api/revisar-contrato (Claude server-side).
 *
 * NUNCA inventa un resultado: si algo falla devuelve el motivo para que la UI
 * lo diga con claridad. En una herramienta legal, mostrar el análisis de otro
 * contrato como si fuera el del usuario es peor que no mostrar nada.
 */
export async function revisarContratoAI(file: File): Promise<ResultadoAuditoria> {
  try {
    if (file.size > MAX_MEDIA_BYTES) {
      return {
        ok: false,
        motivo: `El archivo pesa ${(file.size / 1048576).toFixed(1)} MB y el límite para analizar es ${MAX_MEDIA_BYTES / 1048576} MB. Comprime el escaneado o sube solo las páginas del clausulado.`,
      };
    }
    const payload = await buildPayload(file);
    if (!payload) {
      return {
        ok: false,
        motivo: `No pude leer "${file.name}". Formatos admitidos: PDF, imagen, texto o Word (.docx). El formato .doc antiguo no es legible.`,
      };
    }
    const res = await fetch("/api/revisar-contrato", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(await authHeaders()) },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const detalle = await res.json().catch(() => null);
      const codigo = detalle?.error ?? "";
      console.error(`[revisarContrato] HTTP ${res.status} · ${codigo}`);
      if (res.status === 401) return { ok: false, motivo: "Tu sesión expiró. Vuelve a iniciar sesión para analizar contratos." };
      if (res.status === 429) return { ok: false, motivo: "Alcanzaste el límite de análisis por hora. Espera unos minutos e inténtalo de nuevo." };
      if (res.status === 403) return { ok: false, motivo: "El uso de IA está suspendido en esta cuenta. Contacta al administrador." };
      if (codigo === "respuesta_truncada_por_longitud")
        return { ok: false, motivo: "El contrato es muy extenso y el análisis quedó incompleto. Divídelo o sube solo el clausulado principal." };
      if (codigo === "analisis_incompleto")
        return { ok: false, motivo: "El análisis quedó incompleto. Vuelve a intentarlo; si persiste, sube solo el clausulado principal." };
      if (res.status === 504 || codigo === "timeout")
        return { ok: false, motivo: "El análisis tardó demasiado (contrato muy largo). Sube solo el clausulado o divídelo en partes." };
      return { ok: false, motivo: "El servicio de análisis no respondió correctamente. Vuelve a intentarlo en un momento." };
    }
    const json = await res.json();
    if (json?.error || typeof json?.riskScore !== "number") {
      console.error("[revisarContrato] respuesta inválida:", json?.error);
      return { ok: false, motivo: "La respuesta del análisis llegó incompleta. Vuelve a intentarlo." };
    }
    return { ok: true, data: json as ContractAnalysis };
  } catch (e) {
    console.error("[revisarContrato] Falló la auditoría (red o excepción):", e);
    return { ok: false, motivo: "No se pudo conectar con el servicio de análisis. Revisa tu conexión e inténtalo de nuevo." };
  }
}

export async function analyzeDocument(
  file: File,
  forceBranch?: BranchId,
): Promise<ExtractedCase | null> {
  try {
    const payload = await buildPayload(file);
    if (!payload) {
      console.warn(
        `[analyzeDocument] "${file.name}" (${file.type || "tipo desconocido"}) no es un formato legible (PDF, imagen, texto o .docx). Se usarán datos de ejemplo.`,
      );
      return null;
    }
    const res = await fetch("/api/analizar", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(await authHeaders()) },
      body: JSON.stringify({ ...payload, forceBranch: forceBranch ?? null }),
    });
    if (!res.ok) {
      console.error(
        res.status === 401
          ? "[analyzeDocument] El análisis con IA requiere sesión — en modo demo se usan datos de ejemplo."
          : `[analyzeDocument] /api/analizar respondió HTTP ${res.status}. ¿El endpoint/servidor está activo? Se usarán datos de ejemplo.`,
      );
      return null;
    }
    const json = await res.json();
    if (json?.error) {
      console.error(
        `[analyzeDocument] La IA devolvió un error: ${json.error}. Se usarán datos de ejemplo.`,
      );
      return null;
    }
    if (!json?.branch) {
      console.error(
        "[analyzeDocument] La respuesta no trae 'branch' (posible JSON truncado o vacío). Se usarán datos de ejemplo.",
      );
      return null;
    }
    return json as ExtractedCase;
  } catch (e) {
    console.error(
      "[analyzeDocument] Falló el análisis (red o excepción no controlada):",
      e,
    );
    return null;
  }
}
