import type { AgentConfig } from './types.js';

export interface MentionHandle {
  readonly agentId: string;
  /** Lowercase handle including leading `@`. */
  readonly pattern: string;
}

const TOKEN_BOUNDARY_RE = /[\s,.:;!?()[\]{}<>，。！？、：；（）【】《》「」『』〈〉]/u;
const HANDLE_CONTINUATION_RE = /[a-z0-9_.-]/i;
const LEADING_MARKDOWN_PREFIX_RE = /^(?:(?:>\s*)|(?:[-*+]\s+)|(?:\d+[.)]\s+))+/;
const ALL_MENTION_RE = /(?:^|[\s,.:;!?()[\]{}<>，。！？、：；（）【】《》「」『』〈〉])@(?:all|全体)(?=$|[\s,.:;!?()[\]{}<>，。！？、：；（）【】《》「」『』〈〉]|[^a-z0-9_.-])/iu;

/**
 * Strip triple-backtick and triple-tilde fenced code blocks so mentions inside
 * code examples are never treated as routing directives.
 */
export function stripFencedCodeBlocks(text: string): string {
  return text.replace(/(^|\n)[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]*\2[ \t]*(?=\n|$)|$)/g, '$1');
}

/**
 * Build mention handle lookup sorted longest-first so `@claude-opus` always
 * beats `@claude` on prefix matching.
 */
export function buildMentionHandles(agents: readonly AgentConfig[]): MentionHandle[] {
  const seen = new Set<string>();
  const handles: MentionHandle[] = [];

  for (const agent of agents) {
    if (!agent.enabled) continue;
    const rawPatterns = [...agent.aliases, `@${agent.id}`];
    for (const raw of rawPatterns) {
      const normalized = raw.trim().toLowerCase();
      if (!normalized) continue;
      const pattern = normalized.startsWith('@') ? normalized : `@${normalized}`;
      if (pattern === '@all' || pattern === '@全体' || seen.has(pattern)) continue;
      seen.add(pattern);
      handles.push({ agentId: agent.id, pattern });
    }
  }

  handles.sort((a, b) => b.pattern.length - a.pattern.length);
  return handles;
}

function endsOnBoundary(segment: string, patternLength: number): boolean {
  const nextChar = segment[patternLength];
  if (!nextChar) return true;
  if (nextChar === '/' || nextChar === '\\') return false;
  return TOKEN_BOUNDARY_RE.test(nextChar) || !HANDLE_CONTINUATION_RE.test(nextChar);
}

/**
 * Parse mentions in a human user's message.
 * - Recognizes `@all` / `@全体` to address every enabled agent.
 * - Matches valid `@handle` anywhere in prose (outside fenced code blocks),
 *   requiring a leading boundary (so emails like `foo@claude.com` never match).
 */
export function parseUserMentions(
  text: string,
  agents: readonly AgentConfig[],
): { readonly targets: string[]; readonly isAll: boolean } {
  const enabledAgents = agents.filter((a) => a.enabled);
  if (!text.trim() || enabledAgents.length === 0) {
    return { targets: [], isAll: false };
  }

  const cleaned = stripFencedCodeBlocks(text);
  if (ALL_MENTION_RE.test(cleaned)) {
    return { targets: enabledAgents.map((a) => a.id), isAll: true };
  }

  const handles = buildMentionHandles(enabledAgents);
  const lower = cleaned.toLowerCase();
  const targets: string[] = [];
  const seen = new Set<string>();

  for (let i = 0; i < lower.length; i += 1) {
    if (lower[i] !== '@') continue;
    if (i > 0) {
      const prev = lower[i - 1] ?? '';
      if (HANDLE_CONTINUATION_RE.test(prev)) continue;
    }

    const segment = lower.slice(i);
    const matched = handles.find(
      (candidate) => segment.startsWith(candidate.pattern) && endsOnBoundary(segment, candidate.pattern.length),
    );
    if (!matched) continue;

    if (!seen.has(matched.agentId)) {
      seen.add(matched.agentId);
      targets.push(matched.agentId);
    }
    i += matched.pattern.length - 1;
  }

  return { targets, isAll: false };
}

/**
 * Parse A2A (agent-to-agent) pass-the-ball mentions using Clowder AI's
 * "line-start = routing" grammar:
 *
 * 1. Fenced code blocks are stripped first.
 * 2. Only handles at the start of a line (after optional whitespace / markdown
 *    quote or list prefix) count as routing directives.
 * 3. A line may start with multiple handles; once prose starts, later inline
 *    mentions on that line are treated as discussion references, not handoffs.
 * 4. Self-mentions are ignored and targets are capped at `maxTargets` (default 2).
 */
export function parseA2AMentions(
  text: string,
  agents: readonly AgentConfig[],
  senderId: string,
  maxTargets = 2,
): string[] {
  if (!text.trim() || maxTargets <= 0) return [];
  const handles = buildMentionHandles(agents);
  if (handles.length === 0) return [];

  const cleaned = stripFencedCodeBlocks(text);
  const targets: string[] = [];
  const seen = new Set<string>();

  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine.trimStart().replace(LEADING_MARKDOWN_PREFIX_RE, '').toLowerCase();
    let cursor = 0;

    while (line.charAt(cursor) === '@') {
      const segment = line.slice(cursor);
      const matched = handles.find(
        (candidate) => segment.startsWith(candidate.pattern) && endsOnBoundary(segment, candidate.pattern.length),
      );
      if (!matched) break;

      if (matched.agentId !== senderId && !seen.has(matched.agentId)) {
        seen.add(matched.agentId);
        targets.push(matched.agentId);
        if (targets.length >= maxTargets) return targets;
      }

      cursor += matched.pattern.length;
      while (cursor < line.length && TOKEN_BOUNDARY_RE.test(line.charAt(cursor))) {
        cursor += 1;
      }
    }
  }

  return targets;
}
