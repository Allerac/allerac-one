import { getImageUploadService } from '@/app/services/image-upload';
import type { ChatImageAttachment } from './chat-request-parser';
import {
  InvalidImageAttachmentError,
  validateImageDataUri,
} from './image-attachment-validation';

export async function processChatImages(
  attachments?: ChatImageAttachment[],
): Promise<ChatImageAttachment[] | undefined> {
  if (!attachments?.length) return attachments;

  try {
    const uploadService = getImageUploadService();
    const processed: ChatImageAttachment[] = [];

    for (const image of attachments) {
      if (!image.url.startsWith('data:image/')) {
        processed.push(image);
        continue;
      }

      const validated = validateImageDataUri(image.url);
      if (!validated.ok) {
        throw new InvalidImageAttachmentError(validated.error);
      }

      const extension = validated.format === 'jpeg' ? 'jpg' : validated.format;
      const uploaded = await uploadService.upload(
        validated.buffer,
        `chat-image-${Date.now()}.${extension}`,
      );
      processed.push({ url: uploaded.publicUrl });
    }

    return processed;
  } catch (error: any) {
    if (error instanceof InvalidImageAttachmentError) {
      throw error;
    }
    console.warn('[ChatImageProcessor] Image upload failed:', error.message);
    return attachments;
  }
}
