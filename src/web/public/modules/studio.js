import {
  apiFetch,
  copyToClipboard,
  EFFORT_LABELS,
  effortOptions,
  renderCodexSpeed,
  el,
  escapeAttr,
  getNodeColor,
  isAgentInRoom,
  state,
  SWATCH_COLORS,
  toast,
} from './state.js';
import { displayColor, findColorConflictAgent, pickNextAvailableColor, resolveAgentVisual } from './visuals.js';

let hooks = {
  closeAllPopovers: () => {},
  runDoctorCheck: () => {},
};

export function initStudio(callbacks) {
  hooks = { ...hooks, ...callbacks };
}

function isApiAdapter(kind) {
  return kind === 'openai-api' || kind === 'anthropic-api';
}

function normalizeCommandInput(raw) {
  const trimmed = String(raw || '').trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return trimmed.slice(1, -1).trim();
    }
  }
  return trimmed;
}

const cliAssist = {
  adapter: '',
  health: null,
  candidates: [],
  selectedCandidate: '',
  guidance: null,
  busy: false,
  requestToken: 0,
};

let pickingCliFile = false;

function findTemplateForAdapter(adapterKind) {
  return (state.providersCatalog || []).find((t) => t.adapter === adapterKind) || null;
}

function syncBrowseButtonVisibility(adapterKind = el.fAdapter.value) {
  if (!el.btnBrowseCli) return;
  const show = !isApiAdapter(adapterKind) && Boolean(state.localCliToolsEnabled);
  el.btnBrowseCli.classList.toggle('hidden', !show);
}

function resetCliAssist(adapter = '', initial = {}) {
  cliAssist.requestToken += 1;
  cliAssist.adapter = adapter;
  cliAssist.health = initial.health || null;
  cliAssist.candidates = Array.isArray(initial.candidates) ? initial.candidates : [];
  cliAssist.selectedCandidate = cliAssist.candidates[0]?.path || '';
  cliAssist.guidance = initial.guidance || null;
  cliAssist.busy = false;
  renderCliAssist();
}

function formatCliAssistStatus(adapterKind, command, health) {
  const cmdLabel = command || (adapterKind === 'custom-cli' ? '自定义 CLI' : adapterKind);
  if (health?.ok) {
    const parts = [health.version, health.path].filter(Boolean);
    return {
      tone: 'ok',
      text: `已检测到可执行文件${parts.length ? `：${parts.join(' · ')}` : ''}`,
    };
  }
  if (health?.errorCode === 'SHORTCUT') {
    return {
      tone: 'err',
      text: health.error || '不能直接使用 Windows 快捷方式（.lnk），请选择实际可执行文件。',
    };
  }
  if (health?.errorCode === 'IS_DIRECTORY') {
    return {
      tone: 'err',
      text: health.error || '填写的是文件夹而非可执行文件，请选择目录内的可执行文件。',
    };
  }
  if (health?.errorCode === 'CONFIG_INVALID') {
    return {
      tone: 'warn',
      text: `已找到 CLI${health.path ? `（${health.path}）` : ''}，但连接配置不完整：${health.error || ''}`,
    };
  }
  if (health?.errorCode === 'EXEC_FAILED') {
    return {
      tone: 'err',
      text: `已找到文件但执行检测失败${health.path ? `（${health.path}）` : ''}：${health.error || '无法执行 --version'}`,
    };
  }
  if (health?.error) {
    const isExplicit = /[/\\]/.test(command) || /^[A-Za-z]:/.test(command);
    return {
      tone: isExplicit ? 'err' : 'warn',
      text: health.error,
    };
  }
  return {
    tone: 'warn',
    text: `未在当前 PATH 中找到 ${cmdLabel}`,
  };
}

