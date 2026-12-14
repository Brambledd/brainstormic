import {
  API_QUICK_PRESETS,
  apiFetch,
  AVATAR_PRESETS,
  EFFORT_LABELS,
  el,
  escapeAttr,
  getNodeColor,
  state,
  SWATCH_COLORS,
  toast,
} from './state.js';
import { findColorConflictAgent, pickNextAvailableColor, resolveAgentVisual } from './visuals.js';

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

function renderColorConflictHint() {
  if (!el.fColorHint) return;
  const agents = state.config?.agents || [];
  const conflict = findColorConflictAgent(state.studioColor, agents, state.studioEditingId);
  const visual = state.studioEditingId ? resolveAgentVisual(state.studioEditingId) : null;
  if (conflict) {
    el.fColorHint.textContent = `⚠ 与「${conflict.name}」配置同色，展示时将自动避让区分`;
    el.fColorHint.classList.remove('hidden');
  } else if (visual?.colorAutoShifted) {
    el.fColorHint.textContent = `ℹ 自动避让生效中：原配置与「${visual.conflictWithName}」同色，当前展示为 ${visual.color}`;
    el.fColorHint.classList.remove('hidden');
  } else {
    el.fColorHint.classList.add('hidden');
    el.fColorHint.textContent = '';
  }
}

