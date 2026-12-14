import { resolveAgentVisual, SWATCH_COLORS } from './visuals.js';

export { SWATCH_COLORS };

export const NODE_COLORS = {
  claude: '#22d3ee',
  codex: '#34d399',
  gemini: '#a78bfa',
  agy: '#fbbf24',
  user: '#f97316',
  system: '#94a3b8',
};

export const COMMAND_ITEMS = [
  { id: 'rt', cmd: '/rt', title: '圆桌脑暴 (RT-3)', desc: '全员盲发防锚定 → 交叉质询 → 扇入综合', tag: 'PROTOCOL' },
  { id: 'vote', cmd: '/vote', title: '独立投票 (VOTE)', desc: '各模型独立论证并自动计票表决', tag: 'PROTOCOL' },
  { id: 'sum', cmd: '/sum', title: '一键提炼总结', desc: '梳理当前讨论的共识、分歧与下一步', tag: 'ACTION' },
  { id: 'nodes', cmd: '/nodes', title: '接入 / 管理 CLI 与 API', desc: '手动新增、编辑、测试本地 CLI 或 HTTP API 模型', tag: 'CONNECT' },
  { id: 'brief', cmd: '/brief', title: '钉住背景 / 硬约束', desc: '置顶注入每轮上下文，长对话永不截断', tag: 'CONTEXT' },
  { id: 'preset', cmd: '/preset', title: '切换小队角色预设', desc: '架构评审 / 红蓝对抗 / 产品发散 / 均衡', tag: 'TEAM' },
  { id: 'perm', cmd: '/perm', title: '切换执行权限档位', desc: '只读 / 编辑文件 / 全自动放行命令', tag: 'SAFETY' },
];

export const AVATAR_PRESETS = ['🐱', '🦊', '🦉', '🐺', '🦁', '🐋', '🤖', '⚡', '🧠', '🔬', '🛡️', '🎯'];

export const EFFORT_LABELS = {
  auto: '自动 (默认)',
  none: '关闭思考',
  low: 'LOW · 轻量快速',
  medium: 'MEDIUM · 均衡',
  high: 'HIGH · 深度推理',
  xhigh: 'XHIGH · 极深',
  max: 'MAX · 极限思考',
};

