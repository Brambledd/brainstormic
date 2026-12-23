import { apiFetch, el, escapeAttr, getNodeColor, scopeKey, state, storagePrefix, toast } from './state.js';
import { extractDiscussion } from './workflow-outline.js';
import { openRules, ruleLabel } from './workflow-rules.js';
import { confirmIteration, loadIteration, readIteration, refreshIteration, selectRound } from './workflow-iteration.js';

const dialog = document.getElementById('workflow-dialog');
const field = key => document.getElementById('wf-' + key);
const board = field('board');
const canvas = field('nodes');
const width = 232, height = 96;
const drafts = new Map();
let scope, items, members, presets, flow, selected, dirty, pending, source, drag;
let monitorId = null;
let resources, savedIteration;
let edgeRules = false;
let scaleX = 1;
let originX = 0;
const xOf = n => (n.x - originX) * scaleX;
const parents = id => flow.edges.filter(e => e.to === id);
const children = id => flow.edges.filter(e => e.from === id);
const leaves = () => flow.nodes.filter(n => !children(n.id).length);
const unassigned = n => n.kind !== 'collect' && !n.agentId;
const stepName = n => n.kind === 'collect' ? '汇集结果' : unassigned(n) ? '待选成员' : member(n.agentId)?.name || '成员不可用';
const canRun = n => n.kind === 'collect' || !!member(n.agentId);
const joinNames = { all: '全部成功', any: '首个成功', settled: '等待全部结束', quorum: '至少成功' };
const joinName = node => node.join === 'quorum' ? '至少 ' + node.minimum + ' 个成功' : joinNames[node.join || 'all'];
const decisions = { pass: '通过', revise: '需修改' };
const dispatchModes = {
  route: ['路由', 1, '选择一位直连成员，每次只唤醒一个候选节点。'],
  assign: ['分派', 4, '按需选择 1 至 4 个直连成员，每位只收到自己的子任务。'],
  handoff: ['交接', 1, '自行交付或交接给一位直连成员。须直连汇集节点。'],
  swarm: ['协作', 2, '自行交付或传给 1 至 2 位直连伙伴。须直连汇集节点。'],
};
const statuses = { waiting: '等待上游', ready: '排队中', running: '执行中', approval: '待审批', completed: '已完成',
  failed: '失败', canceled: '已中止', skipped: '已跳过', unknown: '无记录' };
const member = id => members.find(m => m.id === id);
const findNode = id => flow.nodes.find(n => n.id === id);
const card = node => document.getElementById('wf-card-' + node.id);
const blank = () => ({ name: '', nodes: [], edges: [] });

function status(message, error = false) {
  field('status').textContent = message;
  field('status').dataset.error = String(error);
}

function layers() {
  const pendingNodes = new Set(flow.nodes);
  const result = [];
  while (pendingNodes.size) {
    const ready = [...pendingNodes].filter(n => parents(n.id).every(e => !pendingNodes.has(findNode(e.from))));
    if (!ready.length) throw new Error('连线会形成循环，请选择其他节点。');
    result.push(ready);
    ready.forEach(n => pendingNodes.delete(n));
  }
  return result;
}

const isolated = n => !flow.edges.some(e => e.from === n.id || e.to === n.id);
// Keep the numbers on existing paths stable while placing disconnected cards.
const order = () => layers().flat().sort((a, b) => Number(isolated(a)) - Number(isolated(b)));

function arrange() {
  const rows = layers();
  const center = Math.max(field('viewport').clientWidth / 2, Math.max(...rows.map(r => r.length)) * 132 + 8);
  rows.forEach((row, level) => row.forEach((node, index) => {
    node.x = Math.round(center - width / 2 + (index - (row.length - 1) / 2) * 264);
    node.y = rows.length >= 4 ? 26 + level * 140 : 36 + level * 154;
  }));
}

// A local draft can be incomplete. Only a runnable workflow belongs in the shared library.
let stored, editingDraft, draftKey;
const currentDraft = () => ({ flow: { ...flow, iteration: readIteration() }, topic: field('topic').value });
const matchesDraft = () => editingDraft && JSON.stringify(currentDraft()) === JSON.stringify(stored);

function readDraft() {
  try {
    const data = JSON.parse(sessionStorage.getItem(draftKey));
    if (!data) return null;
    const { nodes, edges } = data.flow;
    if (!Array.isArray(nodes) || !Array.isArray(edges) || nodes.length > 24 || edges.length > 276 ||
        typeof data.flow.name !== 'string' || typeof data.topic !== 'string' ||
        !nodes.every(n => /^[a-zA-Z0-9_-]+$/.test(n.id) && Number.isFinite(n.x) && Number.isFinite(n.y) &&
          typeof n.task === 'string')) return null;
    const pending = new Set(nodes.map(n => n.id));
    if (pending.size !== nodes.length || edges.some(e => !pending.has(e.from) || !pending.has(e.to))) return null;
    while (pending.size) {
      const next = [...pending].find(id => !edges.some(e => e.to === id && pending.has(e.from)));
      if (!next) return null;
      pending.delete(next);
    }
    return data;
  } catch {
    return null;
  }
}

function refreshLibrary() {
  const choices = [['', !flow.id && !editingDraft && flow.nodes.length ? '未保存画布' : '空白画布']];
  if (stored) choices.push([':draft', '本页草稿 · ' + (stored.flow.name || '未命名')]);
  options(field('library'), [...choices, ...items.map(w => [w.id, w.name])]);
  field('library').value = editingDraft ? ':draft' : flow.id || '';
}

field('draft').onclick = () => {
  if (scope !== scopeKey()) return status('讨论室已切换，请重新打开工作流。', true);
  if (stored && !editingDraft && !window.confirm('替换本标签页中此讨论室的草稿「' + (stored.flow.name || '未命名') + '」？')) return;
  try {
    const data = currentDraft();
    sessionStorage.setItem(draftKey, JSON.stringify(data));
    stored = structuredClone(data);
  } catch {
    return status('浏览器暂存失败，请保持页面开启。', true);
  }
  editingDraft = dirty = true;
  refreshLibrary();
  refreshStatus();
  status('已暂存画布和任务，仅本标签页可恢复。' + field('status').textContent);
};

