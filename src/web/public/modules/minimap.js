import { escapeAttr, formatTime, state } from './state.js';
import { resolveAgentVisual } from './visuals.js';

const TOP_PAD = 6;
const MIN_VIEWPORT_H = 18;

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

class TimelineMinimap {
  constructor() {
    this.railEl = null;
    this.innerEl = null;
    this.canvas = null;
    this.viewportEl = null;
    this.tooltipEl = null;
    this.liveDotsEl = null;
    this.scrollContainer = null;
    this.timelineEl = null;
    this.onJumpToElement = null;
    this.onJumpToLive = null;

    this.items = [];
    this.totalVisHeight = 0;
    this.usableHeight = 100;
    this.highlightedAgentId = null;
    this.searchMatchSeqs = new Set();
    this.activeSearchSeq = null;
    this.rafLayoutId = null;
    this.rafViewportId = null;
    this.resizeObserver = null;
    this.hideTooltipTimer = null;
    this.tooltipHovered = false;
    this.dragging = false;
    this.dragStartY = 0;
    this.dragOffsetInViewport = 0;
    this.didDrag = false;
  }

  init({
    railEl,
    innerEl,
    canvas,
    viewportEl,
    tooltipEl,
    liveDotsEl,
    scrollContainer,
    timelineEl,
    onJumpToElement,
    onJumpToLive,
  }) {
    this.railEl = railEl;
    this.innerEl = innerEl;
    this.canvas = canvas;
    this.viewportEl = viewportEl;
    this.tooltipEl = tooltipEl;
    this.liveDotsEl = liveDotsEl;
    this.scrollContainer = scrollContainer;
    this.timelineEl = timelineEl;
    this.onJumpToElement = onJumpToElement;
    this.onJumpToLive = onJumpToLive;

    if (!this.railEl || !this.canvas || !this.scrollContainer || !this.timelineEl) return;

    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => this.scheduleRefresh());
      this.resizeObserver.observe(this.timelineEl);
      this.resizeObserver.observe(this.scrollContainer);
    } else {
      window.addEventListener('resize', () => this.scheduleRefresh());
    }

    this.bindInteractions();
    this.scheduleRefresh();
  }

  bindInteractions() {
    const surface = this.innerEl || this.railEl;
    if (!surface) return;

    surface.addEventListener('pointerdown', (e) => {
      if (e.target.closest('#minimap-live-dots') || e.target.closest('#minimap-tooltip')) return;
      if (e.button !== 0 || this.items.length === 0) return;
      e.preventDefault();

      const rect = this.canvas.getBoundingClientRect();
      const y = e.clientY - rect.top;
      const vpRect = this.viewportEl?.getBoundingClientRect();
      const inViewport =
        vpRect && e.clientY >= vpRect.top && e.clientY <= vpRect.bottom && !this.viewportEl.classList.contains('hidden');

      this.dragging = true;
      this.didDrag = false;
      this.dragStartY = e.clientY;
      this.dragOffsetInViewport = inViewport ? e.clientY - vpRect.top : (vpRect?.height || MIN_VIEWPORT_H) / 2;
      this.railEl.classList.add('dragging');
      surface.setPointerCapture?.(e.pointerId);

      if (inViewport) {
        this.scrollByCanvasY(y, true);
      }
    });

    surface.addEventListener('pointermove', (e) => {
      if (e.target.closest('#minimap-tooltip')) return;
      const rect = this.canvas.getBoundingClientRect();
      const y = e.clientY - rect.top;

      if (this.dragging) {
        if (Math.abs(e.clientY - this.dragStartY) > 3) {
          this.didDrag = true;
          this.hideTooltip(true);
        }
        if (this.didDrag) {
          this.scrollByCanvasY(y, true);
        }
        return;
      }

      this.showTooltipAtY(y, rect);
    });

    const finishDrag = (e) => {
      if (!this.dragging) return;
      const wasDrag = this.didDrag;
      this.dragging = false;
      this.railEl.classList.remove('dragging');
      surface.releasePointerCapture?.(e.pointerId);

      if (!wasDrag) {
        const rect = this.canvas.getBoundingClientRect();
        const y = e.clientY - rect.top;
        const targetItem = this.findPrimaryItemAtY(y);
        if (targetItem?.el) {
          this.onJumpToElement?.(targetItem.el);
        }
      }
    };

    surface.addEventListener('pointerup', finishDrag);
    surface.addEventListener('pointercancel', finishDrag);

    surface.addEventListener('pointerleave', () => {
      if (!this.dragging) this.scheduleHideTooltip();
    });

    if (this.tooltipEl) {
      this.tooltipEl.addEventListener('pointerenter', () => {
        this.tooltipHovered = true;
        clearTimeout(this.hideTooltipTimer);
      });
      this.tooltipEl.addEventListener('pointerleave', () => {
        this.tooltipHovered = false;
        this.scheduleHideTooltip();
      });
    }

    this.liveDotsEl?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.onJumpToLive?.();
    });
  }

  scheduleRefresh() {
    if (this.rafLayoutId !== null) return;
    this.rafLayoutId = requestAnimationFrame(() => {
      this.rafLayoutId = null;
      this.refreshNow();
    });
  }

  scheduleViewportUpdate() {
    if (this.rafViewportId !== null) return;
    this.rafViewportId = requestAnimationFrame(() => {
      this.rafViewportId = null;
      this.updateViewport();
    });
  }

  setHighlightedAgent(agentId) {
    const next = agentId || null;
    if (this.highlightedAgentId === next) return;
    this.highlightedAgentId = next;
    if (!this.lockedAgentId) {
      for (const card of this.timelineEl?.querySelectorAll('.role-agent') || []) {
        card.classList.toggle('tracked', !!next && card.dataset.senderId === next);
      }
    }
    this.draw();
  }

  setSearchMatches(seqSet, activeSeq = null) {
    this.searchMatchSeqs = seqSet instanceof Set ? seqSet : new Set();
    this.activeSearchSeq = activeSeq ?? null;
    this.draw();
  }

  renderLiveIndicators() {
    if (!this.liveDotsEl) return;
    const count = state.activeTurns.size;
    if (count === 0) {
      this.liveDotsEl.classList.add('hidden');
      this.liveDotsEl.innerHTML = '';
      return;
    }
    const dots = [...state.activeTurns.values()]
      .slice(0, 4)
      .map((t) => {
        const v = resolveAgentVisual(t.agentId);
        return `<span class="minimap-live-dot" style="background:${v.color}"></span>`;
      })
      .join('');
    this.liveDotsEl.innerHTML = dots;
    this.liveDotsEl.title = `${count} 个节点正在生成，点击跳回实时输出`;
    this.liveDotsEl.setAttribute('aria-label', this.liveDotsEl.title);
    this.liveDotsEl.classList.remove('hidden');
  }

  refreshNow() {
    if (!this.railEl || !this.canvas || !this.timelineEl || !this.scrollContainer) return;
    this.renderLiveIndicators();

    const msgBySeq = new Map();
    for (const m of state.messages || []) {
      msgBySeq.set(m.seq, m);
    }

    const domNodes = [...this.timelineEl.children].filter(
      (node) =>
        !node.classList.contains('hidden') &&
        (node.classList.contains('msg-card') ||
          node.classList.contains('phase-banner') ||
          node.classList.contains('vote-card')),
    );

    if (domNodes.length === 0) {
      this.items = [];
      this.railEl.classList.add('is-empty');
      this.viewportEl?.classList.add('hidden');
      this.hideTooltip(true);
      this.draw();
      return;
    }

    this.railEl.classList.remove('is-empty');
    const cssH = Math.max(80, this.canvas.clientHeight || this.railEl.clientHeight);
    const bottomReserve = state.activeTurns.size > 0 ? 22 : 8;
    const usableH = Math.max(40, cssH - TOP_PAD - bottomReserve);
    this.usableHeight = usableH;

    const rawItems = [];
    for (const node of domNodes) {
      const domTop = node.offsetTop;
      const domHeight = Math.max(16, node.offsetHeight);
      if (node.classList.contains('phase-banner')) {
        rawItems.push({
          el: node,
          kind: 'phase',
          seq: null,
          senderId: 'system',
          senderName: '阶段标记',
          color: '#476e60',
          time: '',
          snippet: node.textContent.replace(/^▸\s*/, '').trim().slice(0, 80),
          isFailed: false,
          domTop,
          domHeight,
          weight: 5.5,
        });
        continue;
      }

      if (node.classList.contains('vote-card') && !node.dataset.msgSeq) {
        rawItems.push({
          el: node,
          kind: 'vote',
          seq: null,
          senderId: 'system',
          senderName: '投票结果',
          color: '#755e44',
          time: '',
          snippet: node.querySelector('.vote-title')?.textContent?.trim().slice(0, 80) || '投票结果',
          isFailed: false,
          domTop,
          domHeight,
          weight: 7,
        });
        continue;
      }

      const seq = Number(node.dataset.msgSeq);
      const msg = msgBySeq.get(seq);
      const role = msg?.role || (node.classList.contains('role-user') ? 'user' : node.classList.contains('role-system') ? 'system' : 'agent');
      const senderId = msg?.senderId || (role === 'user' ? 'user' : role === 'system' ? 'system' : '');
      const visual = resolveAgentVisual(senderId, {
        senderName: msg?.senderName,
      });
      const isVoteMsg = msg?.phase === 'vote:result' || node.classList.contains('vote-card');
      const isFailed = msg?.meta?.status === 'failed' || msg?.meta?.status === 'canceled';
      const kind = isVoteMsg ? 'vote' : role;

      let weight;
      if (kind === 'user') {
        weight = clamp(Math.pow(Math.max(40, domHeight), 0.65) * 0.48, 5, 22);
      } else if (kind === 'vote') {
        weight = 7;
      } else {
        weight = clamp(Math.pow(Math.max(40, domHeight), 0.65) * 0.45, 3, 54);
      }

      const rawText = (msg?.content || node.querySelector('.md-body')?.textContent || node.textContent || '')
        .replace(/\s+/g, ' ')
        .trim();

      rawItems.push({
        el: node,
        kind,
        seq: Number.isFinite(seq) ? seq : null,
        senderId,
        senderName: visual.name,
        color: isVoteMsg ? '#755e44' : visual.color,
        time: msg?.timestamp ? formatTime(msg.timestamp) : '',
        snippet: rawText.slice(0, 80) || (isVoteMsg ? '投票结果' : ''),
        isFailed,
        domTop,
        domHeight,
        weight,
      });
    }

    const gap = rawItems.length > 1 ? Math.min(1.5, usableH / (rawItems.length * 4)) : 0;
    const totalWeight = rawItems.reduce((acc, it) => acc + it.weight, 0) + gap * Math.max(0, rawItems.length - 1);
    const scale = totalWeight > usableH ? usableH / totalWeight : 1;

    let cursorY = TOP_PAD;
    this.items = rawItems.map((it) => {
      const visHeight = it.weight * scale;
      const visTop = cursorY;
      const visBottom = visTop + visHeight;
      cursorY = visBottom + gap * scale;
      return { ...it, visTop, visHeight, visBottom };
    });

    this.totalVisHeight = this.items.length > 0 ? this.items[this.items.length - 1].visBottom : TOP_PAD;
    this.draw();
    this.updateViewport();
  }

  domYToVisY(domY) {
    const items = this.items;
    if (items.length === 0) return TOP_PAD;
    const first = items[0];
    if (domY <= first.domTop) {
      if (first.domTop <= 0) return first.visTop;
      const t = clamp(domY / first.domTop, 0, 1);
      return TOP_PAD + t * (first.visTop - TOP_PAD);
    }

    for (let i = 0; i < items.length; i += 1) {
      const cur = items[i];
      const curBottom = cur.domTop + cur.domHeight;
      if (domY <= curBottom) {
        const t = (domY - cur.domTop) / Math.max(1, cur.domHeight);
        return cur.visTop + t * cur.visHeight;
      }
      const next = items[i + 1];
      if (next && domY < next.domTop) {
        const t = (domY - curBottom) / Math.max(1, next.domTop - curBottom);
        return cur.visBottom + t * (next.visTop - cur.visBottom);
      }
    }

    const last = items[items.length - 1];
    return last.visBottom;
  }

  visYToDomY(visY) {
    const items = this.items;
    if (items.length === 0) return 0;
    const first = items[0];
    if (visY <= first.visTop) {
      const span = Math.max(1, first.visTop - TOP_PAD);
      const t = clamp((visY - TOP_PAD) / span, 0, 1);
      return t * first.domTop;
    }

    for (let i = 0; i < items.length; i += 1) {
      const cur = items[i];
      if (visY <= cur.visBottom) {
        const t = (visY - cur.visTop) / Math.max(0.0001, cur.visHeight);
        return cur.domTop + t * cur.domHeight;
      }
      const next = items[i + 1];
      if (next && visY < next.visTop) {
        const t = (visY - cur.visBottom) / Math.max(0.0001, next.visTop - cur.visBottom);
        return cur.domTop + cur.domHeight + t * (next.domTop - (cur.domTop + cur.domHeight));
      }
    }

    const last = items[items.length - 1];
    return last.domTop + last.domHeight;
  }

  scrollByCanvasY(y, centerViewport = true) {
    if (!this.scrollContainer || this.items.length === 0) return;
    const vpHeight = this.viewportEl?.offsetHeight || MIN_VIEWPORT_H;
    const targetTopVis = centerViewport ? y - this.dragOffsetInViewport : y - vpHeight / 2;
    const clampedTopVis = clamp(targetTopVis, TOP_PAD, Math.max(TOP_PAD, this.totalVisHeight - vpHeight));
    const targetDomTop = this.visYToDomY(clampedTopVis);
    const maxScroll = Math.max(0, this.scrollContainer.scrollHeight - this.scrollContainer.clientHeight);
    this.scrollContainer.scrollTop = clamp(targetDomTop, 0, maxScroll);
  }

  updateViewport() {
    if (!this.viewportEl || !this.scrollContainer || this.items.length === 0) {
      this.viewportEl?.classList.add('hidden');
      return;
    }

    const { scrollTop, clientHeight } = this.scrollContainer;
    const vpTop = this.domYToVisY(scrollTop);
    const vpBottom = this.domYToVisY(scrollTop + clientHeight);
    const rawH = Math.max(MIN_VIEWPORT_H, vpBottom - vpTop);
    const maxEnd = Math.max(TOP_PAD + MIN_VIEWPORT_H, this.totalVisHeight);
    const boxH = Math.min(rawH, maxEnd - TOP_PAD);
    const clampedTop = clamp(vpTop, TOP_PAD, Math.max(TOP_PAD, maxEnd - boxH));

    this.viewportEl.classList.remove('hidden');
    this.viewportEl.style.transform = `translateY(${clampedTop.toFixed(1)}px)`;
    this.viewportEl.style.height = `${boxH.toFixed(1)}px`;
  }

  draw() {
    if (!this.canvas) return;
    const cssW = this.canvas.clientWidth || 22;
    const cssH = this.canvas.clientHeight || 100;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const targetW = Math.round(cssW * dpr);
    const targetH = Math.round(cssH * dpr);
    if (this.canvas.width !== targetW || this.canvas.height !== targetH) {
      this.canvas.width = targetW;
      this.canvas.height = targetH;
    }

    const ctx = this.canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);

    if (this.items.length === 0) return;

    const focusId = this.lockedAgentId || this.highlightedAgentId;
    const hasSearch = this.searchMatchSeqs.size > 0;

    for (const item of this.items) {
      const h = Math.max(1, item.visHeight);
      const isFocused = !focusId || item.senderId === focusId;
      const isSearchHit = item.seq !== null && this.searchMatchSeqs.has(item.seq);
      const isActiveSearch = item.seq !== null && item.seq === this.activeSearchSeq;

      let alpha = isFocused ? 0.88 : 0.16;
      if (item.visHeight < 1.2 && isFocused) alpha = 0.72;
      if (isSearchHit) alpha = 1;

      ctx.save();
      ctx.globalAlpha = alpha;

      if (item.kind === 'phase') {
        ctx.fillStyle = '#476e60';
        ctx.fillRect(1, item.visTop + h * 0.35, cssW - 4, Math.max(1.5, Math.min(2.5, h * 0.35)));
        ctx.fillRect(1, item.visTop, 4, Math.max(2, h));
      } else if (item.kind === 'vote') {
        ctx.fillStyle = '#755e44';
        ctx.fillRect(1, item.visTop, cssW - 4, Math.max(2, h));
      } else if (item.kind === 'user') {
        ctx.fillStyle = item.color;
        ctx.fillRect(1, item.visTop, 4, Math.max(2.5, h));
        ctx.fillRect(6, item.visTop, cssW - 9, Math.max(2, h));
      } else {
        ctx.fillStyle = item.color;
        ctx.fillRect(6, item.visTop, cssW - 9, h);
        if (item.isFailed) {
          ctx.fillStyle = '#aa4746';
          ctx.fillRect(4, item.visTop, 2, Math.max(2, h));
        }
      }

      if (isSearchHit) {
        ctx.globalAlpha = 1;
        ctx.fillStyle = isActiveSearch ? '#202328' : '#966649';
        ctx.fillRect(cssW - 4, item.visTop, 3, Math.max(3, h));
      }

      ctx.restore();
    }

    if (hasSearch && !this.items.some((i) => i.seq !== null && this.searchMatchSeqs.has(i.seq))) {
      // Nothing extra needed
    }
  }

  findItemsNearY(y, radius = 5) {
    const items = this.items;
    if (items.length === 0) return [];

    let lo = 0;
    let hi = items.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (items[mid].visBottom < y - radius) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }

    const hits = [];
    for (let i = lo; i < items.length; i += 1) {
      const it = items[i];
      if (it.visTop > y + radius) break;
      hits.push(it);
    }

    if (hits.length === 0) {
      // Find nearest if within 12px
      let best = null;
      let bestDist = 12;
      for (let i = Math.max(0, lo - 1); i <= Math.min(items.length - 1, lo + 1); i += 1) {
        const it = items[i];
        const center = (it.visTop + it.visBottom) / 2;
        const d = Math.abs(y - center);
        if (d < bestDist) {
          bestDist = d;
          best = it;
        }
      }
      if (best) hits.push(best);
    }
    return hits;
  }

  findPrimaryItemAtY(y) {
    const direct = this.items.find((it) => y >= it.visTop && y <= it.visBottom);
    if (direct) return direct;
    const near = this.findItemsNearY(y, 8);
    if (near.length === 0) return null;
    // Prefer user / vote / phase anchors in dense clusters, else nearest center
    const anchor = near.find((it) => it.kind === 'user' || it.kind === 'vote' || it.kind === 'phase');
    if (anchor) return anchor;
    return near.reduce((best, cur) => {
      const dBest = Math.abs(y - (best.visTop + best.visBottom) / 2);
      const dCur = Math.abs(y - (cur.visTop + cur.visBottom) / 2);
      return dCur < dBest ? cur : best;
    });
  }

  showTooltipAtY(y, canvasRect) {
    if (!this.tooltipEl || this.items.length === 0) return;
    clearTimeout(this.hideTooltipTimer);
    const hits = this.findItemsNearY(y, 5);
    if (hits.length === 0) {
      this.hideTooltip(true);
      return;
    }

    const exact = hits.length > 1 ? hits.find((it) => it.visHeight >= 6 && y >= it.visTop && y <= it.visBottom) : hits[0];

    if (exact && (hits.length === 1 || exact.visHeight >= 7)) {
      const seqLabel = exact.seq != null ? `#${String(exact.seq).padStart(3, '0')}` : '';
      const meta = [seqLabel, exact.time].filter(Boolean).join(' · ');
      this.tooltipEl.innerHTML = `
        <div class="mm-tip-head">
          <span class="mm-tip-who">
            <span class="mm-tip-dot" style="background:${exact.color}"></span>
            <strong>${escapeAttr(exact.senderName)}</strong>
          </span>
          <span class="mm-tip-meta">${escapeAttr(meta)}</span>
        </div>
        <div class="mm-tip-body">${escapeAttr(exact.snippet || '（空消息）')}</div>
      `;
    } else {
      const shown = hits.slice(0, 6);
      const rows = shown
        .map((it, idx) => {
          const seqLabel = it.seq != null ? `#${String(it.seq).padStart(3, '0')}` : '阶段';
          return `
            <button type="button" class="mm-tip-item" data-mm-idx="${idx}">
              <span class="mm-tip-dot" style="background:${it.color}"></span>
              <span class="mm-tip-item-seq">${escapeAttr(seqLabel)}</span>
              <span class="mm-tip-item-name">${escapeAttr(it.senderName)}</span>
              <span class="mm-tip-item-text">${escapeAttr(it.snippet.slice(0, 32))}</span>
            </button>
          `;
        })
        .join('');
      const moreHtml = hits.length > shown.length ? `<div class="mm-tip-more">还有 ${hits.length - shown.length} 条</div>` : '';
      this.tooltipEl.innerHTML = `<div class="mm-tip-cluster-title">局部消息 (${hits.length}) · 点击定位</div>${rows}${moreHtml}`;
      this.tooltipEl.querySelectorAll('[data-mm-idx]').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const item = shown[Number(btn.dataset.mmIdx)];
          if (item?.el) {
            this.onJumpToElement?.(item.el);
            this.hideTooltip(true);
          }
        });
      });
    }

    this.tooltipEl.classList.remove('hidden');
    const tipH = this.tooltipEl.offsetHeight || 72;
    const maxTop = Math.max(6, canvasRect.height - tipH - 6);
    const tipTop = clamp(y - tipH / 2, 6, maxTop);
    this.tooltipEl.style.top = `${Math.round(tipTop)}px`;
  }

  scheduleHideTooltip() {
    clearTimeout(this.hideTooltipTimer);
    this.hideTooltipTimer = setTimeout(() => {
      if (!this.tooltipHovered) {
        this.hideTooltip(true);
      }
    }, 120);
  }

  hideTooltip(immediate = false) {
    clearTimeout(this.hideTooltipTimer);
    if (immediate) {
      this.tooltipEl?.classList.add('hidden');
    } else {
      this.scheduleHideTooltip();
    }
  }
}

export const minimap = new TimelineMinimap();