function renderColorSwatches() {
  el.fColors.innerHTML = '';
  for (const hex of SWATCH_COLORS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `swatch ${state.studioColor.toLowerCase() === hex.toLowerCase() ? 'selected' : ''}`;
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

function renderAvatarGrid() {
  el.fAvatarGrid.innerHTML = '';
  const cur = el.fAvatar.value.trim();
  for (const av of AVATAR_PRESETS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `avatar-opt ${cur === av ? 'selected' : ''}`;
    btn.textContent = av;
    btn.addEventListener('click', () => {
      el.fAvatar.value = av;
      renderAvatarGrid();
    });
    el.fAvatarGrid.appendChild(btn);
  }
}

function renderEffortBar(adapterKind) {
  const options = state.effortOptionsByAdapter?.[adapterKind] || ['auto'];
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
    btn.addEventListener('click', () => {
      state.studioEffort = eff;
      renderEffortBar(adapterKind);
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

function renderApiPresetsBar() {
  el.apiPresetsBar.innerHTML = '<span style="font-family:var(--font-mono);font-size:10px;color:var(--text-muted)">快捷填入:</span>';
  for (const p of API_QUICK_PRESETS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'api-preset-chip';
    btn.textContent = p.label;
    btn.addEventListener('click', () => {
      el.fAdapter.value = p.adapter;
      el.fBaseUrl.value = p.baseUrl;
      if (!state.studioEditingId) {
        el.fModel.value = p.model;
        if (!el.fName.value.trim() || el.fName.value === 'OpenAI') {
          el.fName.value = p.label.replace(/\s+本地$/, '');
        }
      }
      syncFormAdapterSections();
    });
    el.apiPresetsBar.appendChild(btn);
  }
}

function syncFormAdapterSections() {
  const adapterKind = el.fAdapter.value;
  const api = isApiAdapter(adapterKind);
  el.secCli.classList.toggle('hidden', api);
  el.secApi.classList.toggle('hidden', !api);
  if (api) renderApiPresetsBar();
  syncModelOptionsDatalist(adapterKind);
  renderEffortBar(adapterKind);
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
    const row = document.createElement('div');
    row.className = `studio-node-row ${isSelected ? 'active' : ''}`;
    row.style.setProperty('--node-color', color);
    row.innerHTML = `
      <div class="studio-node-row-top">
        <span><span class="led ${!agent.enabled ? 'led-off' : doctor && !doctor.ok ? 'led-red' : 'led-green'}" style="margin-right:6px"></span>${agent.avatar ? `${escapeAttr(agent.avatar)} ` : ''}${escapeAttr(agent.name)}</span>
        <span style="font-size:9.5px;color:var(--text-muted)">${kindBadge}</span>
      </div>
      <div class="studio-node-row-sub">
        <span>${escapeAttr(agent.aliases?.[0] || `@${agent.id}`)}</span>
        <span>${escapeAttr(agent.model || agent.adapter)}</span>
      </div>
    `;
    row.addEventListener('click', () => openStudioEditorForAgent(agent));
    el.studioNodeList.appendChild(row);
  }
}

function renderTemplateGallery() {
  state.studioView = 'gallery';
  state.studioEditingId = null;
  el.studioGallery.classList.remove('hidden');
  el.studioForm.classList.add('hidden');
  renderStudioNodeList();

  document.querySelectorAll('[data-gal-tab]').forEach((tab) => {
    tab.classList.toggle('active', tab.getAttribute('data-gal-tab') === state.studioTab);
  });

  const list = (state.providersCatalog || []).filter((p) => p.category === state.studioTab);
  el.templateGrid.innerHTML = '';

  if (list.length === 0) {
    el.templateGrid.innerHTML = '<div class="session-empty">正在探测本机可用 CLI 与 API 模板...</div>';
    return;
  }

  for (const tpl of list) {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'tpl-card';
    card.style.setProperty('--tpl-color', tpl.defaultColor);

    const det = tpl.detected;
    const statusText = det
      ? det.ok
        ? `✔ ${det.version || '已安装'}`
        : '未检测到'
      : tpl.badge;
    const statusCls = det?.ok ? 'ok' : '';

    card.innerHTML = `
      <div class="tpl-card-head">
        <span class="tpl-name">${tpl.defaultAvatar ? `${escapeAttr(tpl.defaultAvatar)} ` : ''}${escapeAttr(tpl.label)}</span>
        <span class="tpl-status ${statusCls}">${escapeAttr(statusText)}</span>
      </div>
      <div class="tpl-desc">${escapeAttr(tpl.description)}</div>
    `;
    card.addEventListener('click', () => openStudioFormFromTemplate(tpl));
    el.templateGrid.appendChild(card);
  }
}

function openStudioFormFromTemplate(tpl) {
  state.studioView = 'form';
  state.studioEditingId = null;
  state.studioColor = pickNextAvailableColor(tpl.defaultColor || '#22d3ee', state.config?.agents || [], null);
  state.studioEffort = 'auto';
  hideTestBanner();

  el.studioGallery.classList.add('hidden');
  el.studioForm.classList.remove('hidden');
  el.btnBackGallery.classList.remove('hidden');
  el.btnCloneNode.classList.add('hidden');
  el.btnDeleteNode.classList.add('hidden');
  el.lockedIdentity.classList.add('hidden');
  el.providerModelFields.classList.remove('hidden');
  el.formBannerTitle.textContent = `新建助手 · ${tpl.label}`;

  el.fAvatar.value = tpl.defaultAvatar || '🐱';
  el.fName.value = tpl.suggestedName || '';
  el.fAliases.value = (tpl.suggestedAliases || []).join(' ');
  el.fAdapter.value = tpl.adapter;
  el.fModel.value = tpl.defaultModel || '';
  el.fCommand.value = tpl.defaultCommand || '';
  el.fExtraArgs.value = '';
  el.fExtraArgs.placeholder = tpl.extraArgsHint || '附加命令行参数（可选）';
  el.fBaseUrl.value = tpl.defaultBaseUrl || '';
  el.fApiKey.value = '';
  el.fApiKey.placeholder = tpl.apiKeyEnvHint ? `sk-... 或 ${tpl.apiKeyEnvHint}` : '本地 Ollama 可留空';
  el.fApiKey.type = 'password';
  el.btnToggleSecret.textContent = '显示';
  el.fRole.value = tpl.suggestedRole || '';
  el.fEnabled.checked = true;

  renderAvatarGrid();
  renderColorSwatches();
  syncFormAdapterSections();
  renderStudioNodeList();
  el.fName.focus();
}

function openStudioEditorForAgent(agent) {
  state.studioView = 'form';
  state.studioEditingId = agent.id;
  state.studioColor = agent.color || getNodeColor(agent.id);
  state.studioEffort = agent.reasoningEffort || 'auto';
  hideTestBanner();

  el.studioGallery.classList.add('hidden');
  el.studioForm.classList.remove('hidden');
  el.btnBackGallery.classList.add('hidden');
  el.btnCloneNode.classList.remove('hidden');
  el.btnDeleteNode.classList.remove('hidden');
  el.lockedIdentity.classList.remove('hidden');
  el.providerModelFields.classList.add('hidden');
  el.lockedProviderVal.textContent = `提供方：${agent.adapter.toUpperCase()}`;
  el.lockedModelVal.textContent = `模型：${agent.model || 'CLI 默认模型'}`;
  el.formBannerTitle.textContent = `编辑助手 · ${agent.avatar ? `${agent.avatar} ` : ''}${agent.name}`;

  const api = isApiAdapter(agent.adapter);
  el.fAvatar.value = agent.avatar || '🐱';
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

  renderAvatarGrid();
  renderColorSwatches();
  syncFormAdapterSections();
  renderStudioNodeList();
}

function collectStudioPayload() {
  const adapter = el.fAdapter.value;
  const api = isApiAdapter(adapter);
  return {
    avatar: el.fAvatar.value.trim(),
    name: el.fName.value.trim(),
    aliases: el.fAliases.value.trim(),
    adapter,
    model: el.fModel.value.trim(),
    reasoningEffort: state.studioEffort,
    color: state.studioColor,
    command: api ? '' : el.fCommand.value.trim(),
    extraArgs: api ? '' : el.fExtraArgs.value.trim(),
    apiBaseUrl: api ? el.fBaseUrl.value.trim() : '',
    apiKey: api ? el.fApiKey.value.trim() : '',
    role: el.fRole.value.trim(),
    enabled: el.fEnabled.checked,
  };
}

export async function openNodeStudio(editAgentId = null) {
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

  try {
    const data = await apiFetch('/api/providers');
    state.providersCatalog = data.providers || [];
    if (state.studioView === 'gallery') {
      renderTemplateGallery();
    }
  } catch (err) {
    toast(`探测模板失败：${err.message}`, 'error');
  }
}

export function closeNodeStudio() {
  state.studioOpen = false;
  el.studioBackdrop.classList.add('hidden');
}

export function bindStudioEvents() {
  el.btnOpenStudio?.addEventListener('click', () => void openNodeStudio(null));
  el.btnInspStudio?.addEventListener('click', () => void openNodeStudio(null));
  el.btnCloseStudio?.addEventListener('click', closeNodeStudio);
  el.studioBackdrop?.addEventListener('click', (e) => {
    if (e.target === el.studioBackdrop) closeNodeStudio();
  });
  el.btnStudioNew?.addEventListener('click', () => renderTemplateGallery());
  el.btnBackGallery?.addEventListener('click', () => renderTemplateGallery());

  document.querySelectorAll('[data-gal-tab]').forEach((tab) => {
    tab.addEventListener('click', () => {
      state.studioTab = tab.getAttribute('data-gal-tab') || 'cli';
      renderTemplateGallery();
    });
  });

  el.fAdapter?.addEventListener('change', syncFormAdapterSections);

  el.btnToggleSecret?.addEventListener('click', () => {
    const isPwd = el.fApiKey.type === 'password';
    el.fApiKey.type = isPwd ? 'text' : 'password';
    el.btnToggleSecret.textContent = isPwd ? '隐藏' : '显示';
  });

  el.btnTestNode?.addEventListener('click', async () => {
    const payload = collectStudioPayload();
    showTestBanner('', '正在测试连通性...');
    try {
      const data = await apiFetch('/api/agents/test', {
        method: 'POST',
        body: JSON.stringify({ ...payload, existingId: state.studioEditingId || undefined }),
      });
      const h = data.health;
      if (h?.ok) {
        const detail = [h.detail || h.version || '连通成功', h.path].filter(Boolean).join(' · ');
        showTestBanner('ok', `✔ ${detail}`);
      } else {
        showTestBanner('err', `✖ ${h?.error || '连接失败'}`);
      }
    } catch (err) {
      showTestBanner('err', `✖ 测试异常：${err.message}`);
    }
  });

  el.studioForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const payload = collectStudioPayload();
    if (!payload.name) {
      toast('请填写节点显示名称', 'error');
      return;
    }

    try {
      if (state.studioEditingId) {
        await apiFetch(`/api/agents/${encodeURIComponent(state.studioEditingId)}`, {
          method: 'PATCH',
          body: JSON.stringify(payload),
        });
        toast(`已更新节点「${payload.name}」并持久化配置`);
      } else {
        const created = await apiFetch('/api/agents', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        state.studioEditingId = created.agent?.id || null;
        toast(`已接入新节点「${payload.name}」，可直接在讨论室 @ 使用`);
      }
      void hooks.runDoctorCheck(true);
      closeNodeStudio();
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  el.btnCloneNode?.addEventListener('click', () => {
    if (!state.studioEditingId) return;
    const srcName = el.fName.value.trim();
    state.studioEditingId = null;
    state.studioColor = pickNextAvailableColor(state.studioColor, state.config?.agents || [], null);
    el.lockedIdentity.classList.add('hidden');
    el.providerModelFields.classList.remove('hidden');
    el.fName.value = `${srcName} 2`;
    el.fAliases.value = '';
    el.formBannerTitle.textContent = `克隆为新助手 · ${srcName}`;
    el.btnCloneNode.classList.add('hidden');
    el.btnDeleteNode.classList.add('hidden');
    renderColorSwatches();
    syncFormAdapterSections();
    el.fName.focus();
    toast('已解锁提供方与模型，修改后保存即可创建新助手');
  });

  el.fAvatar?.addEventListener('input', renderAvatarGrid);

  el.btnDeleteNode?.addEventListener('click', async () => {
    if (!state.studioEditingId) return;
    const targetId = state.studioEditingId;
    try {
      await apiFetch(`/api/agents/${encodeURIComponent(targetId)}`, { method: 'DELETE' });
      toast(`已移除节点 ${targetId}`);
      renderTemplateGallery();
    } catch (err) {
      toast(err.message, 'error');
    }
  });
}
