import { createHash } from 'node:crypto';
import { z } from 'zod';

export const imageLimits = { maxImages: 4, maxBytes: 2 * 1024 * 1024, maxRequestBytes: 12 * 1024 * 1024 } as const;
const mediaTypeSchema = z.enum(['image/png', 'image/jpeg', 'image/webp']);
export const imageSchema = z
  .object({
    mediaType: mediaTypeSchema,
    data: z
      .string()
      .min(4)
      .max(4 * Math.ceil(imageLimits.maxBytes / 3))
      .regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u),
  })
  .strict()
  .superRefine((image, ctx) => {
    const bytes = Buffer.from(image.data, 'base64');
    const matches =
      image.mediaType === 'image/png'
        ? bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
        : image.mediaType === 'image/jpeg'
          ? bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
          : bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
    if (!matches || bytes.length > imageLimits.maxBytes || bytes.toString('base64') !== image.data)
      ctx.addIssue({ code: 'custom', message: '图片内容、格式或大小无效', path: ['data'] });
  });
export const imagesSchema = z.array(imageSchema).max(imageLimits.maxImages).default([]);
export type InputImage = z.infer<typeof imageSchema>;
export class ImageInputError extends Error {
  constructor(public code: 'IMAGE_UNSUPPORTED_ROUTE' | 'INVALID_IMAGE_INPUT' | 'IMAGE_LIMIT_EXCEEDED') {
    super(code);
  }
}
export function imageSummary(images: InputImage[]) {
  return {
    count: images.length,
    images: images.map(image => {
      const bytes = Buffer.from(image.data, 'base64');
      return {
        mediaType: image.mediaType,
        bytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      };
    }),
  };
}
export function imageContent(text: string, images: InputImage[]) {
  if (!images.length) return text;
  return [
    { type: 'text' as const, text },
    ...images.map(image => ({
      type: 'image' as const,
      image: `data:${image.mediaType};base64,${image.data}`,
      mimeType: image.mediaType,
    })),
  ];
}

// Validate both Studio's file parts and the provider's serialized image_url parts.
// Only inline bytes are accepted: application input never authorizes fetching a remote URL.
export function messageImages(value: unknown): InputImage[] {
  const images: InputImage[] = [];
  function add(data: unknown, mediaType?: unknown) {
    if (typeof data !== 'string') throw new ImageInputError('INVALID_IMAGE_INPUT');
    const matched = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/u.exec(data);
    const parsed = imageSchema.safeParse(
      matched ? { mediaType: mediaType ?? matched[1], data: matched[2] } : { mediaType, data },
    );
    if (!parsed.success || (matched && mediaType && mediaType !== matched[1]))
      throw new ImageInputError('INVALID_IMAGE_INPUT');
    images.push(parsed.data);
    if (images.length > imageLimits.maxImages) throw new ImageInputError('IMAGE_LIMIT_EXCEEDED');
  }
  function visit(node: unknown) {
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    if (!node || typeof node !== 'object') return;
    const part = node as Record<string, unknown>;
    if (part.type === 'image_url') {
      const source = part.image_url;
      add(source && typeof source === 'object' ? (source as Record<string, unknown>).url : source);
    } else if (part.type === 'file') add(part.data ?? part.url, part.mimeType ?? part.mediaType);
    else if (part.type === 'image') add(part.image, part.mimeType ?? part.mediaType);
    else if (part.type === 'input_audio' || part.type === 'video_url') throw new ImageInputError('INVALID_IMAGE_INPUT');
    else if (part.contentType && part.url) add(part.url, part.contentType);
    for (const key of ['messages', 'content', 'parts', 'experimental_attachments']) if (part[key]) visit(part[key]);
  }
  visit(value);
  return images;
}
