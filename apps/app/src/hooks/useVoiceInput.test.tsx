// @vitest-environment jsdom

import { MOBILE_BRIDGE_VERSION } from "@bb/mobile-bridge";
import { createDeferredPromise } from "@bb/test-helpers";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appToast } from "@/components/ui/app-toast";
import { useAudioInputDevicePreferenceValue } from "@/lib/audio-input-device-preference";
import { saveFile } from "@/lib/save-file";
import { resetNativeShellForTests } from "@/lib/native-shell/native-shell";
import { useVoiceInput } from "./useVoiceInput";
import type { VoiceDelivery } from "@/lib/voice-recording-store";
import type { PromptDraftState } from "@bb/client-core";
import { usePromptVoice } from "@/components/promptbox/usePromptVoice";
import { transcribeVoiceInput } from "@/lib/api";

const active = vi.hoisted(() => ({ getCurrent: () => ({}) }));
vi.mock("@/lib/active-composer", () => ({
  getActiveComposer: () => ({ host: active }),
  subscribeActiveComposer: () => () => {},
}));
vi.mock("@/lib/api", () => ({
  transcribeVoiceInput: vi.fn(async () => ({ text: "words" })),
}));

vi.mock("@/components/ui/app-toast", () => ({ appToast: { error: vi.fn() } }));
vi.mock("@/lib/save-file", () => ({ saveFile: vi.fn() }));
vi.mock("@/lib/audio-input-device-preference", () => ({
  useAudioInputDevicePreferenceValue: vi.fn(() => null),
  requestAudioInputStream: (mediaDevices: MediaDevices) =>
    mediaDevices.getUserMedia({ audio: true }),
}));

class Recorder {
  static isTypeSupported = () => true;
  mimeType = "audio/webm";
  state = "inactive";
  onstart = () => {};
  ondataavailable = (_event: { data: Blob }) => {};
  onstop = async () => {};
  onerror = () => {};
  start() {
    this.state = "recording";
    this.onstart();
  }
  stop() {
    this.state = "inactive";
    this.ondataavailable({ data: new Blob(["recorded audio"]) });
    return this.onstop();
  }
}

class DeferredRecorder extends Recorder {
  static current: DeferredRecorder;

  constructor() {
    super();
    DeferredRecorder.current = this;
  }

  stop() {
    this.state = "inactive";
    return Promise.resolve();
  }

  finish() {
    this.ondataavailable({ data: new Blob(["recorded audio"]) });
    return this.onstop();
  }

  fail() {
    this.state = "inactive";
    this.onerror();
  }
}

