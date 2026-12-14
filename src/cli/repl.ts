import { createInterface } from 'node:readline';
import type { BrainstormRoom } from '../core/room.js';
import { ansi, colorAgent } from './ansi.js';
import { handleSlashCommand } from './commands.js';
import { TerminalRenderer } from './renderer.js';

export async function startRepl(room: BrainstormRoom, cwd: string): Promise<void> {
  const renderer = new TerminalRenderer();
  const unsubscribe = room.onEvent(renderer.handleEvent);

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

  ${ansi.dim('提示：直接输入开始讨论，或用 @claude @codex / @all / /roundtable <议题> / /help')}
`);

  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: ansi.bold(ansi.cyan('you> ')),
    terminal: Boolean(process.stdin.isTTY),
  });

  let closed = false;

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

      try {
        if (line.startsWith('/')) {
          const result = await handleSlashCommand(line, room, cwd);
          if (result.exit) {
            closed = true;
            rl.close();
            break;
          }
        } else {
          await room.sendUserMessage(line);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.log(ansi.red(`\n✖ 错误：${msg}`));
      }

      if (!closed) {
        console.log('');
        rl.prompt();
      }
    }
  } finally {
    unsubscribe();
  }
}
