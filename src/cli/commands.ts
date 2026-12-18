import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runDoctor } from '../adapters/registry.js';
import { parseUserMentions } from '../core/mention.js';
import { TEAM_PRESETS } from '../core/presets.js';
import type { BrainstormRoom } from '../core/room.js';
import type { FallbackTargetPolicy } from '../core/types.js';
import { ansi, colorAgent } from './ansi.js';

export interface CommandResult {
  readonly exit?: boolean;
}

export function printHelp(): void {
  console.log(`
${ansi.bold('可用命令（成员与执行设置仅当前进程生效）：')}
  ${ansi.cyan('@claude / @codex / @gemini / @all')}   在消息中指定目标；模型行首 @ 队友会自动传球接力
  ${ansi.cyan('/roundtable [--strict] <议题>')} (或 ${ansi.cyan('/rt')})        启动三阶段圆桌脑暴（盲发思考 → 交叉质询 → 扇入综合）
  ${ansi.cyan('/steer @成员 指令')}                       立即纠偏并重新执行目标回合
  ${ansi.cyan('/urgent @成员 消息')}                      递交紧急纸条，空闲成员并发回答
  ${ansi.cyan('/stop [成员ID]')}                         停止指定成员或全部回合
  ${ansi.cyan('/vote <问题> | 选项A | 选项B ...')}    发起独立投票并自动计票
  ${ansi.cyan('/summarize [@成员]')}                   让指定成员总结当前讨论室（共识/分歧/下一步）
  ${ansi.cyan('/compact [@成员]')}                     全室压缩，最多 4 批加 1 次合并，保留原文
  ${ansi.cyan('/recall @成员 #12 #15 [问题]')}           补读普通讨论中该成员遗漏的记录，每次最多 4 条
  ${ansi.cyan('/handoff @成员 本轮任务')}                用新线程处理本轮任务，成功后仅切换该成员
  ${ansi.cyan('/agents')}                              查看房间成员、别名与启用状态
  ${ansi.cyan('/toggle <id|@别名>')}                   临时启用或静音某位成员
  ${ansi.cyan('/fallback <last-responder|all|first>')} 设置未写 @ 时的默认路由策略
  ${ansi.cyan('/hops <次数>')}                         设置单轮最大自动传球跳数
  ${ansi.cyan('/permission <read-only|edit|full>')}    实时切换执行权限：只读 / 改文件 / 全自动含命令（立即生效）
  ${ansi.cyan('/preset [id]')}                         查看或切换小队角色预设（balanced/arch-review/red-blue/product-ideation）
  ${ansi.cyan('/brief <文本|clear>')}                  设置或清空钉住的讨论背景（每轮置顶注入，不被截断）
  ${ansi.cyan('/export [路径.md]')}                    导出本场讨论纪要为 Markdown
  ${ansi.cyan('/doctor')}                              检测本机 Agent CLI 可用状态
  ${ansi.cyan('Ctrl+C')}                               运行中按一次仅中止当前模型回合；空闲时退出
  ${ansi.cyan('/exit')} (或 ${ansi.cyan('/quit')})                     退出讨论室
`);
}

