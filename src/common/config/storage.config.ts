import { S3Client } from '@aws-sdk/client-s3';
import { ConfigService } from '@nestjs/config';

// ─── S3 Client ──────────────────────────────────────────────────────────────

export const createS3Client = (
  configService: ConfigService,
): S3Client | null => {
  const accessKeyId = configService.get<string>('BUCKET_ACCESS_KEY_ID');
  const secretAccessKey = configService.get<string>('BUCKET_SECRET_ACCESS_KEY');
  const region = configService.get<string>('BUCKET_REGION') || 'auto';
  const endpoint = configService.get<string>('BUCKET_ENDPOINT_URL');

  if (!accessKeyId || !secretAccessKey) {
    console.warn(
      '[StorageConfig] Bucket credentials not configured (BUCKET_ACCESS_KEY_ID / BUCKET_SECRET_ACCESS_KEY). Storage features will be unavailable.',
    );
    return null;
  }

  if (!endpoint) {
    throw new Error(
      'Bucket endpoint not configured. Set BUCKET_ENDPOINT_URL in your .env file.',
    );
  }

  return new S3Client({
    region,
    endpoint,
    credentials: {
      accessKeyId,
      secretAccessKey,
    },
    forcePathStyle: true,
  });
};

// ─── Bucket config ──────────────────────────────────────────────────────────

export const getS3Config = (configService: ConfigService) => {
  // 'axeom-data' is the name of the bucket that already holds people's files, from before the rename to Axya; set BUCKET_NAME to use another.
  const bucketName = configService.get<string>('BUCKET_NAME') || 'axeom-data';
  const endpoint = configService.get<string>('BUCKET_ENDPOINT_URL') || '';
  const baseUrl =
    configService.get<string>('BUCKET_BASE_URL') ||
    `${endpoint.replace(/\/+$/, '')}/${bucketName}`;

  return {
    region: configService.get<string>('BUCKET_REGION') || 'auto',
    bucketName,
    baseUrl,
  };
};

// ─── File types ─────────────────────────────────────────────────────────────

export enum StorageFolder {
  PDF = 'pdfs',
  IMAGE = 'images',
  PROFILE = 'profiles',
  DOCUMENT = 'documents',
  AVATAR = 'avatars',
  EXPORT = 'exports',
  TEMP = 'tmp',
  /** Recorded and uploaded lectures (audio and video), and the stills taken from a video. */
  RECORDING = 'recordings',
}

export function detectStorageFolder(mimeType: string): StorageFolder {
  if (mimeType === 'application/pdf') {
    return StorageFolder.PDF;
  }

  if (mimeType.startsWith('image/')) {
    return StorageFolder.IMAGE;
  }

  if (mimeType.startsWith('audio/') || mimeType.startsWith('video/')) {
    return StorageFolder.RECORDING;
  }

  if (
    mimeType.includes('document') ||
    mimeType.includes('spreadsheet') ||
    mimeType.includes('presentation') ||
    mimeType.includes('msword') ||
    mimeType.includes('ms-excel') ||
    mimeType.includes('ms-powerpoint')
  ) {
    return StorageFolder.DOCUMENT;
  }

  return StorageFolder.DOCUMENT;
}

// ─── Key builder ────────────────────────────────────────────────────────────
//
// All storage keys follow a strict structure:
//
//   {env}/{folder}/{userId}/{scope}/{timestamp}_{filename}
//
// Examples:
//   prod/pdfs/usr_abc123/chat_def456/1719000000000_paper.pdf
//   prod/pdfs/usr_abc123/chat_def456/1719000000000_paper.pdf.axdoc.json
//   prod/profiles/usr_abc123/1719000000000_avatar.jpg
//   prod/images/usr_abc123/project_ghi789/1719000000000_diagram.png
//   dev/exports/usr_abc123/1719000000000_report.zip
//
// This ensures:
// - Environment isolation (dev/staging/prod never collide)
// - User isolation (every file is scoped to a user)
// - Scope isolation (chat or project context)
// - Chronological ordering via timestamp prefix
// - Easy cleanup (delete by prefix: env/folder/userId/)
// ────────────────────────────────────────────────────────────────────────────

