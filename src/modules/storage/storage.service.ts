import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  S3Client,
  PutObjectCommand,
  DeleteObjectCommand,
  HeadObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import {
  createS3Client,
  getS3Config,
  StorageFolder,
  detectStorageFolder,
  buildStorageKey,
  extractUserIdFromKey,
} from '../../common/config/storage.config';
import {
  GeneratePresignedUrlDto,
  PresignedUrlResponseDto,
} from './dto/presigned-url.dto';
import {
  WorkspaceQuotaService,
  WorkspaceQuotaResult,
} from '../collaboration/workspace-quota.service';

@Injectable()
export class StorageService {
  private readonly logger = new Logger(StorageService.name);
  private readonly s3Client: S3Client | null;
  private readonly bucketName: string;
  private readonly baseUrl: string;
  private readonly env: string;

  constructor(
    private configService: ConfigService,
    private readonly quotaService: WorkspaceQuotaService,
  ) {
    this.s3Client = createS3Client(configService);
    if (!this.s3Client) {
      this.logger.warn(
        'S3 client not configured — storage operations will fail until credentials are provided.',
      );
    }
    const config = getS3Config(configService);
    this.bucketName = config.bucketName;
    this.baseUrl = config.baseUrl;
    this.env =
      configService.get<string>('BUCKET_ENV') ||
      configService.get<string>('NODE_ENV') ||
      'prod';
  }

  private requireClient(): S3Client {
    if (!this.s3Client) {
      throw new ServiceUnavailableException(
        'File storage is not set up on this server, so files cannot be uploaded or opened right now.',
      );
    }
    return this.s3Client;
  }

  /**
   * Generate a pre-signed URL for direct upload to S3.
   * All keys follow: {env}/{folder}/usr_{userId}/{scope}/{timestamp}_{filename}
   */
  async generatePresignedUploadUrl(
    dto: GeneratePresignedUrlDto,
    userId: string,
    isProfilePicture: boolean = false,
  ): Promise<PresignedUrlResponseDto> {
    const client = this.requireClient();
    const quotas: WorkspaceQuotaResult[] = [];

    if (!isProfilePicture) {
      quotas.push(
        ...(await this.ensureRoom(
          userId,
          { chatId: dto.chatId, projectId: dto.projectId },
          dto.fileSize,
        )),
      );
    }

    const folder = isProfilePicture
      ? StorageFolder.PROFILE
      : detectStorageFolder(dto.fileType);

    const s3Key = buildStorageKey(this.env, {
      folder,
      userId,
      fileName: dto.fileName,
      chatId: dto.chatId,
      projectId: dto.projectId,
    });

    const command = new PutObjectCommand({
      Bucket: this.bucketName,
      Key: s3Key,
      ContentType: dto.fileType,
      ContentLength: dto.fileSize,
    });

    try {
      // Generate pre-signed URL with 1 hour expiry
      const uploadUrl = await getSignedUrl(client, command, {
        expiresIn: 3600,
      });

      const s3Url = `${this.baseUrl}/${s3Key}`;

      this.logger.log(
        `Generated pre-signed URL for ${s3Key} (type: ${folder})`,
      );

      return {
        uploadUrl,
        s3Key,
        s3Url,
        quota: quotas.length
          ? quotas.map(({ limit, used, remaining, scope, id }) => ({
              limit,
              used,
              remaining,
              scope,
              id,
            }))
          : undefined,
      };
    } catch (error) {
      this.logger.error(`Failed to generate pre-signed URL: ${error.message}`);
      throw error;
    }
  }

  /** Throws 403 unless the chat, the project, and the person's account each have room for `bytes` more; answers what each would hold after. Checked when an upload address is issued (with the size it is signed for) and again when the upload is recorded (with the size the bucket holds). */
  async ensureRoom(
    userId: string,
    where: { chatId?: string; projectId?: string },
    bytes: number,
  ): Promise<WorkspaceQuotaResult[]> {
    const quotas: WorkspaceQuotaResult[] = [];
    if (where.chatId)
      quotas.push(await this.quotaService.ensureChatQuota(where.chatId, bytes));
    if (where.projectId)
      quotas.push(
        await this.quotaService.ensureProjectQuota(where.projectId, bytes),
      );
    await this.quotaService.ensureAccountQuota(userId, bytes);
    return quotas;
  }