beforeEach(() => {
  vi.mocked(useAudioInputDevicePreferenceValue).mockReturnValue(null);
  vi.useFakeTimers();
  vi.stubGlobal("MediaRecorder", Recorder);
  vi.stubGlobal("navigator", {
    mediaDevices: {
      getUserMedia: vi.fn().mockResolvedValue({
        getTracks: () => [{ stop: vi.fn() }],
        getAudioTracks: () => [],
      }),
    },
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  resetNativeShellForTests();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it.each([
  new Error("Upload failed"),
  new Error("Audio file exceeds the 20MB limit"),
])("keeps failed audio in its composer after unmount: %s", async (error) => {
  const transcribe = vi.fn().mockRejectedValue(error);
  const transcript = vi.fn();
  const recordingKey = `thread/${error.message}`;
  const { result, unmount } = renderHook(() =>
    useVoiceInput({
      recordingKey,
      onTranscribe: transcribe,
      onTranscript: transcript,
    }),
  );
  await act(() => result.current.start());
  vi.advanceTimersByTime(1500);
  await act(async () => result.current.stop("insert"));
  expect(result.current.state).toBe("idle");
  expect(transcript).not.toHaveBeenCalled();
  expect(appToast.error).not.toHaveBeenCalled();
  unmount();

  const remounted = renderHook(() =>
    useVoiceInput({
      recordingKey,
      onTranscribe: transcribe,
      onTranscript: transcript,
    }),
  );
  const [failed] = remounted.result.current.failedRecordings;
  expect(failed?.errorMessage).toBe(error.message);
  expect(failed?.file).toBe(transcribe.mock.calls[0]?.[0].file);
  if (!failed) throw new Error("Missing failed recording");
  act(() => remounted.result.current.download(failed));
  expect(saveFile).toHaveBeenCalledWith({
    blob: failed.file,
    fileName: "recording.webm",
  });
  act(() => remounted.result.current.discard(failed));
  expect(remounted.result.current.failedRecordings).toEqual([]);
});

it.each(["insert", "send"] as const)(
  "retries a failed recording with its original context and %s choice",
  async (delivery) => {
    const transcribe = vi
      .fn()
      .mockRejectedValueOnce(new Error("the model did not answer in time"))
      .mockResolvedValueOnce(" Retried words ");
    const onTranscript = vi.fn();
    const { result } = renderHook(() =>
      useVoiceInput({
        recordingKey: `thread/retry-${delivery}`,
        onTranscribe: transcribe,
        onTranscript,
        getPromptContext: () => "draft context",
      }),
    );
    await act(() => result.current.start());
    vi.advanceTimersByTime(1500);
    await act(async () => result.current.stop(delivery));
    const [failed] = result.current.failedRecordings;
    if (!failed) throw new Error("Missing failed recording");
    expect(failed.delivery).toBe(delivery);

    await act(async () => result.current.retry(failed));
    expect(transcribe).toHaveBeenCalledTimes(2);
    expect(transcribe.mock.calls[1]?.[0].file).toBe(
      transcribe.mock.calls[0]?.[0].file,
    );
    expect(transcribe.mock.calls[1]?.[0].promptContext).toBe("draft context");
    expect(onTranscript).toHaveBeenCalledExactlyOnceWith(
      "Retried words",
      delivery,
    );
    expect(result.current.failedRecordings).toEqual([]);
    expect(result.current.state).toBe("idle");
  },
);

it("keeps the first completion choice when stop and send race", async () => {
  vi.stubGlobal("MediaRecorder", DeferredRecorder);
  const onTranscript = vi.fn();
  const { result } = renderHook(() =>
    useVoiceInput({
      recordingKey: null,
      onTranscribe: async () => "Spoken words",
      onTranscript,
    }),
  );
  await act(() => result.current.start());
  vi.advanceTimersByTime(1500);
  act(() => {
    result.current.stop("insert");
    result.current.stop("send");
  });
  await act(async () => DeferredRecorder.current.finish());
  expect(onTranscript).toHaveBeenCalledExactlyOnceWith(
    "Spoken words",
    "insert",
  );
});

it("retries in the banner while the composer stays free, and discarding stops the retry", async () => {
  const transcribe = vi
    .fn()
    .mockRejectedValueOnce(new Error("Service unavailable"))
    .mockImplementationOnce(
      ({ signal }: { signal: AbortSignal }) =>
        new Promise<string>((_resolve, reject) => {
          signal.addEventListener("abort", () =>
            reject(new DOMException("Cancelled", "AbortError")),
          );
        }),
    );
  const onTranscript = vi.fn();
  const { result } = renderHook(() =>
    useVoiceInput({
      recordingKey: "thread/retry-in-banner",
      onTranscribe: transcribe,
      onTranscript,
    }),
  );
  await act(() => result.current.start());
  vi.advanceTimersByTime(1500);
  await act(async () => result.current.stop("send"));
  const [failed] = result.current.failedRecordings;
  if (!failed) throw new Error("Missing failed recording");

  act(() => result.current.retry(failed));
  expect(result.current.state).toBe("idle");
  expect(result.current.failedRecordings).toEqual([
    expect.objectContaining({ id: failed.id, retrying: true }),
  ]);
  await act(() => result.current.start());
  expect(result.current.state).toBe("recording");

  const signal = transcribe.mock.calls[1]?.[0].signal;
  await act(async () => result.current.discard(failed));
  expect(signal?.aborted).toBe(true);
  expect(result.current.failedRecordings).toEqual([]);
  expect(onTranscript).not.toHaveBeenCalled();
});

it.each([false, true])(
  "keeps retry ownership across remounts with discard=%s",
  async (discard) => {
    let resolveRetry!: (text: string) => void;
    const transcribe = vi
      .fn()
      .mockRejectedValueOnce(new Error("Service unavailable"))
      .mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            resolveRetry = resolve;
          }),
      );
    const onTranscript = vi.fn();
    const options = {
      recordingKey: `thread/remounted-retry-${discard}`,
      onTranscribe: transcribe,
      onTranscript,
    };
    const first = renderHook(() => useVoiceInput(options));
    await act(() => first.result.current.start());
    vi.advanceTimersByTime(1500);
    await act(async () => first.result.current.stop("send"));
    const [failed] = first.result.current.failedRecordings;
    if (!failed) throw new Error("Missing failed recording");
    act(() => first.result.current.retry(failed));
    const signal = transcribe.mock.calls[1]?.[0].signal;
    first.unmount();

    const second = renderHook(() => useVoiceInput(options));
    expect(second.result.current.failedRecordings[0]?.retrying).toBe(true);
    if (discard) {
      act(() => second.result.current.discard(failed));
      expect(second.result.current.failedRecordings).toEqual([]);
    }
    await act(async () => resolveRetry("Retried words"));
    expect(signal?.aborted).toBe(discard);
    if (discard) {
      expect(onTranscript).not.toHaveBeenCalled();
    } else {
      expect(onTranscript).toHaveBeenCalledExactlyOnceWith(
        "Retried words",
        "send",
      );
    }
    expect(second.result.current.failedRecordings).toEqual([]);
  },
);

it("delivers a live transcript after the completion transition, but never animates a retry", async () => {
  let finishTransition: (() => void) | undefined;
  const playCompletionTransition = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        finishTransition = resolve;
      }),
  );
  const transcribe = vi
    .fn()
    .mockResolvedValueOnce("Live words")
    .mockRejectedValueOnce(new Error("Service unavailable"))
    .mockResolvedValueOnce("Retried words");
  const onTranscript = vi.fn();
  const { result } = renderHook(() =>
    useVoiceInput({
      recordingKey: "thread/transition",
      onTranscribe: transcribe,
      onTranscript,
      playCompletionTransition,
    }),
  );
  await act(() => result.current.start());
  vi.advanceTimersByTime(1500);
  await act(async () => result.current.stop("insert"));
  expect(playCompletionTransition).toHaveBeenCalledOnce();
  expect(onTranscript).not.toHaveBeenCalled();
  await act(async () => finishTransition?.());
  expect(onTranscript).toHaveBeenCalledExactlyOnceWith("Live words", "insert");

  await act(() => result.current.start());
  vi.advanceTimersByTime(1500);
  await act(async () => result.current.stop("insert"));
  const [failed] = result.current.failedRecordings;
  if (!failed) throw new Error("Missing failed recording");
  await act(async () => result.current.retry(failed));
  expect(onTranscript).toHaveBeenLastCalledWith("Retried words", "insert");
  expect(playCompletionTransition).toHaveBeenCalledOnce();
});

it("discards the recording when the user cancels its first transcription", async () => {
  const { result } = renderHook(() =>
    useVoiceInput({
      recordingKey: "thread/cancelled",
      onTranscribe: vi
        .fn()
        .mockRejectedValue(new DOMException("Cancelled", "AbortError")),
      onTranscript: vi.fn(),
    }),
  );
  await act(() => result.current.start());
  vi.advanceTimersByTime(1500);
  await act(async () => result.current.stop("insert"));
  expect(result.current.state).toBe("idle");
  expect(result.current.failedRecordings).toEqual([]);
  expect(appToast.error).not.toHaveBeenCalled();
});

it.each(["", "  \n "])(
  "ends quietly and keeps nothing when the transcript is empty: %j",
  async (transcript) => {
    const onTranscript = vi.fn();
    const playCompletionTransition = vi.fn();
    const { result } = renderHook(() =>
      useVoiceInput({
        recordingKey: "thread/empty",
        onTranscribe: vi.fn().mockResolvedValue(transcript),
        onTranscript,
        playCompletionTransition,
      }),
    );
    await act(() => result.current.start());
    vi.advanceTimersByTime(1500);
    await act(async () => result.current.stop("send"));
    expect(result.current.state).toBe("idle");
    expect(result.current.failedRecordings).toEqual([]);
    expect(onTranscript).not.toHaveBeenCalled();
    expect(playCompletionTransition).not.toHaveBeenCalled();
    expect(appToast.error).not.toHaveBeenCalled();
  },
);

