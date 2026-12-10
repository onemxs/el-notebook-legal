/// <reference lib="webworker" />
// Local Whisper (WASM) transcription worker. The main thread feeds it 30s PCM
// chunks; this never touches the network except to fetch the model once.
// ponytail: one worker, one model, transcribe-a-chunk. No internal chunking.
import { pipeline, env, type AutomaticSpeechRecognitionPipeline } from "@xenova/transformers";

env.allowLocalModels = false; // pull the quantized model from the HF hub (cached after the first run)

// whisper-small: ~3x los parámetros de "base". Se eligió por exactitud, no por
// tamaño — con "base" el modelo transcribía mal fechas y nombres (escribía
// "2022" donde el audio decía "2026"), y aquí una fecha mal transcrita se
// propaga a la línea del tiempo del expediente. La descarga es mayor, pero
// ocurre una sola vez y queda en caché. Para equipos muy lentos, "Xenova/
// whisper-base" sigue siendo la alternativa ligera.
const MODEL = "Xenova/whisper-small";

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
      // NO se usan repetition_penalty ni no_repeat_ngram_size a propósito.
      // Medido con voz real: con repetition_penalty 1.15 el modelo TRUNCABA la
      // declaración ("...y el pago" en lugar de "...y el pago de salarios
      // caídos"). Perder palabras en un expediente es mucho peor que una frase
      // repetida, y los bucles ya se colapsan después en colapsarRepeticiones.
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
