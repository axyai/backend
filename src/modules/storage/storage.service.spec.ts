import { ConfigService } from '@nestjs/config';
import { StorageService } from './storage.service';
import type { WorkspaceQuotaService } from '../collaboration/workspace-quota.service';

/** A storage service with made-up credentials: signing happens locally, and nothing here sends a request. */
function signer() {
  return new StorageService(
    new ConfigService({
      BUCKET_ACCESS_KEY_ID: 'test-key',
      BUCKET_SECRET_ACCESS_KEY: 'test-secret',
      BUCKET_ENDPOINT_URL: 'https://bucket.invalid',
      BUCKET_NAME: 'test',
      BUCKET_ENV: 'test',
    }),
    {} as WorkspaceQuotaService,
  );
}

describe('upload addresses', () => {
  it('signs a recording’s upload address for the size declared and a short life, so the file cannot be swapped for a larger one after it is checked', async () => {
    const url = new URL(
      await signer().presignPut('test/recordings/a.webm', 'audio/webm', {
        bytes: 2_000_000,
        seconds: 15 * 60,
      }),
    );
    expect(url.searchParams.get('X-Amz-SignedHeaders')).toContain(
      'content-length',
    );
    expect(Number(url.searchParams.get('X-Amz-Expires'))).toBeLessThanOrEqual(
      15 * 60,
    );
  });

  it('signs a paper’s upload address for the size it was checked at', async () => {
    const storage = signer();
    jest.spyOn(storage, 'ensureRoom').mockResolvedValue([]);
    const { uploadUrl } = await storage.generatePresignedUploadUrl(
      {
        fileName: 'a.pdf',
        fileType: 'application/pdf',
        fileSize: 1234,
        chatId: '00000000-0000-4000-8000-000000000001',
      },
      'u',
    );
    expect(
      new URL(uploadUrl).searchParams.get('X-Amz-SignedHeaders'),
    ).toContain('content-length');
  });
});