it("clears a failed recording whose retry transcribes to nothing", async () => {
  const transcribe = vi
    .fn()
    .mockRejectedValueOnce(new Error("Upload failed"))
    .mockResolvedValueOnce("");
  const onTranscript = vi.fn();
  const { result } = renderHook(() =>
    useVoiceInput({
      recordingKey: "thread/empty-retry",
      onTranscribe: transcribe,
      onTranscript,
    }),
  );
  await act(() => result.current.start());
  vi.advanceTimersByTime(1500);
  await act(async () => result.current.stop("insert"));
  const [failed] = result.current.failedRecordings;
  if (!failed) throw new Error("Missing failed recording");

  await act(async () => result.current.retry(failed));
  expect(transcribe).toHaveBeenCalledTimes(2);
  expect(result.current.failedRecordings).toEqual([]);
  expect(onTranscript).not.toHaveBeenCalled();
});

it("tells the user where a recording went when it fails after its composer unmounts", async () => {
  let failTranscription: ((error: Error) => void) | undefined;
  const onTranscribe = vi.fn(
    () =>
      new Promise<string>((_resolve, reject) => {
        failTranscription = reject;
      }),
  );
  const options = {
    recordingKey: "thread/failed-after-unmount",
    onTranscribe,
    onTranscript: vi.fn(),
  };
  const { result, unmount } = renderHook(() => useVoiceInput(options));
  await act(() => result.current.start());
  vi.advanceTimersByTime(1500);
  await act(async () => result.current.stop("send"));
  unmount();
  await act(async () => failTranscription?.(new Error("HTTP 500: ASR down")));
  expect(appToast.error).toHaveBeenCalledWith(
    "Couldn't transcribe your recording",
    expect.objectContaining({
      description: "It's saved in its composer so you can retry.",
    }),
  );

  const remounted = renderHook(() => useVoiceInput(options));
  expect(remounted.result.current.failedRecordings).toEqual([
    expect.objectContaining({ delivery: "send", errorMessage: "ASR down" }),
  ]);
});

it("keeps an accepted transcription running after unmount", async () => {
  let finishTranscription: ((text: string) => void) | undefined;
  const transcribe = vi.fn(
    (_args: { file: File; promptContext?: string; signal?: AbortSignal }) =>
      new Promise<string>((resolve) => {
        finishTranscription = resolve;
      }),
  );
  const onTranscript = vi.fn();
  const { result, unmount } = renderHook(() =>
    useVoiceInput({
      recordingKey: null,
      onTranscribe: transcribe,
      onTranscript,
    }),
  );
  await act(() => result.current.start());
  vi.advanceTimersByTime(1500);
  await act(async () => result.current.stop("insert"));
  const signal = transcribe.mock.calls[0]?.[0].signal;
  expect(signal?.aborted).toBe(false);

  unmount();
  expect(signal?.aborted).toBe(false);
  await act(async () => finishTranscription?.(" Spoken words "));
  expect(onTranscript).toHaveBeenCalledWith("Spoken words", "insert");
});

it("surfaces a failed asynchronous transcript submission after unmount", async () => {
  let finishSubmission: (() => void) | undefined;
  const onTranscript = vi.fn(
    () =>
      new Promise<void>((_resolve, reject) => {
        finishSubmission = () => reject(new Error("Submission failed"));
      }),
  );
  const { result, unmount } = renderHook(() =>
    useVoiceInput({
      recordingKey: null,
      onTranscribe: async () => "Spoken words",
      onTranscript,
    }),
  );
  await act(() => result.current.start());
  vi.advanceTimersByTime(1500);
  act(() => {
    result.current.stop("insert");
  });
  await act(async () => {
    await Promise.resolve();
  });
  expect(onTranscript).toHaveBeenCalledWith("Spoken words", "insert");
  unmount();
  await act(async () => {
    finishSubmission?.();
  });
  expect(appToast.error).toHaveBeenCalledWith(
    "Voice input failed",
    expect.objectContaining({ description: "Submission failed" }),
  );
});

it("discards a stopped recording cancelled before the recorder's stop event", async () => {
  vi.stubGlobal("MediaRecorder", DeferredRecorder);
  const onTranscribe = vi.fn();
  const onTranscript = vi.fn();
  const { result } = renderHook(() =>
    useVoiceInput({ recordingKey: null, onTranscribe, onTranscript }),
  );
  await act(() => result.current.start());
  vi.advanceTimersByTime(1500);
  act(() => {
    result.current.stop("insert");
    result.current.cancel();
  });
  await act(async () => DeferredRecorder.current.finish());
  expect(onTranscribe).not.toHaveBeenCalled();
  expect(onTranscript).not.toHaveBeenCalled();
});

it("sends audio captured before a recorder error once, with insert", async () => {
  vi.stubGlobal("MediaRecorder", DeferredRecorder);
  const onTranscribe = vi.fn().mockResolvedValue("Kept words");
  const onTranscript = vi.fn();
  const { result } = renderHook(() =>
    useVoiceInput({ recordingKey: null, onTranscribe, onTranscript }),
  );
  await act(() => result.current.start());
  vi.advanceTimersByTime(1500);
  act(() => {
    DeferredRecorder.current.ondataavailable({
      data: new Blob(["audio before error"]),
    });
    DeferredRecorder.current.fail();
  });
  await act(async () => DeferredRecorder.current.finish());
  act(() => {
    result.current.stop("send");
    result.current.cancel();
    DeferredRecorder.current.onerror();
  });
  expect(onTranscribe).toHaveBeenCalledOnce();
  expect(await onTranscribe.mock.calls[0]?.[0].file.text()).toBe(
    "audio before errorrecorded audio",
  );
  expect(onTranscript).toHaveBeenCalledExactlyOnceWith("Kept words", "insert");
  expect(appToast.error).toHaveBeenCalledOnce();
  expect(result.current.state).toBe("idle");
});