function clearLocalDraft() {
  if (!editingDraft) return;
  try {
    sessionStorage.removeItem(draftKey);
    stored = null;
  } catch {
    toast('未能清除浏览器中的旧草稿', 'error');
  }
}

field('forget').onclick = () => {
  if (!window.confirm('清除本标签页的暂存记录？当前画布会保留，刷新后无法恢复。')) return;
  clearLocalDraft();
  if (!stored) {
    editingDraft = false;
    refreshLibrary();
    refreshStatus();
  }
};

function findIssue() {
  const remaining = flow.nodes.filter(unassigned);
  if (remaining.length) return [remaining[0], '还有 ' + remaining.length + ' 个节点待选成员。', 'member'];
  const unavailable = flow.nodes.find(n => !canRun(n));
  if (unavailable) return [unavailable, '存在不可用的成员，请重新选择。', 'member'];
  const ends = leaves();
  if (ends.length > 1) return [ends.find(isolated) || ends.at(-1),
    '节点未连通。请连接下游或汇集 ' + ends.length + ' 个末端。'];
  for (const n of flow.nodes) {
    const inputs = parents(n.id), outputs = children(n.id);
    if (n.kind === 'collect' && (inputs.length < 2 || outputs.length)) return [n, '汇集节点应位于末尾，并连接至少两个上游。'];
    if (n.revisions) {
      const writer = findNode(inputs[0]?.from);
      if (inputs.length !== 1 || !writer || inputs[0].when || children(writer.id).length !== 1 ||
          writer.output === 'decision' || dispatchModes[writer.output]) return [n, '自动返工需要一个仅连接本评审的文本或 JSON 写作节点。'];
    }
    if (dispatchModes[n.output]) {
      const targets = outputs.map(e => findNode(e.to));
      if (!targets.some(t => t.kind !== 'collect')) return [n, '分派节点需要连接候选成员。'];
      const canFinish = ['handoff', 'swarm'].includes(n.output);
      if (canFinish !== targets.some(t => t.kind === 'collect')) {
        return [n, canFinish ? '此节点还需直连汇集节点。' : '此节点只能直接连接候选成员。'];
      }
    }
    const fallback = outputs.filter(e => e.when === 'otherwise');
    if (fallback.length > 1 || (fallback.length && !outputs.some(e => e.when && e.when !== 'otherwise'))) {
      return [n, '「否则」只能设置一次，并且需要其他条件分支。'];
    }
    if (!n.task.trim()) return [n, '请填写节点任务。', 'task'];
  }
  if (!flow.name.trim()) return [null, '请填写工作流名称。', 'name'];
}

function refreshStatus() {
  const { error, budgetError } = refreshIteration(order(), leaves()[0], stepName, dispatchModes, flow.edges, members);
  const temporary = !dirty && flow.id && savedIteration !== JSON.stringify(readIteration());
  field('temporary').hidden = !temporary;
  const savedHere = matchesDraft();
  field('version').textContent = (flow.id ? '版本 ' + flow.revision : '新工作流') +
    (savedHere ? ' · 本页已暂存' : dirty ? ' · 未保存' : '');
  field('run').textContent = dirty || !flow.id ? '保存并运行' : '运行工作流';
  const issue = findIssue();
  const blocked = !flow.nodes.length || !members.length || !!issue || !!error;
  field('save').disabled = blocked;
  field('run').disabled = blocked || !!budgetError || !field('topic').value.trim() || state.isBusy || !!state.activeProtocol;
  field('copy').disabled = blocked || !flow.id;
  field('draft').disabled = savedHere || !(flow.nodes.length || flow.name || field('topic').value);
  const locate = field('locate');
  locate.hidden = !issue || !flow.nodes.length || !members.length || !!source;
  for (const n of flow.nodes) card(n).querySelector('.wf-card').toggleAttribute('data-issue', !source && n === issue?.[0]);
  if (!locate.hidden) {
    const [node, , input] = issue;
    locate.textContent = node ? '定位节点 ' + (order().indexOf(node) + 1) : '填写名称';
    locate.onclick = () => {
      if (node) {
        selected = node;
        render();
        reveal(node);
      }
      (input ? field(input) : card(node).querySelector('.wf-card')).focus();
    };
  }
  field('forget').hidden = !editingDraft;
  field('remove').hidden = !flow.id;
  if (!editingDraft && !flow.id && field('library').options.length) {
    field('library').options[0].text = dirty ? '未保存画布' : '空白画布';
  }
  const full = flow.nodes.length >= 24;
  const collector = flow.nodes.some(n => n.kind === 'collect');
  field('add').disabled = full;
  field('merge').hidden = field('collect').hidden = leaves().length < 2 || collector;
  field('merge').disabled = full || !members.length;
  field('collect').disabled = full;
  const fallback = selected && parents(selected.id).some(e => e.when === 'otherwise');
  field('parallel').hidden = !selected || selected.kind === 'collect';
  field('parallel').disabled = !members.length || !selected || full || selected.kind === 'collect' || fallback;
  field('parallel').title = fallback ? '不能复制「否则」分支，请添加独立节点后连线' : '与选中节点共享上下游，独立执行';
  const routed = selected && (children(selected.id).some(e => e.when) || dispatchModes[selected.output]);
  field('insert').disabled = field('parallel').disabled || routed;
  field('insert').title = routed ? '此节点按条件选择下游，请在具体分支上插入' : '';
  field('arrange').disabled = !flow.nodes.length;
  const outgoing = selected ? children(selected.id).length : 0;
  field('branches').hidden = !outgoing;
  field('branches').textContent = outgoing > 1 ? '设置 ' + outgoing + ' 条下游连线' : '设置下游连线';
  if (!members.length) return status('当前讨论室没有支持只读执行的成员，请先编辑成员。', true);
  if (source) return status('点击高亮节点完成连线。点击空白处或按 Esc 取消。');
  if (!flow.nodes.length) return status('工作流保存在当前工作区，可在不同讨论室复用。');
  if (issue) return status(issue[1]);
  if (error || budgetError) return status(error || budgetError, true);
  if (state.isBusy || state.activeProtocol) return status('当前讨论室正在运行，可先编辑和保存。');
  if (!field('topic').value.trim()) return status('画布已就绪。填写本次任务后可以运行。');
  const busyMember = layers().some(row => new Set(row.map(n => n.agentId)).size < row.length);
  const count = flow.nodes.reduce((sum, n) => {
    if (n.kind === 'collect') return sum;
    const limit = dispatchModes[n.output]?.[1];
    const exclusive = limit ? children(n.id).filter(e => parents(e.to).length === 1 && findNode(e.to).kind !== 'collect').length : 0;
    return sum + 1 + 2 * (n.revisions || 0) - Math.max(0, exclusive - (limit || 0));
  }, 0);
  if (readIteration()) return status('循环改进 · ' + field('estimate').textContent);
  status('共 ' + flow.nodes.length + ' 步 · 最多调用 ' + count + ' 次　' +
    (busyMember ? '同一成员的并行节点会排队。' : flow.edges.length ? '点击连线设置传递条件。' : '拖动卡片调整布局，点击上下圆点连线。'));
}