export interface StorageKeyOptions {
  /** Storage folder / file type category */
  folder: StorageFolder;
  /** Owner user ID — required for all files */
  userId: string;
  /** Original file name (will be sanitized) */
  fileName: string;
  /** Optional chat scope */
  chatId?: string;
  /** Optional project scope */
  projectId?: string;
  /** Optional suffix appended after the filename (e.g. ".axdoc.json") */
  suffix?: string;
}

/**
 * Build a deterministic, user-scoped storage key.
 *
 * @param env - environment name (from NODE_ENV or BUCKET_ENV, defaults to "prod")
 * @param options - key components
 * @returns a clean, safe S3 key string
 */
export function buildStorageKey(
  env: string,
  options: StorageKeyOptions,
): string {
  const segments: string[] = [
    sanitizeSegment(env || 'prod'),
    options.folder,
    `usr_${sanitizeSegment(options.userId)}`,
  ];

  // Add scope — project first (broader), then chat (narrower)
  if (options.projectId) {
    segments.push(`project_${sanitizeSegment(options.projectId)}`);
  }
  if (options.chatId) {
    segments.push(`chat_${sanitizeSegment(options.chatId)}`);
  }

  // Timestamp + sanitized filename
  const timestamp = Date.now();
  const safeName = sanitizeFileName(options.fileName);
  const file = `${timestamp}_${safeName}${options.suffix || ''}`;
  segments.push(file);

  return segments.join('/');
}

/**
 * Extract the userId from a storage key.
 * Keys follow the pattern: env/folder/usr_{userId}/...
 */
export function extractUserIdFromKey(key: string): string | null {
  const parts = key.split('/');
  const userPart = parts.find((p) => p.startsWith('usr_'));
  return userPart ? userPart.slice(4) : null;
}

/**
 * Build a prefix for listing/deleting all files for a user.
 * e.g. "prod/pdfs/usr_abc123/"
 */
export function buildUserPrefix(
  env: string,
  folder: StorageFolder,
  userId: string,
): string {
  return `${sanitizeSegment(env || 'prod')}/${folder}/usr_${sanitizeSegment(userId)}/`;
}

/**
 * Build a prefix for listing/deleting all files in a chat scope.
 * e.g. "prod/pdfs/usr_abc123/chat_def456/"
 */
export function buildChatPrefix(
  env: string,
  folder: StorageFolder,
  userId: string,
  chatId: string,
): string {
  return `${sanitizeSegment(env || 'prod')}/${folder}/usr_${sanitizeSegment(userId)}/chat_${sanitizeSegment(chatId)}/`;
}

/**
 * True only for a key shaped like the ones issued for a picture uploaded into `chatId`: {env}/images/usr_{userId}/[project_{id}/]chat_{chatId}/{timestamp}_{name}. A panel's content names its pictures by key, and that content is written by whoever may edit the panel, so every use of such a key (a signed address to read it, deleting it with the panel) checks it here first.
 */
export function isChatPictureKey(key: string, chatId: string): boolean {
  const segments = key.split('/');
  return (
    segments.length >= 5 &&
    segments.length <= 6 &&
    segments[1] === (StorageFolder.IMAGE as string) &&
    segments.every((segment) => segment && segment !== '..' && segment !== '.') &&
    segments[segments.length - 2] === `chat_${sanitizeSegment(chatId)}`
  );
}

// ─── Sanitizers ─────────────────────────────────────────────────────────────

function sanitizeFileName(fileName: string): string {
  return fileName
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/_{2,}/g, '_')
    .substring(0, 255);
}

function sanitizeSegment(segment: string): string {
  return segment.replace(/[^a-zA-Z0-9_-]/g, '_');
}

// ─── Legacy compatibility ───────────────────────────────────────────────────
// These re-exports keep existing imports working without changes.
// New code should use StorageFolder + buildStorageKey instead.

/** @deprecated Use StorageFolder instead */
export const S3FileType = {
  PDF: StorageFolder.PDF,
  IMAGE: StorageFolder.IMAGE,
  PROFILE: StorageFolder.PROFILE,
  DOCUMENT: StorageFolder.DOCUMENT,
} as const;

/** @deprecated Use StorageFolder instead */
export type S3FileType = StorageFolder;

/** @deprecated Use detectStorageFolder instead */
export const detectFileType = detectStorageFolder;

/** @deprecated Use buildStorageKey instead */
export function getS3FolderPath(fileType: StorageFolder): string {
  return fileType; // StorageFolder values are already the folder names
}