it("blocks a new recording and honors Cancel while an errored recording finalizes", async () => {
  vi.stubGlobal("MediaRecorder", DeferredRecorder);
  const onTranscribe = vi.fn();
  const { result } = renderHook(() =>
    useVoiceInput({ recordingKey: null, onTranscribe, onTranscript: vi.fn() }),
  );
  await act(() => result.current.start());
  vi.advanceTimersByTime(1500);
  const errored = DeferredRecorder.current;
  act(() => errored.fail());
  expect(result.current.state).toBe("recording");
  await act(() => result.current.start());
  expect(DeferredRecorder.current).toBe(errored);
  act(() => result.current.cancel());
  await act(async () => errored.finish());
  expect(onTranscribe).not.toHaveBeenCalled();
});

it("ignores a late error from a finished recorder during the next recording", async () => {
  vi.stubGlobal("MediaRecorder", DeferredRecorder);
  const onTranscribe = vi.fn().mockResolvedValue("First words");
  const { result } = renderHook(() =>
    useVoiceInput({ recordingKey: null, onTranscribe, onTranscript: vi.fn() }),
  );
  await act(() => result.current.start());
  vi.advanceTimersByTime(1500);
  const first = DeferredRecorder.current;
  act(() => result.current.stop("insert"));
  await act(async () => first.finish());
  await act(() => result.current.start());
  expect(DeferredRecorder.current).not.toBe(first);
  act(() => first.onerror());
  expect(result.current.state).toBe("recording");
  expect(onTranscribe).toHaveBeenCalledOnce();
  expect(appToast.error).not.toHaveBeenCalled();
});

it("transcribes an accepted recording when the recorder stops after unmount", async () => {
  vi.stubGlobal("MediaRecorder", DeferredRecorder);
  const onTranscribe = vi.fn().mockResolvedValue("Delayed words");
  const onTranscript = vi.fn();
  const { result, unmount } = renderHook(() =>
    useVoiceInput({ recordingKey: null, onTranscribe, onTranscript }),
  );
  await act(() => result.current.start());
  vi.advanceTimersByTime(1500);
  act(() => result.current.stop("insert"));
  unmount();

  await act(async () => DeferredRecorder.current.finish());
  expect(onTranscribe).toHaveBeenCalledOnce();
  expect(onTranscript).toHaveBeenCalledWith("Delayed words", "insert");
  expect(appToast.error).not.toHaveBeenCalled();
});

it("transcribes a recording into its draft when its composer unmounts mid-recording", async () => {
  vi.stubGlobal("MediaRecorder", DeferredRecorder);
  const onTranscribe = vi.fn().mockResolvedValue("Dictated words");
  const onTranscript = vi.fn();
  const { result, unmount } = renderHook(() =>
    useVoiceInput({
      recordingKey: "thread/unmounted-while-recording",
      onTranscribe,
      onTranscript,
    }),
  );
  await act(() => result.current.start());
  vi.advanceTimersByTime(180_000);
  act(() => {
    DeferredRecorder.current.ondataavailable({
      data: new Blob(["audio before navigation"]),
    });
  });
  unmount();

  await act(async () => DeferredRecorder.current.finish());
  expect(onTranscribe).toHaveBeenCalledOnce();
  expect(await onTranscribe.mock.calls[0]?.[0].file.text()).toBe(
    "audio before navigationrecorded audio",
  );
  expect(onTranscript).toHaveBeenCalledExactlyOnceWith(
    "Dictated words",
    "insert",
  );
  expect(appToast.error).not.toHaveBeenCalled();
});

it("discards a question-field recording when it unmounts before acceptance", async () => {
  vi.stubGlobal("MediaRecorder", DeferredRecorder);
  const onTranscribe = vi.fn();
  const { result, unmount } = renderHook(() =>
    useVoiceInput({ recordingKey: null, onTranscribe, onTranscript: vi.fn() }),
  );
  await act(() => result.current.start());
  vi.advanceTimersByTime(1500);
  unmount();
  await act(async () => DeferredRecorder.current.finish());
  expect(onTranscribe).not.toHaveBeenCalled();
});

it("aborts transcription when the user cancels it", async () => {
  let finishTranscription: ((text: string) => void) | undefined;
  const onTranscribe = vi.fn(
    (_args: { file: File; promptContext?: string; signal?: AbortSignal }) =>
      new Promise<string>((resolve) => {
        finishTranscription = resolve;
      }),
  );
  const onTranscript = vi.fn();
  const { result } = renderHook(() =>
    useVoiceInput({ recordingKey: null, onTranscribe, onTranscript }),
  );
  await act(() => result.current.start());
  vi.advanceTimersByTime(1500);
  await act(async () => result.current.stop("insert"));
  const signal = onTranscribe.mock.calls[0]?.[0].signal;
  act(() => result.current.cancel());
  expect(signal?.aborted).toBe(true);
  await act(async () => finishTranscription?.("Cancelled words"));
  expect(onTranscript).not.toHaveBeenCalled();
});

it("warns when microphone access fails and clears the warning after a successful retry", async () => {
  vi.mocked(navigator.mediaDevices.getUserMedia).mockRejectedValueOnce(
    new DOMException("Unavailable", "NotReadableError"),
  );
  const { result } = renderHook(() =>
    useVoiceInput({
      recordingKey: null,
      onTranscribe: vi.fn(),
      onTranscript: vi.fn(),
    }),
  );
  await act(() => result.current.start());
  expect(result.current.microphoneWarning).toBe(
    "Microphone is unavailable or already in use",
  );
  await act(() => result.current.start());
  expect(result.current.state).toBe("recording");
  expect(result.current.microphoneWarning).toBeNull();
});