function renderCliAssist() {
  const box = el.cliAssistBox;
  if (!box) return;
  const adapterKind = cliAssist.adapter || (state.studioEditingId ? originalFields?.adapter : el.fAdapter.value);
  if (!adapterKind || isApiAdapter(adapterKind)) {
    box.className = 'cli-assist-box hidden';
    box.innerHTML = '';
    return;
  }

  const command = normalizeCommandInput(el.fCommand.value);
  const health = cliAssist.health;
  const candidates = cliAssist.candidates || [];
  const guidance = cliAssist.guidance || findTemplateForAdapter(adapterKind)?.guidance || null;
  const isCustomEmpty = adapterKind === 'custom-cli' && !command && !health;

  if (!health && candidates.length === 0 && !isCustomEmpty) {
    box.className = 'cli-assist-box hidden';
    box.innerHTML = '';
    return;
  }

  const statusInfo = isCustomEmpty
    ? {
        tone: '',
        text: state.localCliToolsEnabled
          ? '填写已加入 PATH 的命令名，或点击上方「浏览…」直接选择本机可执行文件。'
          : '填写服务端可执行的命令名或绝对路径。',
      }
    : formatCliAssistStatus(adapterKind, command, health);

  box.className = `cli-assist-box ${statusInfo.tone}`.trim();
  box.innerHTML = '';

  const head = document.createElement('div');
  head.className = 'cli-assist-head';
  const statusEl = document.createElement('div');
  statusEl.className = 'cli-assist-status';
  statusEl.textContent = statusInfo.text;
  head.appendChild(statusEl);
  box.appendChild(head);

  // Show candidate paths when not ok, or when multiple installations exist so user can switch
  const currentNorm = command.toLowerCase();
  const showCandidates =
    candidates.length > 0 &&
    (!health?.ok || candidates.length > 1 || (health.path && !candidates.some((c) => c.path.toLowerCase() === currentNorm)));

  if (showCandidates) {
    if (!candidates.some((c) => c.path === cliAssist.selectedCandidate)) {
      const matching = candidates.find((c) => c.path.toLowerCase() === currentNorm);
      cliAssist.selectedCandidate = matching ? matching.path : candidates[0].path;
    }

    const title = document.createElement('div');
    title.className = 'cli-cand-title';
    title.textContent = health?.ok
      ? '本机发现以下安装位置（可切换使用）'
      : '在本机发现以下安装位置（选定后才会执行检测）';
    box.appendChild(title);

    const list = document.createElement('div');
    list.className = 'cli-cand-list';
    for (const cand of candidates) {
      const row = document.createElement('label');
      row.className = `cli-cand-row ${cliAssist.selectedCandidate === cand.path ? 'selected' : ''}`;

      const radio = document.createElement('input');
      radio.type = 'radio';
      radio.name = 'cli-candidate-path';
      radio.value = cand.path;
      radio.checked = cliAssist.selectedCandidate === cand.path;
      radio.addEventListener('change', () => {
        cliAssist.selectedCandidate = cand.path;
        for (const item of list.children) {
          item.classList.toggle('selected', item === row);
        }
      });

      const pathSpan = document.createElement('span');
      pathSpan.className = 'cli-cand-path';
      pathSpan.textContent = cand.path;
      pathSpan.title = cand.path;

      const srcSpan = document.createElement('span');
      srcSpan.className = 'cli-cand-src';
      srcSpan.textContent = cand.sourceLabel || (cand.source === 'path' ? '当前 PATH' : '本机目录');

      row.append(radio, pathSpan, srcSpan);
      list.appendChild(row);
    }
    box.appendChild(list);
  }

  // Action bar
  const actions = document.createElement('div');
  actions.className = 'cli-assist-actions';

  if (showCandidates && cliAssist.selectedCandidate) {
    const btnUse = document.createElement('button');
    btnUse.type = 'button';
    btnUse.className = 'cli-assist-btn primary';
    btnUse.textContent = '使用所选路径';
    btnUse.disabled = cliAssist.busy;
    btnUse.addEventListener('click', () => {
      if (!cliAssist.selectedCandidate) return;
      el.fCommand.value = cliAssist.selectedCandidate;
      void runNodeTest({ fresh: true });
    });
    actions.appendChild(btnUse);
  }

  const btnRedetect = document.createElement('button');
  btnRedetect.type = 'button';
  btnRedetect.className = 'cli-assist-btn';
  btnRedetect.textContent = cliAssist.busy ? '检测中…' : '重新检测';
  btnRedetect.disabled = cliAssist.busy;
  btnRedetect.addEventListener('click', () => {
    void runNodeTest({ fresh: true });
  });
  actions.appendChild(btnRedetect);

  if (guidance?.findPathCommand && !health?.ok) {
    const btnCopyFind = document.createElement('button');
    btnCopyFind.type = 'button';
    btnCopyFind.className = 'cli-assist-btn';
    btnCopyFind.textContent = `复制查路径命令 (${guidance.findPathCommand})`;
    btnCopyFind.addEventListener('click', () => {
      void copyToClipboard(guidance.findPathCommand, `已复制：${guidance.findPathCommand}`);
    });
    actions.appendChild(btnCopyFind);
  }

  if (actions.children.length > 0) {
    box.appendChild(actions);
  }

  // Install / PATH guidance when not detected
  if (!health?.ok && guidance) {
    const guide = document.createElement('div');
    guide.className = 'cli-assist-guide';
    if (guidance.installHint) {
      const looksLikeInstallCmd = /^(npm|pnpm|yarn|brew|pip|curl|irm)\s+/i.test(guidance.installHint);
      const row = document.createElement('div');
      row.className = 'cli-assist-code-row';
      if (looksLikeInstallCmd) {
        const label = document.createElement('span');
        label.textContent = '安装参考：';
        const code = document.createElement('code');
        code.className = 'cli-assist-code';
        code.textContent = guidance.installHint;
        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'mini-link';
        copyBtn.textContent = '复制';
        copyBtn.addEventListener('click', () => {
          void copyToClipboard(guidance.installHint, '已复制安装命令');
        });
        row.append(label, code, copyBtn);
      } else {
        row.textContent = guidance.installHint;
      }
      guide.appendChild(row);
    }
    const tip = document.createElement('div');
    tip.textContent = state.localCliToolsEnabled
      ? '若刚安装 CLI 或修改过系统 PATH，可点击「重新检测」、重启 Brainstormic，或直接点击上方「浏览…」指向可执行文件（.exe / .cmd / .bat）。'
      : '请填写服务端本机可用的 CLI 命令名或绝对路径。';
    guide.appendChild(tip);
    box.appendChild(guide);
  }
}

