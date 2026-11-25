import * as Schema from "effect/Schema";
import {
  VoiceTranscriptionError,
  throwIfVoiceTranscriptionAborted,
  type VoiceTranscriber,
} from "@t3tools/client-runtime/voice-input";
import { requireOptionalNativeModule } from "expo";
import type { RecorderState, RecordingStatus } from "expo-audio";

export type GemmaModelId = "gemma-4-e4b" | "gemma-4-e2b";
export type GemmaVoiceMode = "intent" | "transcript";
export type GemmaModelState = "not-installed" | "downloading" | "installed";

export interface GemmaModelInfo {
  readonly id: GemmaModelId;
  readonly name: string;
  readonly description: string;
  readonly sizeBytes: number;
  readonly state: GemmaModelState;
  readonly downloadedBytes: number;
  readonly totalBytes: number;
  readonly error?: string;
}

export interface GemmaLiveRecorder {
  readonly uri: string | null;
  prepareToRecordAsync(): Promise<void>;
  record(options: { readonly forDuration: number }): void;
  stop(): Promise<void>;
  getStatus(): RecorderState;
  addListener(
    eventName: "recordingStatusUpdate",
    listener: (status: RecordingStatus) => void,
  ): { remove(): void };
  getAvailableInputs(): ReadonlyArray<{
    readonly uid: string;
    readonly name: string;
    readonly type: string;
  }>;
  setInput(uid: string): void | Promise<void>;
  cancelInputSelection?(): void;
  release(): void;
}

interface GemmaNativeModule {
  isGemmaSupported?(): boolean;
  getGemmaModels?(): ReadonlyArray<GemmaModelInfo>;
  downloadGemmaModel?(modelId: GemmaModelId): Promise<void>;
  cancelGemmaModelDownload?(modelId: GemmaModelId): Promise<void>;
  deleteGemmaModel?(modelId: GemmaModelId): Promise<void>;
  unloadGemmaEngine?(): Promise<void>;
  prepareGemma?(id: number, modelId: GemmaModelId): Promise<void>;
  startGemmaLive?(
    id: number,
    uri: string,
    modelId: GemmaModelId,
    mode: GemmaVoiceMode,
  ): Promise<string>;
  cancelGemma?(id: number): Promise<void>;
  readonly LiveVoiceRecorder?: new () => GemmaLiveRecorder;
}

const native = requireOptionalNativeModule<GemmaNativeModule>("T3VoiceTranscription");
const isVoiceTranscriptionError = Schema.is(VoiceTranscriptionError);

let nextOperationId = 0;

function nativeErrorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}

function nativeErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim().length > 0) return error.message;
  return fallback;
}

function wrapGemmaError(
  error: unknown,
  fallbackCode: "preparation-failed" | "transcription-failed",
  fallbackMessage: string,
): VoiceTranscriptionError {
  if (isVoiceTranscriptionError(error)) return error;
  const code = nativeErrorCode(error);
  if (code === "cancelled") {
    return new VoiceTranscriptionError({
      code: "cancelled",
      message: "Voice transcription was cancelled.",
      cause: error,
    });
  }
  return new VoiceTranscriptionError({
    code:
      code === "unavailable" || code === "preparation-failed" || code === "transcription-failed"
        ? code
        : fallbackCode,
    message: nativeErrorMessage(error, fallbackMessage),
    cause: error,
  });
}

export function isGemmaSupported(): boolean {
  return native?.isGemmaSupported?.() === true;
}

export function getGemmaModels(): ReadonlyArray<GemmaModelInfo> {
  if (!isGemmaSupported()) return [];
  return native?.getGemmaModels?.() ?? [];
}

export async function downloadGemmaModel(modelId: GemmaModelId): Promise<void> {
  if (!native?.downloadGemmaModel) {
    throw new Error("Gemma model downloads are not available in this build.");
  }
  await native.downloadGemmaModel(modelId);
}

export async function cancelGemmaModelDownload(modelId: GemmaModelId): Promise<void> {
  await native?.cancelGemmaModelDownload?.(modelId);
}

export async function deleteGemmaModel(modelId: GemmaModelId): Promise<void> {
  if (!native?.deleteGemmaModel) return;
  await native.deleteGemmaModel(modelId);
}

export async function unloadGemmaEngine(): Promise<void> {
  await native?.unloadGemmaEngine?.();
}

export function createGemmaLiveVoiceRecorder(): GemmaLiveRecorder | null {
  if (!isGemmaSupported() || !native?.LiveVoiceRecorder) return null;
  return new native.LiveVoiceRecorder();
}

export function createGemmaVoiceTranscriber(
  modelId: GemmaModelId,
  mode: GemmaVoiceMode,
): VoiceTranscriber | null {
  const prepareGemma = native?.prepareGemma;
  const startGemmaLive = native?.startGemmaLive;
  const cancelGemma = native?.cancelGemma;
  if (!isGemmaSupported() || !prepareGemma || !startGemmaLive) return null;

  return {
    prepare: async ({ signal }) => {
      throwIfVoiceTranscriptionAborted(signal);
      const installed = getGemmaModels().some(
        (candidate) => candidate.id === modelId && candidate.state === "installed",
      );
      if (!installed) {
        throw new VoiceTranscriptionError({
          code: "unavailable",
          message: "Download a Gemma 4 model in Settings → Voice first.",
        });
      }

      // Warm up LiteRT-LM in the background so audio capture starts with zero delay.
      const prepId = ++nextOperationId;
      let startHandedOff = false;
      const cancelWarmup = () => {
        if (!startHandedOff) void cancelGemma?.(prepId)?.catch(() => {});
      };
      signal.addEventListener("abort", cancelWarmup, { once: true });

      const warmup = Promise.resolve()
        .then(() => prepareGemma(prepId, modelId))
        .catch((error: unknown) => {
          throwIfVoiceTranscriptionAborted(signal);
          throw wrapGemmaError(error, "preparation-failed", "Could not load Gemma 4 on device.");
        });
      void warmup.catch(() => {});

      return {
        locale: "auto",
        start: async (uri, options) => {
          throwIfVoiceTranscriptionAborted(options.signal);
          startHandedOff = true;
          signal.removeEventListener("abort", cancelWarmup);

          const liveId = ++nextOperationId;
          let cancellation: Promise<void> | undefined;
          const abort = () => {
            cancellation = cancelGemma?.(liveId)?.catch(() => {});
          };
          options.signal.addEventListener("abort", abort, { once: true });

          try {
            await warmup;
            throwIfVoiceTranscriptionAborted(options.signal);
            const result = await startGemmaLive(liveId, uri, modelId, mode);
            throwIfVoiceTranscriptionAborted(options.signal);
            return result.trim();
          } catch (error) {
            throwIfVoiceTranscriptionAborted(options.signal);
            throw wrapGemmaError(error, "transcription-failed", "Gemma 4 voice processing failed.");
          } finally {
            options.signal.removeEventListener("abort", abort);
            await cancellation;
          }
        },
        transcribe: async () => {
          throw new VoiceTranscriptionError({
            code: "transcription-failed",
            message: "Gemma 4 live audio capture was unavailable.",
          });
        },
      };
    },
  };
}