it("tracks interrupted audio and retains a disconnect warning after recording stops", async () => {
  const track = Object.assign(new EventTarget(), {
    muted: false,
    readyState: "live",
    stop: vi.fn(),
  });
  vi.mocked(navigator.mediaDevices.getUserMedia).mockResolvedValue({
    getTracks: () => [track],
    getAudioTracks: () => [track],
  } as unknown as MediaStream);
  const { result } = renderHook(() =>
    useVoiceInput({
      recordingKey: null,
      onTranscribe: vi.fn().mockResolvedValue("hello"),
      onTranscript: vi.fn(),
    }),
  );
  await act(() => result.current.start());
  act(() => {
    track.muted = true;
    track.dispatchEvent(new Event("mute"));
  });
  expect(result.current.microphoneWarning).toContain("not providing audio");
  act(() => {
    track.muted = false;
    track.dispatchEvent(new Event("unmute"));
  });
  expect(result.current.microphoneWarning).toBeNull();
  act(() => {
    track.readyState = "ended";
    track.dispatchEvent(new Event("ended"));
  });
  vi.advanceTimersByTime(1500);
  await act(async () => result.current.stop("insert"));
  expect(result.current.microphoneWarning).toContain(
    "disconnected during recording",
  );
});

it("does not block recording for a missing preference when fallback devices exist", async () => {
  vi.mocked(useAudioInputDevicePreferenceValue).mockReturnValue("built-in");
  const enumerateDevices = vi
    .fn()
    .mockResolvedValue([{ kind: "audioinput", deviceId: "masked", label: "" }]);
  const mediaDevices = Object.assign(new EventTarget(), {
    enumerateDevices,
    getUserMedia: vi.fn(),
  });
  vi.stubGlobal("navigator", { mediaDevices });
  const { result } = renderHook(() =>
    useVoiceInput({
      recordingKey: null,
      onTranscribe: vi.fn(),
      onTranscript: vi.fn(),
    }),
  );
  await act(async () => {});
  expect(result.current.microphoneWarning).toBeNull();
  enumerateDevices.mockResolvedValue([
    { kind: "audioinput", deviceId: "external", label: "Display microphone" },
  ]);
  await act(async () => mediaDevices.dispatchEvent(new Event("devicechange")));
  expect(result.current.microphoneWarning).toBeNull();
  enumerateDevices.mockResolvedValue([
    { kind: "audioinput", deviceId: "built-in", label: "Built-in microphone" },
  ]);
  await act(async () => window.dispatchEvent(new Event("focus")));
  expect(result.current.microphoneWarning).toBeNull();
  enumerateDevices.mockResolvedValue([]);
  await act(async () => mediaDevices.dispatchEvent(new Event("devicechange")));
  expect(result.current.microphoneWarning).not.toBeNull();
});

function installAudioContext() {
  const audio = { amplitude: 0, closed: vi.fn() };
  class TestAudioContext {
    state = "running";
    resume = async () => {};
    close = async () => {
      audio.closed();
    };
    createMediaStreamSource = () => ({ connect: vi.fn(), disconnect: vi.fn() });
    createMediaStreamDestination = () => ({
      stream: { getTracks: () => [{ stop: vi.fn() }] },
    });
    createAnalyser = () => ({
      fftSize: 2048,
      disconnect: vi.fn(),
      getFloatTimeDomainData: (samples: Float32Array) =>
        samples.fill(audio.amplitude),
    });
  }
  vi.stubGlobal("AudioContext", TestAudioContext);
  return audio;
}

it("keeps the same recorder and captured audio when a microphone disconnects, and releases a late replacement after stop", async () => {
  installAudioContext();
  const firstTrack = Object.assign(new EventTarget(), {
    muted: false,
    readyState: "live",
    stop: vi.fn(),
  });
  const secondTrack = Object.assign(new EventTarget(), {
    muted: false,
    readyState: "live",
    stop: vi.fn(),
  });
  const first = {
    getTracks: () => [firstTrack],
    getAudioTracks: () => [firstTrack],
  };
  const second = {
    getTracks: () => [secondTrack],
    getAudioTracks: () => [secondTrack],
  };
  const recorders: Recorder[] = [];
  class CountingRecorder extends Recorder {
    constructor() {
      super();
      recorders.push(this);
    }
  }
  vi.stubGlobal("MediaRecorder", CountingRecorder);
  const capture = vi
    .fn()
    .mockResolvedValueOnce(first)
    .mockResolvedValueOnce(second);
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: capture } });
  const transcribe = vi.fn().mockResolvedValue("Kept my dictation");
  const { result } = renderHook(() =>
    useVoiceInput({
      recordingKey: null,
      onTranscribe: transcribe,
      onTranscript: vi.fn(),
    }),
  );
  await act(() => result.current.start());
  const levels = result.current.levels;
  expect(levels).not.toBeNull();
  await act(async () => {
    firstTrack.readyState = "ended";
    firstTrack.dispatchEvent(new Event("ended"));
  });
  expect(capture).toHaveBeenCalledTimes(2);
  expect(result.current.levels).toBe(levels);
  expect(result.current.state).toBe("recording");
  expect(recorders).toHaveLength(1);
  expect(firstTrack.stop).toHaveBeenCalledOnce();
  let finish: (stream: object) => void = () => {};
  capture.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  await act(async () => {
    secondTrack.readyState = "ended";
    secondTrack.dispatchEvent(new Event("ended"));
  });
  act(() => {
    vi.advanceTimersByTime(1500);
  });
  await act(async () => result.current.stop("insert"));
  const lateStop = vi.fn();
  await act(async () => finish({ getTracks: () => [{ stop: lateStop }] }));
  expect(lateStop).toHaveBeenCalledOnce();
  expect(transcribe).toHaveBeenCalledOnce();
  expect(result.current.levels).toBeNull();
});

