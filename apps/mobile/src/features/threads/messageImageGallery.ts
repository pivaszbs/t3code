import type {
  ChatAttachment,
  ChatFileAttachment,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import { imageMimeType } from "@t3tools/shared/image";
import { videoMimeType } from "@t3tools/shared/video";
import type { FilePreviewItem } from "../../components/ui/FilePreviewModal.types";
import { filePreviewKey } from "../../lib/filePreviewGallery";
import { parseMarkdownDocument, type MarkdownNode } from "../../lib/markdownDocument";
import { resolveMarkdownMediaPreview } from "../../lib/markdownMedia";
import {
  attachmentVideoPreviewSource,
  mediaVideoThumbnailKey,
  type MediaVideoPreviewSource,
} from "../../lib/videoPreviewSource";

export type MessageMediaItem =
  | {
      readonly kind: "image";
      readonly key: string;
      readonly caption: string | null;
      readonly source: FilePreviewItem;
    }
  | {
      readonly kind: "video";
      readonly key: string;
      readonly caption: string | null;
      readonly source: MediaVideoPreviewSource;
    };

interface MessageMediaContext {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly workspaceRoot: string | null | undefined;
}

function isFileAttachment(attachment: ChatAttachment): attachment is ChatFileAttachment {
  return attachment.type === "file";
}

function plainText(node: MarkdownNode): string {
  if (node.type === "image" || node.type === "imageReference") return "";
  if ("value" in node && typeof node.value === "string") return node.value;
  return "children" in node ? node.children.map(plainText).join("") : "";
}

function captionText(value: string): string | null {
  const text = value
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[:：]$/, "");
  return text.length > 0 ? text : null;
}

/** Images and videos a message shows, captioned by the text or heading they sit under. */
export function messageMediaItems(
  message: { readonly text: string; readonly attachments?: readonly ChatAttachment[] },
  context: MessageMediaContext,
): MessageMediaItem[] {
  const items: MessageMediaItem[] = [];
  const seen = new Set<string>();
  const add = (item: MessageMediaItem) => {
    if (seen.has(item.key)) return;
    seen.add(item.key);
    items.push(item);
  };
  for (const attachment of message.attachments ?? []) {
    if (attachment.type === "image" || imageMimeType(attachment) !== null) {
      const source: FilePreviewItem = {
        kind: "image",
        name: attachment.name,
        environmentId: context.environmentId,
        resource: {
          _tag: "attachment",
          attachmentId: attachment.id,
          fileName: attachment.name,
          mimeType: attachment.mimeType,
        },
      };
      add({ kind: "image", key: filePreviewKey(source), caption: null, source });
    } else if (isFileAttachment(attachment) && videoMimeType(attachment) !== null) {
      const source = attachmentVideoPreviewSource(context.environmentId, attachment);
      add({ kind: "video", key: mediaVideoThumbnailKey(source), caption: null, source });
    }
  }
  if (!message.text.includes("![") && !/<img[\s>]/i.test(message.text)) return items;
  let heading: string | null = null;
  const visit = (node: MarkdownNode, blockText: string | null) => {
    if (node.type === "image") {
      const media = resolveMarkdownMediaPreview(node.url, { ...context, imageEmbed: true });
      const caption = captionText(node.alt ?? "") ?? blockText ?? heading;
      if (media?.kind === "image")
        add({ kind: "image", key: filePreviewKey(media.source), caption, source: media.source });
      else if (media?.kind === "video")
        add({
          kind: "video",
          key: mediaVideoThumbnailKey(media.source),
          caption,
          source: media.source,
        });
      return;
    }
    if (!("children" in node)) return;
    const ownText =
      node.type === "paragraph" || node.type === "heading" || node.type === "tableCell"
        ? captionText(plainText(node))
        : blockText;
    for (const child of node.children) visit(child, ownText);
    if (node.type === "heading") heading = ownText;
  };
  visit(parseMarkdownDocument(message.text), null);
  return items;
}

export function messageImageGallery(
  message: { readonly text: string; readonly attachments?: readonly ChatAttachment[] },
  context: MessageMediaContext,
): FilePreviewItem[] {
  return messageMediaItems(message, context).flatMap((item) =>
    item.kind === "image" ? [item.source] : [],
  );
}