  /**
   * Delete a file from S3
   */
  async deleteFile(s3Key: string): Promise<void> {
    const client = this.requireClient();
    const command = new DeleteObjectCommand({
      Bucket: this.bucketName,
      Key: s3Key,
    });

    try {
      await client.send(command);
      this.logger.log(`Deleted file from S3: ${s3Key}`);
    } catch (error) {
      this.logger.error(`Failed to delete file from S3: ${error.message}`);
      throw error;
    }
  }

  /** Removes one object for good. An object that is already gone counts as removed (the bucket answers a delete of a missing key with success, and a store that says "not found" is taken at its word); any other failure is thrown for the caller to record and retry (trash/storage-cleanup.service.ts). */
  async removeObject(s3Key: string): Promise<void> {
    const client = this.requireClient();
    try {
      await client.send(
        new DeleteObjectCommand({ Bucket: this.bucketName, Key: s3Key }),
      );
    } catch (error) {
      const name = (error as { name?: string })?.name;
      if (name === 'NoSuchKey' || name === 'NotFound') return;
      throw error;
    }
  }

  /** Every key under a prefix, a page at a time; used to find what an account stored when it is deleted. */
  async listKeys(prefix: string, limit = 10_000): Promise<string[]> {
    const client = this.requireClient();
    const keys: string[] = [];
    let token: string | undefined;
    do {
      const page = await client.send(
        new ListObjectsV2Command({
          Bucket: this.bucketName,
          Prefix: prefix,
          ContinuationToken: token,
        }),
      );
      for (const entry of page.Contents ?? [])
        if (entry.Key) keys.push(entry.Key);
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token && keys.length < limit);
    return keys;
  }

  /** Whether files can be stored and removed on this server at all. */
  get configured(): boolean {
    return this.s3Client !== null;
  }

  /** The key an address this server stored points at, or null for an address elsewhere (an avatar on another site). */
  keyOfUrl(url: string | null | undefined): string | null {
    if (!url) return null;
    const base = `${this.baseUrl}/`;
    if (this.baseUrl && url.startsWith(base)) return url.slice(base.length);
    return null;
  }

  /**
   * Check if a file exists in S3
   */
  async fileExists(s3Key: string): Promise<boolean> {
    const client = this.requireClient();
    const command = new HeadObjectCommand({
      Bucket: this.bucketName,
      Key: s3Key,
    });

    try {
      await client.send(command);
      return true;
    } catch (error) {
      if (error.name === 'NotFound') {
        return false;
      }
      throw error;
    }
  }

  /**
   * Validate that a user has access to a file.
   * Keys follow: {env}/{folder}/usr_{userId}/...
   * Also supports legacy keys: {folder}/{userId}/...
   */
  validateUserAccess(s3Key: string, userId: string): boolean {
    // New format: extract userId from usr_ prefix
    const extracted = extractUserIdFromKey(s3Key);
    if (extracted) {
      return extracted === userId;
    }
    // Legacy fallback: folder/userId/...
    const parts = s3Key.split('/');
    return parts.length >= 2 && parts[1] === userId;
  }

  /**
   * Generate a pre-signed URL for viewing/downloading a file
   */
  async generatePresignedViewUrl(
    s3Key: string,
    expiresIn: number = 3600,
  ): Promise<string> {
    const client = this.requireClient();
    const command = new GetObjectCommand({
      Bucket: this.bucketName,
      Key: s3Key,
    });

    try {
      const url = await getSignedUrl(client, command, { expiresIn });
      this.logger.log(`Generated pre-signed view URL for ${s3Key}`);
      return url;
    } catch (error) {
      this.logger.error(
        `Failed to generate pre-signed view URL: ${error.message}`,
      );
      throw error;
    }
  }

  /**
   * Download a file from S3 and return as Buffer
   */
  async downloadFile(s3Key: string): Promise<Buffer> {
    const client = this.requireClient();
    const command = new GetObjectCommand({
      Bucket: this.bucketName,
      Key: s3Key,
    });

    try {
      const response = await client.send(command);
      const stream = response.Body as any;

      // Convert stream to buffer
      const chunks: Uint8Array[] = [];
      for await (const chunk of stream) {
        chunks.push(chunk);
      }

      const buffer = Buffer.concat(chunks);
      this.logger.log(
        `Downloaded file from S3: ${s3Key} (${buffer.length} bytes)`,
      );
      return buffer;
    } catch (error) {
      this.logger.error(`Failed to download file from S3: ${error.message}`);
      throw error;
    }
  }

