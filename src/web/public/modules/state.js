import { resolveAgentVisual, SWATCH_COLORS } from './visuals.js';

export { SWATCH_COLORS };

const environmentParams = new URLSearchParams(globalThis.location?.hash?.slice(1));
export const wslId = environmentParams.get('wsl');
export const distro = wslId !== null ? environmentParams.get('distro') || 'WSL' : globalThis.desktopEnvironment?.distro;
export const storagePrefix = distro ? 'wsl.' + distro + '.' : '';

export const COMMAND_ITEMS = [
  { id: 'rt', cmd: '/rt', title: '圆桌脑暴', desc: '全员盲发防锚定 → 交叉质询 → 扇入综合', group: '讨论' },
  { id: 'vote', cmd: '/vote', title: '独立投票', desc: '各模型独立论证并自动计票表决', group: '讨论' },
  { id: 'workflow', cmd: '/workflow', title: '工作流', desc: '搭建顺序与并行分支，汇集回答或交给成员综合', group: '讨论' },
  { id: 'mail', cmd: '/mail', title: '跨室消息', desc: '通知同工作区的其他讨论室，或请求一位成员回答', group: '会话' },
  { id: 'sum', cmd: '/sum', title: '总结本次讨论', desc: '梳理当前讨论的共识、分歧与下一步', group: '会话' },
  { id: 'map', cmd: '/map', title: '分叉地图', desc: '查看会话分支，参考其他分支的新增对话', group: '会话' },
  { id: 'brief', cmd: '/brief', title: '管理视野', desc: '讨论背景、硬约束、项目记忆、历史窗口与成员线程', group: '上下文' },
  { id: 'compact', cmd: '/compact', title: '压缩会话历史', desc: '全室重建上下文，最多 4 批加 1 次合并，保留全部原文', group: '上下文' },
  { id: 'recall', cmd: '/recall', title: '按序号补读', desc: '空闲时输入 /recall @成员 #12 #15 和问题，最多补读 4 条', group: '上下文' },
  { id: 'handoff', cmd: '/handoff', title: '单成员交接', desc: '/handoff @成员 本轮任务，成功后仅切换该成员的原生会话', group: '上下文' },
  { id: 'verify', cmd: '/verify', title: '运行验证', desc: '执行 typecheck/test 等白名单验证并锚定讨论证据', group: '工程' },
  { id: 'git', cmd: '/git', title: 'Git 审查与本地提交', desc: '查看仓库变更、本轮快照、引用差异并提交暂存区', group: '工程' },
  { id: 'nodes', cmd: '/nodes', title: '智能体管理', desc: '添加智能体、编辑角色或测试连接', group: '成员与权限' },
  { id: 'preset', cmd: '/preset', title: '选择角色预设', desc: '架构评审 / 红蓝对抗 / 产品发散 / 均衡', group: '成员与权限' },
  { id: 'perm', cmd: '/perm', title: '切换执行权限档位', desc: '只读 / 编辑文件 / 全自动放行命令', group: '成员与权限' },
];

export const EFFORT_LABELS = {
  auto: '自动 (默认)',
  none: '关闭思考',
  low: 'LOW · 轻量快速',
  medium: 'MEDIUM · 均衡',
  high: 'HIGH · 深度推理',
  xhigh: 'XHIGH · 极深',
  max: 'MAX · 极限思考',
  ultra: 'ULTRA · 自动分派多智能体任务',
  persistent: 'PERSISTENT · 持续处理长任务',
};

export function effortOptions(adapter, model) {
  const caps = adapter === 'codex' && Object.hasOwn(state.codexModels, model) ? state.codexModels[model] : null;
  return caps?.efforts || state.effortOptionsByAdapter?.[adapter] || ['auto'];
}

