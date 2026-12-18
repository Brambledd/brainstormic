// Drag sources and OS file pickers may infer File.type from the extension.
// Use the image container itself for the preview and upload, without recompression.
export async function prepareImageFile(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const view = new DataView(bytes.buffer);
  const matches = (offset, text) => {
    for (let i = 0; i < text.length; i++) {
      if (bytes[offset + i] !== text.charCodeAt(i)) return false;
    }
    return true;
  };
  const image = (type, end) => {
    if (end > bytes.length) return null;
    return new Blob([bytes.subarray(0, end)], { type });
  };

  if (matches(0, '\x89PNG\r\n\x1a\n')) {
    // Walk chunk boundaries so an IEND inside compressed data cannot cut the file short.
    for (let pos = 8; pos + 12 <= bytes.length;) {
      const size = view.getUint32(pos);
      if (size === 0 && matches(pos + 4, 'IEND') && view.getUint32(pos + 8) === 0xae426082) {
        return image('image/png', pos + 12);
      }
      pos += size + 12;
    }
  } else if (matches(0, '\xff\xd8\xff')) {
    const end = jpegEnd(bytes, view);
    if (end) return image('image/jpeg', end);
  } else if (matches(0, 'RIFF') && matches(8, 'WEBP') &&
      ['VP8 ', 'VP8L', 'VP8X'].some(code => matches(12, code))) {
    const end = view.getUint32(4, true) + 8;
    if (end >= 20) return image('image/webp', end);
  }
  return null;
}

// Skip length-prefixed segments (including EXIF thumbnails). In scan data,
// FF 00 is an escaped byte and FF D0..D7 are restart markers.
function jpegEnd(bytes, view) {
  let pos = 2;
  let scanned = false;
  while (pos < bytes.length) {
    const marker = bytes.indexOf(0xff, pos);
    if (marker < 0 || marker + 1 >= bytes.length) return;
    const code = bytes[marker + 1];
    pos = marker + 2;
    if (code === 0xff) { pos--; continue; }
    if (code === 0 || code === 1 || (code >= 0xd0 && code <= 0xd7)) continue;
    if (code === 0xd9) return scanned ? pos : undefined;
    if (pos + 2 > bytes.length) return;
    const size = view.getUint16(pos);
    if (size < 2) return;
    if (code === 0xda) scanned = true;
    pos += size;
  }
}