function drawLines(cursor) {
  const w = width * scaleX;
  board.style.width = Math.max(0, ...flow.nodes.map(n => xOf(n) + w + 20)) + 'px';
  board.style.height = Math.max(0, ...flow.nodes.map(n => n.y + height + 35)) + 'px';
  let svg = '<defs><marker id="wf-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M0 0L10 5L0 10Z" fill="#617990"/></marker></defs>';
  const sorted = order();
  function line(from, x, y, edge, index, earlyExit = false) {
    const temporary = !edge;
    const when = edge?.when;
    const a = xOf(from) + w / 2, b = from.y + height + 6;
    const bend = Math.max(24, Math.abs(b - y) * .45);
    // Route a backward connection around the cards instead of underneath them.
    const side = Math.max(xOf(from) + w, x + w / 2) + 17;
    const path = earlyExit
      ? 'M' + a + ' ' + b + ' v10 H' + (a <= x ? 9 : board.clientWidth - 10) + ' V' + (y - 10) + ' H' + x + ' V' + y
      : y > b + 12 || temporary
      ? 'M' + a + ' ' + b + ' C' + a + ' ' + (b + bend) + ' ' + x + ' ' + (y - bend) + ' ' + x + ' ' + y
      : 'M' + a + ' ' + b + 'v16 H' + side + ' V' + (y - 16) + ' H' + x + ' V' + y;
    const color = when === 'revise' || when === 'otherwise' ? '#a36629' : when ? '#34755d' : '#617990';
    const editable = !monitorId && !temporary && !cursor;
    const text = when ? ruleLabel(when) : earlyExit ? '自行交付' : dispatchModes[from.output] ? '按分派' : '始终';
    if (editable) {
      const label = '设置连线 ' + (sorted.indexOf(from) + 1) + ' → ' + (sorted.indexOf(findNode(edge.to)) + 1) + ' · ' + text;
      svg += '<g class="wf-line" tabindex="0" role="button" data-edge="' + index + '" aria-label="' + escapeAttr(label) +
        '"><title>' + escapeAttr(label) + '</title><path d="' + path + '" fill="none" stroke="transparent" stroke-width="22"/>';
    }
    svg += '<path fill="none" d="' + path + '" stroke="' + color + '" stroke-width="1.7" marker-end="url(#wf-arrow)" ' +
      (temporary || earlyExit ? 'stroke-dasharray="5 4"' : '') + '/>';
    if (!temporary && !earlyExit && (when || editable)) {
      const left = y > b + 12 ? (a + x) / 2 : (a + side) / 2;
      const top = y > b + 12 ? (y + b) / 2 : b + 16;
      const max = Math.max(48, w / 2 - 12);
      const chars = Array.from(text);
      const widths = chars.map(c => c.charCodeAt(0) > 127 ? 12 : 7);
      let length = widths.reduce((a, b) => a + b, 0);
      const clipped = length > max;
      if (clipped) length += 12;
      while (length > max) { length -= widths.pop(); chars.pop(); }
      const short = chars.join('') + (clipped ? '…' : '');
      const size = length + 16;
      const optional = !when && (children(from.id).length === 1 || dispatchModes[from.output]);
      svg += '<g class="wf-edge-label' + (optional ? ' wf-on-hover' : '') + '" transform="translate(' + left + ',' + top +
        ')"><rect x="' + (-size / 2) + '" y="-11" width="' + size + '" height="22" rx="7" stroke="' + color +
        '" fill="var(--bg-panel)"/><text y="4" fill="' + color + '" text-anchor="middle" font-size="12">' +
        escapeAttr(short) + '</text></g>';
    }
    if (editable) svg += '</g>';
  }
  for (const [index, edge] of flow.edges.entries()) {
    const to = findNode(edge.to);
    const from = findNode(edge.from);
    line(from, xOf(to) + w / 2, to.y - 8, edge, index, to.kind === 'collect' && !!dispatchModes[from.output]);
  }
  if (cursor) line(cursor.node, cursor.x, cursor.y);
  field('lines').innerHTML = svg;
}

// Narrow screens compact the horizontal spacing only. Keep persisted coordinates and text size intact.
function projectLayout() {
  const available = field('viewport').clientWidth;
  const min = Math.min(...flow.nodes.map(n => n.x));
  const span = Math.max(...flow.nodes.map(n => n.x)) - min + width;
  scaleX = available && span > 0 ? Math.max(.56, Math.min(1, (available - 40) / span)) : 1;
  originX = available && min + span + 20 > available ? min - 20 / scaleX : 0;
  board.style.setProperty('--wf-width', width * scaleX + 'px');
  board.classList.toggle('wf-compact', scaleX < .84);
}

