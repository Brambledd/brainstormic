import { describe, expect, it } from 'vitest';
import {
  buildCommitMessageSuggestion,
  extractTurnFeatureSummary,
  summarizeStagedFiles,
} from '../src/web/public/modules/git-commit-summary.js';

describe('Git commit feature summary extraction', () => {
  it('skips intermediate progress chatter and extracts the final concise feature summary', () => {
    const multiStepReply = [
      '已完成 Windows 系统代理自动适配模块（[proxy.ts](file:///E:/demo/proxy.ts)）、全链路环境变量注入与脱敏错误分类（[remote.ts](file:///E:/demo/remote.ts)）。类型检查已通过，正在运行单元测试。',
      '正在运行全量验证 `pnpm verify`，完成后立即同步结果。',
      '已按照审查后的 5 条约束完成 **Git 远端系统代理自动适配与错误/重试链路修复**，并在不开 TUN 的前提下通过全量 `pnpm verify`。',
      '',
      '### 核心改动',
      '1. **Windows 系统代理只读探测与安全注入**',
      '### 验证结果',
      '- `pnpm verify` 全部通过',
    ].join('\n');

    const title = extractTurnFeatureSummary(multiStepReply);
    expect(title).toBe('Git 远端系统代理自动适配与错误/重试链路修复');
    expect(title).not.toContain('正在运行');
    expect(title).not.toContain('proxy.ts');
  });

  it('extracts structured feature headings when the final conclusion sentence is vague or stage-coded', () => {
    const stageReply = [
      '已完成 P0 与 P1 开发，正在后台执行完整验证 `pnpm verify`，完成后立即同步结果。',
      '已按收敛的 **P0 + P1** 方案完成全栈实现与全量验证。',
      '',
      '### 核心改动',
      '1. **P0 · 修准 Codex / AGY 计量口径（消除缓存双算与累计重复）**',
      '2. **P1 · 原生线程按需轻装重置 + Codex 效率约定**',
      '### 验证结果',
      '- 全部通过',
    ].join('\n');

    expect(extractTurnFeatureSummary(stageReply)).toBe('修准 Codex / AGY 计量口径与原生线程按需轻装重置');

    const twoFixesReply = [
      '我先复现左栏文字被裁切的问题，再计时排查卡顿。',
      '两张本地标签页实测共用一个隐藏的辅助进程。',
      '',
      '两个问题都已优化。',
      '',
      '### 1. 修复文字遮挡',
      '- 调整按钮行高与内边距',
      '### 2. 加速添加工作区',
      '- 文件夹选择器改为后台预热',
    ].join('\n');

    expect(extractTurnFeatureSummary(twoFixesReply)).toBe('修复文字遮挡与加速添加工作区');
  });

  it('handles paired bold deliverables and problem lists without turning questions into commit titles', () => {
    const pairedReply =
      '已完成 **Commit（快捷暂存 + 提交核对）** 与 **Push（安全推送核对）** 功能的全栈实现与验证。';
    expect(extractTurnFeatureSummary(pairedReply)).toBe('新增 Commit 与 Push 功能');

    const problemReply = [
      '确实有 Bug，已经定位并修复了。',
      '',
      '### 发现了两个问题',
      '**1. 分叉后原会话打不开**',
      '已修复变量作用域异常。',
      '**2. 切换会话后任务进度消失**',
      '已增加切换确认提醒。',
    ].join('\n');
    expect(extractTurnFeatureSummary(problemReply, '怎么一点到其他会话就看不到进度了，是不是有Bug？')).toBe(
      '修复分叉后原会话打不开与切换会话后任务进度消失',
    );
  });

  it('excludes already-committed turns using headCommittedAtMs and falls back to semantic module areas', () => {
    const messages = [
      {
        role: 'agent',
        timestamp: 1_700_000_010_000,
        content: '已完成 **多工作区 P1** 的全栈落地。',
        meta: { workspaceChanges: { changedFiles: 2, added: [], modified: ['src/core/room.ts'], deleted: [] } },
      },
      {
        role: 'agent',
        timestamp: 1_700_000_050_000,
        content: '已完成 **Git 面板远端更新分离改造**，并跑完回归。',
        meta: { workspaceChanges: { changedFiles: 2, added: [], modified: ['src/core/git/remote.ts'], deleted: [] } },
      },
    ];

    // After HEAD moved to 1_700_000_020_000 (first turn already committed), only the second turn matches
    const res = buildCommitMessageSuggestion({
      planFiles: [
        { path: 'src/core/room.ts', kind: 'modified' },
        { path: 'src/core/git/remote.ts', kind: 'modified' },
      ],
      messages,
      headCommittedAtMs: 1_700_000_020_000,
    });
    expect(res.fromSession).toBe(true);
    expect(res.text).toBe('Git 面板远端更新分离改造');
    expect(res.text).not.toContain('多工作区');

    // When all turns precede HEAD, fall back to semantic functional area summary (not raw filenames)
    const fallback = buildCommitMessageSuggestion({
      planFiles: [
        { path: 'src/adapters/codex.ts', kind: 'modified' },
        { path: 'src/adapters/agy.ts', kind: 'modified' },
        { path: 'src/core/room.ts', kind: 'modified' },
        { path: 'tests/token-accounting.test.ts', kind: 'added' },
      ],
      messages,
      headCommittedAtMs: 1_700_000_090_000,
    });
    expect(fallback.fromSession).toBe(false);
    expect(fallback.text).toBe('更新模型适配器与讨论室核心');
    expect(fallback.text).not.toContain('.ts');

    expect(
      summarizeStagedFiles([
        { path: 'packages/api/src/index.ts', kind: 'modified' },
        { path: 'packages/api/src/routes.ts', kind: 'deleted' },
      ]),
    ).toBe('更新 api 模块');
  });
});
