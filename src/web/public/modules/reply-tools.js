import { apiFetch, el, getRoomAgents, scopeKey, state, toast } from './state.js';
import { appendDraft } from './composer.js';

function node(tag, text, cls) {
  const n = document.createElement(tag);
  if (text) n.textContent = text;
  if (cls) n.className = cls;
  return n;
}

function button(text, click, cls = '') {
  const b = node('button', text, cls);
  b.type = 'button';
  b.onclick = click;
  return b;
}

function comparisonView(result, valid) {
  const panel = node('section', '', 'reply-comparison');
  if (result.fallbackMarkdown) {
    panel.append(node('strong', '对比原文'), node('p', result.fallbackMarkdown));
    return panel;
  }
  if (result.consensus.length) panel.append(node('strong', '共同点'), node('p', result.consensus.join(' · ')));
  if (!result.divergences.length) panel.append(node('p', '未发现实质分歧。'));
  const selected = new Map();
  const apply = button('带入输入框', () => {
    if (!valid()) return;
    // Quoted positions are draft text, never new member routes.
    appendDraft([...selected.values()].map(s => '• ' + s.replace(/@/g, '＠')).join('\n'));
    selected.clear();
    panel.querySelectorAll('[aria-pressed]').forEach(b => b.setAttribute('aria-pressed', 'false'));
    apply.disabled = true;
  }, 'reply-apply');
  apply.disabled = true;
  for (const item of result.divergences) {
    panel.append(node('strong', item.topic));
    for (const p of item.positions) {
      const chip = button('', () => {
        if (selected.has(chip)) selected.delete(chip);
        else selected.set(chip, item.topic + ' · 采用 ' + p.agentName + '（#' + p.seq + '）的建议「' + p.stance + '」');
        chip.setAttribute('aria-pressed', String(selected.has(chip)));
        apply.disabled = !selected.size;
      }, 'reply-position');
      chip.setAttribute('aria-pressed', 'false');
      chip.append(node('b', p.agentName + ' #' + p.seq), node('span', p.stance));
      if (p.tradeoff) chip.append(node('small', '取舍 · ' + p.tradeoff));
      panel.append(chip);
    }
  }
  if (result.divergences.length) panel.append(apply);
  return panel;
}

function installComparison(bar, question, answers, cards, valid) {
  const seqs = answers.map(m => m.seq);
  let panel;
  let selected = seqs;
  let picker;
  const showFull = () => toggle(false);
  const full = button('完整回答', () => toggle(false));
  const compare = button('只看分歧', async () => {
    if (!valid() || compare.disabled) return;
    if (!panel && seqs.length > 6) {
      if (!picker) {
        picker = node('div', '选择 2–6 位成员', 'reply-picker');
        for (const m of answers) {
          const label = node('label');
          const input = node('input');
          input.type = 'checkbox';
          input.value = String(m.seq);
          label.append(input, m.senderName);
          picker.append(label);
        }
        bar.append(picker);
        return;
      }
      selected = [...picker.querySelectorAll('input:checked')].map(input => Number(input.value));
      if (selected.length < 2 || selected.length > 6) return toast('请选择 2–6 位成员');
    }
    if (!panel) {
      compare.disabled = full.disabled = true;
      picker?.querySelectorAll('input').forEach(input => { input.disabled = true; });
      compare.textContent = '正在对比…';
      try {
        const { comparison } = await apiFetch('/api/compare-replies', {
          method: 'POST', body: JSON.stringify({ sessionId: state.sessionId, replyToSeq: question, messageSeqs: selected }),
        });
        if (!valid()) return;
        picker?.remove();
        panel = comparisonView(comparison, valid);
        bar.append(panel);
      } catch (err) {
        if (valid()) toast(err.message, 'error');
        return;
      } finally {
        compare.disabled = full.disabled = false;
        picker?.querySelectorAll('input').forEach(input => { input.disabled = false; });
        compare.textContent = '只看分歧';
      }
    }
    toggle(true);
  });
  compare.title = '调用一位只读成员对比回答，不写入讨论历史';
  full.setAttribute('aria-pressed', 'true');
  compare.setAttribute('aria-pressed', 'false');
  bar.append(full, compare);
  function toggle(collapsed) {
    if (!valid()) return;
    const top = bar.getBoundingClientRect().top;
    for (const seq of selected) {
      const card = cards.get(seq);
      if (!card) continue;
      card.classList.toggle('reply-folded', collapsed);
      card.showFullReplies = collapsed ? showFull : null;
    }
    if (!collapsed && picker) {
      picker.remove();
      picker = null;
      panel?.remove();
      panel = null;
    }
    if (panel) panel.hidden = !collapsed;
    full.setAttribute('aria-pressed', String(!collapsed));
    compare.setAttribute('aria-pressed', String(collapsed));
    el.timelineScroll.scrollTop += bar.getBoundingClientRect().top - top;
  }
  bar.restore = () => {
    for (const seq of selected) {
      const card = cards.get(seq);
      if (card?.showFullReplies !== showFull) continue;
      card.classList.remove('reply-folded');
      card.showFullReplies = null;
    }
  };
}

