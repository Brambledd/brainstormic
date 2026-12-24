import { closeSync, fstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { MAX_IMAGES, MAX_IMAGE_BYTES, MAX_TOTAL_BYTES, parseImages, saveImages } from './images.js';
import type { MessageImage, VerificationEvidence, VerificationArtifactRef, VerificationMetricItem, VerificationCheckItem } from './types.js';

const LIMIT = 32 * 1024;
const PREFIX = 'BRAINSTORMIC_EVIDENCE_JSON:';
const clean = (v: unknown, max: number) =>
  typeof v === 'string' ? v.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, max) : '';

function artifactPath(cwd: string, path: string) {
  if (!path || path.length > 512 || /^[/\\]|[:\x00-\x1f]/.test(path) || path.split(/[/\\]/).includes('..')) return;
  try {
    const root = realpathSync(cwd);
    const absolute = realpathSync(resolve(root, path));
    const rel = relative(root, absolute);
    if (!rel || isAbsolute(rel) || /^\.\.(?:[/\\]|$)/.test(rel)) return;
    const stat = statSync(absolute);
    if (stat.isFile()) return { absolute, stat };
  } catch { /* Missing or unreadable artifacts never invalidate a command. */ }
}

export function sanitizeEvidence(value: unknown, cwd: string): VerificationEvidence | undefined {
  if (!value || typeof value !== 'object' || Buffer.byteLength(JSON.stringify(value)) > LIMIT) return;
  const raw = value as Record<string, unknown>;
  const metrics: VerificationMetricItem[] = [];
  const checks: VerificationCheckItem[] = [];
  const artifacts: VerificationArtifactRef[] = [];
  if (Array.isArray(raw.metrics)) for (const m of raw.metrics.slice(0, 16)) {
    const name = clean(m?.name, 80);
    if (name && Number.isFinite(m.value)) metrics.push({ name, value: m.value, unit: clean(m.unit, 24) || undefined });
  }
  if (Array.isArray(raw.checks)) for (const c of raw.checks.slice(0, 32)) {
    const name = clean(c?.name, 100);
    if (name && typeof c.ok === 'boolean') checks.push({ name, ok: c.ok, detail: clean(c.detail, 240) || undefined });
  }
  if (Array.isArray(raw.artifacts)) for (const a of raw.artifacts.slice(0, 8)) {
    if (typeof a?.path === 'string' && ['screenshot', 'file', 'log', 'report'].includes(a.kind) && artifactPath(cwd, a.path)) {
      artifacts.push({ kind: a.kind, path: a.path, label: clean(a.label, 100) || undefined });
    }
  }
  if (!metrics.length && !checks.length && !artifacts.length) return;
  return { ...(metrics.length && { metrics }), ...(checks.length && { checks }), ...(artifacts.length && { artifacts }) };
}

// Decode stdout separately from stderr. Keep the last valid record even when later logs overflow the excerpt.
export function evidenceCollector(cwd: string) {
  let pending = '';
  let latest: VerificationEvidence | undefined;
  function push(text: string) {
    const lines = (pending + text).split('\n');
    pending = lines.pop()!.slice(0, LIMIT + PREFIX.length + 2);
    for (const line of lines) {
      const prefix = line.startsWith(PREFIX) ? PREFIX : 'STORMIC_EVIDENCE_JSON:';
      if (!line.startsWith(prefix)) continue;
      const json = line.slice(prefix.length).replace(/\r$/, '');
      if (Buffer.byteLength(json) > LIMIT) continue;
      try { latest = sanitizeEvidence(JSON.parse(json), cwd) ?? latest; } catch { /* ordinary output */ }
    }
  }
  return { push, finish() { push('\n'); return latest; } };
}

export function evidenceSummary(e?: VerificationEvidence) {
  return [
    ...(e?.metrics ?? []).map(m => m.name + '=' + m.value + (m.unit || '')),
    ...(e?.checks ?? []).filter(c => !c.ok).map(c => '未通过 ' + c.name + (c.detail ? ' ' + c.detail : '')),
  ].join(' · ').slice(0, 600);
}

export function attachScreenshots(evidence: VerificationEvidence, cwd: string, root: string) {
  const images: MessageImage[] = [];
  let total = 0;
  const artifacts = evidence.artifacts?.map(a => {
    if (a.kind !== 'screenshot' || images.length >= MAX_IMAGES) return a;
    const ext = /\.(png|jpe?g|webp)$/i.exec(a.path)?.[1]?.toLowerCase();
    const file = ext && artifactPath(cwd, a.path);
    if (!file || file.stat.size > MAX_IMAGE_BYTES || total + file.stat.size > MAX_TOTAL_BYTES) return a;
    try {
      const fd = openSync(file.absolute, 'r');
      try {
        const st = fstatSync(fd);
        if (!st.isFile() || st.nlink !== 1 || st.dev !== file.stat.dev || st.ino !== file.stat.ino || st.size !== file.stat.size) return a;
        const bytes = Buffer.alloc(st.size);
        if (readSync(fd, bytes) !== st.size) return a;
        const mime = ext === 'jpg' ? 'jpeg' : ext;
        const [image] = saveImages(root, parseImages(['data:image/' + mime + ';base64,' + bytes.toString('base64')]));
        if (!image) return a;
        images.push(image);
        total += st.size;
        return { ...a, imageId: image.hash };
      } finally { closeSync(fd); }
    } catch { return a; }
  });
  return { evidence: { ...evidence, artifacts }, images };
}
