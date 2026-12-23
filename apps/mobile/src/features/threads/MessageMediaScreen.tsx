import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import { Image } from "expo-image";
import { part, plural, useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, ScrollView, useWindowDimensions, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { FilePreviewModal, type FilePreviewSource } from "../../components/ui/FilePreviewModal";
import type { FilePreviewItem } from "../../components/ui/FilePreviewModal.types";
import { PresentationSource } from "../../components/ui/NativePresentation";
import { I18nProvider } from "../../i18n/I18nProvider";
import { assetImageCacheKey } from "@t3tools/client-runtime/state/asset-image-cache-key";
import { filePreviewSourceIdentifier } from "../../lib/filePreviewGallery";
import { useAssetUrlState } from "../../state/assets";
import { environmentThreadDetails } from "../../state/threads";
import { useSelectedThreadWorktree } from "../../state/use-selected-thread-worktree";
import { messageMediaItems, type MessageMediaItem } from "./messageImageGallery";
import { ThreadMarkdownVideo, ThreadMediaVisibleContext } from "./ThreadMarkdownVideo";

export type MessageMediaRouteParams = {
  readonly environmentId: string;
  readonly threadId: string;
  readonly messageId: string;
};

const GRID_GAP = 8;
const GRID_PADDING = 16;

function mediaSummary(gt: ReturnType<typeof useGT>, items: readonly MessageMediaItem[]): string {
  const images = items.filter((item) => item.kind === "image").length;
  const videos = items.length - images;
  return [
    images === 0
      ? null
      : gt`${plural(
          { count: images },
          {
            one: part`${{ count: images }} image`,
            other: part`${{ count: images }} images`,
          },
        )}`,
    videos === 0
      ? null
      : gt`${plural(
          { count: videos },
          {
            one: part`${{ count: videos }} video`,
            other: part`${{ count: videos }} videos`,
          },
        )}`,
  ]
    .filter((entry) => entry !== null)
    .join(" · ");
}

function MediaImage(props: { readonly source: FilePreviewItem; readonly size: number }) {
  const { source } = props;
  const environmentId = "environmentId" in source ? source.environmentId : null;
  const resource = "resource" in source ? source.resource : null;
  const asset = useAssetUrlState(environmentId, resource);
  const uri =
    "uri" in source
      ? source.uri
      : asset._tag === "Success"
        ? asset.url + (source.srcFragment ?? "")
        : null;
  return (
    <View
      className="items-center justify-center overflow-hidden rounded-[10px] bg-md-code-bg"
      style={{ width: props.size, height: props.size }}
    >
      {uri === null ? (
        <SymbolView
          name={asset._tag === "Failure" ? "exclamationmark.circle" : "photo"}
          size={18}
          tintColorClassName="accent-icon-subtle"
        />
      ) : (
        <Image
          source={{
            uri,
            cacheKey:
              environmentId !== null && resource !== null && asset._tag === "Success"
                ? assetImageCacheKey(environmentId, resource, asset.fileRevision)
                : undefined,
          }}
          contentFit="cover"
          contentPosition="top"
          cachePolicy="memory-disk"
          accessible={false}
          style={{ width: "100%", height: "100%" }}
        />
      )}
    </View>
  );
}

/** Closes a message that shows several images or videos, and opens them as one screen. */
export function MessageMediaCard(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly workspaceRoot: string | null | undefined;
  readonly message: {
    readonly id: string;
    readonly text: string;
    readonly attachments?: readonly ChatAttachment[];
  };
}) {
  const { environmentId, threadId, workspaceRoot, message } = props;
  const navigation = useNavigation();
  const items = messageMediaItems(message, { environmentId, threadId, workspaceRoot });
  if (items.length < 2) return null;
  return (
    <I18nProvider>
      <MessageMediaCardContent
        items={items}
        onOpen={() =>
          navigation.navigate("ThreadMessageMedia", {
            environmentId: String(environmentId),
            threadId: String(threadId),
            messageId: message.id,
          })
        }
      />
    </I18nProvider>
  );
}