function drawCards() {
  projectLayout();
  field('empty').hidden = !!flow.nodes.length;
  canvas.replaceChildren();
  const sorted = order();
  const blocked = new Set();
  if (source) {
    blocked.add(source.id);
    for (const n of [...sorted].reverse()) if (blocked.has(n.id)) parents(n.id).forEach(e => blocked.add(e.from));
    children(source.id).forEach(e => blocked.add(e.to));
  }
  for (const node of flow.nodes) {
    const name = stepName(node);
    const idx = sorted.indexOf(node) + 1;
    const group = document.createElement('div');
    group.className = 'wf-node';
    group.id = 'wf-card-' + node.id;
    group.dataset.node = node.id;
    if (source && !blocked.has(node.id)) group.classList.add('wf-connectable');
    group.style.left = xOf(node) + 'px';
    group.style.top = node.y + 'px';
    const color = node.kind === 'collect' ? 'var(--accent-ink)' : unassigned(node) ? 'var(--text-muted)'
      : member(node.agentId) ? getNodeColor(node.agentId) : 'var(--accent-red)';
    group.style.setProperty('--agent', color);
    const label = idx + ' · ' + escapeAttr(name) +
      (Number.isSafeInteger(node.sourceSeq) ? ' · #' + node.sourceSeq : '');
    const count = parents(node.id).length;
    const mode = dispatchModes[node.output]?.[0] ||
      (node.revisions ? '返工 ≤ ' + node.revisions : node.output === 'decision' ? '评审' : node.output === 'json' ? 'JSON' : '');
    const role = !monitorId && isolated(node) ? '未连接' : [mode, node.approval && '审批'].filter(Boolean).join(' · ') ||
      (count > 1 ? joinName(node) : !count ? '输入' : !children(node.id).length ? '输出' : '处理');
    group.innerHTML = '<button class="wf-card" aria-pressed="' + (selected === node) + '"><b><span>' + label +
      '</span><small>' + escapeAttr(role) + '</small></b><em>' + escapeAttr(node.task || '填写本步任务') + '</em></button>';
    if (!monitorId) {
      group.insertAdjacentHTML('beforeend', '<button class="wf-port wf-in" aria-label="连接到 ' + label + '" title="添加上游"></button>');
      if (node.kind !== 'collect') group.insertAdjacentHTML('beforeend',
        '<button class="wf-port wf-out" aria-label="从 ' + label + ' 连线" aria-pressed="' + (source === node) + '" title="连接下游"></button>');
    }
    canvas.append(group);
  }
  drawLines();
}

function options(select, pairs) {
  select.replaceChildren(...pairs.map(([id, text]) => new Option(text, id)));
}

let lastAdvNodeId = null;

function render() {
  drawCards();
  refreshStatus();
  field('properties').hidden = !selected;
  if (!selected) {
    lastAdvNodeId = null;
    return;
  }
  const sorted = order();
  field('step').textContent = '节点 ' + (sorted.indexOf(selected) + 1);
  options(field('member'), [['', '请选择执行成员'], ...members.map(a => [a.id, a.name])]);
  if (selected.agentId && !member(selected.agentId)) field('member').add(new Option('不可用 · ' + selected.agentId, selected.agentId));
  field('member').value = selected.agentId;
  field('task').value = selected.task;
  const inputs = parents(selected.id);
  const collector = selected.kind === 'collect';
  field('member').parentElement.hidden = collector;
  field('task').parentElement.hidden = collector;
  field('insert').hidden = collector;
  field('delivery').hidden = collector;
  field('format').value = selected.output || 'text';
  field('approval').checked = !!selected.approval;
  field('retry-label').hidden = selected.output !== 'decision';
  field('retry').value = String(selected.revisions || 0);
  field('format-note').hidden = !selected.output || selected.output === 'text';
  field('format-note').textContent = dispatchModes[selected.output]?.[2] ||
    (selected.output === 'json' ? '任务中写明所需字段。仅校验输出是 JSON 对象。'
    : selected.revisions ? '只允许一个专属上游。评审通过后传递通过稿和评语，超限则本步失败。'
    : '系统校验 decision 和 feedback。点击连线可按评审结果分流。');
  const label = n => (sorted.indexOf(n) + 1) + ' · ' + stepName(n) + ' ' + n.task.slice(0, 14);
  const descendants = new Set([selected.id]);
  for (const n of sorted) if (descendants.has(n.id)) children(n.id).forEach(e => descendants.add(e.to));
  const choices = sorted.filter(n => !descendants.has(n.id) && n.kind !== 'collect' && !inputs.some(e => e.from === n.id));
  options(field('parent'), [['', inputs.length ? '断开全部上游' : '无上游 · 直接接收原题'],
    ...inputs.map(e => [e.from, label(findNode(e.from))]), ...choices.map(n => [n.id, '＋ ' + label(n)])]);
  field('parent').value = inputs[0]?.from || '';
  field('parents').replaceChildren();
  for (const edge of inputs) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = label(findNode(edge.from)) + ' · ' + (edge.when ? ruleLabel(edge.when) : '设置连线');
    btn.onclick = () => editConnections(findNode(edge.from), edge);
    field('parents').append(btn);
  }
  field('join-label').hidden = inputs.length < 2;
  field('join').value = selected.join || 'all';
  field('min-label').hidden = selected.join !== 'quorum';
  options(field('min'), inputs.map((_, i) => [String(i + 1), String(i + 1)]));
  field('min').value = String(selected.minimum || inputs.length);
  field('context-label').hidden = !inputs.length || collector;
  field('input-note').hidden = !!inputs.length && !collector;
  field('input-note').textContent = collector ? '直接列出成功回答，不调用模型。'
    : isolated(selected) ? '无上游、无下游。拖动底部圆点到目标节点即可连线。' : '首步接收用户原题';
  field('context').value = inputs[0]?.includeTopic ? 'both' : 'previous';

  const adv = field('node-advanced');
  if (adv) {
    adv.hidden = collector;
    if (!collector) {
      const fmtLabels = {
        text: '自由文本',
        json: 'JSON',
        decision: '评审决策',
        route: '智能路由',
        assign: '主从调度',
        handoff: '专家交接',
        swarm: '自由协作',
      };
      const summaryParts = [fmtLabels[selected.output || 'text'] || selected.output];
      if (selected.output === 'decision' && selected.revisions) summaryParts.push('返工 ≤ ' + selected.revisions);
      if (selected.approval) summaryParts.push('人工审批');
      if (inputs.length > 0 && !inputs[0]?.includeTopic) summaryParts.push('仅上游');
      const hasAdvanced = Boolean(
        (selected.output && selected.output !== 'text') ||
        selected.approval ||
        selected.revisions ||
        (inputs.length > 0 && !inputs[0]?.includeTopic),
      );
      field('adv-summary').textContent = '高级编排 · ' + summaryParts.join(' · ');
      if (lastAdvNodeId !== selected.id) {
        adv.open = hasAdvanced;
        lastAdvNodeId = selected.id;
      } else if (hasAdvanced && !adv.open) {
        adv.open = true;
      }
    }
  }
}

