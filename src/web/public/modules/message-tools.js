import { el, scopeKey, state } from './state.js';
import { bindPassHandle, cancelPass } from './pass.js';

const sources = new WeakMap();
const bar = document.getElementById('selection-actions');
const compact = matchMedia('(max-width: 960px), (hover: none)');
let active;

function selection() {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount !== 1) return;
  const range = sel.getRangeAt(0);
  const node = range.commonAncestorContainer;
  const body = (node.nodeType === 1 ? node : node.parentElement)?.closest('.msg-card.role-agent > .md-body');
  if (!body || !el.timeline.contains(body) || !sources.has(body.parentElement)) return;
  const text = sel.toString().trim();
  if (text) return { card: body.parentElement, range, text, scope: scopeKey() };
}

function hideSelection() {
  bar.hidden = true;
  active = null;
}

export function resetMessageTools() {
  cancelPass();
  hideSelection();
}

function position(box, rect, preferBelow = false) {
  const bounds = el.timelineScroll.getBoundingClientRect();
  if (rect.bottom <= bounds.top || rect.top >= bounds.bottom) return false;
  const above = rect.top - box.offsetHeight - 8;
  const below = rect.bottom + 8;
  const fitsBelow = below + box.offsetHeight <= bounds.bottom;
  const top = fitsBelow && (preferBelow || above < bounds.top) ? below : above;
  if (top < bounds.top || top + box.offsetHeight > bounds.bottom) return false;
  const center = (rect.left + rect.right - box.offsetWidth) / 2;
  const right = Math.min(innerWidth, bounds.right) - box.offsetWidth - 8;
  box.style.left = Math.max(8, Math.min(right, Math.max(bounds.left + 8, center))) + 'px';
  box.style.top = top + 'px';
  return true;
}

function showSelection() {
  hideSelection();
  if (state.studioOpen || document.querySelector('dialog[open]')) return;
  const next = selection();
  if (!next) return;
  const rect = next.range.getBoundingClientRect();
  const bounds = el.timelineScroll.getBoundingClientRect();
  if (!rect.height || rect.bottom < bounds.top || rect.top > bounds.bottom) return;
  bar.hidden = false;
  if (!position(bar, rect, compact.matches)) return hideSelection();
  active = { ...next, raw: next.range.toString().trim() };
}

export function bindMessageTools() {
  bindPassHandle(bar.querySelector('.pass-handle'), () => {
    const target = active;
    if (!target || target.scope !== scopeKey() || target.range.toString().trim() !== target.raw) return;
    return sources.get(target.card)?.(target.text);
  });
  let selecting = false;
  document.addEventListener('pointerdown', event => {
    if (bar.contains(event.target)) return;
    hideSelection();
    selecting = el.timeline.contains(event.target);
  }, true);
  document.addEventListener('pointerup', () => {
    if (selecting) showSelection();
    selecting = false;
  });
  document.addEventListener('pointercancel', () => { selecting = false; });
  document.addEventListener('selectionchange', event => {
    if (event.target === document && !selecting && !bar.contains(document.activeElement)) showSelection();
  });
  bar.addEventListener('mousedown', e => e.preventDefault());
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || e.isComposing || !active) return;
    e.stopPropagation();
    e.preventDefault();
    resetMessageTools();
  }, true);
  document.addEventListener('focusin', e => {
    if (!bar.contains(e.target)) hideSelection();
  });
  function reposition() {
    if (active && !position(bar, active.range.getBoundingClientRect(), compact.matches)) hideSelection();
  }
  el.timelineScroll.addEventListener('scroll', reposition, { passive: true });
  window.addEventListener('resize', reposition);
}

export function registerMessageTools(card, msg, quoteSender) {
  const scope = scopeKey();
  const valid = () => scope === scopeKey() && el.timeline.contains(card);
  function source(selected = '') {
    const quote = quoteSender && {
      seq: msg.seq, senderId: msg.senderId, senderName: quoteSender.name, color: quoteSender.color,
      messageId: msg.id, kind: selected ? 'selection' : 'full',
      excerpt: selected || msg.content.slice(0, 120),
    };
    return { msg, selected, quote, valid };
  }
  if (quoteSender) sources.set(card, source);
  bindPassHandle(card.querySelector('.pass-handle'), source);
}
