import { ForbiddenException } from '@nestjs/common';
import {
  ACCOUNT_STORAGE_BYTES,
  WorkspaceQuotaService,
} from './workspace-quota.service';
import { fakePrisma } from '../../common/access/fake-prisma.testing-spec';

describe('the storage one account may keep', () => {
  it('adds up the papers, recordings, and attachments the person uploaded, trash included, and refuses past the ceiling', async () => {
    const { prisma, mocks } = fakePrisma();
    mocks.pDF.aggregate.mockResolvedValue({
      _sum: { file_size: ACCOUNT_STORAGE_BYTES - 300 },
    });
    mocks.recording.aggregate.mockResolvedValue({ _sum: { file_size: 100 } });
    mocks.file.aggregate.mockResolvedValue({ _sum: { size: 100 } });
    const quota = new WorkspaceQuotaService(prisma);
    await expect(quota.ensureAccountQuota('u', 100)).resolves.toBeUndefined();
    await expect(quota.ensureAccountQuota('u', 101)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    // Counted by who uploaded it, with no filter on the trash: a trashed file is still in the bucket.
    expect(mocks.pDF.aggregate).toHaveBeenCalledWith({
      where: { uploaded_by: 'u' },
      _sum: { file_size: true },
    });
    expect(mocks.recording.aggregate).toHaveBeenCalledWith({
      where: { created_by: 'u' },
      _sum: { file_size: true },
    });
  });

  it('counts an account with nothing stored as empty', async () => {
    const { prisma } = fakePrisma();
    await expect(
      new WorkspaceQuotaService(prisma).calculateAccountUsage('u'),
    ).resolves.toBe(0);
  });
});