function installReanswer(bar, question, members, valid) {
  const run = async (id, control) => {
    if (!valid()) return;
    control.disabled = true;
    try {
      await apiFetch('/api/reanswer', { method: 'POST', body: JSON.stringify({
        sessionId: state.sessionId, replyToSeq: question, agentId: id,
      }) });
    } catch (err) { if (valid()) toast(err.message, 'error'); }
    finally { control.disabled = false; }
  };
  let control;
  if (members.length === 1) {
    control = button('独立再答 · ' + members[0].name, () => run(members[0].id, control));
  } else {
    control = node('select');
    control.setAttribute('aria-label', '选择独立再答成员');
    control.add(new Option('独立再答…', ''));
    for (const a of members) control.add(new Option(a.name, a.id));
    control.onchange = () => {
      const id = control.value;
      control.value = '';
      if (id) void run(id, control);
    };
  }
  control.className = 'reply-again';
  control.title = '只读回答原问题及其附件，不带入之后的发言，不续接旧线程';
  bar.prepend(control);
}

let previous;
export function syncReplyTools() {
  const members = getRoomAgents().filter(a => state.readOnlyMemberIds?.includes(a.id));
  const busy = state.isBusy || state.activeTurns.size || state.strictBlind || state.activeProtocol || !state.executionAvailable;
  const epoch = state.epoch;
  const scope = scopeKey();
  const stamp = JSON.stringify([scope, epoch, !!busy, state.messages.length, state.messages.at(-1)?.id,
    members.map(a => [a.id, a.name])]);
  const first = el.timeline.firstElementChild;
  const last = el.timeline.lastElementChild;
  if (previous?.stamp === stamp && previous.first === first && previous.last === last) return;
  previous = { stamp, first, last };
  const cards = new Map(Array.from(el.timeline.querySelectorAll('.msg-card[data-msg-seq]'), c => [Number(c.dataset.msgSeq), c]));
  const groups = new Map();
  let latest;
  for (const m of state.messages) {
    if (m.role === 'user') latest = m.seq;
    const seq = m.meta?.replyToSeq ?? state.replyParents?.[m.id];
    if (!seq || m.role !== 'agent' || (m.meta?.status && m.meta.status !== 'completed') || !m.content.trim()) continue;
    if (!groups.has(seq)) groups.set(seq, new Map());
    groups.get(seq).set(m.senderId, m);
  }
  const keep = new Set();
  for (const [question, answers] of groups) {
    const all = [...answers.values()].sort((a,b) => a.seq-b.seq);
    const card = cards.get(all.at(-1).seq);
    if (!card || !members.length || state.strictBlind) continue;
    const candidates = !busy && question === latest ? members.filter(a => !answers.has(a.id)) : [];
    const compare = all.length >= 2;
    const existing = card.querySelector('.reply-tools');
    if (!candidates.length && !compare) continue;
    const key = JSON.stringify([scope, epoch, question, all.map(m => m.id)]);
    let bar = existing;
    if (!bar || bar.dataset.group !== key) {
      bar = node('div', '', 'reply-tools');
      bar.dataset.group = key;
      card.append(bar);
      if (compare) installComparison(bar, question, all, cards, () => bar.isConnected && scope === scopeKey() && state.epoch === epoch);
    }
    keep.add(bar);
    bar.querySelector('.reply-again')?.remove();
    if (candidates.length) installReanswer(bar, question, candidates, () => bar.isConnected && scope === scopeKey() && state.epoch === epoch);
    bar.classList.toggle('reply-busy', Boolean(busy));
  }
  for (const old of el.timeline.querySelectorAll('.reply-tools')) {
    if (!keep.has(old)) { old.restore?.(); old.remove(); }
  }
}