async function refreshCliDiscovery(adapterKind, command, fresh = false) {
  if (!adapterKind || isApiAdapter(adapterKind)) return;
  const token = ++cliAssist.requestToken;
  try {
    const data = await apiFetch('/api/agents/discover-cli', {
      method: 'POST',
      body: JSON.stringify({ adapter: adapterKind, command, fresh }),
    });
    if (token !== cliAssist.requestToken) return;
    if (typeof data.localToolsAvailable === 'boolean') {
      state.localCliToolsEnabled = data.localToolsAvailable;
      syncBrowseButtonVisibility(adapterKind);
    }
    cliAssist.candidates = Array.isArray(data.candidates) ? data.candidates : [];
    if (data.guidance) cliAssist.guidance = data.guidance;
    if (data.validation && !data.validation.ok && !cliAssist.health) {
      cliAssist.health = { ok: false, error: data.validation.error, errorCode: data.validation.code };
    }
    renderCliAssist();
  } catch {
    // Non-fatal helper discovery failure
  }
}

async function runNodeTest({ fresh = true } = {}) {
  const cleanedCmd = normalizeCommandInput(el.fCommand.value);
  if (el.fCommand.value.trim() && cleanedCmd !== el.fCommand.value) {
    el.fCommand.value = cleanedCmd;
  }
  const payload = collectStudioPayload();
  const isApi = isApiAdapter(payload.adapter);
  const token = ++cliAssist.requestToken;
  cliAssist.busy = true;
  if (!isApi) renderCliAssist();
  showTestBanner('', '正在测试连通性...');
  try {
    const data = await apiFetch('/api/agents/test', {
      method: 'POST',
      body: JSON.stringify({
        ...payload,
        fresh,
        existingId: state.studioEditingId || undefined,
      }),
    });
    if (token !== cliAssist.requestToken) return;
    const h = data.health;
    if (!isApi) {
      if (typeof data.localToolsAvailable === 'boolean') {
        state.localCliToolsEnabled = data.localToolsAvailable;
        syncBrowseButtonVisibility(payload.adapter);
      }
      cliAssist.adapter = payload.adapter;
      cliAssist.health = h || null;
      if (Array.isArray(data.candidates)) cliAssist.candidates = data.candidates;
      if (data.guidance) cliAssist.guidance = data.guidance;
    }
    if (h?.ok) {
      const detail = [h.detail || h.version || '连通成功', h.path].filter(Boolean).join(' · ');
      showTestBanner('ok', `✔ ${detail}`);
    } else {
      showTestBanner('err', `✖ ${h?.error || '连接失败'}`);
    }
  } catch (err) {
    if (token !== cliAssist.requestToken) return;
    showTestBanner('err', `✖ 测试异常：${err.message}`);
  } finally {
    if (token === cliAssist.requestToken) {
      cliAssist.busy = false;
      if (!isApi) renderCliAssist();
    }
  }
}

async function loadProvidersCatalog(fresh = false) {
  const data = await apiFetch(`/api/providers${fresh ? '?fresh=1' : ''}`);
  if (typeof data.localToolsAvailable === 'boolean') {
    state.localCliToolsEnabled = data.localToolsAvailable;
  }
  state.providersCatalog = (data.providers || []).filter((t) => t.category === 'cli');
  if (state.studioView === 'gallery') {
    renderTemplateGallery();
  } else if (state.studioView === 'form') {
    const adapterKind = state.studioEditingId ? originalFields?.adapter : el.fAdapter.value;
    syncBrowseButtonVisibility(adapterKind);
    const tpl = findTemplateForAdapter(adapterKind);
    if (tpl) {
      if (tpl.guidance && !cliAssist.guidance) cliAssist.guidance = tpl.guidance;
      if (!cliAssist.candidates.length && Array.isArray(tpl.candidates) && tpl.candidates.length) {
        cliAssist.candidates = tpl.candidates;
      }
      renderCliAssist();
    }
  }
}

function renderColorConflictHint() {
  if (!el.fColorHint) return;
  const agents = state.config?.agents || [];
  const conflict = findColorConflictAgent(state.studioColor, agents, state.studioEditingId);
  const visual = state.studioEditingId ? resolveAgentVisual(state.studioEditingId) : null;
  if (conflict) {
    el.fColorHint.textContent = `与「${conflict.name}」配置同色，展示时将自动避让区分`;
    el.fColorHint.classList.remove('hidden');
  } else if (visual?.colorAutoShifted) {
    el.fColorHint.textContent = `自动避让生效中：原配置与「${visual.conflictWithName}」同色，当前展示为 ${visual.color}`;
    el.fColorHint.classList.remove('hidden');
  } else {
    el.fColorHint.classList.add('hidden');
    el.fColorHint.textContent = '';
  }
}

function renderColorSwatches() {
  el.fColors.innerHTML = '';
  const selected = displayColor(state.studioColor);
  const colors = SWATCH_COLORS.includes(selected) ? SWATCH_COLORS : [selected, ...SWATCH_COLORS];
  for (const hex of colors) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `swatch ${selected === hex ? 'selected' : ''}`;
    btn.style.background = hex;
    btn.title = hex;
    btn.addEventListener('click', () => {
      state.studioColor = hex;
      renderColorSwatches();
    });
    el.fColors.appendChild(btn);
  }
  renderColorConflictHint();
}

