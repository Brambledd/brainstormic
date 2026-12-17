import { el, state, scopeKey, toast } from './state.js';
import { minimap } from './minimap.js';
import { scrollController } from './scroll-controller.js';

const byId = id => document.getElementById(id);
const nav = byId('discussion-nav');
const density = byId('discussion-density');
const track = byId('discussion-track');
const views = new Map();
let owner, view, cursor;

function highlight(id) {
  for (const card of el.timeline.querySelectorAll('.role-agent')) {
    card.classList.toggle('tracked', !!id && card.dataset.senderId === id);
  }
}
function applyTrack() {
  minimap.lockedAgentId = view.agent;
  byId('track-prev').hidden = byId('track-next').hidden = !view.agent;
  highlight(view.agent);
  minimap.scheduleRefresh();
}
function step(direction) {
  const cards = [...el.timeline.querySelectorAll('.role-agent.tracked:not(.hidden)')];
  if (!cards.length) return toast('没有可见发言，请检查搜索过滤条件');
  const index = cards.indexOf(cursor);
  cursor = cards[(index < 0 ? direction > 0 ? 0 : cards.length - 1 : (index + direction + cards.length) % cards.length)];
  cursor.classList.add('density-open');
  scrollController.scrollToElement(cursor);
}
byId('track-prev').onclick = () => step(-1);
byId('track-next').onclick = () => step(1);
track.onchange = () => {
  cursor = null;
  view.agent = track.value;
  applyTrack();
};
density.onchange = () => {
  scrollController.preserveAnchor(() => {
    view.density = density.value;
    el.timeline.dataset.density = view.density;
    el.timeline.querySelectorAll('.density-open').forEach(n => n.classList.remove('density-open'));
  });
  minimap.scheduleRefresh();
};

export function syncDiscussion() {
  if (scopeKey() !== owner) {
    owner = scopeKey();
    cursor = null;
    view = views.get(owner) || { density: 'full', agent: '' };
    views.set(owner, view);
  }
  nav.hidden = !state.messages.length;
  const agents = new Map();
  for (const m of state.messages) {
    if (m.role === 'agent') agents.set(m.senderId, m.senderName);
  }
  if (!agents.has(view.agent)) view.agent = '';
  if (JSON.stringify([...agents]) !== track.dataset.roster) {
    track.dataset.roster = JSON.stringify([...agents]);
    track.replaceChildren(new Option('成员轨迹', ''));
    for (const [id, name] of agents) track.add(new Option(name, id));
  }
  track.value = view.agent;
  density.value = el.timeline.dataset.density = view.density;
  applyTrack();
}

export function decorateDiscussionCard(card, msg, milestone) {
  if (msg.role !== 'agent') return;
  if (milestone || msg.meta?.status === 'failed' || msg.meta?.status === 'canceled' ||
      msg.phase === 'workflow:end' || msg.meta?.workspaceChanges?.changedFiles) return;
  card.classList.add('density-foldable');
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.textContent = '查看全文';
  toggle.onclick = () => {
    scrollController.preserveAnchor(() => card.classList.add('density-open'));
    minimap.scheduleRefresh();
  };
  toggle.className = 'density-toggle';
  card.querySelector('.msg-head-left').append(toggle);
}
