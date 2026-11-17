import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  PayloadTooLargeException,
} from '@nestjs/common';
import { StorageController } from './storage.controller';
import type { StorageService } from './storage.service';
import { GeneratePresignedUrlDto } from './dto/presigned-url.dto';
import {
  ids,
  pipeErrors,
  planStore,
  world,
} from '../../common/access/fake-prisma.testing-spec';
import { DAILY_UPLOAD_MEGABYTES } from '../../common/plan-limits.service';

describe('POST /storage/presigned-url', () => {
  let controller: StorageController;
  let generate: jest.Mock;

  let mocks: ReturnType<typeof world>['mocks'];

  beforeEach(() => {
    const w = world();
    mocks = w.mocks;
    generate = jest.fn().mockResolvedValue({
      uploadUrl: 'u',
      s3Key: 'test/pdfs/usr_p/1_paper.pdf',
    });
    controller = new StorageController(
      { generatePresignedUploadUrl: generate } as unknown as StorageService,
      w.prisma,
    );
  });

  it('records the address it issued, so a file uploaded and never added is deleted later', async () => {
    await controller.generatePresignedUrl(ids.participant, {
      ...file,
      chatId: ids.chat,
    });
    expect(mocks.issuedUpload.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { key: 'test/pdfs/usr_p/1_paper.pdf' },
        create: {
          key: 'test/pdfs/usr_p/1_paper.pdf',
          user_id: ids.participant,
        },
      }),
    );
  });

  const file = {
    fileName: 'paper.pdf',
    fileType: 'application/pdf',
    fileSize: 1000,
  };

  it('issues an upload address only for a chat or project the caller can change', async () => {
    await expect(
      controller.generatePresignedUrl(ids.stranger, {
        ...file,
        chatId: ids.chat,
      }),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      controller.generatePresignedUrl(ids.viewer, {
        ...file,
        projectId: ids.project,
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(generate).not.toHaveBeenCalled();

    await controller.generatePresignedUrl(ids.participant, {
      ...file,
      chatId: ids.chat,
    });
    expect(generate).toHaveBeenCalledWith(
      expect.objectContaining({ chatId: ids.chat }),
      ids.participant,
      false,
    );
  });

  it('accepts only images as profile pictures, and never scopes them to a chat', async () => {
    await expect(
      controller.generatePresignedUrl(ids.stranger, file, 'true'),
    ).rejects.toBeInstanceOf(BadRequestException);
    await controller.generatePresignedUrl(
      ids.stranger,
      { ...file, fileType: 'image/png', chatId: ids.chat },
      'true',
    );
    expect(generate).toHaveBeenCalledWith(
      expect.objectContaining({ chatId: undefined }),
      ids.stranger,
      true,
    );
  });

  it('holds a profile picture to a picture’s size, so "profile" is not a way to store files the plan would refuse', async () => {
    // A profile picture skips the plan's upload checks (it is not an upload to a chat), so it has its own small limit.
    await expect(
      controller.generatePresignedUrl(
        ids.stranger,
        { ...file, fileType: 'image/png', fileSize: 150 * 1024 * 1024 },
        'true',
      ),
    ).rejects.toBeInstanceOf(PayloadTooLargeException);
    expect(generate).not.toHaveBeenCalled();
    await controller.generatePresignedUrl(
      ids.stranger,
      { ...file, fileType: 'image/png', fileSize: 5 * 1024 * 1024 },
      'true',
    );
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it('holds one person to a day of upload addresses, counted when issued, so files uploaded and never recorded are held to it too', async () => {
    const w = world();
    planStore(w.mocks);
    const counted = new StorageController(
      { generatePresignedUploadUrl: generate } as unknown as StorageService,
      w.prisma,
    );
    // Profile pictures of 5 MB: no chat, no plan checks, so only the day's ceiling stands in the way.
    const picture = {
      ...file,
      fileType: 'image/png',
      fileSize: 5 * 1024 * 1024,
    };
    for (let i = 0; i < DAILY_UPLOAD_MEGABYTES / 5; i += 1)
      await counted.generatePresignedUrl(ids.stranger, picture, 'true');
    await expect(
      counted.generatePresignedUrl(ids.stranger, picture, 'true'),
    ).rejects.toMatchObject({ status: 429 });
    expect(generate).toHaveBeenCalledTimes(DAILY_UPLOAD_MEGABYTES / 5);
    // Someone else has their own day.
    await counted.generatePresignedUrl(ids.owner, picture, 'true');
  });

  it('explains a file that is too large', async () => {
    expect(
      await pipeErrors(GeneratePresignedUrlDto, {
        ...file,
        fileSize: 201 * 1024 * 1024,
      }),
    ).toContain('Files can be at most 200 MB.');
  });
});