export function renderCodexSpeed(container, model, tier = 'auto', save) {
  const legacy = !Object.keys(state.codexModels).length;
  const supported = !legacy && (!Object.hasOwn(state.codexModels, model) || state.codexModels[model].fast);
  container.classList.add('codex-speed');
  container.innerHTML = `
    <div class="codex-speed-row">
      <button type="button" role="switch" aria-label="Fast 快速模式">
        Fast 快速模式 <span class="fast-track" aria-hidden="true"></span>
      </button>
      <button type="button" class="mini-link">跟随 Codex</button>
    </div>
    <div class="codex-speed-note"></div>`;
  const toggle = container.querySelector('[role="switch"]');
  const reset = container.querySelector('.mini-link');
  const note = container.querySelector('.codex-speed-note');
  note.id = container.id + '-note';
  toggle.setAttribute('aria-describedby', note.id);
  toggle.disabled = !supported;
  note.textContent = legacy ? '重启 Brainstormic 服务后可切换快速模式。'
    : !supported ? '此模型不支持快速模式。'
    : 'Fast 会增加用量。切换后下轮新开线程，保留讨论室历史。';

  function show(value) {
    container.dataset.tier = value;
    toggle.setAttribute('aria-checked', String(value === 'fast'));
    reset.hidden = !supported;
    reset.disabled = value === 'auto';
    reset.textContent = value === 'auto' ? '跟随 Codex' : '恢复跟随 Codex';
  }
  async function change(next) {
    if (container.hasAttribute('aria-busy')) return;
    const previous = container.dataset.tier;
    show(next);
    if (!save) return;
    container.setAttribute('aria-busy', 'true');
    try {
      await save(next);
    } catch (err) {
      show(previous);
      toast(err.message, 'error');
    } finally {
      container.removeAttribute('aria-busy');
    }
  }
  show(!supported && tier === 'fast' ? 'auto' : tier);
  toggle.addEventListener('click', () => change(container.dataset.tier === 'fast' ? 'default' : 'fast'));
  reset.addEventListener('click', () => {
    toggle.focus({ preventScroll: true });
    void change('auto');
  });
}

export const PERM_META = {
  'read-only': { label: '只读', title: 'READ-ONLY', desc: '读文件 + 只读 Git 查询（安全默认）', cls: '' },
  edit: { label: '改文件', title: 'EDIT FILES', desc: '读写文件 + 只读 Git 查询（拦截任意 Shell）', cls: 'perm-edit' },
  full: { label: '全自动', title: 'FULL AUTO', desc: '全放行：文件编辑 + Shell/Git 命令 + Skill', cls: 'perm-full' },
};

export const state = {
  workspaceId: '',
  workspaceName: '',
  workspaceDisplayPath: '',
  isStartupWorkspace: true,
  workspaceAvailability: 'ready',
  workspaceAvailabilityReason: '',
  removedWorkspace: null,
  epoch: 0,
  workspacesEnabled: false,
  worktreesEnabled: false,
  localCliToolsEnabled: false,
  phoneLink: null,
  registryRevision: 0,
  workspaces: [],
  executionRootId: 'primary',
  executionAvailable: true,
  executionUnavailableReason: '',
  worktree: null,
  worktrees: [],
  sessionsByWorkspace: new Map(),
  sessionId: '',
  sessionTitle: '新讨论室',
  cwd: '',
  isBusy: false,
  backgroundSessions: false,
  waitingForWorkspace: false,
  waitingInfo: null,
  workspaceConcurrency: 'shared',
  concurrency: null,
  concurrencyExpanded: false,
  activeProtocol: null,
  workflowProgress: null,
  goal: {},
  goalExpanded: false,
  goalTab: 'board',
  goalOpenDiffExpId: null,
  goalDiffText: '',
  dismissedGoalBarId: null,
  pinnedBrief: '',
  verifiers: [],
  compaction: null,
  projectMemory: { content: '', enabled: true, truncated: false, path: '' },
  decisionLedger: null,
  totalTokens: 0,
  tokenBreakdown: [],
  tokenPopoverOpen: false,
  nativeSessions: {},
  presets: [],
  config: null,
  roomMemberIds: null,
  hasExplicitMembers: false,
  lastNewSessionMemberIds: (() => {
    try {
      const raw = localStorage.getItem(storagePrefix + 'bs.lastRoomMembers');
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.filter((id) => typeof id === 'string') : null;
    } catch {
      return null;
    }
  })(),
  effortOptionsByAdapter: {},
  codexModels: {},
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
  activePopover: null, // 'mention' | 'command' | 'members' | 'perm' | 'brief' | 'effort' | null
  popoverIndex: 0,
  mentionRange: null, // { start, end, query }
  pendingTargets: [],
  pingPongHit: false,

  // Node Studio state
  studioOpen: false,
  studioView: 'gallery', // 'gallery' | 'form'
  studioEditingId: null,
  studioColor: '',
  studioEffort: 'auto',
  providersCatalog: [],

  // Right rail & Git state
  rightPanelMode: 'closed', // 'closed' | 'inspector' | 'git'
  lastInspectorOpen: false,
  git: {
    remote: null,
    pushRemote: null,
    supported: false,
    status: null,
    loading: false,
    error: null,
    staleNotice: null,
    lastCommitSuccess: null,
    lastPushSuccess: null,
    tab: 'repo', // 'repo' | 'turn'
    turnSnapshot: null,
    activePlan: null,
    activePushPlan: null,
    commitDraftBySession: new Map(),
    commitDraftSourceBySession: new Map(),
    lastCommitAtBySession: new Map(),
    busyOp: false,
  },
};

