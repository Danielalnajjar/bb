import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useState,
  useMemo,
  useRef,
  type RefObject,
} from "react";
import {
  arePromptDraftStatesEqual,
  type PromptDraftAttachment,
  type PromptDraftState,
} from "@bb/client-core";
import { attachesOriginalRecording } from "@bb/domain";
import { isNonImeKey } from "@bb/shared-ui/lib/ime-keyboard";
import { useVoiceInput } from "@/hooks/useVoiceInput";
import { transcribeVoiceInput } from "@/lib/api";
import type { VoiceDelivery } from "@/lib/voice-recording-store";
import {
  getActiveComposer,
  subscribeActiveComposer,
} from "@/lib/active-composer";
import { appToast } from "@/components/ui/app-toast";
import { listenForRightCommand } from "./right-command";
import type { ExecutionControlsProps } from "./ExecutionControls";
import type {
  AttachmentsConfig,
  PromptBoxHandle,
  PromptVoiceConfig,
} from "./ComposerBox";
import {
  deliverPromptVoiceTranscript,
  type PromptVoiceDraftTarget,
} from "./prompt-voice-intent";

async function requestVoiceTranscription({
  file,
  promptContext,
  signal,
}: {
  file: File;
  promptContext?: string;
  signal?: AbortSignal;
}): Promise<string> {
  const transcription = await transcribeVoiceInput(file, promptContext, signal);
  return transcription.text;
}

interface ChatVoiceTarget {
  execution: ExecutionControlsProps;
  attachments: AttachmentsConfig;
  destination: string | undefined;
  isSubmitting: boolean;
  canSubmit: boolean;
  canQueue: boolean;
}

