import type { RoomEvent } from '../core/types.js';
import { ansi, colorAgent } from './ansi.js';

interface ActiveTurnTrack {
  readonly agentId: string;
  readonly agentName: string;
  readonly phase?: string;
  readonly fromName?: string;
  chars: number;
  thinkingChars: number;
  inThinking: boolean;
  lastTool?: string;
  streamedLive: boolean;
  streamedChars: number;
}

/**
 * Terminal renderer for BrainstormRoom events:
 * - Single active agent: streams text_delta live to stdout.
 * - Multiple concurrent agents (e.g. @all or Roundtable Phase 1): tracks progress
 *   without garbling stdout, then prints each agent's response cleanly upon completion.
 */
export class TerminalRenderer {
  private readonly editing: () => boolean;

  constructor(editing: () => boolean = () => false) {
    this.editing = editing;
  }

  private readonly activeTurns = new Map<string, ActiveTurnTrack>();
  private liveStreamAgentId: string | null = null;
  private statusLinePrinted = false;

  private clearStatusLine(): void {
    if (!this.statusLinePrinted) return;
    if (process.stdout.isTTY) {
      process.stdout.write('\r\x1b[2K');
    }
    this.statusLinePrinted = false;
  }

  private renderProgressBar(): void {
    if (this.editing() || this.activeTurns.size === 0 || this.liveStreamAgentId !== null) return;
    const parts: string[] = [];
    for (const track of this.activeTurns.values()) {
      const detail = track.lastTool
        ? `工具:${track.lastTool}`
        : track.chars > 0
          ? `${track.chars}字`
          : track.thinkingChars > 0
            ? `思考:${track.thinkingChars}字`
            : '思考中...';
      parts.push(`${colorAgent(track.agentId, track.agentName)}(${ansi.dim(detail)})`);
    }
    const line = `⏳ 并行中：${parts.join('  |  ')}`;
    if (process.stdout.isTTY) {
      process.stdout.write(`\r\x1b[2K${line}`);
      this.statusLinePrinted = true;
    }
  }

