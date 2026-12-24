import {
  apiFetch,
  escapeAttr,
  formatCompactSessionTime,
  getRoomAgents,
  state,
  toast,
} from './state.js';
import { rememberDeadEnd } from './memory.js';
import { resolveAgentVisual } from './visuals.js';

const NODE_W = 244;
const NODE_H = 104;
const COL_GAP = 108;
const ROW_GAP = 34;
const PAD_X = 72;
const PAD_Y = 56;
const MIN_ZOOM = 0.35;
const MAX_ZOOM = 1.85;

let modal = null;
let viewportEl = null;
let stageEl = null;
let edgesSvg = null;
let nodesLayer = null;
let dockEl = null;
let subtitleEl = null;
let zoomLabelEl = null;

let isOpen = false;
let lineageData = null;
let positions = new Map();
let bounds = { width: 800, height: 500 };
let selectedId = null;
let selected = [], retry;
const anchors = new Map();
let previewState, mapEpoch, draft = '', loadTicket = 0;
let previewReqSeq = 0;
let sending = false;

let tx = 40;
let ty = 40;
let zoom = 1;
let dragging = false;
let dragStartX = 0;
let dragStartY = 0;
let dragOrigTx = 0;
let dragOrigTy = 0;
let movedDuringDrag = false;

function padSeq(seq) {
  return '#' + String(seq).padStart(3, '0');
}

