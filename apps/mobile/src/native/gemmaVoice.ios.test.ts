import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { VoiceInputController, VoiceTranscriptionError } from "@t3tools/client-runtime/voice-input";
import { resetVoiceInputGlobalsForTests } from "../../../../packages/client-runtime/src/voice-input/controller";

const mocks = vi.hoisted(() => ({
  isGemmaSupported: vi.fn<() => boolean>(),
  getGemmaModels: vi.fn(),
  downloadGemmaModel: vi.fn<(id: string) => Promise<void>>(),
  cancelGemmaModelDownload: vi.fn<(id: string) => Promise<void>>(),
  deleteGemmaModel: vi.fn<(id: string) => Promise<void>>(),
  unloadGemmaEngine: vi.fn<() => Promise<void>>(),
  prepareGemma: vi.fn<(id: number, modelId: string) => Promise<void>>(),
  startGemmaLive:
    vi.fn<(id: number, uri: string, modelId: string, mode: string) => Promise<string>>(),
  cancelGemma: vi.fn<(id: number) => Promise<void>>(),
  LiveVoiceRecorder: class {
    readonly uri = "gemma-live://session-1";
  },
}));

// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- the Gemma native module only exists on a device; this swaps it at the expo boundary.
vi.mock("expo", () => ({
  requireOptionalNativeModule: () => mocks,
}));

import {
  createGemmaLiveVoiceRecorder,
  createGemmaVoiceTranscriber,
  getGemmaModels,
} from "./gemmaVoice.ios";

const installedModels = [
  {
    id: "gemma-4-e4b",
    name: "Gemma 4 E4B",
    description: "Best Russian & English code-switching and intonation",
    sizeBytes: 3_654_000_000,
    state: "installed",
    downloadedBytes: 3_654_000_000,
    totalBytes: 3_654_000_000,
  },
];

function createDictation(modelId: "gemma-4-e4b" | "gemma-4-e2b" = "gemma-4-e4b") {
  const recorder = {
    uri: "gemma-live://session-1",
    prepareToRecordAsync: vi.fn(async () => {}),
    record: vi.fn(),
    stop: vi.fn(async () => {}),
  };
  const commits: string[] = [];
  const deleted: string[] = [];
  const ended = Promise.withResolvers<void>();
  const controller = new VoiceInputController({
    recorder,
    getTranscriber: () => createGemmaVoiceTranscriber(modelId, "intent"),
    requestPermission: async () => ({ granted: true, canAskAgain: true }),
    configureRecording: async () => {},
    releaseRecording: async () => {},
    deleteRecording: (uri) => deleted.push(uri),
    readDraft: () => ({
      ownerKey: "environment:thread",
      text: "",
      selection: { start: 0, end: 0 },
    }),
    commitDraft: (text) => commits.push(text),
    onStateChange: (state) => {
      if (state.phase === "idle" || state.phase === "error") ended.resolve();
    },
  });
  return { controller, recorder, commits, deleted, ended: ended.promise };
}

beforeEach(() => {
  vi.resetAllMocks();
  resetVoiceInputGlobalsForTests();
  mocks.isGemmaSupported.mockReturnValue(true);
  mocks.getGemmaModels.mockReturnValue(installedModels);
  mocks.prepareGemma.mockResolvedValue(undefined);
  mocks.startGemmaLive.mockResolvedValue("Пофикси race condition in useEffect.");
  mocks.cancelGemma.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("gemmaVoice.ios", () => {
  it("returns null when Gemma native support is unavailable", () => {
    mocks.isGemmaSupported.mockReturnValue(false);
    expect(getGemmaModels()).toEqual([]);
    expect(createGemmaLiveVoiceRecorder()).toBeNull();
    expect(createGemmaVoiceTranscriber("gemma-4-e4b", "intent")).toBeNull();
  });

  it("starts recording immediately while Gemma engine warms up in parallel", async () => {
    const warmup = Promise.withResolvers<void>();
    mocks.prepareGemma.mockReturnValue(warmup.promise);
    const live = Promise.withResolvers<string>();
    mocks.startGemmaLive.mockReturnValue(live.promise);
    const dictation = createDictation("gemma-4-e4b");

    await dictation.controller.start();
    expect(dictation.controller.currentState.phase).toBe("recording");
    expect(dictation.recorder.record).toHaveBeenCalledOnce();
    expect(mocks.prepareGemma).toHaveBeenCalledOnce();
    expect(mocks.startGemmaLive).not.toHaveBeenCalled();

    warmup.resolve();
    await vi.waitFor(() => {
      expect(mocks.startGemmaLive).toHaveBeenCalledWith(
        expect.any(Number),
        "gemma-live://session-1",
        "gemma-4-e4b",
        "intent",
      );
    });

    const stopping = dictation.controller.stop();
    live.resolve("  Refactor auth flow и добавь тесты.  ");
    await stopping;

    expect(dictation.commits).toEqual(["Refactor auth flow и добавь тесты."]);
    expect(dictation.controller.currentState.phase).toBe("idle");
  });

  it("cancels both cold warmup and active live processing on abort", async () => {
    const warmup = Promise.withResolvers<void>();
    mocks.prepareGemma.mockReturnValue(warmup.promise);
    const liveStarted = Promise.withResolvers<void>();
    const live = Promise.withResolvers<string>();
    mocks.startGemmaLive.mockImplementation(() => {
      liveStarted.resolve();
      return live.promise;
    });

    const dictation = createDictation("gemma-4-e4b");
    await dictation.controller.start();
    warmup.resolve();
    await liveStarted.promise;

    dictation.controller.cancel();
    live.reject(Object.assign(new Error("cancelled"), { code: "cancelled" }));
    await dictation.ended;

    expect(mocks.cancelGemma).toHaveBeenCalled();
    expect(dictation.commits).toEqual([]);
    expect(dictation.controller.currentState.phase).toBe("idle");
  });

  it("wraps native model load failures into VoiceTranscriptionError", async () => {
    mocks.prepareGemma.mockRejectedValue(
      Object.assign(new Error("Model file missing."), { code: "unavailable" }),
    );
    const transcriber = createGemmaVoiceTranscriber("gemma-4-e4b", "transcript")!;
    const controller = new AbortController();
    const prepared = await transcriber.prepare({ signal: controller.signal });

    await expect(
      prepared.start!("gemma-live://session-1", { signal: controller.signal }),
    ).rejects.toBeInstanceOf(VoiceTranscriptionError);
  });
});
