const field = key => document.getElementById('wf-' + key);
const dialog = field('rules');
const format = field('rule-output');
const names = { pass: '通过', revise: '需修改', otherwise: '否则', contains: '包含',
  eq: '=', gt: '>', gte: '≥', lt: '<', lte: '≤' };

export function ruleLabel(rule) {
  if (!rule) return '始终';
  if (typeof rule === 'string') return names[rule];
  if (rule.op === 'contains') return '包含「' + rule.value + '」';
  return rule.field + ' ' + names[rule.op] + ' ' + JSON.stringify(rule.value);
}

function operators(output) {
  if (output === 'decision') return [['pass', '评审通过'], ['revise', '需要修改']];
  if (output === 'json') return [['eq', '等于'], ['gt', '大于'], ['gte', '大于等于'], ['lt', '小于'], ['lte', '小于等于']];
  return [['contains', '包含文字']];
}

function input(label, placeholder, length) {
  const el = document.createElement('input');
  el.setAttribute('aria-label', label);
  el.placeholder = placeholder;
  el.maxLength = length;
  return el;
}

function readValue(op, raw) {
  if (!raw) throw new Error('请填写比较值。');
  let value;
  try { value = JSON.parse(raw); } catch { value = raw; }
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (op === 'eq' && ['string', 'boolean'].includes(typeof value)) return value;
  throw new Error(op === 'eq' ? '比较值需要是文字、数字或布尔值。' : '大小比较请填写数字。');
}

let revision = 0;
field('rules-close').onclick = field('cancel').onclick = () => dialog.close();

// Keep edits local until Apply. The preview endpoint uses the same matcher as execution.
export function openRules({ source, label, branches, current, locked, supported, post, apply }) {
  const original = source.output || 'text';
  const list = field('rule-list');
  const trial = field('trial');
  const error = field('rule-error');
  const result = field('result');
  const reset = () => {
    revision++;
    error.textContent = result.textContent = '';
  };
  dialog.oninput = reset;
  dialog.onclose = reset;
  reset();
  field('rule-source').textContent = '来自 ' + label + ' · ' + source.task.slice(0, 90);
  field('rule-output-label').hidden = trial.hidden = !!locked;
  format.value = original;
  trial.open = false;
  field('sample').value = '';
  field('apply').textContent = locked ? '应用修改' : '应用条件';

  const rows = branches.map(({ edge, target }) => {
    const row = document.createElement('section');
    row.className = 'wf-rule';
    row.classList.toggle('is-current', edge === current);
    const heading = document.createElement('div');
    heading.className = 'wf-rule-row';
    const name = document.createElement('strong');
    name.textContent = '→ ' + target;
    const disconnect = document.createElement('button');
    disconnect.textContent = '断开';
    heading.append(name, disconnect);
    const controls = document.createElement('div');
    controls.className = 'wf-rule-controls';
    const select = document.createElement('select');
    select.setAttribute('aria-label', target + ' 的传递条件');
    const key = input('JSON 字段', '字段，如 score', 100);
    const value = input('比较值', '比较值', 200);
    controls.append(key, select, value);
    row.append(heading, controls);
    let removed = false;
    disconnect.onclick = () => {
      removed = !removed;
      disconnect.textContent = removed ? '撤销断开' : '断开';
      row.classList.toggle('is-removed', removed);
      update();
    };
    function update() {
      reset();
      controls.hidden = removed || !!locked;
      const op = select.value;
      const compare = format.value === 'json' && op && op !== 'otherwise';
      key.hidden = !compare;
      value.hidden = !compare && op !== 'contains';
      value.placeholder = compare ? '比较值' : '需要包含的文字';
    }
    select.onchange = update;
    function populate() {
      const rule = original === format.value ? edge.when : undefined;
      select.replaceChildren(new Option('始终传递', ''));
      for (const [id, text] of operators(format.value)) select.add(new Option(text, id));
      if (branches.length > 1 || rule === 'otherwise') select.add(new Option('否则', 'otherwise'));
      select.value = rule?.op || rule || '';
      key.value = rule?.field || '';
      value.value = rule?.op === 'contains' ? rule.value : JSON.stringify(rule?.value) || '';
      update();
    }
    function read() {
      const op = select.value;
      if (!op || locked) return undefined;
      if (op === 'otherwise' || format.value === 'decision') return op;
      if (!value.value.trim()) throw new Error('请为「' + target + '」填写匹配值。');
      if (op === 'contains') return { op, value: value.value.trim() };
      if (!key.value.trim()) throw new Error('请填写 JSON 字段名。');
      return { op, field: key.value.trim(), value: readValue(op, value.value.trim()) };
    }
    return { row, edge, target, populate, removed: () => removed, read };
  });
  list.replaceChildren(...rows.map(r => r.row));
  function populate() {
    for (const r of rows) r.populate();
    const hints = {
      text: '按原文匹配，区分大小写。',
      decision: '上游将按评审格式返回通过或需修改。',
      json: '在上游任务中写明顶层字段。等于支持数字、布尔值和文字，用双引号指定数字字符串。',
    };
    field('rule-help').textContent = locked || hints[format.value] +
      (rows.length > 1 ? ' 多条命中会分别传递。条件均未命中时走「否则」。「始终」独立执行。' : '') +
      (format.value !== original ? ' 应用后会更改上游格式并替换原条件。' : '');
    field('sample').placeholder = format.value === 'json' ? '{"score":85}' :
      format.value === 'decision' ? '{"decision":"pass","feedback":"符合要求"}' : '粘贴一段上游可能返回的文字';
  }
  format.onchange = populate;
  populate();
  function readRows() {
    const kept = rows.filter(r => !r.removed()).map(r => ({ ...r, when: r.read() }));
    const defaults = kept.filter(r => r.when === 'otherwise').length;
    if (defaults > 1) throw new Error('只能设置一条「否则」连线。');
    if (defaults && !kept.some(r => r.when && r.when !== 'otherwise')) throw new Error('「否则」需要至少一条其他条件连线。');
    if (!supported && kept.some(r => r.when && !['pass', 'revise'].includes(r.when))) {
      throw new Error('当前服务尚未加载新条件，请重启 Web 服务后刷新。');
    }
    return kept;
  }
  field('test').onclick = async () => {
    reset();
    const request = revision;
    try {
      if (!supported) throw new Error('请重启 Web 服务后刷新以启用试分流。');
      const kept = readRows();
      if (!kept.length) throw new Error('请保留至少一条连线。');
      const { targets } = await post({ action: 'preview', output: format.value,
        rules: kept.map(r => r.when ?? null), content: field('sample').value });
      if (request !== revision) return;
      result.textContent = targets.length ? '传递给 ' + targets.map(i => kept[i].target).join('、') : '没有命中任何连线。';
      result.scrollIntoView({ block: 'nearest' });
    } catch (err) {
      if (request === revision) error.textContent = err.message;
    }
  };
  field('apply').onclick = () => {
    try {
      const kept = readRows();
      apply(locked ? original : format.value, kept);
      dialog.close();
    } catch (err) { error.textContent = err.message; }
  };
  dialog.showModal();
  const active = rows.find(r => r.edge === current)?.row;
  field('rules-body').scrollTop = 0;
  if (active) active.scrollIntoView({ block: 'nearest' });
}