  /**
   * Upload a file to S3
   */
  async uploadFile(
    key: string,
    data: Buffer,
    contentType: string,
  ): Promise<void> {
    const client = this.requireClient();
    const command = new PutObjectCommand({
      Bucket: this.bucketName,
      Key: key,
      Body: data,
      ContentType: contentType,
    });

    try {
      await client.send(command);
      this.logger.log(`Uploaded file to S3: ${key} (${data.length} bytes)`);
    } catch (error) {
      this.logger.error(`Failed to upload file to S3: ${error.message}`);
      throw error;
    }
  }

  /** An address to PUT one object of this type at a key the server chose (a recording's file; modules/recordings). With `bytes`, the length is signed: the bucket takes only a file of exactly that size, so the address cannot be used again to put a different-sized file in place of one already checked. It must be used within `seconds` (an hour unless said); the bucket checks that when the upload starts, so a long upload still finishes. */
  async presignPut(
    s3Key: string,
    contentType: string,
    signed: { bytes?: number; seconds?: number } = {},
  ): Promise<string> {
    return getSignedUrl(
      this.requireClient(),
      new PutObjectCommand({
        Bucket: this.bucketName,
        Key: s3Key,
        ContentType: contentType,
        ...(signed.bytes ? { ContentLength: signed.bytes } : {}),
      }),
      { expiresIn: signed.seconds ?? 3600 },
    );
  }

  /** How many bytes the object at a key holds; null when there is none. */
  async objectSize(s3Key: string): Promise<number | null> {
    try {
      const head = await this.requireClient().send(
        new HeadObjectCommand({ Bucket: this.bucketName, Key: s3Key }),
      );
      return typeof head.ContentLength === 'number' ? head.ContentLength : null;
    } catch (error) {
      const name = (error as { name?: string })?.name;
      if (name === 'NotFound' || name === 'NoSuchKey') return null;
      throw error;
    }
  }

  /** The first `count` bytes of an object, to tell what kind of file it is without downloading it. */
  async headBytes(s3Key: string, count: number): Promise<Buffer> {
    const response = await this.requireClient().send(
      new GetObjectCommand({
        Bucket: this.bucketName,
        Key: s3Key,
        Range: `bytes=0-${Math.max(0, count - 1)}`,
      }),
    );
    const chunks: Uint8Array[] = [];
    for await (const chunk of response.Body as AsyncIterable<Uint8Array>)
      chunks.push(chunk);
    return Buffer.concat(chunks).subarray(0, count);
  }

  /** A key for a recording uploaded by `userId` into `chatId`, built here and never taken from a request: {env}/recordings/usr_{userId}/chat_{chatId}/{timestamp}_{name}. */
  recordingKey(userId: string, chatId: string, fileName: string): string {
    return buildStorageKey(this.env, {
      folder: StorageFolder.RECORDING,
      userId,
      chatId,
      fileName,
    });
  }

  /** Get the current environment prefix for building keys externally */
  getEnv(): string {
    return this.env;
  }

  /** The stored address of an object, built here rather than taken from a request. */
  publicUrl(s3Key: string): string {
    return `${this.baseUrl}/${s3Key}`;
  }

  /** True only for a key shaped exactly like the ones `generatePresignedUploadUrl` issues for a PDF uploaded by `userId` into `chatId`: {env}/pdfs/usr_{userId}/[project_{id}/]chat_{chatId}/{timestamp}_{name}. Any other key would let a request point a PDF record at someone else's object. */
  isIssuedPdfKey(s3Key: string, userId: string, chatId: string): boolean {
    // Same cleaning as buildStorageKey, which leaves only characters that have no meaning in a pattern.
    const segment = (value: string) => value.replace(/[^a-zA-Z0-9_-]/g, '_');
    const pattern = new RegExp(
      `^${segment(this.env || 'prod')}/${StorageFolder.PDF}/usr_${segment(userId)}/(project_[A-Za-z0-9_-]+/)?chat_${segment(chatId)}/\\d+_[A-Za-z0-9._-]+$`,
    );
    return (
      pattern.test(s3Key) &&
      !s3Key.split('/').some((part) => part === '.' || part === '..')
    );
  }
}