function makeRequestId() {
  if (globalThis.crypto?.randomUUID) return `lmap-${globalThis.crypto.randomUUID()}`;
  return `lmap-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Lightweight local tree size calculation from `state.sessions` (zero API calls)
 * to keep the topbar `分叉地图` badge synchronized.
 */
export function currentLineage() {
  const sessions = state.sessions || [];
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const adj = new Map();
  const link = (a, b) => {
    if (!a || !b || a === b) return;
    if (!adj.has(a)) adj.set(a, new Set());
    if (!adj.has(b)) adj.set(b, new Set());
    adj.get(a).add(b);
    adj.get(b).add(a);
  };
  for (const s of sessions) {
    if (s.forkedFrom?.sessionId) link(s.id, s.forkedFrom.sessionId);
  }
  if (state.forkedFrom?.sessionId) link(state.sessionId, state.forkedFrom.sessionId);

  const visited = new Set([state.sessionId]);
  const queue = [state.sessionId];
  let existingCount = 0;
  while (queue.length > 0) {
    const id = queue.shift();
    if (byId.has(id) || id === state.sessionId) existingCount += 1;
    for (const next of adj.get(id) || []) {
      if (!visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }

  return { visited, total: Math.max(1, existingCount) };
}

export function updateLineageTopbarBadge() {
  const btn = document.getElementById('btn-lineage-map');
  const badge = document.getElementById('lineage-map-count');
  if (!btn || !badge) return;
  btn.classList.toggle('hidden', !state.sessionId);
  if (!state.sessionId) return;
  const { total } = currentLineage();
  badge.textContent = String(total);
  badge.classList.toggle('hidden', total <= 1);
  btn.classList.toggle('has-branches', total > 1);
}

function ensureModal() {
  if (modal) return modal;
  modal = document.createElement('div');
  modal.id = 'lineage-map-modal';
  modal.className = 'lineage-backdrop hidden';
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  modal.setAttribute('aria-label', '会话分叉管理地图');
  modal.innerHTML = `
    <div class="lineage-shell">
      <header class="lineage-head">
        <div class="lineage-head-left">
          <div class="lineage-title-row">
            <svg class="icon" aria-hidden="true"><use href="#i-lineage"/></svg>
            <h2>会话分叉地图</h2>
            <span class="lineage-subtitle" id="lineage-subtitle">加载中…</span>
          </div>
          <p class="lineage-hint">单击分支提问，勾选或按 Ctrl / ⌘ 点击可多选，最多 4 个来源。只带入分叉后的增量。</p>
        </div>
        <div class="lineage-head-actions">
          <div class="lineage-zoom-group" role="group" aria-label="画布缩放">
            <button type="button" class="lineage-tool-btn" data-lmap="zoom-out" title="缩小">−</button>
            <span class="lineage-zoom-val" id="lineage-zoom-val">100%</span>
            <button type="button" class="lineage-tool-btn" data-lmap="zoom-in" title="放大">+</button>
          </div>
          <button type="button" class="lineage-tool-btn" data-lmap="fit" title="适配整棵树">适配全树</button>
          <button type="button" class="lineage-tool-btn" data-lmap="center" title="居中定位当前会话">定位当前</button>
          <button type="button" class="lineage-tool-btn" data-lmap="refresh" title="刷新分叉地图">刷新</button>
          <button type="button" class="lineage-close-btn" data-lmap="close" aria-label="关闭分叉地图" title="关闭 (Esc)">
            <svg class="icon" aria-hidden="true"><use href="#i-close"/></svg>
          </button>
        </div>
      </header>

      <div class="lineage-canvas-viewport" id="lineage-canvas-viewport">
        <div class="lineage-stage" id="lineage-stage">
          <svg class="lineage-edges" id="lineage-edges" aria-hidden="true"></svg>
          <div class="lineage-nodes" id="lineage-nodes"></div>
        </div>
        <div class="lineage-legend">
          <span class="lineage-legend-item"><i class="leg-solid"></i>分叉血缘</span>
          <span class="lineage-legend-item"><i class="leg-dashed"></i>跨分支参考</span>
          <span class="lineage-legend-item"><i class="leg-current"></i>当前会话</span>
        </div>
      </div>

      <footer class="lineage-dock" id="lineage-dock"></footer>
    </div>
  `;
  document.body.appendChild(modal);

  viewportEl = modal.querySelector('#lineage-canvas-viewport');
  stageEl = modal.querySelector('#lineage-stage');
  edgesSvg = modal.querySelector('#lineage-edges');
  nodesLayer = modal.querySelector('#lineage-nodes');
  dockEl = modal.querySelector('#lineage-dock');
  subtitleEl = modal.querySelector('#lineage-subtitle');
  zoomLabelEl = modal.querySelector('#lineage-zoom-val');

  modal.addEventListener('click', (e) => {
    if (e.target === modal) {
      closeLineageMap();
      return;
    }
    const actBtn = e.target.closest('[data-lmap]');
    if (!actBtn) return;
    const act = actBtn.dataset.lmap;
    if (act === 'close') closeLineageMap();
    else if (act === 'zoom-in') zoomAtCenter(zoom * 1.18);
    else if (act === 'zoom-out') zoomAtCenter(zoom / 1.18);
    else if (act === 'fit') fitCanvas();
    else if (act === 'center') centerOnNode(lineageData?.currentSessionId);
    else if (act === 'refresh') void loadLineage({ keepSelection: true });
  });

  // Canvas drag panning
  viewportEl.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    movedDuringDrag = false;
    if (e.target.closest('.lineage-node') || e.target.closest('.lineage-edge-hit')) return;
    dragging = true;
    dragStartX = e.clientX;
    dragStartY = e.clientY;
    dragOrigTx = tx;
    dragOrigTy = ty;
    viewportEl.classList.add('is-dragging');
    viewportEl.setPointerCapture(e.pointerId);
  });

  viewportEl.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    const dx = e.clientX - dragStartX;
    const dy = e.clientY - dragStartY;
    if (Math.abs(dx) > 3 || Math.abs(dy) > 3) movedDuringDrag = true;
    tx = dragOrigTx + dx;
    ty = dragOrigTy + dy;
    applyTransform();
  });

  const endDrag = (e) => {
    if (!dragging) return;
    dragging = false;
    viewportEl.classList.remove('is-dragging');
    if (e?.pointerId != null && viewportEl.hasPointerCapture?.(e.pointerId)) {
      viewportEl.releasePointerCapture(e.pointerId);
    }
    if (movedDuringDrag) setTimeout(() => { movedDuringDrag = false; }, 0);
  };
  viewportEl.addEventListener('pointerup', endDrag);
  viewportEl.addEventListener('pointercancel', endDrag);

  // Wheel zoom around cursor
  viewportEl.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      const rect = viewportEl.getBoundingClientRect();
      const cx = e.clientX - rect.left;
      const cy = e.clientY - rect.top;
      const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
      setZoomAround(zoom * factor, cx, cy);
    },
    { passive: false },
  );

  return modal;
}

function applyTransform() {
  if (!stageEl) return;
  stageEl.style.transform = `translate(${tx}px, ${ty}px) scale(${zoom})`;
  if (zoomLabelEl) zoomLabelEl.textContent = `${Math.round(zoom * 100)}%`;
}

function setZoomAround(nextZoom, cx, cy) {
  const clamped = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, nextZoom));
  const ratio = clamped / zoom;
  tx = cx - (cx - tx) * ratio;
  ty = cy - (cy - ty) * ratio;
  zoom = clamped;
  applyTransform();
}

function zoomAtCenter(nextZoom) {
  if (!viewportEl) return;
  const rect = viewportEl.getBoundingClientRect();
  setZoomAround(nextZoom, rect.width / 2, rect.height / 2);
}

function fitCanvas() {
  if (!viewportEl || !bounds.width || !bounds.height) return;
  const rect = viewportEl.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const scaleX = (rect.width - 48) / bounds.width;
  const scaleY = (rect.height - 48) / bounds.height;
  zoom = Math.max(MIN_ZOOM, Math.min(1.05, Math.min(scaleX, scaleY)));
  tx = (rect.width - bounds.width * zoom) / 2;
  ty = (rect.height - bounds.height * zoom) / 2;
  applyTransform();
}

function centerOnNode(nodeId) {
  if (!viewportEl || !nodeId) return;
  const pos = positions.get(nodeId);
  if (!pos) return;
  const rect = viewportEl.getBoundingClientRect();
  const cx = pos.x + NODE_W / 2;
  const cy = pos.y + NODE_H / 2;
  tx = rect.width / 2 - cx * zoom;
  ty = rect.height / 2 - cy * zoom;
  applyTransform();
}

/**
 * Tidy left-to-right tree layout: root at column 0, children stacked cleanly
 * by subtree height so nodes never overlap.
 */
function computeLayout(tree) {
  const childrenMap = new Map();
  for (const n of tree.nodes) childrenMap.set(n.id, []);
  for (const e of tree.edges) {
    if (childrenMap.has(e.from)) childrenMap.get(e.from).push(e.to);
  }

  const slotHeight = new Map();
  const measure = (id, depth, visited) => {
    if (visited.has(id)) return 1;
    visited.add(id);
    const kids = childrenMap.get(id) || [];
    if (kids.length === 0) {
      slotHeight.set(id, 1);
      return 1;
    }
    let sum = 0;
    for (const k of kids) sum += measure(k, depth + 1, visited);
    slotHeight.set(id, Math.max(1, sum));
    return slotHeight.get(id);
  };
  measure(tree.rootId, 0, new Set());

  const pos = new Map();
  let maxRight = 0;
  let maxBottom = 0;
  const place = (id, depth, rowStart, visited) => {
    if (visited.has(id)) return;
    visited.add(id);
    const span = slotHeight.get(id) || 1;
    const x = PAD_X + depth * (NODE_W + COL_GAP);
    const centerRow = rowStart + (span - 1) / 2;
    const y = PAD_Y + centerRow * (NODE_H + ROW_GAP);
    pos.set(id, { x, y, depth });
    maxRight = Math.max(maxRight, x + NODE_W);
    maxBottom = Math.max(maxBottom, y + NODE_H);

    let cursor = rowStart;
    for (const k of childrenMap.get(id) || []) {
      const kSpan = slotHeight.get(k) || 1;
      place(k, depth + 1, cursor, visited);
      cursor += kSpan;
    }
  };
  place(tree.rootId, 0, 0, new Set());

  // Safety net for any disconnected nodes
  let extraY = maxBottom + ROW_GAP;
  for (const n of tree.nodes) {
    if (!pos.has(n.id)) {
      pos.set(n.id, { x: PAD_X, y: extraY, depth: 0 });
      maxRight = Math.max(maxRight, PAD_X + NODE_W);
      maxBottom = Math.max(maxBottom, extraY + NODE_H);
      extraY += NODE_H + ROW_GAP;
    }
  }

  return {
    positions: pos,
    width: Math.max(640, maxRight + PAD_X),
    height: Math.max(360, maxBottom + PAD_Y),
  };
}

function renderGraph() {
  if (!lineageData || !edgesSvg || !nodesLayer) return;
  const layout = computeLayout(lineageData);
  positions = layout.positions;
  bounds = { width: layout.width, height: layout.height };

  stageEl.style.width = `${bounds.width}px`;
  stageEl.style.height = `${bounds.height}px`;
  edgesSvg.setAttribute('width', String(bounds.width));
  edgesSvg.setAttribute('height', String(bounds.height));
  edgesSvg.setAttribute('viewBox', `0 0 ${bounds.width} ${bounds.height}`);

  // 1. Render SVG edges (solid lineage edges + dashed cross-branch reference edges)
  const svgParts = [
    `<defs>
      <marker id="lmap-arrow-ref" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
        <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="currentColor"></path>
      </marker>
    </defs>`,
  ];

  for (const e of lineageData.edges) {
    const p1 = positions.get(e.from);
    const p2 = positions.get(e.to);
    if (!p1 || !p2) continue;
    const x1 = p1.x + NODE_W;
    const y1 = p1.y + NODE_H / 2;
    const x2 = p2.x;
    const y2 = p2.y + NODE_H / 2;
    const dx = Math.max(44, (x2 - x1) * 0.5);
    const path = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
    const midX = (x1 + x2) / 2;
    const midY = (y1 + y2) / 2;
    const label = padSeq(e.forkSeq);
    svgParts.push(
      `<g class="lineage-edge-lineage">
        <path class="edge-solid" d="${path}" />
        <rect class="edge-pill-bg" x="${midX - 22}" y="${midY - 10}" width="44" height="20" rx="10" />
        <text class="edge-pill-text" x="${midX}" y="${midY + 3.5}" text-anchor="middle">${escapeAttr(label)}</text>
      </g>`,
    );
  }

  for (let idx = 0; idx < (lineageData.crossBranchRefs || []).length; idx += 1) {
    const ref = lineageData.crossBranchRefs[idx];
    const p1 = positions.get(ref.from);
    const p2 = positions.get(ref.to);
    if (!p1 || !p2) continue;
    const x1 = p1.x + NODE_W / 2;
    const y1 = p1.y + (p1.y <= p2.y ? NODE_H : 0);
    const x2 = p2.x + NODE_W / 2;
    const y2 = p2.y + (p1.y <= p2.y ? 0 : NODE_H);
    const curveLift = (idx % 2 === 0 ? 1 : -1) * (36 + (idx % 3) * 16);
    const cx = (x1 + x2) / 2 + curveLift;
    const cy = (y1 + y2) / 2 + (Math.abs(y1 - y2) < 20 ? -56 - (idx % 3) * 18 : 0);
    const d = `M ${x1} ${y1} Q ${cx} ${cy} ${x2} ${y2}`;
    const tip = `${ref.sourceTitle} (${padSeq(ref.fromSeq)}~${padSeq(ref.toSeq)}) → #${String(ref.seq).padStart(3, '0')} ${ref.promptPreview}`;
    svgParts.push(
      `<g class="lineage-edge-ref" data-ref-idx="${idx}">
        <path class="edge-dashed" d="${d}" marker-end="url(#lmap-arrow-ref)" />
        <path class="lineage-edge-hit" d="${d}" data-ref-idx="${idx}"><title>${escapeAttr(tip)}</title></path>
      </g>`,
    );
  }

  edgesSvg.innerHTML = svgParts.join('');
  edgesSvg.querySelectorAll('.lineage-edge-hit').forEach((hit) => {
    hit.addEventListener('click', (e) => {
      e.stopPropagation();
      const idx = Number(hit.dataset.refIdx);
      const ref = lineageData?.crossBranchRefs?.[idx];
      if (!ref) return;
      void jumpToCrossRef(ref);
    });
  });

  // 2. Render HTML node cards (minimalist, zero card bloat)
  const frag = document.createDocumentFragment();
  for (const node of lineageData.nodes) {
    const pos = positions.get(node.id);
    if (!pos) continue;
    const card = document.createElement('button');
    card.type = 'button';
    const isSelected = selected.includes(node.id) || selectedId === node.id;
    const isRunning = node.activity === 'running' || node.activity === 'waiting';
    card.className = [
      'lineage-node',
      node.isCurrent ? 'is-current' : '',
      node.missing ? 'is-missing' : '',
      isSelected ? 'is-selected' : '',
      isRunning ? 'is-running' : '',
    ]
      .filter(Boolean)
      .join(' ');
    card.dataset.nodeId = node.id;
    card.setAttribute('aria-pressed', String(isSelected));
    card.style.left = `${pos.x}px`;
    card.style.top = `${pos.y}px`;
    card.style.width = `${NODE_W}px`;
    card.style.minHeight = `${NODE_H}px`;

    const badges = [];
    if (node.deadEnd) badges.push('<span class="ln-badge ln-badge-missing">死胡同</span>');
    if (!node.missing && !node.isCurrent)
      badges.push(`<span data-multi title="多选分支（也可按 Ctrl / ⌘ 点击）">${selected.includes(node.id) ? '☑' : '☐'}</span>`);
    if (node.isCurrent) badges.push('<span class="ln-badge ln-badge-cur">当前</span>');
    if (node.missing) badges.push('<span class="ln-badge ln-badge-missing">已删除</span>');
    else if (isRunning) badges.push('<span class="ln-badge ln-badge-run">运行中</span>');
    if (node.worktreeBranch) {
      badges.push(`<span class="ln-badge ln-badge-wt" title="Git Worktree">${escapeAttr(node.worktreeBranch)}</span>`);
    }

    const metaBits = [];
    if (!node.missing) metaBits.push(`${node.messageCount} 条消息`);
    if (node.forkSeq != null) metaBits.push(`分叉自 ${padSeq(node.forkSeq)}`);
    else if (!node.missing) metaBits.push('主线起点');
    if (node.updatedAt) metaBits.push(formatCompactSessionTime(node.updatedAt));

    card.innerHTML = `
      <div class="ln-top">
        <span class="ln-title" title="${escapeAttr(node.displayTitle)}">${escapeAttr(node.displayTitle)}</span>
        <div class="ln-badges">${badges.join('')}</div>
      </div>
      <div class="ln-meta">${escapeAttr(metaBits.join(' · '))}</div>
      <div class="ln-preview">${escapeAttr(node.preview || '')}</div>
    `;

    card.addEventListener('click', (e) => {
      e.stopPropagation();
      if (movedDuringDrag) return;
      selectNode(node.id, e.ctrlKey || e.metaKey || Boolean(e.target.closest('[data-multi]')));
    });
    card.addEventListener('dblclick', (e) => {
      e.stopPropagation();
      if (!e.ctrlKey && !e.metaKey && !e.target.closest('[data-multi]') && !node.missing && !node.isCurrent) {
        void switchToBranch(node.id);
      }
    });
    frag.appendChild(card);
  }
  nodesLayer.replaceChildren(frag);
}