function renderNativeVoiceInput(
  onRecording?: (file: File, delivery: VoiceDelivery) => Promise<void>,
) {
  const listeners = new Set<(event: unknown) => void>();
  const request = vi.fn(async (_kind: string, { action }: { action: string }) =>
    action === "stop" ? btoa("native audio") : null,
  );
  vi.stubGlobal("bb", {
    native: {
      bridgeVersion: MOBILE_BRIDGE_VERSION,
      appVersion: "1.0.0",
      platform: "ios",
      profileMode: "direct",
      secureContext: true,
      safeArea: { top: 0, right: 0, bottom: 0, left: 0 },
      capabilities: ["voice-recording"],
      post: vi.fn(),
      request,
      subscribe: (listener: (event: unknown) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  });
  resetNativeShellForTests();
  const transcribe = vi.fn().mockResolvedValue("spoken words");
  const onTranscript = vi.fn();
  const hook = renderHook(() =>
    useVoiceInput({
      recordingKey: "thread/native",
      onRecording,
      onTranscribe: transcribe,
      onTranscript,
    }),
  );
  const emit = (event: unknown) => {
    for (const listener of listeners) listener(event);
  };
  return { ...hook, request, transcribe, onTranscript, listeners, emit };
}

it("records through the iOS shell so the page never opens the microphone", async () => {
  const { result, request, transcribe, onTranscript } =
    renderNativeVoiceInput();
  await act(() => result.current.start());
  expect(result.current.state).toBe("recording");
  vi.advanceTimersByTime(1500);
  await act(async () => result.current.stop("insert"));
  await act(async () => {
    await vi.runAllTimersAsync();
  });

  expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled();
  expect(request.mock.calls).toEqual([
    ["voice-recording", { action: "start" }],
    ["voice-recording", { action: "stop" }],
  ]);
  const file: File = transcribe.mock.calls[0]?.[0].file;
  expect(file.name).toBe("recording.m4a");
  expect(file.type).toBe("audio/mp4");
  expect(await file.text()).toBe("native audio");
  expect(onTranscript).toHaveBeenCalledWith("spoken words", "insert");
});

it("discards a late microphone grant after leaving the composer", async () => {
  const { result, request, unmount, transcribe } = renderNativeVoiceInput();
  const permission = createDeferredPromise<null>();
  request.mockReturnValueOnce(permission.promise);
  const started = result.current.start();
  unmount();
  permission.resolve(null);
  await started;
  expect(request).toHaveBeenLastCalledWith("voice-recording", {
    action: "discard",
  });
  expect(transcribe).not.toHaveBeenCalled();
});

it("shows the native recorder error when saving fails", async () => {
  const { result, request, transcribe } = renderNativeVoiceInput();
  await act(() => result.current.start());
  request.mockRejectedValueOnce(new Error("Could not read the recording"));
  await act(async () => result.current.stop("insert"));
  expect(appToast.error).toHaveBeenCalledWith("Voice input failed", {
    description: "Could not read the recording",
  });
  expect(transcribe).not.toHaveBeenCalled();
});

it("shows the iOS shell's microphone level until the recording stops", async () => {
  const { result, emit, listeners } = renderNativeVoiceInput();
  await act(() => result.current.start());
  expect(result.current.levels?.read()).toBeNull();
  emit({ type: "voice-level", level: 0.3 });
  expect(result.current.levels?.read()).toBe(0.3);
  emit({ type: "voice-level", level: 7 });
  expect(result.current.levels?.read()).toBe(0.3);

  vi.advanceTimersByTime(1500);
  await act(async () => result.current.stop("insert"));
  expect(result.current.levels).toBeNull();
  expect(listeners.size).toBe(0);
});

it("warns when the iOS shell reports silence", async () => {
  const { result, emit } = renderNativeVoiceInput();
  await act(() => result.current.start());
  emit({ type: "voice-level", level: 0 });
  act(() => {
    vi.advanceTimersByTime(5100);
  });
  expect(result.current.microphoneWarning).toContain("No audio detected");
  emit({ type: "voice-level", level: 0.1 });
  act(() => {
    vi.advanceTimersByTime(100);
  });
  expect(result.current.microphoneWarning).toBeNull();
});

it("delivers the iOS shell's original M4A without transcription", async () => {
  const attach = vi.fn(async (_file: File, _delivery: VoiceDelivery) => {});
  const { result, transcribe } = renderNativeVoiceInput(attach);
  await act(() => result.current.start());
  vi.advanceTimersByTime(1500);
  await act(async () => result.current.stop("send"));
  expect(transcribe).not.toHaveBeenCalled();
  const [file, delivery] = attach.mock.calls[0]!;
  expect([file.name, file.type, delivery]).toEqual([
    "recording.m4a",
    "audio/mp4",
    "send",
  ]);
  expect(await file.text()).toBe("native audio");
});

function chatVoice(key: string, model = "gpt-6.3-astra", provider = "codex") {
  let draft: PromptDraftState = {
    text: "Listen",
    mentions: [],
    attachments: [{ path: "notes", name: "notes", type: "localFile" }],
  };
  const submit = vi.fn(async () => {});
  const queue = vi.fn(async () => {});
  const getCurrent = () => draft;
  active.getCurrent = getCurrent;
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  Object.defineProperty(navigator, "platform", { value: "MacIntel" });
  const attach = vi.fn(async ([file]: File[]) => {
    const item = {
      path: "voice",
      name: file!.name,
      mimeType: file!.type,
      type: "localFile" as const,
    };
    draft = { ...draft, attachments: [...draft.attachments, item] };
    return [item];
  });
  const hook = renderHook(
    ({ id, selected, attaching = false }) =>
      usePromptVoice(
        { current: null },
        {
          getCurrent,
          setDraft: (next) => {
            draft = next;
          },
          submit,
          queue,
        },
        id,
        {
          execution: {
            provider: { selectedId: provider },
            model: {
              selected,
              options: [],
              moreOptions: [],
              isLoading: false,
              loadFailed: false,
              onChange: vi.fn(),
            },
            reasoning: {
              value: "medium",
              options: [],
              isLoading: false,
              onChange: vi.fn(),
            },
          },
          isSubmitting: false,
          canSubmit: true,
          canQueue: true,
          attachments: { onAttachFiles: attach, isAttaching: attaching },
          destination: id,
        },
      ),
    {
      initialProps: { id: key, selected: model } as {
        id: string;
        selected: string;
        attaching?: boolean;
      },
    },
  );
  return {
    ...hook,
    getCurrent,
    submit,
    queue,
    attach,
    edit: (text: string) => {
      draft = { ...draft, text };
    },
  };
}

function keyEvent(type: string, code: string, metaKey = type === "keydown") {
  window.dispatchEvent(
    new KeyboardEvent(type, {
      code,
      key: code.startsWith("Meta") ? "Meta" : code,
      metaKey,
      cancelable: true,
    }),
  );
}
async function tap() {
  await act(async () => {
    keyEvent("keydown", "MetaRight");
    keyEvent("keyup", "MetaRight");
  });
}

it("stages the browser MP4 audio fallback as M4A without altering its bytes", async () => {
  class Mp4Recorder extends Recorder {
    static isTypeSupported = (type?: string) => type === "audio/mp4";
    mimeType = "audio/mp4;codecs=mp4a.40.2";
  }
  vi.stubGlobal("MediaRecorder", Mp4Recorder);
  const { result, attach } = chatVoice("thread/mp4");
  await act(async () => result.current.start());
  vi.advanceTimersByTime(1500);
  await act(async () => result.current.stop());
  const file = attach.mock.calls[0]![0][0]!;
  expect(file.name).toBe("recording.m4a");
  expect(file.type).toBe("audio/mp4;codecs=mp4a.40.2");
  expect(await file.text()).toBe("recorded audio");
  expect(transcribeVoiceInput).not.toHaveBeenCalled();
});

it("sends original audio once with the existing draft on a second isolated right Command tap", async () => {
  const { result, attach, submit, getCurrent } = chatVoice("thread/tap");
  await act(async () => {
    keyEvent("keydown", "MetaLeft");
    keyEvent("keyup", "MetaLeft");
    keyEvent("keydown", "MetaRight");
    keyEvent("keydown", "KeyK");
    keyEvent("keyup", "MetaRight");
    keyEvent("keydown", "MetaRight");
    window.dispatchEvent(new Event("blur"));
    keyEvent("keyup", "MetaRight");
  });
  expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled();
  await tap();
  expect(result.current.state).toBe("recording");
  vi.advanceTimersByTime(1500);
  await tap();
  keyEvent("keyup", "MetaRight");
  expect(attach).toHaveBeenCalledOnce();
  expect(await attach.mock.calls[0]![0][0]!.text()).toBe("recorded audio");
  expect(getCurrent()).toMatchObject({
    text: "Listen",
    attachments: [{ path: "notes" }, { mimeType: "audio/webm" }],
  });
  expect(submit).toHaveBeenCalledOnce();
  expect(transcribeVoiceInput).not.toHaveBeenCalled();
});

it.each([
  ["Right", "MetaRight", "MetaLeft"],
  ["Left", "MetaLeft", "MetaRight"],
])(
  "queues original audio once, never steering, when Left Command is held for the Right Command tap and %s Command is released first",
  async (_, first, second) => {
    const { result, attach, submit, queue } = chatVoice(
      `thread/queue-${first}`,
    );
    const chord = () =>
      act(async () => {
        keyEvent("keydown", "MetaLeft");
        keyEvent("keydown", "MetaRight");
        keyEvent("keyup", first, true);
        keyEvent("keyup", second, false);
      });
    await chord();
    await act(async () => {
      keyEvent("keydown", "MetaRight");
      keyEvent("keydown", "MetaLeft");
      keyEvent("keyup", "MetaLeft", true);
      keyEvent("keyup", "MetaRight", false);
    });
    expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled();
    await tap();
    expect(result.current.state).toBe("recording");
    vi.advanceTimersByTime(1500);
    await chord();
    await chord();
    await tap();
    expect(attach).toHaveBeenCalledOnce();
    expect(queue).toHaveBeenCalledOnce();
    expect(submit).not.toHaveBeenCalled();
    expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledTimes(2);
    expect(transcribeVoiceInput).not.toHaveBeenCalled();
  },
);

it("keeps the queue choice when a lone Right Command tap lands before the recording finalizes", async () => {
  vi.stubGlobal("MediaRecorder", DeferredRecorder);
  const { submit, queue } = chatVoice("thread/queue-race");
  await tap();
  vi.advanceTimersByTime(1500);
  await act(async () => {
    keyEvent("keydown", "MetaLeft");
    keyEvent("keydown", "MetaRight");
    keyEvent("keyup", "MetaRight", true);
    keyEvent("keyup", "MetaLeft", false);
  });
  await tap();
  await act(async () => DeferredRecorder.current.finish());
  expect(queue).toHaveBeenCalledOnce();
  expect(submit).not.toHaveBeenCalled();
});

it.each(["thread/late-upload", "thread/late-upload-moved"])(
  "keeps a recording that lands during another upload in the draft and never sends it later (%s)",
  async (next) => {
    vi.stubGlobal("MediaRecorder", DeferredRecorder);
    const model = "gpt-6.3-astra";
    const { rerender, queue, submit, getCurrent } =
      chatVoice("thread/late-upload");
    await tap();
    vi.advanceTimersByTime(1500);
    await act(async () => {
      keyEvent("keydown", "MetaLeft");
      keyEvent("keydown", "MetaRight");
      keyEvent("keyup", "MetaRight", true);
      keyEvent("keyup", "MetaLeft", false);
    });
    rerender({ id: "thread/late-upload", selected: model, attaching: true });
    await act(async () => DeferredRecorder.current.finish());
    rerender({ id: next, selected: model, attaching: false });
    rerender({ id: next, selected: model, attaching: false });
    expect(getCurrent().attachments).toMatchObject([
      { path: "notes" },
      { mimeType: "audio/webm" },
    ]);
    expect(queue).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  },
);

it("treats a Right Command tap released without Command held as a lone tap after a missed Left Command keyup", async () => {
  const { result, submit, queue } = chatVoice("thread/stale-left");
  await act(async () => keyEvent("keydown", "MetaLeft"));
  await tap();
  expect(result.current.state).toBe("recording");
  vi.advanceTimersByTime(1500);
  await tap();
  expect(submit).toHaveBeenCalledOnce();
  expect(queue).not.toHaveBeenCalled();
});

it("keeps failed recordings for an explicit stage-only retry, not a later transcription", async () => {
  const { result, rerender, attach, submit } = chatVoice("thread/recover");
  attach.mockResolvedValueOnce([]);
  await act(async () => result.current.start());
  vi.advanceTimersByTime(1500);
  await act(async () => result.current.send());
  expect(result.current.failedRecordings).toHaveLength(1);
  rerender({ id: "thread/recover", selected: "gpt-6.2-sol" });
  expect(result.current.failedRecordings).toHaveLength(0);
  rerender({ id: "thread/recover", selected: "gpt-6.3-astra" });
  await act(async () =>
    result.current.retry(result.current.failedRecordings[0]!),
  );
  expect(result.current.failedRecordings).toHaveLength(0);
  expect(attach.mock.calls[1]![0][0]).toBe(attach.mock.calls[0]![0][0]);
  expect(submit).not.toHaveBeenCalled();
  expect(transcribeVoiceInput).not.toHaveBeenCalled();
});

it.each(["change chat", "change model", "blur", "stop", "cancel"])(
  "never sends a late recording on %s",
  async (action) => {
    vi.stubGlobal("MediaRecorder", DeferredRecorder);
    const { result, rerender, attach, submit } = chatVoice("thread/" + action);
    await tap();
    vi.advanceTimersByTime(1500);
    act(() => {
      if (action === "stop") result.current.stop();
      else if (action === "cancel") result.current.cancel();
      else result.current.send();
    });
    if (action === "change chat")
      rerender({ id: "thread/other", selected: "gpt-6.3-astra" });
    if (action === "change model")
      rerender({ id: "thread/" + action, selected: "gpt-6.2-sol" });
    if (action === "blur") window.dispatchEvent(new Event("blur"));
    await act(async () => DeferredRecorder.current.finish());
    expect(submit).not.toHaveBeenCalled();
    expect(attach).toHaveBeenCalledTimes(
      action === "stop" || action === "blur" ? 1 : 0,
    );
    expect(transcribeVoiceInput).not.toHaveBeenCalled();
  },
);

it.each([
  ["codex", "gpt-6-astra"],
  ["other", "gpt-6.3-astra"],
  ["acp-antigravity", "gemini-3.8-flash"],
  ["acp-antigravity", "claude-opus-5-5"],
  ["acp-antigravity", "default"],
  ["acp-antigravity", "gpt-6.3-astra"],
  ["acp-gemini", "gemini-4-neon"],
  ["claude-code", "gemini-4-neon"],
])("keeps transcription in %s %s", async (provider, model) => {
  const { result, attach, getCurrent } = chatVoice(
    "thread/transcribe",
    model,
    provider,
  );
  await tap();
  expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled();
  await act(async () => result.current.start());
  vi.advanceTimersByTime(1500);
  await act(async () => result.current.stop());
  expect(transcribeVoiceInput).toHaveBeenCalledOnce();
  expect(getCurrent().text).toBe("Listen words");
  expect(attach).not.toHaveBeenCalled();
});

describe.each([
  "gemini-4-neon",
  "gemini-4-carbon-high",
  "gemini-pro-orchestrator",
])("Gemini 4 chats (%s)", (model) => {
  it("stages the original recording on Stop and never transcribes", async () => {
    const { result, attach, submit, getCurrent } = chatVoice(
      "thread/gemini-stop",
      model,
      "acp-antigravity",
    );
    await act(async () => result.current.start());
    vi.advanceTimersByTime(1500);
    await act(async () => result.current.stop());
    expect(attach).toHaveBeenCalledOnce();
    expect(await attach.mock.calls[0]![0][0]!.text()).toBe("recorded audio");
    expect(getCurrent().attachments).toHaveLength(2);
    expect(getCurrent().text).toBe("Listen");
    expect(submit).not.toHaveBeenCalled();
    expect(transcribeVoiceInput).not.toHaveBeenCalled();
  });

  it("sends the original recording once with a right Command tap", async () => {
    const { result, attach, submit, getCurrent } = chatVoice(
      "thread/gemini-tap",
      model,
      "acp-antigravity",
    );
    await tap();
    expect(result.current.state).toBe("recording");
    vi.advanceTimersByTime(1500);
    await tap();
    keyEvent("keyup", "MetaRight");
    expect(attach).toHaveBeenCalledOnce();
    expect(getCurrent()).toMatchObject({
      text: "Listen",
      attachments: [{ path: "notes" }, { mimeType: "audio/webm" }],
    });
    expect(submit).toHaveBeenCalledOnce();
    expect(transcribeVoiceInput).not.toHaveBeenCalled();
  });

  it("falls back to transcription once the model is no longer Gemini 4", async () => {
    const { result, rerender, attach, getCurrent } = chatVoice(
      "thread/gemini-switch",
      model,
      "acp-antigravity",
    );
    rerender({ id: "thread/gemini-switch", selected: "claude-opus-5-5" });
    await act(async () => result.current.start());
    vi.advanceTimersByTime(1500);
    await act(async () => result.current.stop());
    expect(attach).not.toHaveBeenCalled();
    expect(transcribeVoiceInput).toHaveBeenCalledOnce();
    expect(getCurrent().text).toBe("Listen words");
  });
});

it("stages instead of submitting a draft edited while the recording finalizes", async () => {
  vi.stubGlobal("MediaRecorder", DeferredRecorder);
  const { result, edit, getCurrent, submit } = chatVoice("thread/edit-late");
  await tap();
  vi.advanceTimersByTime(1500);
  act(() => result.current.send());
  edit("unsent edit");
  await act(async () => DeferredRecorder.current.finish());
  expect(submit).not.toHaveBeenCalled();
  expect(getCurrent().text).toBe("unsent edit");
  expect(getCurrent().attachments).toHaveLength(2);
});

it("does not transcribe a pending Sol recording into an Astra draft", async () => {
  vi.stubGlobal("MediaRecorder", DeferredRecorder);
  const id = "thread/sol-to-astra";
  const { result, rerender, submit, attach } = chatVoice(id, "gpt-6.2-sol");
  await act(async () => result.current.start());
  vi.advanceTimersByTime(1500);
  act(() => result.current.send());
  rerender({ id, selected: "gpt-6.3-astra" });
  await act(async () => DeferredRecorder.current.finish());
  expect(submit).not.toHaveBeenCalled();
  expect(attach).not.toHaveBeenCalled();
  expect(transcribeVoiceInput).not.toHaveBeenCalled();
  rerender({ id, selected: "gpt-6.2-sol" });
  expect(result.current.failedRecordings).toHaveLength(1);
});