export const el = {
  workspace: document.getElementById('workspace'),
  drawerBackdrop: document.getElementById('drawer-backdrop'),
  btnToggleLeft: document.getElementById('btn-toggle-left'),
  btnToggleRight: document.getElementById('btn-toggle-right'),
  btnCloseInspector: document.getElementById('btn-close-inspector'),
  btnToggleGit: document.getElementById('btn-toggle-git'),
  gitBranchName: document.getElementById('git-branch-name'),
  gitBranchCount: document.getElementById('git-branch-count'),
  gitRail: document.getElementById('git-rail'),
  btnGitRefresh: document.getElementById('btn-git-refresh'),
  btnCloseGit: document.getElementById('btn-close-git'),
  gitRailBranchName: document.getElementById('git-rail-branch-name'),
  gitRailUpstream: document.getElementById('git-rail-upstream'),
  gitRailScope: document.getElementById('git-rail-scope'),
  gitTabRepo: document.getElementById('git-tab-repo'),
  gitTabTurn: document.getElementById('git-tab-turn'),
  gitBannerArea: document.getElementById('git-banner-area'),
  gitFilesList: document.getElementById('git-files-list'),
  gitFootHint: document.getElementById('git-foot-hint'),
  btnGitPrimary: document.getElementById('btn-git-primary'),
  btnGitPush: document.getElementById('btn-git-push'),
  gitDialog: document.getElementById('git-dialog'),
  gitDialogTitle: document.getElementById('git-dialog-title'),
  gitDialogContext: document.getElementById('git-dialog-context'),
  btnGitDialogClose: document.getElementById('btn-git-dialog-close'),
  gitDialogBody: document.getElementById('git-dialog-body'),
  gitDialogFoot: document.getElementById('git-dialog-foot'),
  btnTimelineSearch: document.getElementById('btn-timeline-search'),
  btnSessionTitle: document.getElementById('btn-session-title'),
  btnCopySessionId: document.getElementById('btn-copy-session-id'),
  btnEnvPill: document.getElementById('btn-env-pill'),
  btnPhonePill: document.getElementById('btn-phone-pill'),
  sseLed: document.getElementById('sse-led'),
  stateLabel: document.getElementById('state-label'),
  btnTokenBreakdown: document.getElementById('btn-token-breakdown'),
  tokenLabel: document.getElementById('token-label'),
  tokenPopover: document.getElementById('token-popover'),
  btnExport: document.getElementById('btn-export'),
  btnNewSession: document.getElementById('btn-new-session'),
  newSessionPopover: document.getElementById('new-session-popover'),
  sessionSearch: document.getElementById('session-search'),
  sessionList: document.getElementById('session-list'),
  btnWorkspaces: document.getElementById('btn-workspaces'),
  wsRecoveryBanner: document.getElementById('ws-recovery-banner'),
  concurrencyStrip: document.getElementById('concurrency-strip'),
  goalSupervisorBar: document.getElementById('goal-supervisor-bar'),
  wsDialog: document.getElementById('ws-dialog'),
  wsDialogTitle: document.getElementById('ws-dialog-title'),
  wsDialogContext: document.getElementById('ws-dialog-context'),
  btnWsDialogClose: document.getElementById('btn-ws-dialog-close'),
  wsDialogBody: document.getElementById('ws-dialog-body'),
  wsDialogFoot: document.getElementById('ws-dialog-foot'),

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
  membersPopover: document.getElementById('members-popover'),
  permPopover: document.getElementById('perm-popover'),
  verifyPopover: document.getElementById('verify-popover'),
  effortPopover: document.getElementById('effort-popover'),
  healthPopover: document.getElementById('health-popover'),
  briefPopover: document.getElementById('brief-popover'),
  briefInput: document.getElementById('brief-input'),
  btnSaveBrief: document.getElementById('btn-save-brief'),
  btnClearBrief: document.getElementById('btn-clear-brief'),
  briefStrip: document.getElementById('brief-strip'),
  briefStripText: document.getElementById('brief-strip-text'),

  morphRt: document.getElementById('morph-rt'),
  rtRounds: document.getElementById('rt-rounds'),
  rtSynth: document.getElementById('rt-synth'),
  rtVerifier: document.getElementById('rt-verifier'),
  rtStrict: document.getElementById('rt-strict'),
  morphVote: document.getElementById('morph-vote'),
  voteChips: document.getElementById('vote-chips'),
  voteOptionInput: document.getElementById('vote-option-input'),

  msgInput: document.getElementById('msg-input'),
  nodePills: document.getElementById('node-pills'),
  btnOpenStudio: document.getElementById('btn-open-studio'),
  btnManageAgents: document.getElementById('btn-manage-agents'),
  agentCount: document.getElementById('agent-count'),
  btnCmdTrigger: document.getElementById('btn-cmd-trigger'),

  // Node Studio DOM
  studioMain: document.getElementById('studio-main'),
  studioBackdrop: document.getElementById('studio-backdrop'),
  btnCloseStudio: document.getElementById('btn-close-studio'),
  btnStudioNew: document.getElementById('btn-studio-new'),
  studioNodeList: document.getElementById('studio-node-list'),
  studioGallery: document.getElementById('studio-gallery'),
  btnRefreshProviders: document.getElementById('btn-refresh-providers'),
  templateGrid: document.getElementById('template-grid'),
  studioForm: document.getElementById('studio-form'),
  formBannerTitle: document.getElementById('form-banner-title'),
  btnBackGallery: document.getElementById('btn-back-gallery'),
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
  fCodexSpeed: document.getElementById('f-codex-speed'),
  fColors: document.getElementById('f-colors'),
  fColorHint: document.getElementById('f-color-hint'),
  secCli: document.getElementById('sec-cli'),
  secApi: document.getElementById('sec-api'),
  fCommand: document.getElementById('f-command'),
  btnBrowseCli: document.getElementById('btn-browse-cli'),
  cliAssistBox: document.getElementById('cli-assist-box'),
  fExtraArgs: document.getElementById('f-extra-args'),
  fHookBox: document.getElementById('f-hook-box'),
  fInstallHooksWrap: document.getElementById('f-install-hooks-wrap'),
  fInstallHooks: document.getElementById('f-install-hooks'),
  fInstallHooksLabel: document.getElementById('f-install-hooks-label'),
  fHookNote: document.getElementById('f-hook-note'),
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
  doctorResults: document.getElementById('doctor-results'),
  presetPreview: document.getElementById('preset-preview'),
  presetDescription: document.getElementById('preset-description'),
  btnApplyPreset: document.getElementById('btn-apply-preset'),
  btnCancelPreset: document.getElementById('btn-cancel-preset'),
  btnDoctor: document.getElementById('btn-doctor'),
  cfgPreset: document.getElementById('cfg-preset'),
  inspLedger: document.getElementById('insp-ledger'),
  btnPromoteLedger: document.getElementById('btn-promote-ledger'),
  btnPinLedger: document.getElementById('btn-pin-ledger'),
  btnClearLedger: document.getElementById('btn-clear-ledger'),
  chkProjectMemory: document.getElementById('chk-project-memory'),
  btnEditMemory: document.getElementById('btn-edit-memory'),
  inspMemory: document.getElementById('insp-memory'),
  memoryEditor: document.getElementById('memory-editor'),
  memoryTextarea: document.getElementById('memory-textarea'),
  btnCancelMemory: document.getElementById('btn-cancel-memory'),
  btnSaveMemory: document.getElementById('btn-save-memory'),
  inspVerifiers: document.getElementById('insp-verifiers'),
  cfgFallback: document.getElementById('cfg-fallback'),
  cfgHopsVal: document.getElementById('cfg-hops-val'),
  cfgConcurrency: document.getElementById('cfg-concurrency'),
  telemetryLog: document.getElementById('telemetry-log'),
  btnClearLog: document.getElementById('btn-clear-log'),
  toastStack: document.getElementById('toast-stack'),
};

