import { uploadReviewImages } from '@/features/reviews/api/reviewsApi';
import {
  normalizeReviewImagePaths,
  REVIEW_IMAGE_MAX_BYTES,
  ReviewValidationError,
  validateReviewImageFiles,
} from '@/features/reviews/validation';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

jest.mock('@/lib/supabase', () => ({ supabase: { storage: { from: jest.fn() } } }));

const providerId = '7bf39fa3-2c3e-4248-8ef4-6377274e44d1';
const storagePath = `${providerId}/9aef6b9e-7d7f-4f63-975d-1c1266e5d7c3.jpg`;

describe('review image backend contract', () => {
  const challenge = { actionId: '4380eb01-addb-4de4-a6a4-4164c6d6b5c3', actionToken: 'a'.repeat(43) };
  const fetchMock = jest.fn();
  const originalFetch = global.fetch;

  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ imagePath: storagePath }) });
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  afterAll(() => {
    global.fetch = originalFetch;
  });

  test('validates the complete selection before uploading any file', async () => {
    const validFile = new File(['image'], 'photo.jpg', { type: 'image/jpeg' });
    const tooManyFiles = Array.from({ length: 5 }, () => validFile);

    await expect(uploadReviewImages(challenge, tooManyFiles)).rejects.toBeInstanceOf(
      ReviewValidationError,
    );
    expect(fetchMock).not.toHaveBeenCalled();

    expect(() => validateReviewImageFiles([
      new File(['image'], 'photo.gif', { type: 'image/gif' }),
    ])).toThrow('JPEG, PNG, or WebP');
    expect(() => validateReviewImageFiles([
      new File([new Uint8Array(REVIEW_IMAGE_MAX_BYTES + 1)], 'large.png', { type: 'image/png' }),
    ])).toThrow('5 MiB');
  });

  test('uploads each photo through the server with the approved action', async () => {
    const file = new File(['image'], 'original-name.jpeg', { type: 'image/jpeg' });

    await expect(uploadReviewImages(challenge, [file, file])).resolves.toEqual([storagePath, storagePath]);
    expect(fetchMock.mock.calls.map(([url, init]) => [url, init.headers['X-Review-Photo-Index']])).toEqual([
      ['/bot/verify/review/photo', '0'],
      ['/bot/verify/review/photo', '1'],
    ]);
    expect(fetchMock.mock.calls[0][1].headers).toMatchObject({
      'X-Verification-Action-Id': challenge.actionId,
      'X-Verification-Action-Token': challenge.actionToken,
    });
  });

  test('gives browsers no direct upload access to the review bucket', () => {
    const read = (file: string) => readFileSync(resolve(process.cwd(), file), 'utf8');
    expect(read('supabase/migrations/20261224220000_server_only_review_photos.sql'))
      .toMatch(/DROP POLICY IF EXISTS "Public can upload review images" ON storage\.objects/);
    expect(read('database/reviews_setup.sql')).not.toMatch(/CREATE POLICY "Public can upload/);
  });

  test('rejects foreign, duplicate, malformed, or excessive metadata paths', () => {
    expect(normalizeReviewImagePaths(providerId, [storagePath])).toEqual([storagePath]);
    expect(() => normalizeReviewImagePaths(providerId, [storagePath, storagePath]))
      .toThrow('unique');
    expect(() => normalizeReviewImagePaths(providerId, [
      `4380eb01-addb-4de4-a6a4-4164c6d6b5c3/9aef6b9e-7d7f-4f63-975d-1c1266e5d7c3.jpg`,
    ])).toThrow('provider/image path');
    expect(() => normalizeReviewImagePaths(providerId, [
      `${providerId}/9aef6b9e-7d7f-4f63-975d-1c1266e5d7c3.gif`,
    ])).toThrow('allowed extension');
  });

  test('keeps the migration compatible with clients that omit image paths', () => {
    const migrationSql = readFileSync(
      resolve(process.cwd(), 'supabase/migrations/20260802213000_provider_review_images.sql'),
      'utf8',
    );
    const canonicalSql = readFileSync(
      resolve(process.cwd(), 'database/reviews_setup.sql'),
      'utf8',
    );
    const defaultImagePaths = /p_image_paths\s+TEXT\[\]\s+DEFAULT\s+ARRAY\[\]::TEXT\[\]/i;

    expect(migrationSql).toMatch(defaultImagePaths);
    expect(canonicalSql).toMatch(defaultImagePaths);
  });
});
