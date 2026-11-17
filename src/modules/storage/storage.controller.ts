import {
  BadRequestException,
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Optional,
  PayloadTooLargeException,
  Post,
  Query,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { StorageService } from './storage.service';
import {
  GeneratePresignedUrlDto,
  PresignedUrlResponseDto,
} from './dto/presigned-url.dto';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { PrismaService } from '../../prisma/prisma.service';
import { assertChatAccess } from '../../common/access/chat-access';
import { assertProjectAccess } from '../../common/access/project-access';
import { PlanLimitsService } from '../../common/plan-limits.service';

/** The largest profile picture, the same limit the picture chooser shows. */
export const PROFILE_PICTURE_MAX_BYTES = 5 * 1024 * 1024;

@Controller('storage')
export class StorageController {
  constructor(
    private readonly storageService: StorageService,
    private readonly prisma: PrismaService,
    @Optional() plans?: PlanLimitsService,
  ) {
    this.plans = plans ?? new PlanLimitsService(prisma);
  }

  private readonly plans: PlanLimitsService;

  /** Issues a one-hour upload address, recorded in `issued_uploads` so a file uploaded and never added is deleted a day later. The key it signs is built from the signed-in person's id and the chat or project, which the person must be able to change. A file over the person's plan (its size, the files in the upload, or files started in the last minute) is refused with 402 `code: "plan_limit"` before any address is issued. */
  @Throttle({ default: { ttl: 60_000, limit: 30 } })
  @Post('presigned-url')
  @HttpCode(HttpStatus.OK)
  async generatePresignedUrl(
    @CurrentUser('id') userId: string,
    @Body() dto: GeneratePresignedUrlDto,
    @Query('profile') isProfile?: string,
  ): Promise<PresignedUrlResponseDto> {
    const isProfilePicture = isProfile === 'true';

    if (isProfilePicture) {
      if (!dto.fileType.toLowerCase().startsWith('image/')) {
        throw new BadRequestException('A profile picture must be an image.');
      }
      // A profile picture is not checked against the plan's uploads, so it has a picture's own limit; without one this would store any file up to the hard ceiling for anyone.
      if (dto.fileSize > PROFILE_PICTURE_MAX_BYTES) {
        throw new PayloadTooLargeException(
          'A profile picture can be at most 5 MB.',
        );
      }
    } else {
      if (dto.chatId) {
        await assertChatAccess(this.prisma, userId, dto.chatId, 'write');
      }
      if (dto.projectId) {
        await assertProjectAccess(this.prisma, userId, dto.projectId, 'write');
      }
      await this.plans.assertUpload(userId, {
        bytes: dto.fileSize,
        batch: dto.batchSize,
      });
    }

    // After the plan's checks, so a file the plan refuses takes nothing from the day's uploads.
    await this.plans.countIssuedUpload(userId, dto.fileSize);
    const issued = await this.storageService.generatePresignedUploadUrl(
      isProfilePicture
        ? { ...dto, chatId: undefined, projectId: undefined }
        : dto,
      userId,
      isProfilePicture,
    );
    // Recorded, so a file uploaded and never added is found and deleted from the bucket a day later (StorageCleanupService.sweepIssuedUploads).
    await this.prisma.issuedUpload.upsert({
      where: { key: issued.s3Key },
      create: { key: issued.s3Key, user_id: userId },
      update: { issued_at: new Date() },
    });
    return issued;
  }
}
