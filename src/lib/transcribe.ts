// 100% client-side video/audio → text. The media never leaves the browser:
// we decode its audio with the native Web Audio API, then transcribe it locally
// with Whisper (WASM) in a Web Worker. Only the resulting text is persisted.

export interface TranscriptionProgress {
  status: "extracting" | "downloading" | "transcribing" | "complete" | "error";
  progress: number; // 0–100
  message: string;
  partialText?: string; // transcript streamed so far
  error?: string;
}

export interface VideoTranscription {
  id: string;
  fileName: string;
  duration: number;
  transcription: string;
  language: string;
  createdAt: number;
}

const SUPPORTED_FORMATS = ["video/mp4", "video/quicktime", "video/x-matroska", "video/webm"];
const MAX_VIDEO_SIZE = 2 * 1024 * 1024 * 1024; // 2GB (ponytail: client-side decode may hit
// browser memory limits well before this on multi-hour files — no streaming demux here)
const SAMPLE_RATE = 16000; // Whisper expects 16kHz mono PCM
// Lote que mandamos al worker. El worker lo trocea internamente en ventanas de
// 30s CON TRASLAPE, así que aquí conviene un lote grande: menos costuras (una
// cada 5 min en vez de una cada 30s) y la barra de progreso sigue avanzando.
const BATCH_SECONDS = 300;
// Por debajo de este RMS el tramo es silencio. Transcribir silencio es la causa
// #1 de que Whisper alucine y repita frases, así que esos tramos se omiten.
const SILENCE_RMS = 0.0015;

export function isVideoFile(file: File): boolean {
  return SUPPORTED_FORMATS.includes(file.type) || /\.(mp4|mov|mkv|webm|m4a|mp3|wav|ogg)$/i.test(file.name);
}

export function getVideoExtension(file: File): string {
  return file.name.split(".").pop()?.toLowerCase() || "mp4";
}

/** Decode any browser-supported media file to 16kHz mono PCM via the native decoder. */
async function decodePcm16k(file: File): Promise<Float32Array> {
  const buf = await file.arrayBuffer();
  const Ctx: typeof AudioContext =
    window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const ctx = new Ctx({ sampleRate: SAMPLE_RATE });
  try {
    const audio = await ctx.decodeAudioData(buf);
    if (audio.numberOfChannels === 1) return audio.getChannelData(0).slice();
    // Mix down to mono.
    const a = audio.getChannelData(0);
    const b = audio.getChannelData(1);
    const mono = new Float32Array(a.length);
    for (let i = 0; i < a.length; i++) mono[i] = (a[i] + b[i]) / 2;
    return mono;
  } finally {
    void ctx.close();
  }
}

const mmss = (sec: number) =>
  `${String(Math.floor(sec / 60)).padStart(2, "0")}:${String(Math.floor(sec % 60)).padStart(2, "0")}`;

/** Nivel de señal del tramo, para distinguir voz de silencio. */
function rms(pcm: Float32Array): number {
  if (!pcm.length) return 0;
  let sum = 0;
  for (let i = 0; i < pcm.length; i++) sum += pcm[i] * pcm[i];
  return Math.sqrt(sum / pcm.length);
}

// Etiquetas y frases que Whisper inventa cuando el audio calla. No son parte de
// la declaración y en un expediente legal estorban, así que se quitan. Vienen de
// los subtítulos con los que se entrenó el modelo.
const ARTEFACTOS: RegExp[] = [
  /[[(]\s*(m[úu]sica|music|aplausos|applause|risas|laughter|silencio|silence|ruido|inaudible|sonido)\s*[\])]/gi,
  /[♪♫]+/g,
  // Este crédito siempre viene al final del tramo; se consume la línea entera
  // (si no, un dominio como "Amara.org" deja basura suelta).
  /subt[íi]tulos?\s+(realizados?|creados?|por)\b.*$/gim,
  /¡?\s*gracias por ver (el|este) v[íi]deo\s*!?/gi,
];