export async function handleSlashCommand(
  input: string,
  room: BrainstormRoom,
  cwd: string,
): Promise<CommandResult> {
  const trimmed = input.trim();
  const spaceIdx = trimmed.indexOf(' ');
  const cmd = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase();
  const rest = spaceIdx === -1 ? '' : trimmed.slice(spaceIdx + 1).trim();

  if (room.isBusy && ['/permission','/perm','/allow-edit','/toggle','/preset','/hops','/fallback'].includes(cmd)) {
    throw new Error('请在当前讨论结束后修改成员或执行设置。');
  }
  switch (cmd) {
    case '/help':
    case '/h':
      printHelp();
      return {};

    case '/exit':
    case '/quit':
    case '/q':
      return { exit: true };

    case '/agents': {
      console.log(`\n${ansi.bold('当前讨论室成员：')}`);
      for (const a of room.getAgents()) {
        const status = a.enabled ? ansi.green('● 启用') : ansi.gray('○ 静音');
        const modelTag = a.model ? ansi.dim(` [${a.model}]`) : '';
        console.log(
          `  ${status} ${colorAgent(a.id, a.name)} (${a.adapter}${modelTag})  ${ansi.dim(a.aliases.join(', '))}`,
        );
        console.log(`       ${ansi.dim(a.role)}`);
      }
      console.log('');
      return {};
    }

    case '/toggle': {
      if (!rest) {
        console.log(ansi.yellow('用法：/toggle <id|@别名>  例如 /toggle @gemini'));
        return {};
      }
      const updated = room.toggleAgent(rest);
      if (!updated) {
        console.log(ansi.red(`未找到成员：${rest}`));
        return {};
      }
      console.log(
        `${colorAgent(updated.id, updated.name)} 已切换为 ${updated.enabled ? ansi.green('启用') : ansi.gray('静音')}`,
      );
      return {};
    }

    case '/steer':
    case '/urgent':
      if (!parseUserMentions(rest, room.getAgents()).targets.length) throw new Error('请用 @ 指定已启用的成员和消息。');
      await room.dispatchUserMessage(rest, cmd === '/steer' ? { mode: 'steer' } : { priority: 'urgent' });
      return {};

    case '/stop':
      if (!room.abortCurrentWave(rest ? {agentId: rest.replace(/^@/, '')} : undefined)) {
        console.log(ansi.yellow('没有匹配的运行中回合。'));
      }
      return {};

    case '/roundtable':
    case '/rt': {
      if (!rest) {
        console.log(ansi.yellow('用法：/roundtable <脑暴议题>'));
        return {};
      }
      const strict = /^--strict(?:\s|$)/.test(rest);
      const topic = strict ? rest.slice(8).trim() : rest;
      if (!topic) throw new Error('请输入议题。');
      await room.runRoundtable(topic, { strict });
      return {};
    }

    case '/vote': {
      const parts = rest
        .split('|')
        .map((p) => p.trim())
        .filter(Boolean);
      if (parts.length < 3) {
        console.log(ansi.yellow('用法：/vote <问题> | <选项1> | <选项2> [| <选项3>...]'));
        return {};
      }
      const [question, ...options] = parts;
      if (!question) return {};
      await room.runVote(question, options);
      return {};
    }

    case '/handoff':
    case '/recall':
      await room.dispatchUserMessage(trimmed);
      return {};

    case '/compact':
      await room.compactSession(rest || undefined);
      return {};

    case '/summarize':
    case '/sum': {
      await room.summarize(rest || undefined);
      return {};
    }

    case '/export': {
      const outPath = resolve(cwd, rest || `${room.sessionId}.md`);
      writeFileSync(outPath, room.exportMarkdown(), 'utf-8');
      console.log(ansi.green(`✔ 已导出讨论纪要至：${outPath}`));
      return {};
    }

    case '/fallback': {
      const valid: FallbackTargetPolicy[] = ['last-responder', 'all', 'first'];
      if (!valid.includes(rest as FallbackTargetPolicy)) {
        console.log(
          ansi.yellow(`当前默认路由：${room.getConfig().fallbackTarget}。可选：${valid.join(' | ')}`),
        );
        return {};
      }
      room.getConfig().fallbackTarget = rest as FallbackTargetPolicy;
      console.log(ansi.green(`✔ 无 @ 时的默认路由已改为：${rest}`));
      return {};
    }

    case '/hops': {
      const n = Number(rest);
      if (!Number.isInteger(n) || n < 0 || n > 20) {
        console.log(ansi.yellow(`当前最大自动传球跳数：${room.getConfig().maxAutoHops}。请输入 0–20 的整数。`));
        return {};
      }
      room.getConfig().maxAutoHops = n;
      console.log(ansi.green(`✔ 最大自动传球跳数已改为：${n}`));
      return {};
    }

    case '/permission':
    case '/perm': {
      const val = rest.toLowerCase();
      if (val !== 'read-only' && val !== 'edit' && val !== 'full') {
        console.log(
          ansi.yellow(`当前权限：${room.getConfig().permissionMode}。可选：read-only | edit | full`),
        );
        return {};
      }
      room.setPermissionMode(val);
      return {};
    }

    case '/allow-edit': {
      const val = rest.toLowerCase();
      if (val !== 'on' && val !== 'off' && val !== 'true' && val !== 'false') {
        console.log(
          ansi.yellow(`当前权限：${room.getConfig().permissionMode}。推荐使用 /permission <read-only|edit|full>`),
        );
        return {};
      }
      room.setAllowEdit(val === 'on' || val === 'true');
      return {};
    }

    case '/preset': {
      if (!rest) {
        console.log(`\n${ansi.bold('可用小队预设：')}`);
        for (const p of TEAM_PRESETS) {
          console.log(`  ${ansi.cyan(p.id.padEnd(18))} ${p.name} — ${ansi.dim(p.description)}`);
        }
        console.log('');
        return {};
      }
      if (!room.applyPreset(rest)) {
        console.log(ansi.red(`未找到预设：${rest}`));
      } else {
        console.log(ansi.green(`✔ 已应用小队预设：${rest}`));
      }
      return {};
    }

    case '/brief': {
      if (!rest) {
        const current = room.getPinnedBrief();
        console.log(current ? `\n${ansi.bold('当前 Pinned Brief：')}\n${current}\n` : ansi.dim('当前未设置 Pinned Brief。'));
        return {};
      }
      room.setPinnedBrief(rest.toLowerCase() === 'clear' ? '' : rest);
      console.log(ansi.green(rest.toLowerCase() === 'clear' ? '✔ 已清空 Pinned Brief' : '✔ 已更新 Pinned Brief'));
      return {};
    }

    case '/doctor': {
      const reports = await runDoctor(room.getConfig(), undefined, room.workspaceCwd);
      console.log(`\n${ansi.bold('本地 Agent CLI 自检：')}`);
      for (const r of reports) {
        const icon = r.health.ok ? ansi.green('✔') : ansi.red('✖');
        const info = r.health.ok
          ? `${r.health.version ?? 'ok'} ${ansi.dim(`(${r.health.path ?? ''})`)}`
          : ansi.red(r.health.error ?? '不可用');
        console.log(`  ${icon} ${colorAgent(r.agent.id, r.agent.name)} [${r.agent.adapter}] — ${info}`);
        if (r.health.detail) {
          console.log(`      ${ansi.dim(r.health.detail)}`);
        }
      }
      console.log('');
      return {};
    }

    default:
      console.log(ansi.yellow(`未知命令：${cmd}，输入 /help 查看可用命令。`));
      return {};
  }
}