  handleEvent = (event: RoomEvent): void => {
    // Preserve an in-progress readline draft. Print any unstreamed reply at turn_end.
    if (this.editing()) this.liveStreamAgentId = null;
    switch (event.type) {
      case 'phase_change': {
        this.clearStatusLine();
        console.log(`\n${ansi.bold(ansi.yellow(`━━━ ${event.detail} ━━━`))}`);
        break;
      }

      case 'pass_ball': {
        this.clearStatusLine();
        const targets = event.toIds.map((id) => `@${id}`).join(', ');
        console.log(
          ansi.dim(`  ↳ [传球 #${event.hop}] ${event.fromName} → ${targets}`),
        );
        break;
      }

      case 'ping_pong_warning': {
        this.clearStatusLine();
        console.log(
          ansi.yellow(
            `  ⚠ [乒乓护栏] 与 ${event.warning.pairedWithName} 连续交锋 ${event.warning.streak} 轮，已注入收敛提醒`,
          ),
        );
        break;
      }

      case 'notice': {
        this.clearStatusLine();
        const prefix =
          event.level === 'error'
            ? ansi.red('✖')
            : event.level === 'warn'
              ? ansi.yellow('⚠')
              : ansi.cyan('ℹ');
        console.log(`\n${prefix} ${event.text}`);
        break;
      }

      case 'turn_start': {
        const track: ActiveTurnTrack = {
          agentId: event.agentId,
          agentName: event.agentName,
          phase: event.phase,
          fromName: event.fromName,
          chars: 0,
          thinkingChars: 0,
          inThinking: false,
          streamedLive: false,
          streamedChars: 0,
        };
        this.activeTurns.set(event.agentId, track);

        // If a second concurrent turn starts while one was live-streaming, stop live mode cleanly.
        if (this.activeTurns.size > 1 && this.liveStreamAgentId !== null) {
          process.stdout.write('\n');
          this.liveStreamAgentId = null;
        }

        if (this.activeTurns.size === 1 && !this.editing()) {
          this.clearStatusLine();
          const tagParts = [
            event.phase ? ansi.dim(`[${event.phase}]`) : '',
            event.fromName ? ansi.dim(`← ${event.fromName}`) : '',
          ].filter(Boolean);
          const suffix = tagParts.length > 0 ? ` ${tagParts.join(' ')}` : '';
          console.log(`\n${colorAgent(event.agentId, `● ${event.agentName}`)}${suffix}`);
          this.liveStreamAgentId = event.agentId;
          track.streamedLive = true;
        } else {
          this.renderProgressBar();
        }
        break;
      }

      case 'tool_use': {
        const track = this.activeTurns.get(event.agentId);
        if (!track) break;
        track.lastTool = event.toolName;
        if (this.liveStreamAgentId === event.agentId) {
          const detail = event.summary ? `: ${event.summary}` : '';
          process.stdout.write(ansi.dim(`\n  [tool] ${event.toolName}${detail}\n`));
        } else {
          this.renderProgressBar();
        }
        break;
      }

      case 'thinking_delta': {
        const track = this.activeTurns.get(event.agentId);
        if (!track) break;
        track.thinkingChars += event.text.length;
        if (this.liveStreamAgentId === event.agentId) {
          if (!track.inThinking) {
            track.inThinking = true;
            process.stdout.write(ansi.dim('  [thinking] '));
          }
          process.stdout.write(ansi.dim(event.text));
        } else {
          this.renderProgressBar();
        }
        break;
      }

      case 'text_delta': {
        const track = this.activeTurns.get(event.agentId);
        if (!track) break;
        track.chars += event.text.length;
        track.lastTool = undefined;
        if (this.liveStreamAgentId === event.agentId) {
          if (track.inThinking) {
            track.inThinking = false;
            process.stdout.write('\n\n');
          }
          process.stdout.write(event.text);
          track.streamedChars += event.text.length;
        } else {
          this.renderProgressBar();
        }
        break;
      }

      case 'turn_end': {
        const track = this.activeTurns.get(event.agentId);
        this.activeTurns.delete(event.agentId);
        this.clearStatusLine();

        const wasLive = this.liveStreamAgentId === event.agentId;
        if (wasLive) {
          this.liveStreamAgentId = null;
          process.stdout.write('\n');
        }

        if (event.status === 'failed') {
          console.log(
            `${colorAgent(event.agentId, `✖ ${event.agentName}`)} ${ansi.red(event.error ?? '执行失败')}`,
          );
        } else if (event.status === 'canceled') {
          console.log(
            `${colorAgent(event.agentId, `⏹ ${event.agentName}`)} ${ansi.yellow('已取消')}`,
          );
        } else if (event.status === 'completed' && event.message && (!track?.streamedLive || !wasLive)) {
          const phaseTag = track?.phase ? ` ${ansi.dim(`[${track.phase}]`)}` : '';
          console.log(`\n${colorAgent(event.agentId, `● ${event.agentName}`)}${phaseTag}`);
          console.log(event.message.content.slice(track?.streamedChars ?? 0));
        }

        if (this.activeTurns.size > 0) {
          this.renderProgressBar();
        }
        break;
      }

      case 'vote_result': {
        this.clearStatusLine();
        const r = event.result;
        const validTotal = r.validVoteCount ?? Object.values(r.tally).reduce((acc, n) => acc + n, 0);
        const totalParticipants = r.totalParticipants;
        const failedCount = r.failedVoters?.length ?? 0;
        console.log(`\n${ansi.bold(ansi.cyan('━━━ 投票计票结果 ━━━'))}`);
        if (totalParticipants !== undefined || failedCount > 0) {
          console.log(
            ansi.dim(
              `  参与成员：${totalParticipants ?? (r.completedCount ?? 0) + failedCount} | 有效投票：${validTotal} | 执行失败：${failedCount}`,
            ),
          );
        }
        const sorted = [...r.options].sort((a, b) => (r.tally[b] ?? 0) - (r.tally[a] ?? 0));
        for (const opt of sorted) {
          const count = r.tally[opt] ?? 0;
          const voters = Object.entries(r.votes)
            .filter(([, v]) => v.option === opt)
            .map(([name]) => name);
          const rateHint =
            totalParticipants && totalParticipants > 0
              ? ` [有效 ${validTotal > 0 ? Math.round((count / validTotal) * 100) : 0}% / 全体 ${Math.round((count / totalParticipants) * 100)}%]`
              : '';
          console.log(
            `  ${ansi.bold(opt)}: ${ansi.green(`${count} 票`)}${ansi.dim(rateHint)}${voters.length ? ansi.dim(` (${voters.join(', ')})`) : ''}`,
          );
        }
        if (r.invalidVoters.length > 0) {
          console.log(ansi.yellow(`  未识别有效票：${r.invalidVoters.join(', ')}`));
        }
        if (r.failedVoters && r.failedVoters.length > 0) {
          console.log(
            ansi.red(`  执行失败缺席：${r.failedVoters.map((f) => f.displayName ?? f.agentName).join(', ')}`),
          );
        }
        break;
      }

      case 'message':
        if (event.message.role === 'system') console.log(ansi.dim(event.message.content));
        break;
    }
  };
}
