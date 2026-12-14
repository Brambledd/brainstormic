import { createInterface } from 'node:readline';
import type { BrainstormRoom } from '../core/room.js';
import { ansi, colorAgent } from './ansi.js';
import { handleSlashCommand } from './commands.js';
import { TerminalRenderer } from './renderer.js';

export async function startRepl(room: BrainstormRoom, cwd: string): Promise<void> {
  const enabledSummary = room
    .getEnabledAgents()
    .map((a) => `${colorAgent(a.id, a.name)}${ansi.dim(`(${a.aliases[0] ?? `@${a.id}`})`)}`)
    .join('  ');

  const permMode = room.getConfig().permissionMode;
  const permBadge =
    permMode === 'full'
      ? ansi.red('全自动模式 (FULL AUTO)')
      : permMode === 'edit'
        ? ansi.yellow('文件编辑模式 (EDIT FILES)')
        : ansi.green('只读安全模式 (READ-ONLY)');

  console.log(`
${ansi.bold(ansi.cyan('╭──────────────────────────────────────────────────────╮'))}
${ansi.bold(ansi.cyan('│'))}  ${ansi.bold('Brainstormic')} ${ansi.dim('— 轻量级多 Agent CLI 协同脑暴讨论室')}  ${ansi.bold(ansi.cyan('│'))}
${ansi.bold(ansi.cyan('╰──────────────────────────────────────────────────────╯'))}
  Session : ${ansi.dim(room.sessionId)}
  工作目录: ${ansi.dim(cwd)}
  权限模式: ${permBadge}
  在线成员: ${enabledSummary || ansi.red('无')}
  默认路由: ${ansi.dim(`${room.getConfig().fallbackTarget} | 自动传球上限 ${room.getConfig().maxAutoHops} 跳`)}

  ${ansi.dim('提示：直接输入开始讨论，或用 @claude @codex / @all / /rt --strict <议题> / /help；运行中可直接 @ 递纸条或旁路提问')}
`);

  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: ansi.bold(ansi.cyan('you> ')),
    terminal: Boolean(process.stdin.isTTY),
  });

  const renderer = new TerminalRenderer(() => Boolean(rl.terminal && rl.line));
  let closed = false;
  const tasks = new Set<Promise<void>>();
  const unsubscribe = room.onEvent(event => {
    renderer.handleEvent(event);
    if (event.type === 'inbox_queued') {
      console.log(ansi.dim('纸条已排队 → ' + event.agentName));
    }
    if (!closed && rl.terminal && (event.type === 'turn_end' || event.type === 'notice' || event.type === 'inbox_queued')) {
      rl.prompt(true);
    }
  });
  const report = (err: unknown) => console.log(ansi.red('✖ ' + (err instanceof Error ? err.message : String(err))));
  const launch = (work: Promise<unknown>) => {
    const task = work.then(() => {}, report).finally(() => tasks.delete(task));
    tasks.add(task);
  };

  rl.on('SIGINT', () => {
    if (room.isBusy) {
      room.abortCurrentWave();
      console.log(ansi.yellow('\n⏹ 已请求中止当前模型回合...'));
      return;
    }
    console.log(ansi.dim('\n再见！会话已自动保存。'));
    closed = true;
    rl.close();
  });

  rl.prompt();

  try {
    for await (const rawLine of rl) {
      if (closed) break;
      const line = rawLine.trim();
      if (!line) {
        rl.prompt();
        continue;
      }

      if (/^\/(?:exit|quit|q)(?:\s|$)/i.test(line)) {
        closed = true;
        rl.close();
        break;
      }
      if (line.startsWith('/')) {
        launch(handleSlashCommand(line, room, cwd));
      } else {
        launch(room.dispatchUserMessage(line));
      }

      if (!closed && !room.isBusy) {
        console.log('');
        rl.prompt();
      }
    }
  } finally {
    if (closed) {
      try { await room.close(); } catch (err) { report(err); }
    }
    // EOF from pipes should finish the submitted work. Explicit exit cancels it.
    await Promise.allSettled(tasks);
    unsubscribe();
  }
}