function MessageMediaCardContent(props: {
  readonly items: readonly MessageMediaItem[];
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  const summary = mediaSummary(gt, props.items);
  const previews = props.items.filter((item) => item.kind === "image").slice(0, 3);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={gt`Open media: ${{ summary }}`}
      onPress={props.onOpen}
      className="mt-2 flex-row items-center gap-3 self-start rounded-[14px] border border-border bg-card px-2.5 py-2 active:opacity-70"
    >
      <View className="flex-row">
        {previews.map((item, index) => (
          <View
            key={item.key}
            className="rounded-[12px] border-2 border-card"
            style={index === 0 ? undefined : { marginLeft: -12 }}
          >
            <MediaImage source={item.source} size={32} />
          </View>
        ))}
        {previews.length === 0 ? (
          <View className="size-9 items-center justify-center rounded-[10px] bg-md-code-bg">
            <SymbolView name="play" size={14} tintColorClassName="accent-icon-subtle" />
          </View>
        ) : null}
      </View>
      <Text className="font-t3-medium text-sm text-foreground">{summary}</Text>
      <SymbolView name="chevron.right" size={12} tintColorClassName="accent-icon-subtle" />
    </Pressable>
  );
}

type MessageMediaScreenProps = StaticScreenProps<MessageMediaRouteParams>;

export function MessageMediaScreen(props: MessageMediaScreenProps) {
  return (
    <I18nProvider>
      <MessageMediaScreenContent {...props} />
    </I18nProvider>
  );
}

function MessageMediaScreenContent(props: MessageMediaScreenProps) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const environmentId = EnvironmentId.make(props.route.params.environmentId);
  const threadId = ThreadId.make(props.route.params.threadId);
  const { selectedThreadCwd } = useSelectedThreadWorktree();
  const rows = useAtomValue(
    environmentThreadDetails.visibleTurnItemsAtom({ environmentId, threadId }),
  );
  const message = rows.find(
    (row) =>
      (row.item.type === "assistant_message" || row.item.type === "user_message") &&
      row.item.messageId === props.route.params.messageId,
  )?.item;
  const items =
    message && (message.type === "assistant_message" || message.type === "user_message")
      ? messageMediaItems(
          { text: message.text, attachments: message.attachments ?? [] },
          { environmentId, threadId, workspaceRoot: selectedThreadCwd },
        )
      : [];
  const images = items.flatMap((item) => (item.kind === "image" ? [item] : []));
  const videos = items.flatMap((item) => (item.kind === "video" ? [item] : []));
  const columns = width >= 700 ? 4 : 2;
  const tileSize = Math.floor((width - GRID_PADDING * 2 - GRID_GAP * (columns - 1)) / columns);
  const [preview, setPreview] = useState<FilePreviewSource | null>(null);
  const gallery = images.map((item) => item.source);

  return (
    <ThreadMediaVisibleContext value>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={{
          padding: GRID_PADDING,
          paddingBottom: GRID_PADDING + insets.bottom,
          gap: 20,
        }}
      >
        {items.length === 0 ? (
          <Text className="py-10 text-center text-sm text-foreground-muted">
            {gt`This message has no images or videos.`}
          </Text>
        ) : null}
        {videos.map((item) => (
          <View key={item.key} className="gap-1.5">
            <ThreadMarkdownVideo source={item.source} borderRadius={12} />
            {item.caption ? (
              <Text selectable className="text-sm text-foreground-secondary">
                {item.caption}
              </Text>
            ) : null}
          </View>
        ))}
        {images.length > 0 ? (
          <View className="flex-row flex-wrap" style={{ gap: GRID_GAP }}>
            {images.map((item) => {
              const sourceIdentifier = filePreviewSourceIdentifier(item.source);
              return (
                <Pressable
                  key={item.key}
                  accessibilityRole="imagebutton"
                  accessibilityLabel={item.caption ?? item.source.name ?? gt`Image`}
                  onPress={() => setPreview({ ...item.source, sourceIdentifier, gallery })}
                  className="gap-1.5 active:opacity-70"
                  style={{ width: tileSize }}
                >
                  <PresentationSource identifier={sourceIdentifier}>
                    <MediaImage source={item.source} size={tileSize} />
                  </PresentationSource>
                  {item.caption ? (
                    <Text numberOfLines={2} className="text-xs text-foreground-secondary">
                      {item.caption}
                    </Text>
                  ) : null}
                </Pressable>
              );
            })}
          </View>
        ) : null}
      </ScrollView>
      <FilePreviewModal source={preview} onRequestClose={() => setPreview(null)} />
    </ThreadMediaVisibleContext>
  );
}