export function getNodeColor(id, fallbackMeta = null) {
  return resolveAgentVisual(id, fallbackMeta).color;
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

export function toast(text, level = 'info', options = null) {
  const node = document.createElement('div');
  node.className = `toast ${level === 'error' ? 'error' : ''}`;
  const actions = Array.isArray(options?.actions) ? options.actions : [];
  if (actions.length > 0) {
    node.classList.add('toast-interactive');
    const msg = document.createElement('span');
    msg.className = 'toast-text';
    msg.textContent = text;
    const bar = document.createElement('span');
    bar.className = 'toast-actions';
    for (const act of actions) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'toast-action-btn';
      btn.textContent = act.label;
      btn.addEventListener('click', () => {
        node.remove();
        void act.onClick?.();
      });
      bar.appendChild(btn);
    }
    node.append(msg, bar);
  } else {
    node.textContent = text;
  }
  el.toastStack.appendChild(node);
  const ttl = options?.durationMs ?? (actions.length > 0 ? 6800 : 4200);
  setTimeout(() => node.remove(), ttl);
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
      try {
        if (!document.execCommand('copy')) throw new Error('Copy failed');
      } finally {
        ta.remove();
      }
    }
    if (successMsg) toast(successMsg);
    return true;
  } catch {
    toast('复制失败，请检查浏览器剪贴板权限', 'error');
    return false;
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

// A fresh id per document keeps duplicate tabs independent, including on HTTP.
export const viewId = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');

export function scopeKey(workspaceId = state.workspaceId, sessionId = state.sessionId) {
  if (!sessionId) return '';
  return `${workspaceId || 'ws-startup'}::${sessionId}`;
}

export function viewParams(sessionId = state.sessionId, workspaceId = state.workspaceId) {
  const params = new URLSearchParams({ view: viewId, session: sessionId });
  if (wslId !== null) params.set('wsl', wslId);
  if (workspaceId) params.set('workspace', workspaceId);
  if (state.epoch) params.set('epoch', String(state.epoch));
  return params;
}

export async function apiFetch(url, options = {}) {
  // Static modules can update before an already-running server restarts.
  if (!state.backgroundSessions && state.isBusy && url.startsWith('/api/sessions/') && options.method === 'POST') {
    throw new Error('当前服务仍使用旧版会话机制，切换会中止任务。请等任务完成后重启 Web 服务。');
  }
  const extraHeaders = options.headers || {};
  const headers = {
    'Content-Type': 'application/json',
    'X-Brainstorm-View': viewId,
    ...(/^\/api\/(?:sessions\/(?:new|[^/]+\/load)|workspaces\/[^/]+\/select)$/.test(url)
      ? { 'X-Brainstorm-Navigation': 'sse' } : {}),
    ...(wslId !== null ? { 'X-Brainstorm-Wsl': wslId } : {}),
    ...(state.workspaceId ? { 'X-Brainstorm-Workspace': state.workspaceId } : {}),
    'X-Brainstorm-Session': state.sessionId,
    ...(state.epoch ? { 'X-Brainstorm-Epoch': String(state.epoch) } : {}),
    ...extraHeaders,
  };
  const res = await fetch(url, {
    ...options,
    headers,
  });
  if (!res.ok) {
    let errMsg = `HTTP ${res.status}`;
    let payload = null;
    try {
      const data = await res.json();
      payload = data;
      if (data.error) errMsg = data.error;
    } catch {
      // ignore
    }
    const err = new Error(errMsg);
    err.status = res.status;
    err.data = payload;
    throw err;
  }
  const ct = res.headers.get('content-type') || '';
  if (ct === 'application/octet-stream') return res.blob();
  return ct.includes('application/json') ? res.json() : res.text();
}

export function formatTokenCount(n) {
  const num = Number(n) || 0;
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}k`;
  return String(num);
}

export function getActiveWorkspaceLabel(fallback = '工作区') {
  const ws = (state.workspaces || []).find((w) => w.id === state.workspaceId);
  if (ws?.displayPath) return ws.displayPath;
  if (ws?.name) return ws.name;
  if (state.workspaceName) return state.workspaceName;
  const tail = (state.cwd || '').split(/[\\/]/).filter(Boolean).pop();
  return tail || state.cwd || fallback;
}

export function confirmImpact(title, body, action) {
  const dialog = document.getElementById('impact-dialog');
  if (dialog.open) return false;
  const scope = scopeKey();
  const epoch = state.epoch;
  document.getElementById('impact-title').textContent = title;
  document.getElementById('impact-context').textContent = getActiveWorkspaceLabel();
  document.getElementById('impact-body').textContent = body;
  document.getElementById('impact-accept').textContent = action;
  dialog.returnValue = '';
  dialog.onkeydown = event => event.stopPropagation();
  return new Promise(resolve => {
    dialog.onclose = () => {
      dialog.onclose = null;
      if (scope !== scopeKey() || epoch !== state.epoch) {
        toast('讨论室已变化，操作已取消');
        return resolve(false);
      }
      resolve(dialog.returnValue === 'accept');
    };
    dialog.showModal();
    document.getElementById('impact-body').scrollTop = 0;
  });
}

export function getRoomAgents() {
  const agents = state.config?.agents || [];
  if (!Array.isArray(state.roomMemberIds)) {
    return agents.filter((a) => a.enabled);
  }
  const memberSet = new Set(state.roomMemberIds);
  return agents.filter((a) => memberSet.has(a.id));
}

export function clipUtf16Safe(str, maxUnits) {
  const s = String(str || '');
  if (s.length <= maxUnits) return s;
  let end = maxUnits;
  if (end > 0) {
    const code = s.charCodeAt(end - 1);
    // Avoid splitting a UTF-16 surrogate pair
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1;
    }
  }
  return s.slice(0, Math.max(0, end));
}

export function isAgentInRoom(agentId) {
  return getRoomAgents().some((a) => a.id === agentId);
}

export function computePendingAgents() {
  const agents = getRoomAgents();
  return state.pendingTargets.map(id => agents.find(a => a.id === id)).filter(Boolean);
}

export async function resetAgentNativeContext(agentId, displayName = agentId) {
  const res = await apiFetch(`/api/agents/${encodeURIComponent(agentId)}/reset-context`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
  if (res?.state?.nativeSessions) {
    state.nativeSessions = res.state.nativeSessions;
  } else if (state.nativeSessions && agentId in state.nativeSessions) {
    const next = { ...state.nativeSessions };
    delete next[agentId];
    state.nativeSessions = next;
  }
  toast(`已重置「${displayName}」原生上下文，下轮将开启新线程`);
  return res;
}
