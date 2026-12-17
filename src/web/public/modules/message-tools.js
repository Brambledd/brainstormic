import { el, scopeKey, state } from './state.js';

const actions = new WeakMap();
const bar = document.getElementById('selection-actions');
const compact = matchMedia('(max-width: 960px), (hover: none)');
let active;
let menu;

function selection() {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount !== 1) return;
  const range = sel.getRangeAt(0);
  const node = range.commonAncestorContainer;
  const body = (node.nodeType === 1 ? node : node.parentElement)?.closest('.msg-card.role-agent > .md-body');
  if (!body || !el.timeline.contains(body) || !actions.has(body.parentElement)) return;
  const text = sel.toString().trim();
  if (text) return { card: body.parentElement, range, text, scope: scopeKey() };
}

function hideSelection() {
  bar.hidden = true;
  active = null;
}

function closeMenu() {
  if (!menu) return;
  const { panel, trigger } = menu;
  menu = null;
  panel.classList.remove('expanded');
  trigger.setAttribute('aria-expanded', 'false');
}

export function resetMessageTools() {
  hideSelection();
  closeMenu();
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

function positionMenu() {
  if (!menu) return;
  const { panel, trigger } = menu;
  const rect = trigger.getBoundingClientRect();
  const bounds = el.timelineScroll.getBoundingClientRect();
  if (!compact.matches || !trigger.isConnected || rect.bottom < bounds.top || rect.top > bounds.bottom) {
    return closeMenu();
  }
  if (!position(panel, rect)) {
    panel.style.top = Math.max(8, (innerHeight - panel.offsetHeight) / 2) + 'px';
    panel.style.left = (innerWidth - panel.offsetWidth) / 2 + 'px';
  }
}

function showSelection() {
  hideSelection();
  if (menu || state.studioOpen || document.querySelector('dialog[open]')) return;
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
  let selecting = false;
  document.addEventListener('pointerdown', event => {
    if (bar.contains(event.target)) return;
    if (!menu?.panel.contains(event.target) && event.target !== menu?.trigger) closeMenu();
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
  bar.addEventListener('click', e => {
    e.stopPropagation();
    const action = e.target.dataset.selection;
    const target = active;
    hideSelection();
    if (!action || !target || target.scope !== scopeKey() || !el.timeline.contains(target.card)) return;
    // Reject stale ranges after a card was redrawn or its text changed.
    if (target.range.toString().trim() !== target.raw) return;
    actions.get(target.card)[action](target.text);
  });
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || e.isComposing || (!menu && !active)) return;
    e.stopPropagation();
    e.preventDefault();
    const trigger = menu?.trigger;
    resetMessageTools();
    trigger?.focus({ preventScroll: true });
  }, true);
  document.addEventListener('focusin', e => {
    if (!bar.contains(e.target)) hideSelection();
    if (menu && !menu.panel.contains(e.target) && e.target !== menu.trigger) closeMenu();
  });
  function reposition() {
    if (active && !position(bar, active.range.getBoundingClientRect(), compact.matches)) hideSelection();
    positionMenu();
  }
  el.timelineScroll.addEventListener('scroll', reposition, { passive: true });
  window.addEventListener('resize', reposition);
}

export function registerMessageTools(card, handlers) {
  actions.set(card, handlers);
  for (const action of ['quote', 'pin']) {
    const button = card.querySelector('[data-hover="' + action + '"]');
    button.addEventListener('mousedown', e => {
      if (selection()?.card === card) e.preventDefault();
    });
    button.addEventListener('click', e => {
      e.stopPropagation();
      const current = selection();
      resetMessageTools();
      handlers[action](current?.card === card ? current.text : '');
    });
  }
  const trigger = card.querySelector('.msg-more');
  const panel = card.querySelector('.msg-secondary');
  trigger.onclick = () => {
    const open = menu?.trigger === trigger;
    resetMessageTools();
    if (open) return;
    menu = { trigger, panel };
    trigger.setAttribute('aria-expanded', 'true');
    panel.classList.add('expanded');
    positionMenu();
    panel.querySelector('button').focus({ preventScroll: true });
  };
  panel.addEventListener('click', closeMenu, true);
}