function load(item, modified = false, fromPreset = false, local = false) {
  editingDraft = local;
  source = drag = null;
  flow = structuredClone(item || blank());
  loadIteration(flow, members, resources);
  savedIteration = JSON.stringify(readIteration());
  if (fromPreset) {
    // Older running servers may still return presets with roster-based bindings.
    for (const node of flow.nodes) node.agentId = '';
    arrange();
  }
  if (fromPreset || (modified && !flow.id && flow.nodes.length)) field('agent').value = '';
  selected = flow.nodes[0];
  dirty = modified;
  refreshLibrary();
  field('name').value = flow.name;
  field('viewport').scrollTo(0, 0);
  render();
  if (selected) reveal(selected);
}

field('loop-settings').oninput = () => refreshStatus();
field('round').onchange = () => syncWorkflowMonitor();

function reveal(node) {
  const viewport = field('viewport');
  viewport.scrollLeft = xOf(node) + width * scaleX / 2 - viewport.clientWidth / 2;
  if (node.y < viewport.scrollTop + 20) viewport.scrollTop = node.y - 20;
  else if (node.y + height + 20 > viewport.scrollTop + viewport.clientHeight) {
    viewport.scrollTop = node.y + height + 20 - viewport.clientHeight;
  }
}

new ResizeObserver(() => {
  if (dialog.open && selected && !drag) {
    projectLayout();
    for (const n of flow.nodes) card(n).style.left = xOf(n) + 'px';
    drawLines();
    reveal(selected);
  }
}).observe(field('viewport'));

function change() {
  for (const node of flow.nodes) {
    const count = parents(node.id).length;
    if (count < 2) node.join = 'all';
    if (node.join === 'quorum') node.minimum = Math.min(count, node.minimum || Math.ceil(count / 2));
    else delete node.minimum;
  }
  dirty = true;
  source = null;
  render();
}

function editConnections(from, current) {
  if (monitorId || !from || !children(from.id).length) return;
  const sorted = order();
  const label = n => (sorted.indexOf(n) + 1) + ' · ' + stepName(n);
  const branches = children(from.id).map(edge => {
    const to = findNode(edge.to);
    return { edge, target: label(to) + '　' + to.task.slice(0, 22) };
  });
  openRules({
    source: from, label: label(from), branches, current, post, supported: edgeRules,
    locked: dispatchModes[from.output]?.[2] || (from.revisions && '此节点已开启自动返工，通过后才传递。请先关闭返工再设置条件。'),
    apply(output, kept) {
      assertScope();
      if (output !== (from.output || 'text')) from.output = output;
      const retained = new Set(kept.map(r => r.edge));
      flow.edges = flow.edges.filter(e => e.from !== from.id || retained.has(e));
      for (const { edge, when } of kept) {
        if (when) edge.when = when;
        else delete edge.when;
      }
      change();
      card(selected)?.querySelector('.wf-card').focus({ preventScroll: true });
    },
  });
}

field('branches').onclick = () => editConnections(selected);
field('lines').onclick = field('lines').onkeydown = event => {
  if (monitorId || source || drag) return;
  if (event.type === 'keydown' && !['Enter', ' '].includes(event.key)) return;
  const hit = event.target.closest('[data-edge]');
  if (!hit) return;
  event.preventDefault();
  const edge = flow.edges[Number(hit.dataset.edge)];
  editConnections(findNode(edge.from), edge);
};

function connect(from, to) {
  source = null;
  selected = to;
  const inputs = parents(to.id);
  if (!from) {
    flow.edges = flow.edges.filter(e => e.to !== to.id);
  } else {
    if (inputs.some(e => e.from === from.id)) {
      render();
      return status('这两个节点已连接。');
    }
    flow.edges.push({ from: from.id, to: to.id, includeTopic: inputs[0]?.includeTopic ?? true });
    try { layers(); } catch (err) {
      flow.edges.pop();
      render();
      return status(err.message, true);
    }
  }
  change();
  if (from && children(from.id).length > 1 && !dispatchModes[from.output]) {
    status('已连接多个下游。点击任一连线，可一起设置各分支的条件。');
  }
}

function newNode(collector = false) {
  return {
    id: Array.from(crypto.getRandomValues(new Uint32Array(3)), n => n.toString(16)).join('-'),
    x: 0, y: 0, join: 'all', kind: collector ? 'collect' : 'agent',
    agentId: collector ? '' : field('agent').value, task: collector ? '汇集各分支的回答' : '',
  };
}

function add(node, autoLayout = true) {
  flow.nodes.push(node);
  selected = node;
  if (autoLayout) arrange();
  change();
  reveal(node);
  if (node.kind !== 'collect') field('task').focus({ preventScroll: window.innerWidth > 740 });
}

function appendOutput(collector) {
  const tails = leaves();
  const node = newNode(collector);
  for (const n of tails) flow.edges.push({ from: n.id, to: node.id, includeTopic: !collector });
  add(node);
}

// Reserve space beside the connected graph, away from its paths and labels.
function addIndependentNode() {
  source = drag = null;
  const node = newNode();
  const viewportWidth = field('viewport').clientWidth;
  const center = Math.max(20, Math.round((viewportWidth - width) / 2));
  const connected = flow.nodes.filter(n => !isolated(n));
  const stride = width + 32;
  let columns = [center, center + stride];
  if (connected.length) {
    const xs = connected.map(n => n.x);
    // Same-row links wrap 17 screen pixels around a card even at minimum zoom.
    const right = Math.max(...xs) + width + 46;
    const left = Math.min(...xs) - width - 46;
    if (right + width + 20 <= viewportWidth) columns = [right];
    else if (left >= 20) columns = [left];
    else if (right <= 10000) columns = [right];
  }
  for (let row = 0; row <= 2 * flow.nodes.length; row++) {
    const y = 36 + row * 154;
    for (const x of columns) {
      if (flow.nodes.some(n => Math.abs(n.x - x) < width + 24 && Math.abs(n.y - y) < height + 40)) continue;
      node.x = x;
      node.y = y;
      add(node, false);
      return;
    }
  }
}
field('add').onclick = addIndependentNode;
field('merge').onclick = () => appendOutput(false);
field('collect').onclick = () => appendOutput(true);
field('parallel').onclick = () => {
  const node = newNode();
  if (children(selected.id).some(e => e.when)) node.output = selected.output;
  for (const e of parents(selected.id)) flow.edges.push({ ...e, to: node.id });
  for (const e of children(selected.id)) flow.edges.push({ ...e, from: node.id });
  add(node);
};
field('insert').onclick = () => {
  const node = newNode();
  for (const edge of children(selected.id)) edge.from = node.id;
  flow.edges.push({ from: selected.id, to: node.id, includeTopic: true });
  add(node);
};
field('arrange').onclick = () => {
  arrange();
  change();
  if (selected) reveal(selected);
};