function renderEffortBar(adapterKind) {
  const options = effortOptions(adapterKind, el.fModel.value.trim());
  if (!options.includes(state.studioEffort)) {
    state.studioEffort = 'auto';
  }
  el.fEffortBar.innerHTML = '';
  for (const eff of options) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `effort-btn ${state.studioEffort === eff ? 'selected' : ''}`;
    btn.textContent = eff;
    btn.title = EFFORT_LABELS[eff] || eff;
    btn.setAttribute('aria-pressed', String(state.studioEffort === eff));
    btn.addEventListener('click', () => {
      state.studioEffort = eff;
      for (const option of el.fEffortBar.children) {
        option.classList.toggle('selected', option === btn);
        option.setAttribute('aria-pressed', String(option === btn));
      }
    });
    el.fEffortBar.appendChild(btn);
  }
}

function syncModelOptionsDatalist(adapterKind) {
  if (!el.fModelList) return;
  el.fModelList.innerHTML = '';
  const seen = new Set();
  for (const tpl of state.providersCatalog || []) {
    if (tpl.adapter !== adapterKind) continue;
    for (const m of tpl.modelOptions || []) {
      if (seen.has(m)) continue;
      seen.add(m);
      const opt = document.createElement('option');
      opt.value = m;
      el.fModelList.appendChild(opt);
    }
  }
}

function isHookConfiguredForEdit(agentId, adapterKind) {
  if (!agentId) return false;
  const doctor = state.doctorById.get(agentId);
  if (!doctor) return false;
  if (adapterKind === 'codex') {
    return doctor.codexCapabilities?.hasBrainstormicHook === true;
  }
  if (adapterKind === 'agy') {
    const caps = doctor.agyCapabilities;
    return caps?.hookStatus === 'configured' && caps?.hasBrainstormicHook === true && caps?.hasPreToolUse === true;
  }
  return false;
}

function syncHookSetupBox(adapterKind) {
  if (!el.fHookBox) return;
  if (adapterKind === 'claude' || adapterKind === 'dsh') {
    el.fHookBox.classList.remove('hidden');
    el.fInstallHooksWrap?.classList.add('hidden');
    if (el.fInstallHooks) el.fInstallHooks.checked = false;
    if (el.fHookNote) {
      el.fHookNote.textContent = adapterKind === 'dsh'
        ? 'DSH 自动加载步间信箱，支持普通和紧急纸条。'
        : 'Claude Code 会在每次对话时自动动态注入临时 Hook，无需额外配置。';
    }
    return;
  }
  if (adapterKind !== 'codex' && adapterKind !== 'agy') {
    el.fHookBox.classList.add('hidden');
    if (el.fInstallHooks) el.fInstallHooks.checked = false;
    return;
  }

  el.fHookBox.classList.remove('hidden');
  el.fInstallHooksWrap?.classList.remove('hidden');

  const alreadyConfigured = isHookConfiguredForEdit(state.studioEditingId, adapterKind);
  if (el.fInstallHooks) {
    el.fInstallHooks.checked = !alreadyConfigured;
  }
  if (el.fInstallHooksLabel) {
    el.fInstallHooksLabel.textContent = alreadyConfigured
      ? '重新同步步间实时插话 Hook（当前已就绪）'
      : '自动配置步间实时插话 Hook（支持中途插话与紧急打断）';
  }
  if (el.fHookNote) {
    if (adapterKind === 'agy') {
      el.fHookNote.textContent = alreadyConfigured
        ? '已检测到 AGY 步间 Hook（包含 PreToolUse 紧急拦截）。'
        : '将安装独立全局插件 ~/.gemini/config/plugins/brainstormic-inbox/（零仓库侵入，所有项目通用）。';
    } else {
      const doctor = state.studioEditingId ? state.doctorById.get(state.studioEditingId) : null;
      const trustHint =
        doctor?.codexCapabilities?.hookStatus === 'untrusted'
          ? ' 当前目录尚未被 Codex 信任，请在终端运行一次 codex exec --trust --skip-git-repo-check "ok"。'
          : '';
      el.fHookNote.textContent = alreadyConfigured
        ? `已检测到 Codex 步间 Hook。${trustHint}`.trim()
        : '将无损合并到当前工作区 .codex/hooks.json，并自动写入 .git/info/exclude（不污染 Git 状态）。';
    }
  }
}

function syncFormAdapterSections(adapterKind = el.fAdapter.value, tier = 'auto') {
  const api = isApiAdapter(adapterKind);
  el.secCli.classList.toggle('hidden', api);
  const dsh = adapterKind === 'dsh';
  const managed = dsh || adapterKind === 'claude';
  el.secApi.classList.toggle('hidden', !api && !managed);
  el.fExtraArgs.closest('label').classList.toggle('hidden', dsh);
  const hint = document.getElementById('cli-provider-hint');
  hint.classList.toggle('hidden', !managed);
  hint.textContent = dsh
    ? '地址留空使用 DeepSeek，默认读取 DEEPSEEK_API_KEY。其他模型请填 OpenAI 兼容地址（含 /v1）和对应型号。'
    : '留空沿用本机 Claude Code。自定义服务请填写 Anthropic 兼容地址、模型和独立密钥。';
  el.fBaseUrl.placeholder = dsh ? '可选，例如 http://127.0.0.1:11434/v1'
    : managed ? '可选，例如 https://api.deepseek.com/anthropic' : 'https://api.deepseek.com/v1';
  el.fApiKey.placeholder = dsh ? '官方服务默认读取 DEEPSEEK_API_KEY' : '支持 env:变量名';
  el.btnTestNode.textContent = managed ? '检查 CLI 配置' : '测试连通';
  syncModelOptionsDatalist(adapterKind);
  renderEffortBar(adapterKind);
  el.fCodexSpeed.classList.toggle('hidden', adapterKind !== 'codex');
  if (adapterKind === 'codex') renderCodexSpeed(el.fCodexSpeed, el.fModel.value.trim(), tier);
  syncBrowseButtonVisibility(adapterKind);
  syncHookSetupBox(adapterKind);
}

