import { useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react-native";
import { useEffect, useRef } from "react";
import { useWindowDimensions, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { Progress } from "../../components/ui/Progress";
import { formatBytes } from "../../lib/formatBytes";
import {
  cancelGemmaModelDownload,
  deleteGemmaModel,
  downloadGemmaModel,
  type GemmaModelId,
  type GemmaModelInfo,
  type GemmaVoiceMode,
} from "../../native/gemmaVoice";
import type { Preferences } from "../../persistence/mobile-preferences";
import { ThreadSwipeable } from "../home/thread-swipe-actions";
import {
  activeOnDeviceGemmaKeyAtom,
  gemmaModelsAtom,
  parseActiveGemmaKey,
  refreshGemmaModels,
} from "../voice-input/VoiceInputProvider";
import { SettingsSection } from "./components/SettingsSection";

export function OnDeviceGemmaSection(props: {
  readonly appleAvailable: boolean;
  readonly preferences: Preferences;
  readonly onSavePreferences: (patch: Partial<Preferences>) => void;
}) {
  const models = useAtomValue(gemmaModelsAtom);
  const activeKey = useAtomValue(activeOnDeviceGemmaKeyAtom);
  const activeGemma = parseActiveGemmaKey(activeKey);
  const currentMode: GemmaVoiceMode = props.preferences.gemmaVoiceMode ?? "intent";
  const gt = useGT();
  const { width: windowWidth } = useWindowDimensions();
  const watchedDownloadsRef = useRef<Set<GemmaModelId>>(new Set());
  const { onSavePreferences } = props;

  const hasDownloading = models.some((model) => model.state === "downloading");

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the native model list on mount
  useEffect(() => {
    refreshGemmaModels();
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- selects a model when its native download finishes
  useEffect(() => {
    for (const model of models) {
      if (model.state === "downloading") {
        watchedDownloadsRef.current.add(model.id);
      } else if (model.state === "installed" && watchedDownloadsRef.current.has(model.id)) {
        watchedDownloadsRef.current.delete(model.id);
        onSavePreferences({ onDeviceVoiceEngine: model.id });
      } else if (model.state === "not-installed") {
        watchedDownloadsRef.current.delete(model.id);
      }
    }
  }, [models, onSavePreferences]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls on-device Gemma download progress while one runs
  useEffect(() => {
    if (!hasDownloading) return;
    const timer = setInterval(refreshGemmaModels, 1_000);
    return () => clearInterval(timer);
  }, [hasDownloading]);

  const startDownload = async (model: GemmaModelInfo) => {
    try {
      watchedDownloadsRef.current.add(model.id);
      await downloadGemmaModel(model.id);
      refreshGemmaModels();
    } catch (error) {
      watchedDownloadsRef.current.delete(model.id);
      Dialog.alert(
        gt("Could not start download"),
        error instanceof Error ? error.message : String(error),
      );
    }
  };

  const confirmDownload = (model: GemmaModelInfo) => {
    Dialog.confirm({
      title: gt("Download {model}?", { model: model.name }),
      message: gt(
        "{model} downloads {size} to this iPhone for private bilingual Russian/English voice understanding. Wi-Fi is recommended.",
        { model: model.name, size: formatBytes(model.totalBytes) },
      ),
      confirmText: gt("Download", { $context: "verb, button that downloads a model" }),
      onConfirm: () => void startDownload(model),
    });
  };

  const cancelDownload = async (modelId: GemmaModelId) => {
    watchedDownloadsRef.current.delete(modelId);
    await cancelGemmaModelDownload(modelId);
    refreshGemmaModels();
  };

  const confirmDelete = (model: GemmaModelInfo) => {
    Dialog.confirm({
      title: gt("Delete {model}?", { model: model.name }),
      message: gt("Frees {size} on this iPhone. You can download it again later.", {
        size: formatBytes(model.totalBytes),
      }),
      confirmText: gt("Delete"),
      destructive: true,
      onConfirm: () => {
        void deleteGemmaModel(model.id)
          .then(() => {
            if (activeGemma?.modelId === model.id) {
              props.onSavePreferences({ onDeviceVoiceEngine: "apple" });
            }
            refreshGemmaModels();
          })
          .catch((error) => {
            Dialog.alert(
              gt("Could not delete model"),
              error instanceof Error ? error.message : String(error),
            );
          });
      },
    });
  };

  return (
    <>
      <SettingsSection
        title={gt("On-device model")}
        footer={gt(
          "Gemma 4 runs directly on this iPhone in parallel chunks while you speak, handling mixed Russian/English speech, self-corrections, and vocal tone.",
        )}
      >
        <ListChoiceRow
          // oxlint-disable-next-line t3code/no-untranslated-copy -- Apple Speech is a product name
          label="Apple Speech"
          description={
            props.appleAvailable
              ? gt("Built-in iOS speech recognition.")
              : gt("Unavailable for this device language or iOS version.")
          }
          selected={activeGemma === null}
          onPress={() => props.onSavePreferences({ onDeviceVoiceEngine: "apple" })}
        />
        {models.map((model) => {
          if (model.state === "installed") {
            return (
              <View key={model.id} className="border-t border-border-subtle">
                <ThreadSwipeable
                  backgroundColor="transparent"
                  fullSwipeAction="primary"
                  fullSwipeWidth={windowWidth - 40}
                  onDelete={() => confirmDelete(model)}
                  primaryAction={{
                    accessibilityLabel: gt("Delete {model}", { model: model.name }),
                    destructive: true,
                    icon: "trash",
                    label: gt("Delete"),
                    onPress: () => confirmDelete(model),
                  }}
                  secondaryAction={null}
                  threadKey={`gemma-model:${model.id}`}
                  threadTitle={model.name}
                >
                  {() => (
                    <ListChoiceRow
                      label={model.name}
                      description={model.description}
                      meta={
                        <Text textRole="footnote" className="text-foreground-muted tabular-nums">
                          {formatBytes(model.totalBytes)}
                        </Text>
                      }
                      selected={activeGemma?.modelId === model.id}
                      onPress={() => props.onSavePreferences({ onDeviceVoiceEngine: model.id })}
                    />
                  )}
                </ThreadSwipeable>
              </View>
            );
          }

          if (model.state === "downloading") {
            const progress = model.totalBytes > 0 ? model.downloadedBytes / model.totalBytes : 0;
            const percent = Math.min(100, Math.max(0, Math.round(progress * 100)));
            return (
              <View key={model.id} className="border-t border-border-subtle">
                <ListActionRow
                  icon="xmark"
                  label={model.name}
                  description={gt("{percent}% · {downloaded} / {total} · Tap to cancel", {
                    percent,
                    downloaded: formatBytes(model.downloadedBytes),
                    total: formatBytes(model.totalBytes),
                  })}
                  onPress={() => void cancelDownload(model.id)}
                />
                <Progress
                  className="bg-grouped-card px-4 pb-3"
                  value={model.totalBytes > 0 ? progress : undefined}
                  label={gt("{model} download progress", { model: model.name })}
                />
              </View>
            );
          }

          return (
            <View key={model.id} className="border-t border-border-subtle">
              <ListActionRow
                icon="tray.and.arrow.down"
                label={model.name}
                description={
                  model.error ? `${model.description} · ${model.error}` : model.description
                }
                meta={
                  <Text textRole="footnote" className="text-foreground-muted tabular-nums">
                    {formatBytes(model.totalBytes)}
                  </Text>
                }
                onPress={() => confirmDownload(model)}
              />
            </View>
          );
        })}
      </SettingsSection>
      {activeGemma !== null ? (
        <SettingsSection title={gt("Gemma 4 output")}>
          <ListChoiceRow
            label={gt("Clean intent")}
            description={gt(
              "Rewrites mixed-language speech, self-corrections, and tone into a clean prompt.",
            )}
            selected={currentMode === "intent"}
            onPress={() => props.onSavePreferences({ gemmaVoiceMode: "intent" })}
          />
          <ListChoiceRow
            label={gt("Bilingual transcript + tone")}
            description={gt(
              "Keeps original Russian and English wording and appends a [Tone & Intent] note.",
            )}
            separated
            selected={currentMode === "transcript"}
            onPress={() => props.onSavePreferences({ gemmaVoiceMode: "transcript" })}
          />
        </SettingsSection>
      ) : null}
    </>
  );
}