export function usePromptVoice(
  promptBoxRef: RefObject<PromptBoxHandle | null>,
  draft: PromptVoiceDraftTarget | undefined,
  recordingKey: string | null,
  chat?: ChatVoiceTarget,
): PromptVoiceConfig {
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const onTranscript = useCallback(
    (text: string, delivery: VoiceDelivery) =>
      deliverPromptVoiceTranscript(text, delivery, {
        mounted: mountedRef.current,
        promptBox: promptBoxRef.current,
        draft,
      }),
    [draft, promptBoxRef],
  );

  const getPromptContext = useCallback(
    () => promptBoxRef.current?.voice?.textBeforeCursor() ?? undefined,
    [promptBoxRef],
  );

  const playCompletionTransition = useCallback(
    () => promptBoxRef.current?.voice?.playCompletionTransition(),
    [promptBoxRef],
  );

  const model = chat?.execution.model;
  const native = attachesOriginalRecording({
    provider: chat?.execution.provider.selectedId,
    model: model?.active?.model ?? model?.selected,
  });
  const handoff = chat?.execution.handoff?.active;
  const target = useMemo(
    () =>
      native ? { recordingKey, destination: chat?.destination, handoff } : null,
    [native, recordingKey, chat?.destination, handoff],
  );
  const currentTarget = useRef(target);
  const sendIntent = useRef<{
    id: symbol;
    draft: PromptDraftState;
    queue: boolean;
  } | null>(null);
  const [uploaded, setUploaded] = useState<{
    attachment: PromptDraftAttachment;
    intent: symbol;
  } | null>(null);
  const active = useEffectEvent(
    () =>
      document.hasFocus() &&
      draft !== undefined &&
      getActiveComposer()?.host?.getCurrent === draft.getCurrent,
  );
  const attachRecording = async (file: File, delivery: VoiceDelivery) => {
    if (!target || currentTarget.current !== target) {
      throw new Error("Composer changed. Retry here to attach the recording.");
    }
    const intent = sendIntent.current;
    const [attachment] =
      (await chat?.attachments.onAttachFiles?.([file], "origin")) ?? [];
    if (!attachment)
      throw new Error("Could not attach the recording. Retry or download it.");
    if (delivery === "send" && intent && sendIntent.current === intent) {
      setUploaded({ attachment, intent: intent.id });
    }
  };

  const voiceInput = useVoiceInput({
    onRecording: native ? attachRecording : undefined,
    recordingKey,
    onTranscript,
    onTranscribe: requestVoiceTranscription,
    getPromptContext: native ? undefined : getPromptContext,
    playCompletionTransition,
  });

  const { stop: stopVoiceInput, start: startVoiceInput } = voiceInput;
  const start = useCallback(() => {
    sendIntent.current = null;
    return startVoiceInput();
  }, [startVoiceInput]);
  const stop = useCallback(() => stopVoiceInput("insert"), [stopVoiceInput]);
  const finish = useCallback(
    (queue: boolean) => {
      if (sendIntent.current) return;
      if (native && draft)
        sendIntent.current = { id: Symbol(), draft: draft.getCurrent(), queue };
      stopVoiceInput("send");
    },
    [native, draft, stopVoiceInput],
  );
  const send = useCallback(() => finish(false), [finish]);

  useLayoutEffect(() => {
    if (!uploaded) return;
    const intent = sendIntent.current;
    if (intent?.id !== uploaded.intent) return;
    if (chat?.isSubmitting || chat?.attachments.isAttaching) return;
    sendIntent.current = null;
    const submit = intent.queue ? draft?.queue : draft?.submit;
    if (
      !native ||
      !active() ||
      !submit ||
      !chat ||
      !(intent.queue ? chat.canQueue : chat.canSubmit) ||
      !draft ||
      !arePromptDraftStatesEqual(draft.getCurrent(), {
        ...intent.draft,
        attachments: [...intent.draft.attachments, uploaded.attachment],
      })
    )
      return;
    void Promise.resolve(submit()).catch((error: unknown) => {
      appToast.error("Could not send recording", {
        description:
          error instanceof Error ? error.message : "Retry from the draft.",
      });
    });
  }, [uploaded, chat, draft, native]);

  const leaveTarget = useEffectEvent(() => {
    sendIntent.current = null;
    if (voiceInput.isRecording) stop();
    else if (!voiceInput.isProcessing) voiceInput.cancel();
  });
  useLayoutEffect(() => {
    currentTarget.current = target;
    return () => {
      currentTarget.current = null;
      if (target) leaveTarget();
    };
  }, [target]);

  const onTap = useEffectEvent((queue: boolean) => {
    if (chat?.isSubmitting || chat?.attachments.isAttaching) return;
    if (voiceInput.isRecording) finish(queue);
    else if (!queue) void start();
  });
  const onEscape = useEffectEvent((event: KeyboardEvent) => {
    if (!isNonImeKey(event, "Escape") || !active()) return;
    sendIntent.current = null;
    if (!voiceInput.isRecording) voiceInput.cancel();
  });
  useEffect(() => {
    if (!target) return;
    const blur = () => leaveTarget();
    const escape = (event: KeyboardEvent) => onEscape(event);
    const unsubscribe = subscribeActiveComposer(() => {
      queueMicrotask(() => {
        if (currentTarget.current === target && !active()) leaveTarget();
      });
    });
    const removeTap = /^Mac/.test(navigator.platform)
      ? listenForRightCommand(
          (queue) => onTap(queue),
          () =>
            active() &&
            !document.querySelector(
              '[role="dialog"][aria-modal="true"], [role="menu"]',
            ) &&
            !document.activeElement?.matches(
              'input, textarea, [role="textbox"]:not([contenteditable])',
            ),
        )
      : undefined;
    window.addEventListener("blur", blur);
    window.addEventListener("keydown", escape, true);
    return () => {
      unsubscribe();
      removeTap?.();
      window.removeEventListener("blur", blur);
      window.removeEventListener("keydown", escape, true);
    };
  }, [target]);

  return useMemo<PromptVoiceConfig>(
    () => ({
      state: voiceInput.state,
      delivery: voiceInput.delivery,
      microphoneWarning: voiceInput.microphoneWarning,
      isSupported: voiceInput.isSupported,
      stream: voiceInput.stream,
      levels: voiceInput.levels,
      failedRecordings: voiceInput.failedRecordings,
      start,
      stop,
      send,
      retry: voiceInput.retry,
      discard: voiceInput.discard,
      download: voiceInput.download,
      cancel: voiceInput.cancel,
    }),
    [
      voiceInput.state,
      voiceInput.delivery,
      voiceInput.microphoneWarning,
      voiceInput.isSupported,
      voiceInput.stream,
      voiceInput.levels,
      voiceInput.failedRecordings,
      start,
      stop,
      send,
      voiceInput.retry,
      voiceInput.discard,
      voiceInput.download,
      voiceInput.cancel,
    ],
  );
}