function showTestBanner(kind, text) {
  el.fTestResult.className = `test-result ${kind}`;
  el.fTestResult.textContent = text;
  el.fTestResult.classList.remove('hidden');
}

function hideTestBanner() {
  el.fTestResult.classList.add('hidden');
  el.fTestResult.textContent = '';
}

export function renderStudioNodeList() {
  const agents = state.config?.agents || [];
  el.studioNodeList.innerHTML = '';
  for (const agent of agents) {
    const color = getNodeColor(agent.id);
    const isSelected = state.studioView === 'form' && state.studioEditingId === agent.id;
    const doctor = state.doctorById.get(agent.id);
    const kindBadge = isApiAdapter(agent.adapter) ? 'API' : 'CLI';
    const inRoom = isAgentInRoom(agent.id);
    const row = document.createElement('button');
    row.type = 'button';
    row.className = `studio-node-row ${isSelected ? 'active' : ''}`;
    row.style.setProperty('--node-color', color);
    row.innerHTML = `
      <div class="studio-node-row-top">
        <span><span class="led ${!agent.enabled ? 'led-off' : doctor && !doctor.ok ? 'led-red' : 'led-green'}" style="margin-right:6px"></span>${escapeAttr(agent.name)}</span>
        <span style="font-size:9.5px;color:var(--text-muted)">${inRoom ? '本室 · ' : ''}${kindBadge}</span>
      </div>
      <div class="studio-node-row-sub">
        <span>${escapeAttr(agent.aliases?.[0] || `@${agent.id}`)}</span>
        <span>${escapeAttr(agent.model || agent.adapter)}</span>
      </div>
    `;
    row.addEventListener('click', () => {
      if (isSelected || !canLeaveStudioForm()) return;
      openStudioEditorForAgent(agent);
      el.fName.focus({ preventScroll: true });
    });
    el.studioNodeList.appendChild(row);
  }
}

function renderTemplateGallery() {
  el.studioMain.scrollTop = 0;
  state.studioView = 'gallery';
  state.studioEditingId = null;
  el.studioGallery.classList.remove('hidden');
  el.studioForm.classList.add('hidden');
  renderStudioNodeList();

  const list = state.providersCatalog;
  el.templateGrid.innerHTML = '';

  if (list.length === 0) {
    el.templateGrid.innerHTML = '<div class="session-empty">正在探测本机 CLI…</div>';
    return;
  }

  for (const tpl of list) {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'tpl-card';
    card.style.setProperty('--tpl-color', displayColor(tpl.defaultColor));

    const det = tpl.detected;
    const candidateCount = Array.isArray(tpl.candidates) ? tpl.candidates.length : 0;
    let statusText = tpl.badge;
    let statusCls = '';
    if (det?.ok) {
      statusText = det.version || '已安装';
      statusCls = 'ok';
    } else if (det && candidateCount > 0) {
      statusText = `发现 ${candidateCount} 个候选路径`;
      statusCls = 'warn';
    } else if (det) {
      statusText = '未在 PATH 中检测到';
    }

    card.innerHTML = `
      <div class="tpl-card-head">
        <span class="tpl-name">${escapeAttr(tpl.label)}</span>
        <span class="tpl-status ${statusCls}">${escapeAttr(statusText)}</span>
      </div>
      <div class="tpl-desc">${escapeAttr(tpl.description)}</div>
    `;
    card.addEventListener('click', () => openStudioFormFromTemplate(tpl));
    el.templateGrid.appendChild(card);
  }
}

