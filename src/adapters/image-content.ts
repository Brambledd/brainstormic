import type { AdapterInvokeRequest } from '../core/types.js';

type Images = NonNullable<AdapterInvokeRequest['images']>;

export function anthropicContent(text: string, images: Images) {
  return [
    ...images.map(image => ({
      type: 'image',
      source: { type: 'base64', media_type: image.mime, data: image.bytes.toString('base64') },
    })),
    { type: 'text', text },
  ];
}

export function openAiContent(text: string, images: Images) {
  return [
    ...images.map(image => ({
      type: 'image_url', image_url: { url: 'data:' + image.mime + ';base64,' + image.bytes.toString('base64') },
    })),
    { type: 'text', text },
  ];
}

export function withImages(
  messages: { role: string; content: string }[], images: Images | undefined,
  render: (text: string, images: Images) => unknown[],
) {
  if (!images?.length) return messages;
  const last = messages.at(-1);
  if (last?.role !== 'user') throw new Error('图片缺少对应的用户消息。');
  return [...messages.slice(0, -1), { role: 'user', content: render(last.content, images) }];
}
