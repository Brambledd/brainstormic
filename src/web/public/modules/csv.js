// The reader limits input to 512 KiB. Also bound very short records and wide rows.
const MAX_ROWS = 50000;
const MAX_COLUMNS = 256;

export function decodePreviewText(bytes, { csv = false, truncated = false } = {}) {
  let encodings = ['UTF-8'];
  if (csv) {
    const [a, b, c] = new Uint8Array(bytes, 0, Math.min(3, bytes.byteLength));
    if (a === 0xff && b === 0xfe) encodings = ['UTF-16LE'];
    else if (a === 0xfe && b === 0xff) encodings = ['UTF-16BE'];
    else if (!(a === 0xef && b === 0xbb && c === 0xbf)) encodings.push('GB18030');
  }
  for (const encoding of encodings) {
    try {
      const text = new TextDecoder(encoding, { fatal: true }).decode(bytes, { stream: truncated });
      if (!text || text.includes('\0')) return null;
      return { text, encoding };
    } catch { /* An explicit BOM is authoritative. Otherwise try the next encoding. */ }
  }
  return null;
}

function headerDelimiter(text) {
  let quoted = false;
  let fallback = ',';
  for (const char of text) {
    if (char === '"') quoted = !quoted;
    if (quoted) continue;
    if (char === '\n' || char === '\r') break;
    if (char === ',') return ',';
    if (char === ';' || char === '\t') fallback = char;
  }
  return fallback;
}

export function parseCsv(text, { tsv = false, truncated = false } = {}) {
  const directive = !tsv && /^sep=([,;\t])(?:\r\n?|\n)/i.exec(text);
  const delimiter = tsv ? '\t' : directive ? directive[1] : headerDelimiter(text.replace(/^[\r\n]+/, ''));
  const records = [];
  let width = 0;
  let pos = directive ? directive[0].length : 0;
  let row = [];
  let clipped = false;
  while (pos <= text.length) {
    const ch = text[pos];
    if (!row.length && (ch === '\r' || ch === '\n')) {
      pos++;
      continue;
    }
    if (!row.length && (pos === text.length || records.length > MAX_ROWS)) break;

    let value;
    if (ch === '"') {
      const start = ++pos;
      let end = text.indexOf('"', start);
      while (end !== -1 && text[end + 1] === '"') end = text.indexOf('"', end + 2);
      if (end === -1) {
        if (truncated) break;
        return { error: '引号未闭合，已显示原文' };
      }
      value = text.slice(start, end).replaceAll('""', '"');
      pos = end + 1;
      while (text[pos] === ' ') pos++;
      if (pos < text.length && ![delimiter, '\n', '\r'].includes(text[pos])) {
        return { error: '引号后有多余字符，已显示原文' };
      }
    } else {
      const start = pos;
      while (pos < text.length && text[pos] !== delimiter && text[pos] !== '\r' && text[pos] !== '\n') pos++;
      value = text.slice(start, pos);
    }
    // A byte boundary is not a record boundary, even outside quoted fields.
    if (truncated && pos === text.length) break;
    if (row.length < MAX_COLUMNS) row.push(value);
    else clipped = true;
    if (text[pos++] !== delimiter) {
      records.push(row);
      width = Math.max(width, row.length);
      row = [];
    }
  }
  if (!records.length) return { error: '没有完整记录，已显示原文' };
  const header = records.shift();
  const limits = [];
  if (pos < text.length && records.length === MAX_ROWS) limits.push('前 ' + MAX_ROWS + ' 行');
  if (clipped) limits.push('前 ' + MAX_COLUMNS + ' 列');
  return { header, rows: records, width, limits };
}

const decimal = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
const collator = new Intl.Collator('zh-CN', { numeric: true });

// Sort indices so row numbers, raw text and equal-key ordering always refer to the source.
export function csvOrder(rows, column, direction) {
  const order = Array.from(rows.keys());
  if (!direction) return order;
  const keys = rows.map(row => row[column]?.trim() ?? '');
  // Integer identifiers often exceed the precision of a JavaScript Number.
  let values;
  if (keys.every(key => !key || /^[+-]?\d+$/.test(key))) values = keys.map(BigInt);
  else if (keys.every(key => !key || (decimal.test(key) && Number.isFinite(Number(key))))) {
    values = keys.map(Number);
  }
  return order.sort((a, b) => {
    const x = keys[a], y = keys[b];
    if (!x || !y) return Number(!x) - Number(!y);
    return direction * (values ? Number(values[a] - values[b]) : collator.compare(x, y));
  });
}