function selectNode(nodeId, additive = false, restore = false) {
  if (sending) return;
  const node = lineageData?.nodes.find(n => n.id === nodeId);
  if (!node) return;
  if (node.isCurrent || node.missing) selected = [];
  else if (restore) selected = selected.filter(id => lineageData.nodes.some(n => n.id === id && !n.missing && !n.isCurrent));
  else if (!additive) selected = [nodeId];
  else if (selected.includes(nodeId)) selected = selected.filter(id => id !== nodeId);
  else if (selected.length < 4) selected.push(nodeId);
  else return toast('最多同时选择 4 个来源分支');
  selectedId = selected.at(-1) || (node.missing ? nodeId : lineageData.currentSessionId);
  for (const id of anchors.keys()) if (!selected.includes(id)) anchors.delete(id);
  for (const card of nodesLayer.querySelectorAll('.lineage-node')) {
    const active = selected.includes(card.dataset.nodeId) || card.dataset.nodeId === selectedId;
    card.classList.toggle('is-selected', active);
    card.setAttribute('aria-pressed', String(active));
    const check = card.querySelector('[data-multi]');
    if (check) check.textContent = active ? '☑' : '☐';
  }
  ++previewReqSeq;
  if (selected.length) void fetchNodePreview();
  else renderDock();
}