function openStudioFormFromTemplate(tpl) {
  el.studioMain.scrollTop = 0;
  state.studioView = 'form';
  state.studioEditingId = null;
  state.studioColor = pickNextAvailableColor(tpl.defaultColor || SWATCH_COLORS[0], state.config?.agents || [], null);
  state.studioEffort = 'auto';
  hideTestBanner();

  el.studioGallery.classList.add('hidden');
  el.studioForm.classList.remove('hidden');
  el.btnBackGallery.classList.remove('hidden');
  el.btnCloneNode.classList.add('hidden');
  el.btnDeleteNode.classList.add('hidden');
  el.lockedIdentity.classList.add('hidden');
  el.providerModelFields.classList.remove('hidden');
  el.btnSaveNode.textContent = '添加智能体';
  el.formBannerTitle.textContent = `新建智能体 · ${tpl.label}`;

  el.fName.value = tpl.suggestedName || '';
  el.fAliases.value = (tpl.suggestedAliases || []).join(' ');
  el.fAdapter.value = tpl.adapter;
  el.fModel.value = tpl.defaultModel || '';
  el.fCommand.value = tpl.defaultCommand || '';
  el.fExtraArgs.value = '';
  el.fExtraArgs.placeholder = tpl.extraArgsHint || '附加命令行参数（可选）';
  el.fBaseUrl.value = tpl.defaultBaseUrl || '';
  el.fApiKey.value = '';
  el.fApiKey.type = 'password';
  el.btnToggleSecret.textContent = '显示';
  el.fRole.value = tpl.suggestedRole || '';
  el.fEnabled.checked = true;

  renderColorSwatches();
  syncFormAdapterSections();
  renderStudioNodeList();
  resetCliAssist(tpl.adapter, {
    health: tpl.detected || null,
    candidates: tpl.candidates || [],
    guidance: tpl.guidance || null,
  });
  originalFields = collectStudioPayload();
  el.fName.focus();
}

let originalFields;

function canLeaveStudioForm() {
  if (state.studioView !== 'form' || !originalFields) return true;
  const changed = Object.entries(collectStudioPayload()).some(([key, value]) => value !== originalFields[key]);
  return !changed || window.confirm('智能体设置尚未保存，放弃本次修改？');
}

function openStudioEditorForAgent(agent) {
  el.studioMain.scrollTop = 0;
  state.studioView = 'form';
  state.studioEditingId = agent.id;
  state.studioColor = agent.color || getNodeColor(agent.id);
  state.studioEffort = agent.reasoningEffort || 'auto';
  hideTestBanner();

  el.studioGallery.classList.add('hidden');
  el.studioForm.classList.remove('hidden');
  el.btnBackGallery.classList.add('hidden');
  const api = isApiAdapter(agent.adapter);
  el.btnCloneNode.classList.toggle('hidden', api);
  document.getElementById('clone-hint').hidden = api;
  el.btnDeleteNode.classList.remove('hidden');
  el.lockedIdentity.classList.remove('hidden');
  el.providerModelFields.classList.add('hidden');
  el.lockedProviderVal.textContent = `提供方：${agent.adapter.toUpperCase()}`;
  el.lockedModelVal.textContent = `模型：${agent.model || 'CLI 默认模型'}`;
  el.btnSaveNode.textContent = '保存更改';
  el.formBannerTitle.textContent = `编辑智能体 · ${agent.name}`;

  el.fName.value = agent.name || '';
  el.fAliases.value = (agent.aliases || []).join(' ');
  el.fAdapter.value = agent.adapter;
  el.fModel.value = agent.model || '';
  el.fCommand.value = agent.command || (!api && agent.adapter !== 'custom-cli' ? agent.adapter : '');
  el.fExtraArgs.value = (agent.extraArgs || []).join(' ');
  el.fBaseUrl.value = agent.apiBaseUrl || '';
  el.fApiKey.value = agent.apiKey || '';
  el.fApiKey.type = 'password';
  el.btnToggleSecret.textContent = '显示';
  el.fRole.value = agent.role || '';
  el.fEnabled.checked = agent.enabled !== false;

  renderColorSwatches();
  syncFormAdapterSections(agent.adapter, agent.codexServiceTier);
  renderStudioNodeList();
  // Existing HTTP members have no option in the CLI picker. Keep their binding for edits and probes.
  originalFields = collectStudioPayload(agent.adapter);
  if (api) {
    resetCliAssist(agent.adapter);
  } else {
    const doctor = state.doctorById.get(agent.id) || null;
    const tpl = findTemplateForAdapter(agent.adapter);
    resetCliAssist(agent.adapter, {
      health: doctor,
      candidates: tpl?.candidates || [],
      guidance: tpl?.guidance || null,
    });
    if (state.localCliToolsEnabled && !doctor?.ok) {
      void refreshCliDiscovery(agent.adapter, el.fCommand.value, false);
    }
  }
}

function collectStudioPayload(adapter = state.studioEditingId ? originalFields?.adapter : el.fAdapter.value) {
  const api = isApiAdapter(adapter);
  const connection = api || adapter === 'dsh' || adapter === 'claude';
  return {
    name: el.fName.value.trim(),
    aliases: el.fAliases.value.trim(),
    adapter,
    model: el.fModel.value.trim(),
    reasoningEffort: state.studioEffort,
    ...(adapter === 'codex' ? { codexServiceTier: el.fCodexSpeed.dataset.tier } : {}),
    color: state.studioColor,
    command: api ? '' : normalizeCommandInput(el.fCommand.value),
    extraArgs: api || adapter === 'dsh' ? '' : el.fExtraArgs.value.trim(),
    apiBaseUrl: connection ? el.fBaseUrl.value.trim() : '',
    apiKey: connection ? el.fApiKey.value.trim() : '',
    role: el.fRole.value.trim(),
    enabled: el.fEnabled.checked,
  };
}

let returnFocus;
export function openRolePresets() {
  void openNodeStudio();
  el.cfgPreset.focus();
}