field('delete').onclick = () => {
  const before = parents(selected.id), after = children(selected.id);
  flow.edges = flow.edges.filter(e => e.to !== selected.id && e.from !== selected.id);
  flow.nodes.splice(flow.nodes.indexOf(selected), 1);
  selected = findNode(after[0]?.to) || findNode(before[0]?.from) || flow.nodes[0];
  change();
};

field('member').onchange = e => { selected.agentId = e.target.value; change(); };
function updateOutput(output, revisions) {
  if ((output !== (selected.output || 'text') || revisions) && children(selected.id).some(e => e.when)) {
    render();
    return status('已有条件。请点击连线一起修改输出格式与传递条件。', true);
  }
  selected.output = output;
  if (revisions) selected.revisions = revisions;
  else delete selected.revisions;
  change();
}
field('format').onchange = e => updateOutput(e.target.value, 0);
field('retry').onchange = e => updateOutput('decision', Number(e.target.value));
field('approval').onchange = e => { selected.approval = e.target.checked; change(); };
field('parent').onchange = e => connect(findNode(e.target.value), selected);
field('join').onchange = e => { selected.join = e.target.value; change(); };
field('min').onchange = e => { selected.minimum = Number(e.target.value); change(); };
field('context').onchange = e => {
  for (const edge of parents(selected.id)) edge.includeTopic = e.target.value === 'both';
  change();
};
field('topic').oninput = refreshStatus;
field('name').oninput = e => { flow.name = e.target.value; dirty = true; refreshStatus(); };
field('task').oninput = e => {
  selected.task = e.target.value;
  card(selected).querySelector('em').textContent = selected.task || '填写本步任务';
  dirty = true;
  refreshStatus();
};

function nodeAt(target) {
  return findNode(target?.closest('.wf-node')?.dataset.node);
}

board.addEventListener('click', e => {
  if (source && !nodeAt(e.target)) {
    source = null;
    render();
  }
});

canvas.onclick = e => {
  const node = nodeAt(e.target);
  if (!node) return;
  if (monitorId) {
    selected = node;
    syncWorkflowMonitor();
    return;
  }
  if (e.target.closest('.wf-out')) {
    source = source === node ? null : node;
  } else if (source) {
    connect(source, node);
    return;
  } else {
    selected = node;
  }
  render();
  card(node).querySelector(source ? '.wf-out' : '.wf-card').focus({ preventScroll: true });
};

canvas.onpointerdown = e => {
  if (monitorId) return;
  const node = nodeAt(e.target);
  if (e.button !== 0 || !node || e.target.closest('.wf-in')) return;
  drag = { node, id: e.pointerId, target: e.target.closest('button'), link: !!e.target.closest('.wf-out'),
    x: node.x, y: node.y, left: e.clientX, top: e.clientY };
};

canvas.onpointermove = e => {
  if (!drag || drag.id !== e.pointerId || !e.buttons) return;
  const dx = e.clientX - drag.left, dy = e.clientY - drag.top;
  if (!drag.moved && Math.hypot(dx, dy) < 5) return;
  drag.moved = true;
  drag.target.setPointerCapture(e.pointerId);
  const node = drag.node;
  if (drag.link) {
    const rect = board.getBoundingClientRect();
    drawLines({ node, x: e.clientX - rect.left, y: e.clientY - rect.top });
  } else {
    node.x = Math.round(Math.min(10000, Math.max(12, drag.x + dx / scaleX)));
    node.y = Math.round(Math.min(10000, Math.max(22, drag.y + dy)));
    card(node).style.left = xOf(node) + 'px';
    card(node).style.top = node.y + 'px';
    drawLines();
  }
};

canvas.onpointerup = canvas.onpointercancel = e => {
  if (!drag || drag.id !== e.pointerId) return;
  const current = drag;
  drag = null;
  if (!current.moved) return;
  if (current.link) {
    const target = nodeAt(document.elementFromPoint(e.clientX, e.clientY));
    if (target && e.type === 'pointerup') connect(current.node, target);
    else render();
  } else {
    selected = current.node;
    change();
  }
};

function mayDiscard() {
  return !dirty || matchesDraft() || window.confirm('放弃当前画布尚未保存的修改？');
}

field('extract').onclick = () => perform(() => extractDiscussion(draft => {
  if (scope !== scopeKey() || !mayDiscard()) return false;
  field('topic').value = '';
  load(draft, true, true);
  return true;
}));

const gallery = field('gallery');
field('gallery-close').onclick = () => gallery.close();
field('presets').onclick = field('from-preset').onclick = () => {
  if (!presets.length) return status('当前服务尚未加载工作流预设，请重启 Web 服务并刷新页面。', true);
  const list = field('templates');
  list.replaceChildren();
  field('gallery-note').textContent = !members.length ? '当前没有支持只读执行的成员，请先编辑讨论室成员。'
    : '选用后，请在画布上为每个智能体节点选择执行成员。';
  for (const preset of presets) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.dataset.preset = preset.key;
    btn.disabled = !members.length;
    btn.innerHTML = '<strong>' + escapeAttr(preset.flow.name) + '</strong><small>≤ ' + preset.calls +
      ' 次调用</small><span>' + escapeAttr(preset.description) + '</span>';
    btn.onclick = () => {
      if (!mayDiscard()) return;
      gallery.close();
      load(preset.flow, true, true);
      field('editor').scrollTop = 0;
      field('member').focus({ preventScroll: true });
    };
    list.append(btn);
  }
  gallery.showModal();
};
field('library').onchange = e => {
  const id = e.target.value;
  if (!mayDiscard()) return refreshLibrary();
  if (id === ':draft') {
    field('topic').value = stored.topic;
    load(stored.flow, true, false, true);
  } else load(items.find(w => w.id === id));
};
field('new').onclick = () => { if (mayDiscard()) { load(); field('name').focus(); } };
field('close').onclick = () => dialog.close();
dialog.addEventListener('cancel', e => {
  if (pending || source) {
    e.preventDefault();
    source = null;
    if (!pending) render();
  }
});
dialog.addEventListener('close', () => {
  if (!monitorId && flow) drafts.set(scope, { ...currentDraft(), dirty, editingDraft });
  monitorId = null;
  field('run-name').hidden = true;
  field('monitor').hidden = true;
  dialog.removeAttribute('data-monitor');
});

