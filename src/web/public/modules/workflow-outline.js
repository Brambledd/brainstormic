import { apiFetch, el, scopeKey, state, toast } from './state.js';
import { setComposerMode, setComposerQuote, resizeComposerInput } from './composer.js';

const field = name => document.getElementById('wf-' + name);
const outline = field('outline');
const list = field('sources');
const suggestions = field('suggestions');
const editor = document.getElementById('workflow-dialog');
const pendingSelections = new Map();

function buildDraft(steps, tasks) {
  const nodes = steps.map(step => ({
    id: 'step_' + step.seq, agentId: '', x: 0, y: 0,
    task: tasks?.get(step.seq) || step.task, sourceSeq: step.seq,
  }));
  const ids = new Set(nodes.map(n => n.id));
  const edges = [];
  for (const step of steps) {
    for (const seq of step.parents) {
      if (ids.has('step_' + seq)) edges.push({ from: 'step_' + seq, to: 'step_' + step.seq, includeTopic: true });
    }
  }
  const leaves = nodes.filter(n => !edges.some(e => e.from === n.id));
  if (leaves.length > 1) {
    nodes.push({ id: 'result', kind: 'collect', task: '汇集各分支的回答', agentId: '', x: 0, y: 0 });
    for (const n of leaves) edges.push({ from: n.id, to: 'result', includeTopic: false });
  }
  return { name: '讨论提取 · ' + steps.length + ' 步', nodes, edges };
}

// Model output may supply text for exactly the selected steps. It cannot supply edges, members or tools.
function suggestion(content) {
  try {
    const parsed = JSON.parse(content.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''));
    if (!Array.isArray(parsed.steps) || !parsed.steps.length || parsed.steps.length > 23) return;
    const tasks = new Map();
    for (const step of parsed.steps) {
      if (!Number.isSafeInteger(step.seq) || tasks.has(step.seq) || typeof step.task !== 'string' ||
          !step.task.trim() || step.task.length > 4000) return;
      tasks.set(step.seq, step.task.trim());
    }
    return tasks;
  } catch { return; }
}

field('outline-close').onclick = () => outline.close();
editor.addEventListener('close', () => outline.close());
export async function extractDiscussion(accept) {
  const owner = scopeKey();
  const { steps, sessionId } = await apiFetch('/api/workflows/sources');
  if (owner !== scopeKey() || sessionId !== state.sessionId || !editor.open) return;
  if (!steps?.length) throw Error('当前讨论还没有可提取的完整回答。');
  const messages = new Map(state.messages.map(m => [m.id, m]));
  const saved = pendingSelections.get(owner);
  const answers = new Map();
  list.replaceChildren();
  suggestions.replaceChildren(new Option('选择提炼回答', ''));
  const rows = [];
  for (const step of steps) {
    const msg = messages.get(step.messageId);
    if (!msg) continue;
    const tasks = suggestion(msg.content);
    if (tasks) {
      answers.set(msg.id, tasks);
      suggestions.add(new Option('#' + msg.seq + ' · ' + msg.senderName, msg.id));
    }
    const label = document.createElement('label');
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = saved ? saved.includes(msg.id) : !tasks && steps.length <= 23;
    label.append(checkbox, '#' + step.seq + ' · ' + msg.senderName + ' · ' + (step.phase || '讨论') +
      (step.parents.length ? ' ← ' + step.parents.map(s => '#' + s).join('、') : '') +
      '　' + msg.content.trim().slice(0, 80));
    list.append(label);
    rows.push({ step, checkbox });
  }
  const selected = () => rows.filter(r => r.checkbox.checked).map(r => r.step);
  function preview() {
    const steps = selected();
    const invalid = !steps.length || steps.length > 23;
    const tasks = answers.get(suggestions.value);
    const matches = tasks && steps.length === tasks.size && steps.every(s => tasks.has(s.seq));
    const chosen = new Set(steps.map(s => s.seq));
    const omitted = steps.filter(s => s.parents.some(p => !chosen.has(p))).length;
    field('summary').textContent = invalid ? '请选择 1 至 23 条回答。' :
      '已选 ' + steps.length + ' 条 · 本地还原不调用模型' + (omitted ? ' · ' + omitted + ' 条缺少部分上游，仅连接已选节点' : '');
    field('restore').disabled = field('abstract').disabled = invalid;
    field('apply-suggestion').disabled = invalid || !matches;
    field('suggestion-preview').textContent = !tasks ? '' : !matches ? '请勾选与提炼回答一致的来源编号。' :
      steps.map(s => '#' + s.seq + ' · ' + tasks.get(s.seq)).join('\n');
  }
  list.onchange = suggestions.onchange = preview;
  preview();
  function apply(tasks) {
    if (owner !== scopeKey() || !editor.open || !outline.open || state.strictBlind) return;
    if (!selected().length || selected().length > 23 || !accept(buildDraft(selected(), tasks))) return;
    pendingSelections.delete(owner);
    outline.close();
  }
  field('restore').onclick = () => apply();
  field('apply-suggestion').onclick = () => apply(answers.get(suggestions.value));
  field('abstract').onclick = () => {
    if (owner !== scopeKey() || state.strictBlind) return;
    const sources = selected().map(s => ({ messageId: s.messageId }));
    const excerpt = selected().map(s => '#' + s.seq).join('、');
    if (!setComposerQuote({ kind: 'abstraction', sources, senderName: '讨论提炼', excerpt })) return;
    pendingSelections.set(owner, sources.map(s => s.messageId));
    outline.close();
    editor.close();
    el.msgInput.value += (el.msgInput.value ? '\n' : '') + '请把所附回答 ' + excerpt +
      ' 各提炼成一条可复用的节点任务，保留编号，去掉具体人名、模型、路径和敏感内容。仅返回 JSON 对象，格式为 {"steps":[{"seq":1,"task":"节点任务"}]}。';
    resizeComposerInput();
    setComposerMode('free');
    toast('已起草。收到回答后可重新打开「从讨论提取」预览任务。');
  };
  outline.querySelector('details').open = Boolean(saved);
  outline.showModal();
}