export const API_QUICK_PRESETS = [
  { label: 'DeepSeek', adapter: 'openai-api', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-reasoner' },
  { label: 'OpenAI', adapter: 'openai-api', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o' },
  { label: '智谱 GLM', adapter: 'openai-api', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4-plus' },
  { label: 'Kimi', adapter: 'openai-api', baseUrl: 'https://api.moonshot.cn/v1', model: 'moonshot-v1-auto' },
  { label: 'Qwen', adapter: 'openai-api', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-max' },
  { label: 'OpenRouter', adapter: 'openai-api', baseUrl: 'https://openrouter.ai/api/v1', model: 'anthropic/claude-sonnet-4' },
  { label: 'Ollama 本地', adapter: 'openai-api', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:14b' },
  { label: 'Anthropic', adapter: 'anthropic-api', baseUrl: 'https://api.anthropic.com', model: 'claude-sonnet-4-5-20250929' },
];

export const PERM_META = {
  'read-only': { label: '🔒 只读', title: 'READ-ONLY', desc: '读文件 + 只读 Git 查询（安全默认）', cls: '' },
  edit: { label: '✎ 改文件', title: 'EDIT FILES', desc: '读写文件 + 只读 Git 查询（拦截任意 Shell）', cls: 'perm-edit' },
  full: { label: '⚡ 全自动', title: 'FULL AUTO', desc: '全放行：文件编辑 + Shell/Git 命令 + Skill', cls: 'perm-full' },
};

export const state = {
  sessionId: '',
  sessionTitle: '新讨论室',
  cwd: '',
  isBusy: false,
  activeProtocol: null,
  pinnedBrief: '',
  decisionLedger: null,
  totalTokens: 0,
  tokenBreakdown: [],
  tokenPopoverOpen: false,
  presets: [],
  config: null,
  effortOptionsByAdapter: {},
  messages: [],
  sessions: [],
  sessionFilter: '',
  renamingSessionId: null,
  doctorById: new Map(),
  activeTurns: new Map(),
  renderedMessageIds: new Set(),
  lastRenderedPhase: null,
  draftsBySession: new Map(),
  activeQuote: null,
  liveBayCompact: (() => {
    try {
      return localStorage.getItem('bs.liveCompact') === '1';
    } catch {
      return false;
    }
  })(),

  // Timeline search & filter
  searchOpen: false,
  searchQuery: '',
  searchType: 'all',
  searchAgentId: '',
  searchOnlyMatches: false,
  searchHits: [],
  searchHitIdx: -1,

  // Composer-First states
  composerMode: 'free', // 'free' | 'roundtable' | 'vote'
  voteOptions: ['方案 A', '方案 B'],
  activePopover: null, // 'mention' | 'command' | 'perm' | 'preset' | 'brief' | 'effort' | null
  popoverIndex: 0,
  mentionRange: null, // { start, end, query }
  lastWaveAgents: new Set(),
  lastFailureHint: null, // { text, needsFullPerm }
  pendingTargets: [],
  pingPongHit: false,

  // Node Studio state
  studioOpen: false,
  studioView: 'gallery', // 'gallery' | 'form'
  studioTab: 'cli', // 'cli' | 'api'
  studioEditingId: null,
  studioColor: '#22d3ee',
  studioEffort: 'auto',
  providersCatalog: [],
};

export const el = {
  workspace: document.getElementById('workspace'),
  drawerBackdrop: document.getElementById('drawer-backdrop'),
  btnToggleLeft: document.getElementById('btn-toggle-left'),
  btnToggleRight: document.getElementById('btn-toggle-right'),
  btnCloseInspector: document.getElementById('btn-close-inspector'),
  btnTimelineSearch: document.getElementById('btn-timeline-search'),
  btnSessionTitle: document.getElementById('btn-session-title'),
  btnCopySessionId: document.getElementById('btn-copy-session-id'),
  cwdDisplay: document.getElementById('cwd-display'),
  sseLed: document.getElementById('sse-led'),
  stateLabel: document.getElementById('state-label'),
  btnTokenBreakdown: document.getElementById('btn-token-breakdown'),
  tokenLabel: document.getElementById('token-label'),
  tokenPopover: document.getElementById('token-popover'),
  btnExport: document.getElementById('btn-export'),
  btnNewSession: document.getElementById('btn-new-session'),
  sessionSearch: document.getElementById('session-search'),
  sessionList: document.getElementById('session-list'),

  timelineSearchBar: document.getElementById('timeline-search-bar'),
  timelineSearchInput: document.getElementById('timeline-search-input'),
  timelineSearchCount: document.getElementById('timeline-search-count'),
  btnSearchPrev: document.getElementById('btn-search-prev'),
  btnSearchNext: document.getElementById('btn-search-next'),
  btnSearchClose: document.getElementById('btn-search-close'),
  timelineSearchFilters: document.getElementById('timeline-search-filters'),
  timelineSearchAgent: document.getElementById('timeline-search-agent'),
  timelineSearchOnly: document.getElementById('timeline-search-only'),

  stageBody: document.getElementById('stage-body'),
  timelineScroll: document.getElementById('timeline-scroll'),
  timeline: document.getElementById('timeline'),
  contextRibbon: document.getElementById('context-ribbon'),
  unreadJumpPill: document.getElementById('unread-jump-pill'),
  minimapRail: document.getElementById('minimap-rail'),
  minimapRailInner: document.getElementById('minimap-rail-inner'),
  minimapCanvas: document.getElementById('minimap-canvas'),
  minimapViewport: document.getElementById('minimap-viewport'),
  minimapLiveDots: document.getElementById('minimap-live-dots'),
  minimapTooltip: document.getElementById('minimap-tooltip'),

  liveBay: document.getElementById('live-bay'),
  liveBayTitle: document.getElementById('live-bay-title'),
  liveAsideBar: document.getElementById('live-aside-bar'),
  btnLiveCompact: document.getElementById('btn-live-compact'),
  liveCompactBar: document.getElementById('live-compact-bar'),
  liveGrid: document.getElementById('live-grid'),

  composerQuote: document.getElementById('composer-quote'),
  composerQuoteTitle: document.getElementById('composer-quote-title'),
  composerQuoteBody: document.getElementById('composer-quote-body'),
  btnClearQuote: document.getElementById('btn-clear-quote'),

  composerShell: document.getElementById('composer-shell'),
  mentionPopover: document.getElementById('mention-popover'),
  commandPopover: document.getElementById('command-popover'),
  permPopover: document.getElementById('perm-popover'),
  presetPopover: document.getElementById('preset-popover'),
  effortPopover: document.getElementById('effort-popover'),
  briefPopover: document.getElementById('brief-popover'),
  briefInput: document.getElementById('brief-input'),
  btnSaveBrief: document.getElementById('btn-save-brief'),
  btnClearBrief: document.getElementById('btn-clear-brief'),
  briefStrip: document.getElementById('brief-strip'),
  briefStripText: document.getElementById('brief-strip-text'),

  morphRt: document.getElementById('morph-rt'),
  rtRounds: document.getElementById('rt-rounds'),
  rtSynth: document.getElementById('rt-synth'),
  rtStrict: document.getElementById('rt-strict'),
  morphVote: document.getElementById('morph-vote'),
  voteChips: document.getElementById('vote-chips'),
  voteOptionInput: document.getElementById('vote-option-input'),

  msgInput: document.getElementById('msg-input'),
  nodePills: document.getElementById('node-pills'),
  btnOpenStudio: document.getElementById('btn-open-studio'),
  btnInspStudio: document.getElementById('btn-insp-studio'),
  btnCmdTrigger: document.getElementById('btn-cmd-trigger'),

  // Node Studio DOM
  studioBackdrop: document.getElementById('studio-backdrop'),
  btnCloseStudio: document.getElementById('btn-close-studio'),
  btnStudioNew: document.getElementById('btn-studio-new'),
  studioNodeList: document.getElementById('studio-node-list'),
  studioGallery: document.getElementById('studio-gallery'),
  templateGrid: document.getElementById('template-grid'),
  studioForm: document.getElementById('studio-form'),
  formBannerTitle: document.getElementById('form-banner-title'),
  btnBackGallery: document.getElementById('btn-back-gallery'),
  fAvatar: document.getElementById('f-avatar'),
  fAvatarGrid: document.getElementById('f-avatar-grid'),
  fName: document.getElementById('f-name'),
  fAliases: document.getElementById('f-aliases'),
  lockedIdentity: document.getElementById('locked-identity'),
  lockedProviderVal: document.getElementById('locked-provider-val'),
  lockedModelVal: document.getElementById('locked-model-val'),
  providerModelFields: document.getElementById('provider-model-fields'),
  fAdapter: document.getElementById('f-adapter'),
  fModel: document.getElementById('f-model'),
  fModelList: document.getElementById('f-model-list'),
  fEffortBar: document.getElementById('f-effort-bar'),
  fColors: document.getElementById('f-colors'),
  fColorHint: document.getElementById('f-color-hint'),
  secCli: document.getElementById('sec-cli'),
  secApi: document.getElementById('sec-api'),
  fCommand: document.getElementById('f-command'),
  fExtraArgs: document.getElementById('f-extra-args'),
  apiPresetsBar: document.getElementById('api-presets-bar'),
  fBaseUrl: document.getElementById('f-base-url'),
  fApiKey: document.getElementById('f-api-key'),
  btnToggleSecret: document.getElementById('btn-toggle-secret'),
  fRole: document.getElementById('f-role'),
  fEnabled: document.getElementById('f-enabled'),
  fTestResult: document.getElementById('f-test-result'),
  btnTestNode: document.getElementById('btn-test-node'),
  btnCloneNode: document.getElementById('btn-clone-node'),
  btnDeleteNode: document.getElementById('btn-delete-node'),
  btnSaveNode: document.getElementById('btn-save-node'),
  btnPermTrigger: document.getElementById('btn-perm-trigger'),
  permTriggerLabel: document.getElementById('perm-trigger-label'),
  btnBriefTrigger: document.getElementById('btn-brief-trigger'),
  btnForceSteer: document.getElementById('btn-force-steer'),
  btnPrimaryAction: document.getElementById('btn-primary-action'),

  // Inspector
  btnDoctor: document.getElementById('btn-doctor'),
  cfgPreset: document.getElementById('cfg-preset'),
  inspAgentRoles: document.getElementById('insp-agent-roles'),
  inspLedger: document.getElementById('insp-ledger'),
  btnPinLedger: document.getElementById('btn-pin-ledger'),
  btnClearLedger: document.getElementById('btn-clear-ledger'),
  cfgFallback: document.getElementById('cfg-fallback'),
  cfgHops: document.getElementById('cfg-hops'),
  cfgHopsVal: document.getElementById('cfg-hops-val'),
  telemetryLog: document.getElementById('telemetry-log'),
  btnClearLog: document.getElementById('btn-clear-log'),
  toastStack: document.getElementById('toast-stack'),
  presetsPopulated: false,
};

export function getNodeColor(id, fallbackMeta = null) {
  return resolveAgentVisual(id, fallbackMeta).color;
}

export function getNodeAvatar(id, fallbackMetaAvatar) {
  if (fallbackMetaAvatar) return fallbackMetaAvatar;
  return resolveAgentVisual(id).avatar || '';
}

export function formatTime(ts) {
  try {
    return new Date(ts).toLocaleTimeString('zh-CN', { hour12: false });
  } catch {
    return '';
  }
}

export function formatCompactSessionTime(ts) {
  try {
    const d = new Date(ts);
    const now = new Date();
    const sameDay =
      d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() &&
      d.getDate() === now.getDate();
    if (sameDay) {
      return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
    }
    return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  } catch {
    return '';
  }
}

export function escapeAttr(str) {
  return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
}

export function toast(text, level = 'info') {
  const node = document.createElement('div');
  node.className = `toast ${level === 'error' ? 'error' : ''}`;
  node.textContent = text;
  el.toastStack.appendChild(node);
  setTimeout(() => node.remove(), 4200);
}

export async function copyToClipboard(text, successMsg) {
  if (!text) return;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
    } else {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    if (successMsg) toast(successMsg);
  } catch {
    toast('复制失败，请检查浏览器剪贴板权限', 'error');
  }
}

export function pushTelemetry(text, kind = '') {
  const empty = el.telemetryLog?.querySelector('.log-empty');
  if (empty) empty.remove();
  if (!el.telemetryLog) return;
  const item = document.createElement('div');
  item.className = `log-item ${kind}`;
  item.textContent = `[${formatTime(Date.now())}] ${text}`;
  el.telemetryLog.prepend(item);
  while (el.telemetryLog.children.length > 60) {
    el.telemetryLog.lastElementChild?.remove();
  }
}

export async function apiFetch(url, options = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  if (!res.ok) {
    let errMsg = `HTTP ${res.status}`;
    try {
      const data = await res.json();
      if (data.error) errMsg = data.error;
    } catch {
      // ignore
    }
    throw new Error(errMsg);
  }
  const ct = res.headers.get('content-type') || '';
  return ct.includes('application/json') ? res.json() : res.text();
}

export function formatTokenCount(n) {
  const num = Number(n) || 0;
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}k`;
  return String(num);
}

export function computeTokenSummary(messages) {
  const buckets = new Map();
  let totalTokens = 0;

  for (const m of messages || []) {
    if (m.role !== 'agent') continue;
    const model = typeof m.meta?.model === 'string' && m.meta.model.trim() ? m.meta.model.trim() : '';
    const avatar = typeof m.meta?.avatar === 'string' && m.meta.avatar.trim() ? m.meta.avatar.trim() : '';
    const key = `${m.senderId}::${model}`;
    let entry = buckets.get(key);
    if (!entry) {
      entry = {
        key,
        senderId: m.senderId,
        senderName: m.senderName,
        avatar,
        model,
        turns: 0,
        inputTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0,
        totalTokens: 0,
        durationMs: 0,
        ttftSumMs: 0,
        ttftCount: 0,
        hasUsage: false,
      };
      buckets.set(key, entry);
    }
    entry.turns += 1;
    if (typeof m.meta?.durationMs === 'number') {
      entry.durationMs += m.meta.durationMs;
    }
    const diagTtft = m.meta?.diagnostics?.ttftMs;
    if (typeof diagTtft === 'number' && Number.isFinite(diagTtft)) {
      entry.ttftSumMs += diagTtft;
      entry.ttftCount += 1;
    }
    const u = m.meta?.usage;
    if (u) {
      const inp = typeof u.inputTokens === 'number' ? u.inputTokens : 0;
      const out = typeof u.outputTokens === 'number' ? u.outputTokens : 0;
      const think = typeof u.thinkingTokens === 'number' ? u.thinkingTokens : 0;
      const msgTotal = typeof u.totalTokens === 'number' ? u.totalTokens : inp + out;
      if (inp > 0 || out > 0 || think > 0 || msgTotal > 0) entry.hasUsage = true;
      entry.inputTokens += inp;
      entry.outputTokens += out;
      entry.thinkingTokens += think;
      entry.totalTokens += msgTotal;
      totalTokens += msgTotal;
    }
  }

  const byModel = [...buckets.values()]
    .map((entry) => ({
      ...entry,
      ...(entry.ttftCount > 0 ? { avgTtftMs: Math.round(entry.ttftSumMs / entry.ttftCount) } : {}),
    }))
    .sort((a, b) => b.totalTokens - a.totalTokens || b.durationMs - a.durationMs || b.turns - a.turns);
  return { totalTokens, byModel };
}

export function computePendingAgents() {
  const agents = state.config?.agents || [];
  return state.pendingTargets.map(id => agents.find(a => a.enabled && a.id === id)).filter(Boolean);
}
