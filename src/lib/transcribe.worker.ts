/// <reference lib="webworker" />
// Local Whisper (WASM) transcription worker. The main thread feeds it 30s PCM
// chunks; this never touches the network except to fetch the model once.
// ponytail: one worker, one model, transcribe-a-chunk. No internal chunking.
import { pipeline, env, type AutomaticSpeechRecognitionPipeline } from "@xenova/transformers";

env.allowLocalModels = false; // pull the quantized model from the HF hub (cached after the first run)

// ponytail: whisper-base = solid Spanish at a modest size. Swap to
// "Xenova/whisper-tiny" for a lighter/faster first download (lower accuracy).
const MODEL = "Xenova/whisper-base";

let asr: Promise<AutomaticSpeechRecognitionPipeline> | null = null;
function getAsr() {
  if (!asr) {
    asr = pipeline("automatic-speech-recognition", MODEL, {
      quantized: true,
      progress_callback: (p: { status?: string; progress?: number }) => {
        if (p.status === "progress") {
          self.postMessage({ type: "model", progress: Math.round(p.progress ?? 0) });
        }
      },
    });
  }
  return asr;
}

const SAMPLE_RATE = 16000;
const CHUNK_S = 30;
const STRIDE_S = 5;

self.onmessage = async (e: MessageEvent<{ audio: Float32Array; index: number }>) => {
  const { audio, index } = e.data;
  try {
    const transcribe = await getAsr();
    // El modelo ya está listo: avisamos para que la UI deje de decir
    // "descargando" y pase a "transcribiendo".
    self.postMessage({ type: "ready" });
    // Ventanas que recorrerá este lote. Sirve para informar avance DENTRO del
    // lote: sin esto la barra se congela durante minutos.
    const ventanasTotales = Math.max(
      1,
      Math.ceil(audio.length / SAMPLE_RATE / (CHUNK_S - STRIDE_S)),
    );
    let ventanas = 0;
    const out = await transcribe(audio, {
      language: "spanish",
      task: "transcribe",
      // Que la librería haga el troceo: ventanas de 30s con 5s de traslape que
      // une por timestamps. Cortar a mano cada 30s partía palabras en el borde.
      chunk_length_s: CHUNK_S,
      stride_length_s: STRIDE_S,
      // Whisper se atora repitiendo la misma frase cuando el audio trae
      // silencios o mala calidad. Estos dos frenos son el remedio estándar.
      no_repeat_ngram_size: 4,
      repetition_penalty: 1.15,
      chunk_callback: () => {
        ventanas++;
        self.postMessage({ type: "window", index, ventanas, ventanasTotales });
      },
    });
    const text = (Array.isArray(out) ? out[0]?.text : out?.text) ?? "";
    self.postMessage({ type: "chunk", index, text: text.trim() });
  } catch (err) {
    self.postMessage({ type: "error", error: err instanceof Error ? err.message : String(err) });
  }
};
