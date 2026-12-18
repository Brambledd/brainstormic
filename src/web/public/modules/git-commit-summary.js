function clipUtf16(text, maxUnits) {
  const s = String(text || '');
  if (s.length <= maxUnits) return s;
  let cut = maxUnits;
  if (cut > 0) {
    const code = s.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  }
  return s.slice(0, cut);
}

export function normalizeRepoPath(relPath) {
  return String(relPath || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

const MAX_SUBJECT_LEN = 46;

function smartTrimLength(text, maxLen = MAX_SUBJECT_LEN) {
  const s = String(text || '').trim().replace(/[。.;；:：,，、\s]+$/, '');
  if (s.length <= maxLen) return s;

  const seps = ['，', '；', '、', ',', ';', ' + ', ' · ', ' '];
  for (const sep of seps) {
    const idx = s.lastIndexOf(sep, maxLen);
    if (idx >= Math.max(10, Math.floor(maxLen * 0.45))) {
      return s.slice(0, idx).replace(/[。.;；:：,，、+·\s]+$/, '').trim();
    }
  }
  return `${clipUtf16(s, maxLen - 1).trimEnd()}…`;
}

const AREA_RULES = [
  { re: /^(?:src\/core\/git\/|src\/web\/git\.ts$|src\/web\/public\/modules\/git-)/i, label: 'Git 功能' },
  { re: /^(?:src\/web\/workspace-|src\/web\/public\/modules\/workspaces\.js$)/i, label: '多工作区' },
  { re: /^src\/adapters\//i, label: '模型适配器' },
  { re: /^(?:src\/core\/hooks\.ts$|scripts\/inbox-hook\.mjs$)/i, label: '步间 Hook' },
  { re: /^src\/core\/checkpoint\.ts$/i, label: '回合检查点' },
  { re: /^src\/core\/memory\.ts$/i, label: '项目记忆' },
  { re: /^src\/core\//i, label: '讨论室核心' },
  { re: /^src\/web\/public\//i, label: 'Web 界面' },
  { re: /^src\/web\//i, label: 'Web 服务' },
  { re: /^src\/cli\//i, label: 'CLI 终端' },
  { re: /^(?:tests\/|scripts\/e2e)/i, label: '自动化测试' },
  { re: /^(?:docs\/|[^/]+\.md$)/i, label: '项目文档' },
];

function classifyFileArea(relPath) {
  const norm = normalizeRepoPath(relPath);
  for (const rule of AREA_RULES) {
    if (rule.re.test(norm)) return rule.label;
  }
  const parts = norm.split('/').filter(Boolean);
  if (parts.length >= 2) {
    if ((parts[0] === 'packages' || parts[0] === 'apps' || parts[0] === 'src') && parts[1]) {
      return `${parts[1]} 模块`;
    }
    return `${parts[0]} 模块`;
  }
  const base = parts[0] || norm;
  return base.replace(/\.[^.]+$/, '') || base;
}

export function summarizeStagedFiles(files) {
  const list = Array.isArray(files) ? files : [];
  if (list.length === 0) return '';

  const allAdded = list.every((f) => f.kind === 'added');
  const allDeleted = list.every((f) => f.kind === 'deleted');
  const verb = allAdded ? '新增' : allDeleted ? '清理' : '更新';

  const areaCounts = new Map();
  for (const f of list) {
    const area = classifyFileArea(f.path);
    areaCounts.set(area, (areaCounts.get(area) || 0) + 1);
  }
  const secondaryAreas = new Set(['自动化测试', '项目文档']);
  const sortedAreas = [...areaCounts.entries()]
    .sort((a, b) => {
      const aSec = secondaryAreas.has(a[0]) ? 1 : 0;
      const bSec = secondaryAreas.has(b[0]) ? 1 : 0;
      if (aSec !== bSec) return aSec - bSec;
      return b[1] - a[1];
    })
    .map(([name]) => name);

  const primary = sortedAreas.slice(0, 2);
  if (primary.length === 1) {
    return smartTrimLength(`${verb}${/^[A-Za-z0-9]/.test(primary[0]) ? ' ' : ''}${primary[0]}`, MAX_SUBJECT_LEN);
  }
  return smartTrimLength(`${verb}${/^[A-Za-z0-9]/.test(primary[0]) ? ' ' : ''}${primary[0]}与${primary[1]}`, MAX_SUBJECT_LEN);
}

// A note describes a whole group. Both endpoints must match for every file.
export function buildCommitMessageSuggestion({ planFiles = [], messages = [], headCommittedAtMs = 0, lastCommitAtMs = 0 }) {
  const remaining = new Map(planFiles.map(f => [f.path, f]));
  const since = Math.max(headCommittedAtMs, lastCommitAtMs);
  const topics = new Set();
  for (let i = messages.length - 1; i >= 0 && remaining.size; i--) {
    const m = messages[i];
    if (m.role !== 'agent' || !(m.timestamp > since) || m.meta?.workspaceChanges?.attribution !== 'exclusive' ||
        !Array.isArray(m.meta.commitNotes)) continue;
    for (const note of m.meta.commitNotes) {
      if (typeof note?.summary !== 'string' || !note.summary.trim() || !Array.isArray(note.files) || !note.files.length) continue;
      const matches = note.files.every(file => {
        const staged = remaining.get(file?.path);
        return staged && !staged.oldPath && staged.headHash && staged.indexHash &&
          Array.isArray(file.before) && Array.isArray(file.after) &&
          file.before.includes(staged.headHash) && file.after.includes(staged.indexHash);
      });
      if (!matches) continue;
      topics.add(note.summary);
      for (const file of note.files) remaining.delete(file.path);
    }
  }
  const fallback = summarizeStagedFiles([...remaining.values()]);
  if (!topics.size) return { text: fallback, fromSession: false };
  const details = [...topics];
  if (fallback) details.push(fallback + '（' + remaining.size + ' 个文件）');
  const title = details.length === 1 ? details[0] : summarizeStagedFiles(planFiles);
  return { text: details.length === 1 ? title : title + '\n\n- ' + details.slice(0, 12).join('\n- '), fromSession: true };
}