function assertScope() {
  if (scope !== scopeKey()) throw new Error('讨论室已切换，请关闭工作流并重新打开。');
}
async function post(body) {
  assertScope();
  const response = await apiFetch('/api/workflows', { method: 'POST', body: JSON.stringify({ ...body, workflowVersion: 3 }) });
  assertScope();
  return response;
}

async function perform(action) {
  if (pending) return;
  pending = true;
  dialog.inert = true;
  try {
    await action();
  } catch (err) {
    if (dialog.open) status(err.message, true);
    else toast(err.message, 'error');
  } finally {
    pending = false;
    dialog.inert = false;
  }
}

async function save(copy = false) {
  if (!flow.name.trim()) throw new Error('请先填写工作流名称。');
  const missing = flow.nodes.find(n => !n.task.trim() || !canRun(n));
  if (missing) {
    selected = missing;
    render();
    reveal(missing);
    throw new Error('请为选中节点指定可用成员并填写任务。');
  }
  const data = { ...flow, iteration: readIteration(), action: 'save' };
  if (copy) {
    delete data.id;
    delete data.revision;
    data.name = data.name.slice(0, 59) + ' 副本';
  }
  const { item } = await post(data);
  items = [item, ...items.filter(w => w.id !== item.id)];
  const oldId = selected?.id;
  clearLocalDraft();
  load(item);
  selected = findNode(oldId) || selected;
  render();
  reveal(selected);
  status('已保存到当前工作区 · 版本 ' + item.revision);
}
field('save').onclick = () => perform(() => save());
field('copy').onclick = () => perform(() => save(true));
field('remove').onclick = () => {
  if (!window.confirm('确认删除工作流「' + flow.name + '」及其未保存的修改？')) return;
  perform(async () => {
    await post({ action: 'remove', id: flow.id, revision: flow.revision });
    items = items.filter(w => w.id !== flow.id);
    clearLocalDraft();
    load();
    status('工作流已删除。');
  });
};
field('run').onclick = () => perform(async () => {
  const topic = field('topic').value.trim();
  if (!topic) throw new Error('请输入本次任务。');
  if (state.isBusy || state.activeProtocol) throw new Error('当前讨论室正在运行，请等待结束后再试。');
  const iteration = readIteration();
  if (!confirmIteration(iteration)) return;
  if (dirty || !flow.id) await save();
  await post({ action: 'run', id: flow.id, revision: flow.revision, topic, iteration: iteration ?? null,
    confirmVerifier: iteration?.verifierId });
  field('topic').value = '';
  dialog.close();
});

export function openWorkflow() {
  if (dialog.open || pending) return;
  if (state.workflowProgress) return openWorkflowRun(state.workflowProgress.runId);
  scope = scopeKey();
  perform(async () => {
    const result = await apiFetch('/api/workflows').catch(err => {
      if (err.status === 404 || err.status === 405) throw new Error('当前服务尚未加载工作流，请重启 Web 服务。');
      throw err;
    });
    assertScope();
    if (!result?.items) throw new Error('当前服务尚未加载工作流，请重启 Web 服务。');
    if (result.workflowVersion !== 3) throw new Error('当前服务不支持循环设置，请重启 Web 服务并刷新页面。');
    resources = { callBudget: result.callBudget, verifiers: result.verifiers };
    // A run can be acknowledged before the browser receives its first event.
    const active = state.workflowProgress || result.progress;
    if (active && !runMessage('workflow:end', active.runId)) {
      const launch = runMessage('workflow:call', active.runId) || result.launch;
      if (launch?.meta?.runId === active.runId) {
        state.workflowProgress = active;
        return showWorkflowRun(active.runId, launch);
      }
    }
    ({ items, members, presets = [] } = result);
    edgeRules = !!result.edgeRules;
    for (const option of field('format').options) {
      if (dispatchModes[option.value]) option.disabled = !presets.length;
    }
    draftKey = storagePrefix + 'brainstormic.flow.v1:' + JSON.stringify([state.cwd, scope]);
    stored = readDraft();
    const draft = drafts.get(scope) || (stored && { ...stored, dirty: true, editingDraft: true });
    const item = draft?.dirty ? draft.flow : items.find(w => w.id === draft?.flow.id) || items[0];
    options(field('agent'), members.length ? [...members.map(a => [a.id, a.name]), ['', '新增节点成员']] : [['', '无只读成员']]);
    field('topic').value = draft?.topic ?? el.msgInput.value;
    dialog.showModal();
    load(item, draft?.dirty, false, !!draft?.editingDraft && !!stored);
  });
}

function runMessage(phase, id) {
  return state.messages.findLast(m => m.phase === phase && m.meta?.runId === id);
}

// Always display the immutable launch snapshot, even if another tab edits or deletes the definition.
export function openWorkflowRun(runId, preferred) {
  if (dialog.open || pending) return;
  showWorkflowRun(runId, runMessage('workflow:call', runId), preferred);
}

function showWorkflowRun(runId, call, preferred) {
  const snapshot = call?.meta?.workflow;
  if (!snapshot?.nodes?.length || !snapshot.nodes.every(n => Number.isFinite(n.x) && Number.isFinite(n.y))) {
    return toast('此运行没有可用的画布记录。', 'error');
  }
  scope = scopeKey();
  members = snapshot.nodes.map(node => {
    const reply = state.messages.find(m => m.meta?.runId === runId && m.meta.nodeId === node.id);
    return { id: node.agentId, name: reply?.senderName || state.config.agents.find(a => a.id === node.agentId)?.name || node.agentId };
  });
  flow = snapshot;
  monitorId = runId;
  field('round').replaceChildren();
  drag = source = null;
  const current = state.workflowProgress?.runId === runId ? state.workflowProgress.steps : [];
  selected = findNode(preferred) || findNode(current.find(s => s.status === 'approval')?.id) ||
    findNode(current.find(s => s.status === 'running')?.id) || flow.nodes.at(-1);
  dialog.dataset.monitor = 'true';
  field('run-name').textContent = flow.name + ' · 版本 ' + call.meta.workflowRevision;
  field('run-name').hidden = false;
  field('monitor').hidden = false;
  dialog.showModal();
  drawCards();
  syncWorkflowMonitor();
  reveal(selected);
}

