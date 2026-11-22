/**
 * Images a person sends with a question (a photo of handwritten work, a figure, a learning-mode drawing): checked, shown to the model with the question in each provider's own form (ai-chat.service.ts), and stored with the question (`files` and `message_files` rows, the bytes in the bucket under chat-images/) so that answering it again sends them again. Only the question being answered carries its images to the model; earlier turns' images are not sent again, so a long chat does not pay for them on every answer. Without a bucket the images still go to the model for this answer, and are not kept.
 */
import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import type { PrismaService } from '../prisma/prisma.service';
import type { StorageService } from '../modules/storage/storage.service';

export const IMAGE_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
] as const;
export type ImageType = (typeof IMAGE_TYPES)[number];
/** At most this many images with one message, as every provider accepts several. */
export const MAX_IMAGES = 4;
/** About 2 MB of image in base64: the browser scales a photo down well under this first. */
export const MAX_IMAGE_BASE64 = 2_800_000;

/** The images of a message, as message reads include them (messages.service.ts). */
export const MESSAGE_IMAGES_INCLUDE = {
  orderBy: { display_order: 'asc' as const },
  select: { file: { select: { id: true, type: true, url: true } } },
};

export interface ChatImage {
  mediaType: ImageType;
  /** The bytes, in base64. */
  data: string;
}

const EXTENSIONS: Record<ImageType, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** Whether a request's `images` field is a list of usable images. */
export function validImages(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length <= MAX_IMAGES &&
    value.every((image) => {
      const entry = image as Record<string, unknown> | null;
      return (
        !!entry &&
        typeof entry.media_type === 'string' &&
        (IMAGE_TYPES as readonly string[]).includes(entry.media_type) &&
        typeof entry.data === 'string' &&
        entry.data.length > 0 &&
        entry.data.length <= MAX_IMAGE_BASE64 &&
        BASE64.test(entry.data)
      );
    })
  );
}

/** The request's images in the chat's own form. */
export const imagesOf = (
  images: { media_type: string; data: string }[] | undefined,
): ChatImage[] =>
  (images ?? []).map((image) => ({
    mediaType: image.media_type as ImageType,
    data: image.data,
  }));

/** Stores a question's images: each in the bucket, a `files` row for it, and a `message_files` row tying it to the question, in order. A bucket that is not set or refuses leaves them unstored and says so in the log; the answer still sees them. */
export async function storeImages(
  prisma: PrismaService,
  storage: StorageService | undefined,
  where: { userId: string; chatId: string; messageId: string },
  images: ChatImage[],
): Promise<void> {
  if (!images.length || !storage) return;
  const logger = new Logger('ChatImages');
  for (const [order, image] of images.entries()) {
    const bytes = Buffer.from(image.data, 'base64');
    const key = `chat-images/${where.chatId}/${randomUUID()}.${EXTENSIONS[image.mediaType]}`;
    try {
      await storage.uploadFile(key, bytes, image.mediaType);
      const file = await prisma.file.create({
        data: {
          name: `image-${order + 1}.${EXTENSIONS[image.mediaType]}`,
          type: image.mediaType,
          size: bytes.length,
          url: key,
          uploaded_by: where.userId,
        },
        select: { id: true },
      });
      await prisma.messageFile.create({
        data: {
          message_id: where.messageId,
          file_id: file.id,
          display_order: order,
        },
      });
      await prisma.message.update({
        where: { id: where.messageId },
        data: { has_files: true },
      });
    } catch (err) {
      logger.warn(
        `Could not keep an image with the question: ${(err as Error)?.message}`,
      );
    }
  }
}

/** A stored question's images, in order, read back from the bucket for answering it again. */
export async function loadImages(
  prisma: PrismaService,
  storage: StorageService | undefined,
  messageId: string,
): Promise<ChatImage[]> {
  if (!storage) return [];
  const rows = await prisma.messageFile.findMany({
    where: { message_id: messageId },
    orderBy: { display_order: 'asc' },
    select: { file: { select: { type: true, url: true } } },
  });
  const out: ChatImage[] = [];
  for (const row of rows) {
    if (!(IMAGE_TYPES as readonly string[]).includes(row.file.type)) continue;
    try {
      const bytes = await storage.downloadFile(row.file.url);
      out.push({
        mediaType: row.file.type as ImageType,
        data: bytes.toString('base64'),
      });
    } catch {
      // An image the bucket no longer has is left out of the answer.
    }
  }
  return out;
}
