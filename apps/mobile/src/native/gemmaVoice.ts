import type { VoiceTranscriber } from "@t3tools/client-runtime/voice-input";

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

export function isGemmaSupported(): boolean {
  return false;
}

export function getGemmaModels(): ReadonlyArray<GemmaModelInfo> {
  return [];
}

export async function downloadGemmaModel(_modelId: GemmaModelId): Promise<void> {}

export async function cancelGemmaModelDownload(_modelId: GemmaModelId): Promise<void> {}

export async function deleteGemmaModel(_modelId: GemmaModelId): Promise<void> {}

export async function unloadGemmaEngine(): Promise<void> {}

export function createGemmaLiveVoiceRecorder(): null {
  return null;
}

export function createGemmaVoiceTranscriber(
  _modelId: GemmaModelId,
  _mode: GemmaVoiceMode,
): VoiceTranscriber | null {
  return null;
}