export function syncWorkflowMonitor() {
  if (!dialog.open) return;
  if (!monitorId) {
    if (scope !== scopeKey()) dialog.close();
    else if (!pending) refreshStatus();
    return;
  }
  if (scopeKey() !== scope) return dialog.close();
  const end = runMessage('workflow:end', monitorId);
  const running = state.workflowProgress?.runId === monitorId && !end;
  const latest = running ? state.workflowProgress : end?.meta?.progress;
  const progress = selectRound(monitorId, state.messages, latest, end);
  const active = running && progress === latest;
  const replies = state.messages.filter(m => m.meta?.runId === monitorId && m.meta?.nodeId && m.meta.round === progress?.round);
  const details = flow.nodes.map(n => {
    const step = progress?.steps.find(s => s.id === n.id);
    const msg = replies.findLast(m => m.meta.nodeId === n.id && (!step?.attempt || (m.meta.attempt || 1) === step.attempt));
    const code = step?.status || (msg ? msg.meta.status || 'completed' : 'unknown');
    const button = card(n).querySelector('.wf-card');
    button.setAttribute('aria-pressed', String(selected === n));
    button.dataset.status = code;
    button.querySelector('small').textContent = statuses[code] || code;
    return { n, msg, step, code };
  });
  const count = code => details.filter(d => d.code === code).length;
  const waiting = active && details.find(d => d.code === 'approval');
  field('summary').textContent = (progress?.round ? '第 ' + progress.round + ' / ' + flow.iteration.maxRounds + ' 轮 · ' : '') +
    '已完成 ' + count('completed') + ' / ' + flow.nodes.length +
    (active ? '　执行中 ' + count('running') : '') + (count('failed') ? '　失败 ' + count('failed') : '') +
    (waiting ? '　待审批 ' + count('approval') : '') + (count('skipped') ? '　跳过 ' + count('skipped') : '');
  const { n, msg, step, code } = details.find(d => d.n === selected);
  field('next-approval').hidden = !waiting || code === 'approval';
  if (waiting) {
    field('next-approval').textContent = '查看节点 ' + (flow.nodes.indexOf(waiting.n) + 1) + ' 的待审批交付';
    field('next-approval').onclick = () => {
      selected = waiting.n;
      reveal(selected);
      syncWorkflowMonitor();
    };
  }
  const live = active && code === 'running' && state.activeTurns.get(n.agentId);
  const inputs = parents(n.id);
  const used = step?.inputs?.map(id => stepName(findNode(id))) || [];
  const panel = field('detail');
  const draft = n.revisions && msg && replies.find(r => r.seq === msg.meta.parentSeqs?.[0]);
  const routes = inputs.filter(e => e.when).map(e => stepName(findNode(e.from)) + ' · ' + ruleLabel(e.when));
  const parts = [
    stepName(n) + ' · ' + statuses[code] + (step?.attempt > 1 ? ' · 第 ' + step.attempt + (progress?.round ? ' 次交付' : ' 轮') : ''),
    n.task,
    routes.length && '接收条件 · ' + routes.join('、'),
    step?.decision && '评审决策 · ' + decisions[step.decision],
    step?.targets && !step.targets.length && '没有命中任何连线',
    step?.targets?.length && (dispatchModes[n.output] ? '分派去向 · ' : '命中连线 · ') + step.targets.map(id => {
      const target = findNode(id);
      return target.kind === 'collect' ? '自行交付' : (flow.nodes.indexOf(target) + 1) + ' · ' + stepName(target);
    }).join('、'),
    step?.approved && '已获人工批准',
    inputs.length > 1 && '汇聚条件 · ' + joinName(n),
    inputs.length && '已采用上游 · ' + (used.join('、') || '暂无'),
    step?.reason,
    live && !msg && live.text && '正在生成\n' + live.text,
    msg && '回答 #' + msg.seq + (msg.meta.durationMs ? ' · ' + (msg.meta.durationMs / 1000).toFixed(1) + ' 秒' : ''),
    msg?.content,
    draft && '受评稿 #' + draft.seq + '\n' + draft.content,
  ].filter(Boolean);
  const text = parts.join('\n\n');
  if (panel.textContent !== text) panel.textContent = text;
  field('gate').hidden = !active || code !== 'approval' || !msg;
  if (!field('gate').hidden) {
    const target = { action: 'decide', runId: monitorId, round: progress.round, nodeId: n.id, attempt: step.attempt };
    field('gate-name').textContent = '审批节点 ' + (flow.nodes.indexOf(n) + 1) + ' · 第 ' + step.attempt + ' 次交付 #' + msg.seq;
    field('approve').onclick = () => perform(() => post({ ...target, approved: true }));
    field('reject').onclick = () => {
      if (window.confirm('拒绝交付 #' + msg.seq + ' 并中止整个工作流？')) perform(() => post({ ...target, approved: false }));
    };
  }
  field('stop').hidden = !running;
  status(end?.content || (waiting ? '等待人工审批。请查看待审批节点的交付，拒绝将中止整个工作流。'
    : running ? '运行中 · 点击节点查看输入来源和交付。关闭运行图后任务会继续。' : '未找到完整的运行记录。'));
}

let previewTimer;
export function scheduleWorkflowPreview(agentId) {
  if (monitorId && selected?.agentId === agentId && !previewTimer) {
    previewTimer = setTimeout(() => {
      previewTimer = undefined;
      syncWorkflowMonitor();
    }, 150);
  }
}

field('stop').onclick = () => perform(async () => {
  assertScope();
  await apiFetch('/api/stop', { method: 'POST', body: JSON.stringify({ runId: monitorId }) });
});
