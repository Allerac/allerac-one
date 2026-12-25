jest.mock('@/app/services/image-upload', () => ({
  getImageUploadService: jest.fn(),
}));

import { getImageUploadService } from '@/app/services/image-upload';
import { processChatImages } from '@/app/services/chat/chat-image-processor';
import { InvalidImageAttachmentError } from '@/app/services/chat/image-attachment-validation';

const VALID_PNG_BASE64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]).toString('base64');

describe('processChatImages', () => {
  test('uploads valid data URIs and preserves public URLs', async () => {
    const upload = jest.fn().mockResolvedValue({ publicUrl: 'https://cdn/image.png' });
    (getImageUploadService as jest.Mock).mockReturnValue({ upload });

    await expect(processChatImages([
      { url: `data:image/png;base64,${VALID_PNG_BASE64}` },
      { url: 'https://example.com/existing.png' },
    ])).resolves.toEqual([
      { url: 'https://cdn/image.png' },
      { url: 'https://example.com/existing.png' },
    ]);
    expect(upload).toHaveBeenCalledWith(expect.any(Buffer), expect.stringMatching(/\.png$/));
  });

  test('falls back to original attachments when upload fails', async () => {
    (getImageUploadService as jest.Mock).mockReturnValue({
      upload: jest.fn().mockRejectedValue(new Error('offline')),
    });
    const attachments = [{ url: `data:image/png;base64,${VALID_PNG_BASE64}` }];

    await expect(processChatImages(attachments)).resolves.toBe(attachments);
  });

  test('rejects data URIs whose bytes do not match the declared image type', async () => {
    const upload = jest.fn();
    (getImageUploadService as jest.Mock).mockReturnValue({ upload });

    await expect(processChatImages([
      { url: 'data:image/png;base64,aGVsbG8=' },
    ])).rejects.toThrow(InvalidImageAttachmentError);
    expect(upload).not.toHaveBeenCalled();
  });
});
