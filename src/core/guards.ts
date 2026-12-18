import type { AgentConfig, PingPongWarning } from './types.js';

/**
 * Detects consecutive ping-pong volleys between the same unordered pair of
 * agents (e.g. A -> B -> A -> B). Instead of hard-killing immediately, it
 * surfaces a PingPongWarning at `threshold` so the prompt instructs the model
 * to converge, invite a third perspective, or hand back to the human.
 */
export class PingPongTracker {
  private lastPairKey: string | null = null;
  private streak = 0;

  private readonly threshold: number;

  constructor(threshold: number) {
    this.threshold = threshold;
  }

  reset(): void {
    this.lastPairKey = null;
    this.streak = 0;
  }

  recordPass(fromId: string, toId: string, agents: readonly AgentConfig[]): PingPongWarning | undefined {
    const pairKey = [fromId, toId].sort().join('::');
    if (pairKey === this.lastPairKey) {
      this.streak += 1;
    } else {
      this.lastPairKey = pairKey;
      this.streak = 1;
    }

    if (this.streak >= this.threshold) {
      const paired = agents.find((a) => a.id === fromId);
      return {
        pairedWithId: fromId,
        pairedWithName: paired?.name ?? fromId,
        streak: this.streak,
      };
    }

    return undefined;
  }
}

export type PassLoopDecision =
  | { readonly action: 'allow' }
  | { readonly action: 'warn'; readonly warning: PingPongWarning }
  | { readonly action: 'break'; readonly cycleIds: readonly string[]; readonly cycleNames: readonly string[] };

/**
 * Evaluates a candidate A2A pass along its causal `chain` to detect both:
 * - 2-agent ping-pong (`A -> B -> A -> B -> A`), and
 * - multi-agent directed cycles (`A -> B -> C -> A -> B -> C`).
 *
 * First cycle closure emits a convergence warning; repeating the cycle past
 * the grace window circuit-breaks the pass without false positives on
 * coordinator hub-and-spoke patterns (`A -> B -> A -> C -> A`).
 */
export class PassLoopTracker {
  private readonly threshold: number;

  constructor(threshold: number) {
    this.threshold = threshold;
  }

  evaluatePass(
    chain: readonly string[],
    fromId: string,
    toId: string,
    agents: readonly AgentConfig[],
  ): PassLoopDecision {
    const candidate = [...chain, toId];
    const nameOf = (id: string): string => agents.find((a) => a.id === id)?.name ?? id;

    // 1. Count trailing alternating edges between `fromId` and `toId` (2-agent ping-pong).
    let pairEdges = 0;
    for (let i = candidate.length - 1; i >= 1; i -= 1) {
      const a = candidate[i];
      const b = candidate[i - 1];
      if ((a === fromId && b === toId) || (a === toId && b === fromId)) {
        pairEdges += 1;
      } else {
        break;
      }
    }
    const pairBreakEdges = Math.max(5, this.threshold + 3);
    if (pairEdges >= pairBreakEdges) {
      const cycleIds = candidate.slice(candidate.length - pairEdges - 1);
      return {
        action: 'break',
        cycleIds,
        cycleNames: cycleIds.map(nameOf),
      };
    }

    // 2. Detect repeating multi-agent cycle (`k >= 3`): `[c_0..c_{k-1}, c_0..c_{k-1}]`.
    for (let k = 3; k * 2 <= candidate.length; k += 1) {
      const leftStart = candidate.length - 2 * k;
      const rightStart = candidate.length - k;
      let same = true;
      for (let i = 0; i < k; i += 1) {
        if (candidate[leftStart + i] !== candidate[rightStart + i]) {
          same = false;
          break;
        }
      }
      if (same) {
        const cycleIds = candidate.slice(leftStart);
        return {
          action: 'break',
          cycleIds,
          cycleNames: cycleIds.map(nameOf),
        };
      }
    }

    // 3. First cycle closure -> emit convergence warning (2-agent or k >= 3 cycle).
    if (this.threshold > 0 && pairEdges >= this.threshold) {
      return {
        action: 'warn',
        warning: {
          pairedWithId: fromId,
          pairedWithName: nameOf(fromId),
          streak: pairEdges,
        },
      };
    }

    const prevIdx = chain.lastIndexOf(toId);
    if (this.threshold > 0 && prevIdx !== -1) {
      const cycleLen = chain.length - prevIdx;
      if (cycleLen >= 3) {
        const cycleIds = [...chain.slice(prevIdx), toId];
        return {
          action: 'warn',
          warning: {
            pairedWithId: fromId,
            pairedWithName: nameOf(fromId),
            streak: cycleLen,
            cycleIds,
            cycleNames: cycleIds.map(nameOf),
          },
        };
      }
    }

    return { action: 'allow' };
  }
}