export async function openNodeStudio(editAgentId = null) {
  el.cfgPreset.options.length = 1;
  for (const preset of state.presets) el.cfgPreset.add(new Option(preset.name, preset.id));
  el.cfgPreset.value = '';
  el.presetPreview.classList.add('hidden');
  returnFocus = document.activeElement;
  document.querySelector('.chassis').inert = true;
  hooks.closeAllPopovers();
  state.studioOpen = true;
  el.studioBackdrop.classList.remove('hidden');

  if (editAgentId) {
    const target = state.config?.agents?.find((a) => a.id === editAgentId);
    if (target) {
      openStudioEditorForAgent(target);
    } else {
      renderTemplateGallery();
    }
  } else {
    renderTemplateGallery();
  }

  el.btnCloseStudio.focus();

  try {
    await loadProvidersCatalog(false);
  } catch (err) {
    toast(`探测模板失败：${err.message}`, 'error');
  }
}

export function closeNodeStudio() {
  if (!canLeaveStudioForm()) return;
  cliAssist.requestToken += 1;
  state.studioOpen = false;
  el.fApiKey.value = '';
  originalFields = undefined;
  el.studioBackdrop.classList.add('hidden');
  document.querySelector('.chassis').inert = false;
  const canFocusReturn =
    returnFocus?.isConnected &&
    returnFocus !== document.body &&
    returnFocus.offsetParent !== null;
  const target = canFocusReturn ? returnFocus : el.btnOpenStudio;
  target.focus({ preventScroll: true });
}