/** Quita las etiquetas de no-habla que Whisper alucina en los silencios. */
export function quitarArtefactos(texto: string): string {
  let t = texto;
  for (const re of ARTEFACTOS) t = t.replace(re, " ");
  return t
    .replace(/\s+([,.;:])/g, "$1")
    .replace(/([,.;:])\s*\1+/g, "$1")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

/**
 * Red de seguridad contra el bucle de Whisper: aunque ya lo frenamos en el
 * worker, si alguna frase o palabra queda repetida en cadena la colapsamos para
 * que la transcripción sea legible. Deja hasta dos repeticiones seguidas.
 */
export function colapsarRepeticiones(texto: string): string {
  // Palabra repetida 3+ veces en cadena ("gracias gracias gracias") → una.
  let t = texto.replace(/\b(\p{L}+)(\s+\1\b){2,}/giu, "$1");
  // Frase repetida en cadena → máximo dos.
  const partes = t.split(/(?<=[.!?…])\s+/);
  const out: string[] = [];
  let anterior = "";
  let repeticiones = 0;
  for (const parte of partes) {
    const clave = parte.trim().toLowerCase().replace(/[^\p{L}\p{N} ]/gu, "");
    if (clave && clave === anterior) {
      repeticiones++;
      if (repeticiones >= 2) continue;
    } else {
      anterior = clave;
      repeticiones = 0;
    }
    out.push(parte);
  }
  t = out.join(" ");
  return t.replace(/[ \t]{2,}/g, " ").trim();
}

export async function transcribeVideo(
  file: File,
  _casoId: string,
  onProgress: (progress: TranscriptionProgress) => void,
): Promise<VideoTranscription | null> {
  try {
    if (!isVideoFile(file)) {
      onProgress({ status: "error", progress: 0, message: "Formato no soportado", error: "Usa MP4, MOV, MKV, WEBM o audio (m4a/mp3/wav)." });
      return null;
    }
    if (file.size > MAX_VIDEO_SIZE) {
      onProgress({ status: "error", progress: 0, message: "Archivo demasiado grande", error: "El máximo es 2 GB." });
      return null;
    }

    onProgress({ status: "extracting", progress: 0, message: "Extrayendo audio del video (local)…" });
    let pcm: Float32Array;
    try {
      pcm = await decodePcm16k(file);
    } catch {
      onProgress({
        status: "error",
        progress: 0,
        message: "No pude extraer el audio en el navegador",
        error: "El decodificador nativo no soporta este contenedor. Prueba MP4, MOV o WEBM.",
      });
      return null;
    }

    const worker = new Worker(new URL("./transcribe.worker.ts", import.meta.url), { type: "module" });
    const batchSamples = SAMPLE_RATE * BATCH_SECONDS;
    const total = Math.max(1, Math.ceil(pcm.length / batchSamples));
    const parts: string[] = [];

    const transcript = await new Promise<string>((resolve, reject) => {
      let i = 0;
      // `dentro` es el avance fraccionario del lote en curso (0–1), para que la
      // barra se mueva mientras se transcribe y no sólo al cerrar cada lote.
      const avisarAvance = (dentro = 0) => {
        const pct = Math.round(((i + dentro) / total) * 100);
        const deLote = total > 1 ? ` · parte ${Math.min(i + 1, total)} de ${total}` : "";
        onProgress({
          status: "transcribing",
          progress: pct,
          message: `Transcribiendo audio localmente: ${pct}%${deLote}…`,
          partialText: parts.join("\n"),
        });
      };
      const sendNext = () => {
        // Los tramos en silencio se omiten: dárselos a Whisper es justamente lo
        // que lo hace alucinar y repetir frases.
        while (i < total) {
          const slice = pcm.slice(i * batchSamples, (i + 1) * batchSamples);
          if (rms(slice) >= SILENCE_RMS) {
            worker.postMessage({ audio: slice, index: i }, [slice.buffer]);
            return;
          }
          i++;
          avisarAvance();
        }
        resolve(parts.join("\n").trim());
      };
      worker.onmessage = (e: MessageEvent) => {
        const m = e.data;
        if (m.type === "model") {
          onProgress({
            status: "downloading",
            progress: m.progress,
            message: "Descargando motor de transcripción local (solo la primera vez)…",
          });
        } else if (m.type === "ready") {
          // El modelo quedó listo. Sin este aviso la UI se quedaba clavada en
          // "Descargando…" durante todo el primer lote.
          avisarAvance();
        } else if (m.type === "window") {
          avisarAvance(Math.min(m.ventanas / m.ventanasTotales, 0.95));
        } else if (m.type === "chunk") {
          const limpio = m.text ? colapsarRepeticiones(quitarArtefactos(m.text)) : "";
          if (limpio) parts.push(`[${mmss(m.index * BATCH_SECONDS)}] ${limpio}`);
          i++;
          avisarAvance();
          sendNext();
        } else if (m.type === "error") {
          reject(new Error(m.error));
        }
      };
      worker.onerror = (err) => reject(err.error ?? new Error("Error en el worker de transcripción"));
      sendNext();
    });

    worker.terminate();
    onProgress({ status: "complete", progress: 100, message: "¡Transcripción local completada!", partialText: transcript });
    return {
      id: `transcription-${Date.now()}`,
      fileName: file.name,
      duration: Math.round(pcm.length / SAMPLE_RATE),
      transcription: transcript,
      language: "es-MX",
      createdAt: Date.now(),
    };
  } catch (error) {
    onProgress({
      status: "error",
      progress: 0,
      message: "Error durante la transcripción",
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}
