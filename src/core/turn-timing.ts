import type { AgentEvent } from './types.js';

// Elapsed times are relative to admission. Only paired tool events contribute to wall time.
export class TurnTiming {
  private attempts = 0;
  private invokedAt = 0;
  private spawnMs?: number;
  private firstEventMs?: number;
  private firstActivityMs?: number;
  private firstToolMs?: number;
  private firstTextMs?: number;
  private lastActivityMs = 0;
  private longestGapMs = 0;
  private toolCount = 0;
  private timedTools = 0;
  private readonly starts = new Map<string, { ms: number; name: string }>();
  private readonly tools = new Map<string, { calls: number; timed: number; sumMs: number }>();
  private readonly intervals: [number, number][] = [];

  private readonly queuedAt: number;
  private readonly startedAt: number;

  constructor(queuedAt: number, startedAt: number) {
    this.queuedAt = queuedAt;
    this.startedAt = startedAt;
  }

  beginAttempt(now: number) {
    this.attempts++;
    this.invokedAt = now;
    this.starts.clear();
  }

  spawned(now: number) {
    if (this.attempts === 1) this.spawnMs = Math.max(0, now - this.invokedAt);
  }

  observe(event: AgentEvent, now: number) {
    const ms = Math.max(0, now - this.startedAt);
    this.firstEventMs ??= ms;
    const text = (event.type === 'text_delta' && event.text) || (event.type === 'done' && event.finalText);
    if (text) this.firstTextMs ??= ms;
    if (event.type === 'tool_use') {
      this.toolCount++;
      this.firstToolMs ??= ms;
      const name = event.toolName;
      const group = this.tools.get(name) ?? { calls: 0, timed: 0, sumMs: 0 };
      group.calls++;
      this.tools.set(name, group);
      if (event.callId) this.starts.set(event.callId, { ms, name });
    } else if (event.type === 'tool_end') {
      const start = this.starts.get(event.callId);
      if (start === undefined) return;
      this.starts.delete(event.callId);
      const group = this.tools.get(start.name)!;
      group.timed++;
      group.sumMs += Math.max(0, ms - start.ms);
      this.intervals.push([start.ms, ms]);
      this.timedTools++;
    } else if (!text && !(event.type === 'thinking_delta' && event.text)) {
      return;
    }
    this.firstActivityMs ??= ms;
    this.longestGapMs = Math.max(this.longestGapMs, ms - this.lastActivityMs);
    this.lastActivityMs = ms;
  }

  snapshot(now: number) {
    let end = 0, wall = 0;
    for (const [a, b] of this.intervals.sort((x, y) => x[0] - y[0])) {
      wall += Math.max(0, b - Math.max(a, end));
      end = Math.max(end, b);
    }
    return {
      queueMs: Math.max(0, this.startedAt - this.queuedAt),
      totalMs: Math.max(0, now - this.queuedAt),
      attempts: this.attempts, spawnMs: this.spawnMs, firstEventMs: this.firstEventMs,
      firstActivityMs: this.firstActivityMs, firstToolMs: this.firstToolMs, firstTextMs: this.firstTextMs,
      longestGapMs: Math.max(this.longestGapMs, now - this.startedAt - this.lastActivityMs),
      toolCount: this.toolCount, timedTools: this.timedTools,
      tools: Array.from(this.tools, ([name, g]) => ({
        name, calls: g.calls, timed: g.timed, ...(g.timed ? { sumMs: g.sumMs } : {}),
      })),
      toolWallMs: this.timedTools ? wall : undefined,
    };
  }
}
