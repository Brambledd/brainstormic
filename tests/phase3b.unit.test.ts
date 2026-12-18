import { expect, it } from 'vitest';
import { extractDecisionLedger } from '../src/core/ledger.js';

it('extracts consensus, disagreements, falsificationConditions, and actionItems from markdown synthesis', () => {
  const synthesis = [
    '### 1. 核心共识',
    '- 坚持零外部数据库，沿用本地 JSONL 持久化',
    '- 写权限下保持同工作区串行执行',
    '',
    '### 2. 保留的分歧与推翻条件',
    '- 分歧：HTTP 适配器是否需要支持自定义重试退避（推翻条件：实测上游 429 频发且用户无感恢复收益高于成本）',
    '- 推翻条件：当单会话日志超过 50MB 时需重新评估压缩归档策略',
    '',
    '### 3. 推荐路径 / 行动项',
    '- 先补全 Prompt Inspector 与决策账本回归测试',
    '- 跑通 `pnpm verify` 后交由复验',
    '',
    '### 4. 待人类拍板的价值取舍',
    '- 是否在本周重启 3737 启用新版控制台',
  ].join('\n');

  const ledger = extractDecisionLedger(synthesis, {
    sourceTurnId: 'turn-99',
    sourceMessageId: 'msg-99',
    sourcePhase: '阶段3·扇入综合',
    topic: '存储与调度演进',
  });

  expect(ledger.parseFallback).toBeFalsy();
  expect(ledger.sourceTurnId).toBe('turn-99');
  expect(ledger.sourceMessageId).toBe('msg-99');
  expect(ledger.consensus).toHaveLength(2);
  expect(ledger.disagreements.length).toBeGreaterThanOrEqual(2);
  expect(ledger.falsificationConditions).toHaveLength(2);
  expect(ledger.actionItems).toHaveLength(2);
});

it('preserves rawExcerpt with parseFallback=true when synthesis is unstructured prose', () => {
  const raw = '这是一段自由格式的简短结论：目前倾向方案 A，但仍需进一步压测验证。';
  const ledger = extractDecisionLedger(raw, {
    sourceTurnId: 'turn-1',
    sourceMessageId: 'msg-1',
    sourcePhase: '讨论总结',
  });

  expect(ledger.parseFallback).toBe(true);
  expect(ledger.rawExcerpt).toContain('倾向方案 A');
  expect(ledger.consensus).toEqual([]);
  expect(ledger.actionItems).toEqual([]);
});

it.each([
  ['## 风险', '- 尚未验证'],
  ['## 其他备注', '- 延期待定'],
  ['## 未决问题', '- 是否全面上线？'],
])('ends the section above the unrecognized heading "%s" instead of filing its lines under it', (heading, item) => {
  const ledger = extractDecisionLedger(`## 核心共识\n- 可试点\n${heading}\n${item}`);
  expect(ledger.consensus).toEqual(['可试点']);
  expect(ledger.disagreements).toEqual([]);
  expect(ledger.falsificationConditions).toEqual([]);
  expect(ledger.actionItems).toEqual([]);
  expect(ledger.parseFallback).toBeFalsy();
  expect(ledger.rawExcerpt).toBe(`${heading}\n${item}`);
});

it('keeps classifying the sections that follow an unrecognized one', () => {
  const ledger = extractDecisionLedger('## 核心共识\n- 可试点\n## 风险\n- 尚未验证\n## 行动项\n- 补测试');
  expect(ledger.consensus).toEqual(['可试点']);
  expect(ledger.actionItems).toEqual(['补测试']);
  expect(ledger.rawExcerpt).toBe('## 风险\n- 尚未验证');
});

it.each([
  '**核心共识**：\n- 可试点\n**风险**：\n- 尚未验证',
  '**核心共识**：\n- 可试点\n**风险**\n- 尚未验证',
  '1. **核心共识**：\n- 可试点\n2. **风险提示**：\n- 尚未压测',
  '**核心共识**：可试点\n**风险**：尚未验证',
  '1. **核心共识**：可试点\n2. **风险**：尚未验证',
])('ends the section above an unrecognized bold heading in %j', (sample) => {
  const ledger = extractDecisionLedger(sample);
  expect(ledger.consensus).toEqual(['可试点']);
  expect(ledger.disagreements).toEqual([]);
  expect(ledger.actionItems).toEqual([]);
  expect(ledger.rawExcerpt).toContain('尚未');
});

it.each([
  '### 行动项\n1. **补测试**：本周完成\n2. **更新文档**：下周完成',
  '### 行动项\n- **补测试**：本周完成\n- **更新文档**：下周完成',
])('keeps bold items under a section heading as items (%j)', (sample) => {
  expect(extractDecisionLedger(sample).actionItems).toEqual(['补测试：本周完成', '更新文档：下周完成']);
});

it('still recognizes a heading that carries a bracketed aside', () => {
  const ledger = extractDecisionLedger(
    '1. **核心共识**：\n- 可试点\n2. **保留的分歧**（严禁抹平！清晰列出各方立场与核心依据）\n- 上线时间',
  );
  expect(ledger.consensus).toEqual(['可试点']);
  expect(ledger.disagreements).toEqual(['上线时间']);
});