export function bindStudioEvents() {
  function resetPreset() {
    el.cfgPreset.value = '';
    if (el.presetPreview.contains(document.activeElement)) el.cfgPreset.focus();
    el.presetPreview.classList.add('hidden');
  }
  el.cfgPreset.addEventListener('change', () => {
    const preset = state.presets.find(p => p.id === el.cfgPreset.value);
    el.presetPreview.classList.toggle('hidden', !preset);
    el.presetDescription.textContent = preset?.description || '';
  });
  el.btnCancelPreset.addEventListener('click', resetPreset);
  el.btnApplyPreset.addEventListener('click', async () => {
    const presetId = el.cfgPreset.value;
    if (!presetId) return;
    el.btnApplyPreset.disabled = true;
    el.cfgPreset.disabled = el.btnCancelPreset.disabled = true;
    try {
      await apiFetch('/api/config', { method: 'PATCH', body: JSON.stringify({ presetId }) });
      resetPreset();
      toast('已应用角色预设');
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      el.cfgPreset.disabled = el.btnCancelPreset.disabled = el.btnApplyPreset.disabled = false;
    }
  });

  el.btnManageAgents?.addEventListener('click', () => void openNodeStudio(null));
  el.btnCloseStudio?.addEventListener('click', closeNodeStudio);
  el.studioBackdrop?.addEventListener('click', (e) => {
    if (e.target === el.studioBackdrop) closeNodeStudio();
  });
  for (const button of [el.btnStudioNew, el.btnBackGallery]) {
    button?.addEventListener('click', () => {
      if (canLeaveStudioForm()) renderTemplateGallery();
    });
  }

  el.fModel.addEventListener('input', () => {
    if (el.fAdapter.value !== 'codex') return;
    renderEffortBar('codex');
    renderCodexSpeed(el.fCodexSpeed, el.fModel.value.trim(), el.fCodexSpeed.dataset.tier);
  });

  el.btnRefreshProviders?.addEventListener('click', async () => {
    const btn = el.btnRefreshProviders;
    btn.disabled = true;
    const prev = btn.textContent;
    btn.textContent = '探测中…';
    try {
      await loadProvidersCatalog(true);
      toast('已重新探测本机 CLI');
    } catch (err) {
      toast(`重新探测失败：${err.message}`, 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = prev || '重新探测';
    }
  });

  el.fAdapter?.addEventListener('change', () => {
    const template = state.providersCatalog.find(t => t.adapter === el.fAdapter.value);
    el.fCommand.value = template?.defaultCommand || '';
    el.fExtraArgs.value = '';
    el.fApiKey.value = '';
    el.fBaseUrl.value = '';
    el.fModel.value = template?.defaultModel || '';
    state.studioEffort = 'auto';
    hideTestBanner();
    syncFormAdapterSections();
    resetCliAssist(el.fAdapter.value, {
      health: template?.detected || null,
      candidates: template?.candidates || [],
      guidance: template?.guidance || null,
    });
  });

  el.fCommand?.addEventListener('blur', () => {
    const cleaned = normalizeCommandInput(el.fCommand.value);
    if (cleaned !== el.fCommand.value) {
      el.fCommand.value = cleaned;
    }
  });

  el.fCommand?.addEventListener('input', () => {
    const cleaned = normalizeCommandInput(el.fCommand.value);
    if (/\.lnk$/i.test(cleaned)) {
      cliAssist.health = {
        ok: false,
        errorCode: 'SHORTCUT',
        error: '不能直接使用 Windows 快捷方式（.lnk），请选择实际的可执行文件（.exe / .cmd / .bat）。',
      };
      renderCliAssist();
    }
  });

  el.btnBrowseCli?.addEventListener('click', async () => {
    if (pickingCliFile || !state.localCliToolsEnabled) return;
    pickingCliFile = true;
    const btn = el.btnBrowseCli;
    btn.disabled = true;
    btn.setAttribute('aria-busy', 'true');
    try {
      const data = await apiFetch('/api/agents/pick-cli', { method: 'POST', body: '{}' });
      if (data?.cancelled) return;
      if (data?.path) {
        el.fCommand.value = data.path;
        el.fCommand.focus({ preventScroll: true });
        await runNodeTest({ fresh: true });
      }
    } catch (err) {
      if (err.data?.code === 'PICKER_UNAVAILABLE') {
        toast('无法打开系统文件选择窗口，请直接粘贴可执行文件路径。', 'error');
      } else {
        toast(err.message || '选择文件失败', 'error');
      }
    } finally {
      pickingCliFile = false;
      btn.disabled = false;
      btn.removeAttribute('aria-busy');
    }
  });

  el.btnToggleSecret?.addEventListener('click', () => {
    const isPwd = el.fApiKey.type === 'password';
    el.fApiKey.type = isPwd ? 'text' : 'password';
    el.btnToggleSecret.textContent = isPwd ? '隐藏' : '显示';
  });

  el.btnTestNode?.addEventListener('click', () => {
    void runNodeTest({ fresh: true });
  });

  el.studioForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const payload = collectStudioPayload();
    if (!payload.name) {
      toast('请填写智能体显示名称', 'error');
      return;
    }

    const editing = originalFields;
    const wantInstallHooks =
      !isApiAdapter(payload.adapter) &&
      (payload.adapter === 'codex' || payload.adapter === 'agy') &&
      Boolean(el.fInstallHooks?.checked);

    try {
      let hookInstall = null;
      if (state.studioEditingId) {
        const changes = Object.fromEntries(
          Object.entries(payload).filter(([key, value]) => value !== originalFields[key]),
        );
        if (changes.apiBaseUrl !== undefined && payload.apiKey.startsWith('env:') &&
            (payload.adapter === 'dsh' || payload.adapter === 'claude')) {
          if (!window.confirm('确认在新服务地址使用这个环境变量中的 API Key？')) return;
          changes.apiKey = payload.apiKey;
        }
        if (!Object.keys(changes).length && !wantInstallHooks) return closeNodeStudio();
        const updated = await apiFetch(`/api/agents/${encodeURIComponent(state.studioEditingId)}`, {
          method: 'PATCH',
          body: JSON.stringify({ ...changes, ...(wantInstallHooks ? { installHooks: true } : {}) }),
        });
        hookInstall = updated.hookInstall || null;
        toast(`已保存「${payload.name}」的更改`);
      } else {
        const created = await apiFetch('/api/agents', {
          method: 'POST',
          body: JSON.stringify({
            ...payload,
            addToCurrentRoom: true,
            ...(wantInstallHooks ? { installHooks: true } : {}),
          }),
        });
        if (originalFields === editing) state.studioEditingId = created.agent?.id || null;
        hookInstall = created.hookInstall || null;
        toast(`已接入新智能体「${payload.name}」${payload.enabled !== false ? '并加入当前讨论室' : ''}`);
      }
      if (hookInstall) {
        if (!hookInstall.ok) {
          toast(hookInstall.error || hookInstall.message, 'error');
        } else if (hookInstall.warning) {
          toast(hookInstall.warning, 'info');
        } else {
          toast(hookInstall.message);
        }
      }
      void hooks.runDoctorCheck(true);
      if (originalFields !== editing) return;
      originalFields = payload;
      closeNodeStudio();
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  el.btnCloneNode?.addEventListener('click', () => {
    if (!state.studioEditingId || !originalFields || isApiAdapter(originalFields.adapter)) return;
    if (!canLeaveStudioForm()) return;
    const srcName = el.fName.value.trim();
    if (el.fApiKey.value.includes('••••')) el.fApiKey.value = '';
    state.studioEditingId = null;
    state.studioColor = pickNextAvailableColor(state.studioColor, state.config?.agents || [], null);
    el.lockedIdentity.classList.add('hidden');
    el.providerModelFields.classList.remove('hidden');
    el.fName.value = `${srcName} 2`;
    el.fAliases.value = '';
    el.btnSaveNode.textContent = '添加智能体';
    el.formBannerTitle.textContent = `克隆为新智能体 · ${srcName}`;
    el.btnCloneNode.classList.add('hidden');
    el.btnDeleteNode.classList.add('hidden');
    el.btnBackGallery.classList.remove('hidden');
    renderColorSwatches();
    syncFormAdapterSections(el.fAdapter.value, el.fCodexSpeed.dataset.tier);
    el.fName.focus();
    toast('已解锁提供方与模型，修改后保存即可创建新智能体');
  });


  el.btnDeleteNode?.addEventListener('click', async () => {
    if (!state.studioEditingId) return;
    const targetId = state.studioEditingId;
    if (!window.confirm(`从全局配置中永久删除智能体「${el.fName.value}」？所有讨论室会保留历史消息，并取消该智能体尚未开始的任务。`)) return;
    try {
      await apiFetch(`/api/agents/${encodeURIComponent(targetId)}`, { method: 'DELETE' });
      toast(`已移除智能体 ${targetId}`);
      renderTemplateGallery();
    } catch (err) {
      toast(err.message, 'error');
    }
  });
}