async function fetchNodePreview() {
  const ticket = ++previewReqSeq;
  previewState = { loading: true };
  renderDock();
  try {
    const frozen = [...anchors.values()];
    const data = await apiFetch('/api/sessions/lineage/preview', {
      method: 'POST', body: JSON.stringify({ sourceSessionIds: selected, anchors: frozen.length ? frozen : undefined }),
    });
    if (ticket !== previewReqSeq || !isOpen) return;
    for (const p of data.previews) {
      if (p.throughMessageId) anchors.set(p.sourceSessionId, { sessionId: p.sourceSessionId,
        throughMessageId: p.throughMessageId, throughSeq: p.throughSeq });
    }
    const first = data.previews[0];
    previewState = { data: { ...first, previews: data.previews, deltaCount: data.totalCount,
      sourceTitle: data.previews.map(p => p.sourceTitle).join('、') } };
  } catch (err) {
    if (ticket !== previewReqSeq) return;
    previewState = { error: err.message || '加载分支增量失败' };
  }
  renderDock();
}

function renderDock() {
  if (!dockEl || !lineageData) return;
  const node = lineageData.nodes.find((n) => n.id === selectedId);
  if (!node) {
    dockEl.innerHTML = `<div class="lineage-dock-empty">点击画布中任意其他分支节点，即可直接输入提示词并将该分支分叉后的内容带入当前会话。</div>`;
    return;
  }

  if (node.missing) {
    dockEl.innerHTML = `
      <div class="lineage-dock-bar">
        <div class="lineage-dock-info">
          <strong>${escapeAttr(node.displayTitle)}</strong>
          <span class="lineage-dock-sub">原始父会话已删除，仅保留树状血缘占位；其下仍存在的兄弟分支可互相引用。</span>
        </div>
      </div>`;
    return;
  }

  if (node.isCurrent) {
    dockEl.innerHTML = `
      <div class="lineage-dock-bar">
        <div class="lineage-dock-info">
          <span class="ln-badge ln-badge-cur">当前所在会话</span>
          <strong>${escapeAttr(node.displayTitle)}</strong>
          <span class="lineage-dock-sub">共 ${node.messageCount} 条消息 · 点击画布中的其他分支即可发起跨分支提问</span>
        </div>
        <div class="lineage-dock-btns">
          ${node.messageCount > 0 ? '<button type="button" class="lineage-btn-sec" data-dock="fork-node">从当前末条分叉</button>' : ''}
        </div>
      </div>`;
    dockEl.querySelector('[data-dock="fork-node"]')?.addEventListener('click', () => {
      void forkFromNode(node);
    });
    return;
  }

  const cached = previewState;
  const preview = cached?.data;
  const isLoading = Boolean(cached?.loading);
  const previewErr = cached?.error;
  const canSend = Boolean(preview && preview.deltaCount > 0 && preview.previews.every(p => p.throughMessageId) && !sending);

  let statusHtml = '';
  if (isLoading) {
    statusHtml = '<span class="lineage-dock-sub">正在核验共同分叉点与新增内容…</span>';
  } else if (previewErr) {
    statusHtml = `<span class="lineage-dock-err">${escapeAttr(previewErr)}</span>`;
  } else if (preview) {
    if (preview.previews.some(p => !p.throughMessageId)) {
      statusHtml = '<span class="lineage-dock-warn">存在无增量分支，请取消选择。</span>';
    } else if (selected.length > 1) {
      statusHtml = `<span class="lineage-dock-sub">去重后新增 ${preview.deltaCount} 条</span>`;
    } else if (preview.deltaCount === 0) {
      statusHtml = `<span class="lineage-dock-warn">共同分叉点 ${padSeq(preview.lcaSeq)} 之后暂无新增对话内容，无法作为跨分支参考发送。</span>`;
    } else {
      const range =
        preview.fromSeq === preview.toSeq
          ? padSeq(preview.fromSeq)
          : `${padSeq(preview.fromSeq)}~${padSeq(preview.toSeq)}`;
      const runningTag = preview.sourceRunning
        ? '<span class="ln-badge ln-badge-run">生成中 · 仅取已落盘记录</span>'
        : '';
      statusHtml = `<span class="lineage-dock-sub">共同分叉点 <code>${padSeq(preview.lcaSeq)}</code> · 将仅附带分叉后 <strong>${preview.deltaCount} 条</strong>（<code>${range}</code>）并发送到当前会话</span>${runningTag}`;
    }
  }

  const agents = getRoomAgents();
  const mentionChipsHtml = agents.length
    ? `<div class="lineage-mention-row">${agents
        .map((a) => {
          const vis = resolveAgentVisual(a.id);
          return `<button type="button" class="lineage-mention-chip" data-mention="${escapeAttr(vis.handle)}" style="--chip-color:${vis.color}">${escapeAttr(vis.handle)}</button>`;
        })
        .join('')}</div>`
    : '';

  const tailHtml =
    preview?.tail?.length
      ? `<details class="lineage-tail-details">
          <summary>查看该分支分叉后末尾 ${preview.tail.length} 条摘要</summary>
          <div class="lineage-tail-list">
            ${preview.tail
              .map(
                (t) =>
                  `<div class="lineage-tail-item"><code>${padSeq(t.seq)}</code> <strong>${escapeAttr(t.senderName)}</strong>：${escapeAttr(t.excerpt)}</div>`,
              )
              .join('')}
          </div>
        </details>`
      : '';

  // Preserve any in-progress user draft when preview finishes loading
  const multi = selected.length > 1;
  const chips = multi ? selected.map(id => {
    const title = lineageData.nodes.find(n => n.id === id)?.displayTitle || id;
    const info = preview?.previews.find(p => p.sourceSessionId === id);
    return `<button class="lineage-btn-sec" type="button" data-remove="${escapeAttr(id)}">${escapeAttr(title)} ${info ? '+' + info.messageCount : ''} ×</button>`;
  }).join('') : '';

  dockEl.innerHTML = `
    <div class="lineage-dock-compose">
      <div class="lineage-dock-top">
        <div class="lineage-dock-info">
          <span class="ln-badge ln-badge-src">参考分支</span>
          <strong>${multi ? '已选 ' + selected.length + ' 个分支' : escapeAttr(node.displayTitle)}</strong>
          ${chips}${statusHtml}
        </div>
        <div class="lineage-dock-btns">
          ${multi ? '<button type="button" class="lineage-btn-sec" data-clear>清空选择</button>' : `
          ${node.deadEnd || state.strictBlind || isLoading || previewErr ? '' : '<button type="button" class="lineage-btn-sec" data-dead>记为死胡同</button>'}
          <button type="button" class="lineage-btn-sec" data-dock="switch-node">切换到该分支</button>
          ${node.messageCount > 0 ? '<button type="button" class="lineage-btn-sec" data-dock="fork-node">由此分叉</button>' : ''}` }
        </div>
      </div>
      ${tailHtml}
      <div class="lineage-input-row">
        <div class="lineage-input-wrap">
          ${mentionChipsHtml}
          <textarea
            id="lineage-prompt-input"
            class="lineage-prompt-input"
            rows="2"
            data-source-id="${escapeAttr(node.id)}"
            placeholder="输入你的提示词（直接发送到当前会话；Ctrl+Enter 发送）"
            ${canSend ? '' : 'disabled'}
          ></textarea>
        </div>
        <button type="button" class="lineage-btn-send" id="lineage-btn-send" ${canSend ? '' : 'disabled'}>
          ${sending ? '发送中…' : '发送到当前会话'}
        </button>
      </div>
    </div>
  `;

  const textarea = dockEl.querySelector('#lineage-prompt-input');
  textarea.value = draft;
  textarea.oninput = () => { draft = textarea.value; };
  for (const chip of dockEl.querySelectorAll('[data-remove]')) chip.onclick = () => selectNode(chip.dataset.remove, true);
  dockEl.querySelector('[data-clear]')?.addEventListener('click', () => selectNode(lineageData.currentSessionId));
  dockEl.querySelector('[data-dead]')?.addEventListener('click', () => {
    if (mapEpoch === state.epoch) rememberDeadEnd(node.displayTitle, '', [], { branchSessionId: node.id });
  });

  dockEl.querySelector('[data-dock="switch-node"]')?.addEventListener('click', () => {
    void switchToBranch(node.id);
  });
  dockEl.querySelector('[data-dock="fork-node"]')?.addEventListener('click', () => {
    void forkFromNode(node);
  });
  dockEl.querySelectorAll('[data-mention]').forEach((chip) => {
    chip.addEventListener('click', () => {
      if (!textarea || textarea.disabled) return;
      const handle = chip.dataset.mention;
      const cur = textarea.value;
      const prefix = cur && !/\s$/.test(cur) ? ' ' : '';
      draft = textarea.value = `${cur}${prefix}${handle} `;
      textarea.focus();
    });
  });

  const submit = async () => {
    if (!canSend || sending || !textarea.isConnected) return;
    if (state.epoch !== mapEpoch || state.sessionId !== lineageData.currentSessionId) return toast('讨论室已切换，请重新打开地图');
    const text = textarea.value.trim();
    if (!text) {
      toast('请先输入提示词', 'info');
      textarea.focus();
      return;
    }
    const ticket = loadTicket;
    const refs = selected.map(id => anchors.get(id));
    if (!refs.length || refs.some(r => !r)) return;
    const signature = JSON.stringify([mapEpoch, text, refs]);
    if (retry?.signature !== signature) retry = { signature, id: makeRequestId() };
    sending = true;
    renderDock();
    try {
      const res = await apiFetch('/api/message', {
        method: 'POST',
        body: JSON.stringify({
          text,
          sessionId: state.sessionId,
          clientRequestId: retry.id,
          ...(multi ? { branchRefs: refs } : { branchRef: refs[0] }),
        }),
      });
      if (ticket !== loadTicket) return;
      retry = undefined;
      if (res.branchRefTruncated) {
        toast(`已带入「${preview.sourceTitle}」分叉后增量（按预算截断早段）并发送到当前会话`, 'info');
      } else {
        toast(`已带入「${preview.sourceTitle}」分叉后 ${preview.deltaCount} 条内容并发送到当前会话`);
      }
      closeLineageMap();
    } catch (err) {
      if (ticket !== loadTicket || !isOpen) return;
      toast(err.message || '发送失败', 'error');
      sending = false;
      renderDock();
    } finally {
      if (ticket === loadTicket) sending = false;
    }
  };

  dockEl.querySelector('#lineage-btn-send')?.addEventListener('click', () => void submit());
  textarea?.addEventListener('keydown', (e) => {
    if (!e.isComposing && (e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      void submit();
    }
  });
  if (canSend && textarea) {
    requestAnimationFrame(() => { if (isOpen && textarea.isConnected && !document.querySelector('dialog[open]')) textarea.focus(); });
  }
}

async function switchToBranch(sessionId) {
  try {
    await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/load`, {
      method: 'POST',
      body: JSON.stringify({ workspaceId: state.workspaceId }),
    });
    closeLineageMap();
  } catch (err) {
    toast(err.message || '切换会话失败', 'error');
  }
}

async function forkFromNode(node) {
  if (!node || node.missing || !node.messageCount) return;
  try {
    await apiFetch(`/api/sessions/${encodeURIComponent(node.id)}/fork`, {
      method: 'POST',
      body: JSON.stringify({ upToSeq: node.messageCount, switchTo: true }),
    });
    toast(`已从「${node.displayTitle}」创建并切换到新分支`);
    closeLineageMap();
  } catch (err) {
    toast(err.message || '创建分支失败', 'error');
  }
}

async function jumpToCrossRef(ref) {
  if (ref.to === state.sessionId) {
    closeLineageMap();
    const card = document.querySelector(`.msg-card[data-msg-id="${CSS.escape(ref.messageId)}"]`);
    if (card) {
      card.scrollIntoView({ behavior: 'smooth', block: 'center' });
      card.classList.add('search-focus');
      setTimeout(() => card.classList.remove('search-focus'), 1800);
    } else {
      toast(`该引用位于当前会话 ${padSeq(ref.seq)}`, 'info');
    }
    return;
  }
  await switchToBranch(ref.to);
}

async function loadLineage({ focusSessionId = null, keepSelection = false } = {}) {
  if (!state.sessionId) return;
  if (sending) return;
  if (subtitleEl) subtitleEl.textContent = '加载中…';
  dockEl.replaceChildren();
  nodesLayer.replaceChildren();
  const ticket = ++loadTicket;
  mapEpoch = state.epoch;
  anchors.clear();
  if (!keepSelection) selected = [];
  ++previewReqSeq;
  try {
    const data = await apiFetch('/api/sessions/lineage');
    if (!isOpen || ticket !== loadTicket || mapEpoch !== state.epoch) return;
    lineageData = data.lineage;
    const realNodes = lineageData.nodes.filter((n) => !n.missing).length;
    const refCount = lineageData.crossBranchRefs?.length || 0;
    if (subtitleEl) {
      subtitleEl.textContent = `共 ${realNodes} 个分支${refCount > 0 ? ` · ${refCount} 条跨分支参考` : ''}`;
    }
    if (!keepSelection) {
      if (focusSessionId && lineageData.nodes.some((n) => n.id === focusSessionId)) {
        selectedId = focusSessionId;
      } else {
        selectedId = lineageData.currentSessionId;
      }
    } else if (!lineageData.nodes.some((n) => n.id === selectedId)) {
      selectedId = lineageData.currentSessionId;
    }

    renderGraph();
    requestAnimationFrame(() => {
      fitCanvas();
      if (focusSessionId && focusSessionId !== lineageData.currentSessionId) {
        centerOnNode(focusSessionId);
      }
    });
    selectNode(selectedId, false, keepSelection);
  } catch (err) {
    if (subtitleEl) subtitleEl.textContent = '加载失败';
    toast(err.message || '加载分叉地图失败', 'error');
  }
}

export function openLineageMap(options = {}) {
  if (!state.sessionId) {
    toast('请先打开一个会话', 'info');
    return;
  }
  ensureModal();
  draft = '';
  retry = undefined;
  dragging = false;
  movedDuringDrag = false;
  isOpen = true;
  sending = false;
  modal.classList.remove('hidden');
  void loadLineage(options);
}

export function closeLineageMap() {
  if (!modal || !isOpen) return;
  ++previewReqSeq;
  ++loadTicket;
  dragging = false;
  movedDuringDrag = false;
  isOpen = false;
  modal.classList.add('hidden');
}

export function bindLineageMapEvents() {
  document.addEventListener('branch-dead-end', e => {
    if (!isOpen || mapEpoch !== state.epoch) return;
    const node = lineageData?.nodes.find(n => n.id === e.detail);
    if (node) { node.deadEnd = true; renderGraph(); renderDock(); }
  });
  document.getElementById('btn-lineage-map')?.addEventListener('click', () => {
    openLineageMap();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && isOpen && !document.querySelector('dialog[open]')) {
      e.preventDefault();
      closeLineageMap();
    }
  });
}
