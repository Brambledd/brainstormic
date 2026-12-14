import type { FailedVoter, VoteBallot, VoteResult } from './types.js';

const VOTE_PATTERN = /\[VOTE\s*:\s*([^\]]+?)\]/i;

export function extractVoteTag(text: string): string | null {
  const match = text.match(VOTE_PATTERN);
  if (!match?.[1]) return null;
  return match[1].trim();
}

export function matchVoteOption(rawVote: string | null, options: readonly string[]): string | null {
  if (!rawVote) return null;
  const normalized = rawVote.trim().toLowerCase();

  // 1. Exact case-insensitive match
  const exact = options.find((opt) => opt.trim().toLowerCase() === normalized);
  if (exact) return exact;

  // 2. Numeric index fallback ("1" -> options[0], "A" -> options[0])
  const numeric = Number(normalized);
  if (Number.isInteger(numeric) && numeric >= 1 && numeric <= options.length) {
    return options[numeric - 1] ?? null;
  }

  // 3. Prefix/substring match if unambiguous
  const partialMatches = options.filter((opt) => {
    const o = opt.trim().toLowerCase();
    return o.includes(normalized) || normalized.includes(o);
  });
  if (partialMatches.length === 1) {
    return partialMatches[0] ?? null;
  }

  return null;
}

export function buildVotePrompt(question: string, options: readonly string[]): string {
  const list = options.map((opt, idx) => `${idx + 1}. ${opt}`).join('\n');
  return [
    `请就以下问题独立给出你的判断与核心理由，并在回复末尾明确附上投票标签 \`[VOTE:选项原文]\`：`,
    ``,
    `问题：${question}`,
    `选项：`,
    list,
    ``,
    `示例：\`[VOTE:${options[0]}]\``,
    `注意：请先独立论证再投票，不要在行首 @ 其他队友。`,
  ].join('\n');
}

export function tallyVotes(
  question: string,
  options: readonly string[],
  responses: ReadonlyArray<{ readonly agentId?: string; readonly agentName: string; readonly content: string }>,
  summary?: { readonly totalParticipants?: number; readonly failedVoters?: readonly FailedVoter[] },
): VoteResult {
  const tally: Record<string, number> = {};
  for (const opt of options) tally[opt] = 0;

  const rawFailedVoters = summary?.failedVoters ?? [];
  const nameCounts = new Map<string, number>();
  for (const resp of responses) {
    nameCounts.set(resp.agentName, (nameCounts.get(resp.agentName) ?? 0) + 1);
  }
  for (const failed of rawFailedVoters) {
    nameCounts.set(failed.agentName, (nameCounts.get(failed.agentName) ?? 0) + 1);
  }

  const votes: VoteResult['votes'] = {};
  const ballots: Record<string, VoteBallot> = {};
  const invalidVoters: string[] = [];
  let validVoteCount = 0;
  const usedDisplayNames = new Set<string>();

  const allocateDisplayName = (agentName: string, agentId?: string, fallbackIndex?: number): string => {
    const hasDuplicateName = (nameCounts.get(agentName) ?? 0) > 1;
    let label = hasDuplicateName
      ? agentId
        ? `${agentName} [${agentId}]`
        : `${agentName} #${fallbackIndex ?? 1}`
      : agentName;
    let suffix = 2;
    while (usedDisplayNames.has(label)) {
      label = `${agentName} #${suffix++}`;
    }
    usedDisplayNames.add(label);
    return label;
  };

  for (let i = 0; i < responses.length; i += 1) {
    const resp = responses[i]!;
    const raw = extractVoteTag(resp.content);
    const matched = matchVoteOption(raw, options);
    const displayKey = allocateDisplayName(resp.agentName, resp.agentId, i + 1);

    const rationale = resp.content.trim();
    votes[displayKey] = {
      ...(resp.agentId ? { agentId: resp.agentId } : {}),
      agentName: resp.agentName,
      option: matched,
      rationale,
    };
    if (resp.agentId) {
      ballots[resp.agentId] = {
        agentId: resp.agentId,
        agentName: resp.agentName,
        option: matched,
        rationale,
      };
    }

    if (matched) {
      tally[matched] = (tally[matched] ?? 0) + 1;
      validVoteCount += 1;
    } else {
      invalidVoters.push(displayKey);
    }
  }

  const failedVoters: FailedVoter[] | undefined = summary?.failedVoters
    ? rawFailedVoters.map((f, idx) => ({
        ...f,
        displayName: allocateDisplayName(f.agentName, f.agentId, responses.length + idx + 1),
      }))
    : undefined;

  const hasBallots = Object.keys(ballots).length > 0;
  return {
    question,
    options,
    votes,
    ...(hasBallots ? { ballots } : {}),
    tally,
    invalidVoters,
    ...(summary?.totalParticipants !== undefined ? { totalParticipants: summary.totalParticipants } : {}),
    completedCount: responses.length,
    validVoteCount,
    ...(failedVoters ? { failedVoters } : {}),
  };
}

export function formatVoteResultMarkdown(result: VoteResult): string {
  const sorted = [...result.options].sort((a, b) => (result.tally[b] ?? 0) - (result.tally[a] ?? 0));
  const lines = [`### 投票结果：${result.question}`, ''];

  const totalParticipants = result.totalParticipants;
  const completedCount = result.completedCount ?? Object.keys(result.votes).length;
  const validVoteCount =
    result.validVoteCount ?? Object.values(result.tally).reduce((acc, n) => acc + n, 0);
  const failedCount = result.failedVoters?.length ?? 0;

  if (totalParticipants !== undefined || failedCount > 0) {
    lines.push(
      `- 参与成员：${totalParticipants ?? completedCount + failedCount} | 完成回复：${completedCount} | 有效投票：${validVoteCount} | 执行失败：${failedCount}`,
    );
  }

  for (const opt of sorted) {
    const count = result.tally[opt] ?? 0;
    const voters = Object.entries(result.votes)
      .filter(([, v]) => v.option === opt)
      .map(([name]) => name);
    const voterText = voters.length > 0 ? ` (${voters.join(', ')})` : '';
    let rateText = '';
    if (totalParticipants !== undefined || failedCount > 0) {
      const validPct = validVoteCount > 0 ? Math.round((count / validVoteCount) * 100) : 0;
      const denom = totalParticipants ?? completedCount + failedCount;
      const overallPct = denom > 0 ? Math.round((count / denom) * 100) : 0;
      rateText = `（有效票支持率 ${validPct}%，全体成员支持率 ${overallPct}%）`;
    }
    lines.push(`- **${opt}**: ${count} 票${rateText}${voterText}`);
  }

  if (result.invalidVoters.length > 0) {
    lines.push(`- 未解析出有效票：${result.invalidVoters.join(', ')}`);
  }

  if (result.failedVoters && result.failedVoters.length > 0) {
    const failedText = result.failedVoters
      .map((f) => {
        const label = f.displayName ?? f.agentName;
        return f.reason ? `${label} (${f.reason})` : label;
      })
      .join(', ');
    lines.push(`- 执行失败缺席：${failedText}`);
  }

  return lines.join('\n');
}
