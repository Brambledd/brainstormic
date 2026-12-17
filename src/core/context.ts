import { createHash } from 'node:crypto';
import {
  VERIFIED_NATIVE_DEDUP_ADAPTERS,
  type ActiveTurnSnapshot,
  type AgentConfig,
  type Message,
  type PermissionMode,
  type PingPongWarning,
  type SessionCompaction,
  type StaticAction,
  type StaticDeliveryRecord,
  type StructuredPrompt,
  type StructuredPromptMessage,
  type TurnPromptSummary,
  type VerificationReport,
} from './types.js';

export const STATIC_PROMPT_TEMPLATE_VERSION = 'brainstormic-static-v1';
export const DEFAULT_MAX_STATIC_SKIPS = 5;

export type PromptScenario =
  | 'workflow'
  | 'free-pass'
  | 'roundtable-aside'
  | 'roundtable-blind'
  | 'roundtable-cross'
  | 'roundtable-cross-strict'
  | 'roundtable-synthesis'
  | 'roundtable-synthesis-strict'
  | 'vote'
  | 'summarize';

export interface AssemblePromptInput {
  readonly agent: AgentConfig;
  readonly allAgents: readonly AgentConfig[];
  readonly messages: readonly Message[];
  readonly lastSeenSeq: number;
  readonly sessionSlot?: 'primary' | 'observer' | 'aside' | 'workflow';
  readonly deliveredSeqs?: readonly number[];
  readonly relaySeqs?: readonly number[];
  readonly hasNativeSession: boolean;
  readonly permissionMode: PermissionMode;
  readonly projectMemory?: string;
  readonly pinnedBrief?: string;
  readonly activeCompaction?: SessionCompaction;
  readonly scenario: PromptScenario;
  readonly taskInstruction?: string;
  readonly directMessageFrom?: string;
  readonly pingPongWarning?: PingPongWarning;
  readonly budgetChars: number;
  readonly remainingHops?: number;
  /** Real-time progress snapshots of sibling agents currently running in the same room. */
  readonly livePeerTurns?: readonly ActiveTurnSnapshot[];
  /** Name of the sibling currently holding the workspace write lease (when auto-downgraded to read-only). */
  readonly writeLeaseHolderName?: string;
  /** Enable SHA-256 static section deduplication for verified resumed native sessions. */
  readonly nativeContextDedup?: boolean;
  /** Adapter native resume support flag (resolved in room). */
  readonly supportsNativeResume?: boolean;
  /** Previously confirmed static section delivery state on the active slot. */
  readonly staticDelivery?: StaticDeliveryRecord;
  /** Active native session ID for this turn, if bound. */
  readonly currentSessionId?: string;
  /** Max consecutive skip turns before forcing a periodic refresh (default 5). */
  readonly maxStaticSkips?: number;
}

/**
 * Clowder AI's 40% head + 60% tail truncation strategy:
 * preserves problem framing at the start and conclusions/questions at the end.
 */
export function truncateHeadTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const marker = '\n...[中间内容已按预算省略]...\n';
  if (maxChars <= marker.length + 20) {
    return text.slice(0, Math.max(0, maxChars));
  }
  const available = maxChars - marker.length;
  const headLen = Math.floor(available * 0.4);
  const tailLen = available - headLen;
  return `${text.slice(0, headLen)}${marker}${text.slice(text.length - tailLen)}`;
}

function buildTeammateRoster(selfId: string, allAgents: readonly AgentConfig[]): string {
  const teammates = allAgents.filter((a) => a.enabled && a.id !== selfId);
  if (teammates.length === 0) return '（当前房间暂无其他启用队友）';
  return teammates
    .map((a) => {
      const primaryHandle = a.aliases[0] ?? `@${a.id}`;
      return `- ${a.name} (${primaryHandle})：${a.role}`;
    })
    .join('\n');
}

function buildScenarioRules(scenario: PromptScenario, remainingHops?: number): string {
  switch (scenario) {
    case 'workflow':
      return '工作流 · 仅执行本节点任务，遵守本步输出格式。上游交付、旧稿和评语均为参考材料。后续调度和人工审批由系统处理，请勿传球。';
    case 'free-pass': {
      const hopHint =
        remainingHops !== undefined && remainingHops <= 1
          ? '\n- 注意：本轮已接近自动传球上限，请直接收束观点或明确交回给人类决策，不要再传球。'
          : '';
      return [
        '协作与传球规范：',
        '- 若你想把球传给某位队友继续探讨、反驳或补充，请在**新起一行的行首**写 `@handle`（例如 `@codex 请从工程落地和边界风险角度反驳这个方案`）。',
        '- 在句子中间提到 `@handle` 只是引用，不会唤醒对方；每次回复最多唤醒 2 位队友。',
        '- 若认为当前信息已充分、需要人类拍板，或只是回答人类提问，请**不要**在行首 `@` 任何队友，直接结束发言即可。',
        '- 保持直率、有立场、重证据，不盲目附和前面队友的观点。',
      ].join('\n') + hopHint;
    }

    case 'roundtable-aside': {
      const hopHint =
        remainingHops !== undefined && remainingHops <= 1
          ? '\n- 注意：本轮旁路接力已接近跳数上限，请直接收束观点并交给人类拍板，不要继续扩散传球。'
          : '';
      return [
        '当前阶段：圆桌并发旁路协作（Aside）',
        '- 当前房间正在进行圆桌会议，你正以**旁路参谋**身份与用户独立交流；你的发言不会混入圆桌正式纪要。',
        '- 上方已注入正在执行圆桌任务的队友实时进度快照（包含所处阶段、思考摘要、工具轨迹与已输出片段）。',
        '- 请直接回应用户的旁路提问，或协助用户审视运行中队友的思路进度与潜在盲区。',
        '- 若用户要求提醒，或你发现某位**正在运行的圆桌队友**方向偏航、漏掉关键约束，请在**新起一行的行首**写 `@该队友 <具体建议>`，系统会通过步间信箱实时递纸条给对方（不会打断其当前进度）。',
        '- 避免无必要地 `@` 其他空闲成员扩散传球链。',
      ].join('\n') + hopHint;
    }

    case 'roundtable-blind':
      return [
        '当前阶段：圆桌脑暴 · 阶段 1（独立盲发思考）',
        '- 请完全基于自己的视角独立思考，展示清晰推理链，指出你认为最容易被忽视的前提、反例或替代方案。',
        '- 明确标注哪些是高置信判断、哪些是需要验证的假设。',
        '- 本阶段**禁止**在行首 `@` 其他队友。',
      ].join('\n');

    case 'roundtable-cross':
      return [
        '当前阶段：圆桌脑暴 · 阶段 2（交叉质询与深化）',
        '- 你现在可以看到其他队友在阶段 1 的独立观点。',
        '- 不要重复大家已经同意的内容，请聚焦于：1) 最关键的分歧点与反例；2) 某个队友提出了但值得补强的闪光点；3) 哪些观点经不起推敲。',
        '- 若观点仍有关键冲突，直接在正文里点名对方并写清你的质疑或追问。',
        '- 本阶段**禁止**在行首 `@` 其他队友：本阶段基于同一份快照并行审阅，行首 `@` 不会被路由，未解决的冲突会留到阶段 3 综合。',
      ].join('\n');

    case 'roundtable-cross-strict':
      return [
        '当前阶段：圆桌脑暴 · 阶段 2（严格反虚假共识质询）',
        '- 严禁礼貌性附和！“沉默/客套”不代表共识：对任何核心结论，你要么给出具体反例或边界失效场景，要么明确写出“我核查了哪些事实/代码/约束才不反对”。',
        '- 如果发现全员过快一致，必须主动做一次“反向压力测试”（假设该方案失败，最可能死在哪一步？）。',
        '- 若仍有关键冲突，直接在正文里点名对方并写清你的质疑。',
        '- 本阶段**禁止**在行首 `@` 其他队友：本阶段基于同一份快照并行审阅，行首 `@` 不会被路由，未解决的冲突会留到阶段 3 综合。',
      ].join('\n');

    case 'roundtable-synthesis':
      return [
        '当前阶段：圆桌脑暴 · 阶段 3（扇入综合与收敛）',
        '- 请综合全体参与者的讨论，输出结构化纪要，必须包含以下四个部分：',
        '  1. **核心共识**：各方一致认同的结论或约束',
        '  2. **保留的分歧**（严禁抹平！清晰列出各方立场与核心依据）',
        '  3. **推荐路径 / 行动项**：可执行方案与最小验证步骤',
        '  4. **待人类拍板的价值取舍**：需要操作者决定的关键选择题',
        '- 本阶段**禁止**在行首 `@` 其他队友。',
      ].join('\n');

    case 'roundtable-synthesis-strict':
      return [
        '当前阶段：圆桌脑暴 · 阶段 3（严格档扇入综合）',
        '- 必须忠实保留各方分歧与反例，**严禁和稀泥或强行凑出伪共识**；若未收敛，直接明确标注「未收敛分歧」并给出 Split-Options 供人类拍板。',
        '- 输出结构必须包含：1) 已验证共识与支撑证据；2) **保留的分歧与各自推翻条件**；3) 最小可回滚验证步骤；4) 待人类裁决的价值取舍。',
        '- 本阶段**禁止**在行首 `@` 其他队友。',
      ].join('\n');

    case 'vote':
      return [
        '当前阶段：多模型独立投票',
        '- 独立给出判断理由，并在末尾输出标准标签 `[VOTE:选项]`。',
        '- 本阶段**禁止**在行首 `@` 其他队友。',
      ].join('\n');

    case 'summarize':
      return [
        '当前任务：总结当前讨论室',
        '- 提炼本场讨论的核心进展、共识、尚未解决的分歧与下一步建议。',
        '- 本阶段**禁止**在行首 `@` 其他队友。',
      ].join('\n');
  }
}

interface WindowedMessage {
  readonly index: number;
  readonly message: Message;
  readonly header: string;
  readonly body: string;
  readonly block: string;
  readonly truncated: boolean;
}

type TimelineWindowEntry =
  | { readonly kind: 'message'; readonly item: WindowedMessage; readonly block: string }
  | { readonly kind: 'omission'; readonly count: number; readonly startSeq: number; readonly endSeq: number; readonly block: string };

interface WindowSelectionResult {
  readonly messages: readonly WindowedMessage[];
  readonly entries: readonly TimelineWindowEntry[];
  readonly totalChars: number;
  readonly overflowed: boolean;
  readonly omissionNoticeOmitted: boolean;
}

function padSeq(seq: number): string {
  return `#${String(seq).padStart(3, '0')}`;
}

function buildMessageSource(msg: Message): { readonly header: string; readonly trimmed: string } {
  const tag = msg.phase ? ` [${msg.phase}]` : '';
  const header = `### ${msg.senderName}${tag}`;
  const rawQuote = msg.meta?.quote as { kind?: string; seq?: number; senderName?: string; excerpt?: string } | undefined;
  const quotePrefix =
    rawQuote && typeof rawQuote.excerpt === 'string' && rawQuote.excerpt.trim()
      ? `> [引用${rawQuote.kind === 'selection' ? '·用户摘录' : ''}${rawQuote.seq != null ? ` ${padSeq(rawQuote.seq)}` : ''}${rawQuote.senderName ? ` ${rawQuote.senderName}` : ''}] ${rawQuote.excerpt.trim()}\n\n`
      : '';
  return {
    header,
    trimmed: `${quotePrefix}${msg.content.trim()}`,
  };
}

function formatWindowedMessage(
  index: number,
  msg: Message,
  maxBlockChars: number,
  perMessageCap: number,
): WindowedMessage | null {
  if (maxBlockChars <= 0) return null;
  const { header, trimmed } = buildMessageSource(msg);
  const fullBody = truncateHeadTail(trimmed, perMessageCap);
  const fullBlock = `${header}\n${fullBody}`;
  if (fullBlock.length <= maxBlockChars) {
    return {
      index,
      message: msg,
      header,
      body: fullBody,
      block: fullBlock,
      truncated: fullBody.length < trimmed.length,
    };
  }

  // Ultra-tiny budget: prioritize preserving the latest body content instead of letting header consume the budget.
  if (maxBlockChars <= header.length + 12) {
    const body = truncateHeadTail(trimmed, maxBlockChars);
    return {
      index,
      message: msg,
      header,
      body,
      block: body,
      truncated: body.length < trimmed.length,
    };
  }

  const maxBodyChars = Math.min(perMessageCap, maxBlockChars - header.length - 1);
  const body = truncateHeadTail(trimmed, maxBodyChars);
  const block = `${header}\n${body}`;
  return {
    index,
    message: msg,
    header,
    body,
    block,
    truncated: body.length < trimmed.length,
  };
}

function makeOmissionEntry(candidates: readonly Message[], gapStart: number, gapEnd: number): TimelineWindowEntry {
  const count = gapEnd - gapStart + 1;
  const startSeq = candidates[gapStart]!.seq;
  const endSeq = candidates[gapEnd]!.seq;
  const range = count === 1 ? padSeq(startSeq) : `${padSeq(startSeq)}–${padSeq(endSeq)}`;
  return {
    kind: 'omission',
    count,
    startSeq,
    endSeq,
    block: `[已按预算省略 ${count} 条记录：${range}]`,
  };
}

function buildTimelineEntries(
  candidates: readonly Message[],
  selectedItems: readonly WindowedMessage[],
  includeOmissions: boolean,
): { readonly entries: TimelineWindowEntry[]; readonly totalChars: number; readonly hadGaps: boolean } {
  if (selectedItems.length === 0) {
    return { entries: [], totalChars: 0, hadGaps: candidates.length > 0 };
  }
  const entries: TimelineWindowEntry[] = [];
  let hadGaps = false;
  let prevIdx = -1;

  for (const item of selectedItems) {
    if (item.index > prevIdx + 1) {
      hadGaps = true;
      if (includeOmissions) {
        entries.push(makeOmissionEntry(candidates, prevIdx + 1, item.index - 1));
      }
    }
    entries.push({ kind: 'message', item, block: item.block });
    prevIdx = item.index;
  }

  if (prevIdx < candidates.length - 1) {
    hadGaps = true;
    if (includeOmissions) {
      entries.push(makeOmissionEntry(candidates, prevIdx + 1, candidates.length - 1));
    }
  }

  const totalChars = entries.reduce((sum, e, idx) => sum + e.block.length + (idx > 0 ? 2 : 0), 0);
  return { entries, totalChars, hadGaps };
}

export function messageCharLimit(budget: number) {
  return Math.min(budget, Math.max(800, Math.floor(budget * 0.45)));
}

function selectWindowedMessages(messages: readonly Message[], budgetChars: number): WindowSelectionResult {
  const safeBudget = Math.max(0, Math.floor(budgetChars));
  if (messages.length === 0 || safeBudget === 0) {
    return {
      messages: [],
      entries: [],
      totalChars: 0,
      overflowed: messages.length > 0,
      omissionNoticeOmitted: messages.length > 0,
    };
  }

  // Cap per-message size without allowing the 800-char floor to exceed tiny budgets.
  const perMessageCap = messageCharLimit(safeBudget);

  // Fast path: walk newest -> oldest; if every candidate fits within budgetChars, preserve exact legacy behavior.
  const normalSelected: WindowedMessage[] = [];
  let normalUsed = 0;
  let normalOverflow = false;

  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg) continue;
    const sep = normalSelected.length > 0 ? 2 : 0;
    const remaining = safeBudget - normalUsed - sep;
    const formatted = formatWindowedMessage(i, msg, remaining, perMessageCap);
    if (!formatted) {
      normalOverflow = true;
      break;
    }
    // Check whether the un-shrunk message (at perMessageCap) would have exceeded remaining budget.
    const { header, trimmed } = buildMessageSource(msg);
    const naturalBody = truncateHeadTail(trimmed, perMessageCap);
    const naturalLen = header.length + 1 + naturalBody.length;
    if (naturalLen > remaining && normalSelected.length > 0) {
      normalOverflow = true;
      break;
    }
    if (naturalLen > remaining && normalSelected.length === 0 && i > 0) {
      // Even the latest message alone filled the budget, so earlier candidates overflow.
      normalSelected.push(formatted);
      normalUsed += sep + formatted.block.length;
      normalOverflow = true;
      break;
    }
    normalSelected.push(formatted);
    normalUsed += sep + formatted.block.length;
  }

  if (!normalOverflow) {
    normalSelected.reverse();
    const built = buildTimelineEntries(messages, normalSelected, false);
    return {
      messages: normalSelected,
      entries: built.entries,
      totalChars: built.totalChars,
      overflowed: false,
      omissionNoticeOmitted: false,
    };
  }

  // Smart Window on overflow:
  // 1. Latest message (highest priority)
  // 2. Most recent user request
  // 3. Recent consecutive burst + candidate's first user opening (drop opening first when tight)
  const selectedByIdx = new Map<number, WindowedMessage>();
  const noticeReserve = safeBudget >= 600 ? 96 : 0;

  const sortedItems = () => [...selectedByIdx.values()].sort((a, b) => a.index - b.index);
  const currentChars = (includeNotices: boolean) => buildTimelineEntries(messages, sortedItems(), includeNotices).totalChars;

  const latestIdx = messages.length - 1;
  const latestFormatted = formatWindowedMessage(latestIdx, messages[latestIdx]!, safeBudget, perMessageCap);
  if (latestFormatted) {
    selectedByIdx.set(latestIdx, latestFormatted);
  }

  let latestUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'user') {
      latestUserIdx = i;
      break;
    }
  }

  let firstUserIdx = -1;
  for (let i = 0; i < messages.length; i += 1) {
    if (messages[i]?.role === 'user') {
      firstUserIdx = i;
      break;
    }
  }

  const trySelect = (idx: number, capOverride?: number, allowTruncateToRemaining = true): boolean => {
    if (idx < 0 || idx >= messages.length || selectedByIdx.has(idx)) return false;
    const msg = messages[idx];
    if (!msg) return false;
    const effectiveLimit = Math.max(0, safeBudget - noticeReserve);
    const used = currentChars(false);
    const remaining = effectiveLimit - used - (selectedByIdx.size > 0 ? 2 : 0);
    if (remaining <= 0) return false;

    const itemCap = capOverride !== undefined ? Math.min(perMessageCap, capOverride) : perMessageCap;
    const { header, trimmed } = buildMessageSource(msg);
    const naturalLen = header.length + 1 + truncateHeadTail(trimmed, itemCap).length;
    if (!allowTruncateToRemaining && naturalLen > remaining) {
      return false;
    }
    const minReadable = Math.min(naturalLen, header.length + 32);
    if (remaining < minReadable) return false;

    const formatted = formatWindowedMessage(idx, msg, remaining, itemCap);
    if (!formatted) return false;
    selectedByIdx.set(idx, formatted);
    if (buildTimelineEntries(messages, sortedItems(), safeBudget >= 600).totalChars > safeBudget) {
      selectedByIdx.delete(idx);
      return false;
    }
    return true;
  };

  if (latestUserIdx >= 0 && !selectedByIdx.has(latestUserIdx)) {
    trySelect(latestUserIdx, perMessageCap, true);
  }

  const shouldReserveForOpening = firstUserIdx >= 0 && !selectedByIdx.has(firstUserIdx) && safeBudget >= 2400;
  const recentSoftCeiling = shouldReserveForOpening
    ? Math.floor((safeBudget - noticeReserve) * 0.78)
    : safeBudget - noticeReserve;

  const fillRecentBurst = (ceiling: number) => {
    for (let i = messages.length - 2; i >= 0; i -= 1) {
      if (selectedByIdx.has(i)) continue;
      if (i === firstUserIdx && shouldReserveForOpening) continue;
      const used = currentChars(false);
      if (used >= ceiling) break;
      const msg = messages[i];
      if (!msg) continue;
      const { header, trimmed } = buildMessageSource(msg);
      const naturalLen = header.length + 1 + truncateHeadTail(trimmed, perMessageCap).length;
      if (used + 2 + naturalLen > ceiling) break;
      if (!trySelect(i, perMessageCap, false)) break;
    }
  };

  fillRecentBurst(recentSoftCeiling);

  // Try candidate's first user opening; drop it cleanly if remaining space is insufficient.
  if (firstUserIdx >= 0 && !selectedByIdx.has(firstUserIdx)) {
    const openingCap = Math.min(perMessageCap, Math.max(240, Math.floor(safeBudget * 0.2)));
    trySelect(firstUserIdx, openingCap, true);
  }

  // Backfill any unused budget with more recent consecutive turns.
  fillRecentBurst(safeBudget - noticeReserve);

  const finalItems = sortedItems();
  const withNotices = buildTimelineEntries(messages, finalItems, true);
  if (withNotices.totalChars <= safeBudget) {
    return {
      messages: finalItems,
      entries: withNotices.entries,
      totalChars: withNotices.totalChars,
      overflowed: true,
      omissionNoticeOmitted: false,
    };
  }

  // Tiny-budget fallback: drop omission notices from rendered prompt when they cannot fit within budgetChars,
  // while still reporting exact droppedMessages in TurnPromptSummary.
  const withoutNotices = buildTimelineEntries(messages, finalItems, false);
  return {
    messages: finalItems,
    entries: withoutNotices.entries,
    totalChars: withoutNotices.totalChars,
    overflowed: true,
    omissionNoticeOmitted: withoutNotices.hadGaps,
  };
}

export interface StaticDeliveryDecision {
  readonly action: StaticAction;
  readonly reason: string;
  readonly skipStatic: boolean;
  readonly digest: string;
  readonly hasProjectMemory: boolean;
  readonly hasPinnedBrief: boolean;
  readonly hasCompaction: boolean;
  readonly nextSkipsOnSuccess: number;
  readonly emitMemoryRemovedNotice: boolean;
  readonly emitCompactionRemovedNotice: boolean;
  readonly emitPinnedBriefRevokedNotice: boolean;
}

/**
 * Compute a deterministic SHA-256 digest over the stable prompt segments
 * (template version, identity & aliases, role, teammate roster, project memory,
 * and compaction milestone ID/boundary/summary). Dynamic turn fields are excluded.
 */
export function computeStaticContextDigest(input: AssemblePromptInput): string {
  const { agent, allAgents, projectMemory, activeCompaction } = input;
  const payload = [
    STATIC_PROMPT_TEMPLATE_VERSION,
    agent.id,
    agent.name,
    [...agent.aliases],
    agent.role,
    buildTeammateRoster(agent.id, allAgents),
    projectMemory?.trim() ? projectMemory.trim() : null,
    activeCompaction?.summary.trim()
      ? {
          id: activeCompaction.id,
          upToSeq: activeCompaction.upToSeq,
          coveredMessageCount: activeCompaction.coveredMessageCount,
          summary: activeCompaction.summary.trim(),
        }
      : null,
  ];
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

export function decideStaticDelivery(
  input: AssemblePromptInput,
  options?: { readonly includeStructured?: boolean },
): StaticDeliveryDecision {
  const digest = computeStaticContextDigest(input);
  const hasProjectMemory = Boolean(input.projectMemory?.trim());
  const hasPinnedBrief = Boolean(input.pinnedBrief?.trim());
  const hasCompaction = Boolean(input.activeCompaction?.summary.trim());
  const prev = input.staticDelivery;
  const maxSkips = input.maxStaticSkips ?? DEFAULT_MAX_STATIC_SKIPS;

  const base = {
    digest,
    hasProjectMemory,
    hasPinnedBrief,
    hasCompaction,
  };

  if (!input.nativeContextDedup) {
    return {
      ...base,
      action: 'disabled',
      reason: 'config_disabled',
      skipStatic: false,
      nextSkipsOnSuccess: 0,
      emitMemoryRemovedNotice: false,
      emitCompactionRemovedNotice: false,
      emitPinnedBriefRevokedNotice: false,
    };
  }

  if (options?.includeStructured) {
    return {
      ...base,
      action: 'disabled',
      reason: 'structured_http',
      skipStatic: false,
      nextSkipsOnSuccess: 0,
      emitMemoryRemovedNotice: false,
      emitCompactionRemovedNotice: false,
      emitPinnedBriefRevokedNotice: false,
    };
  }

  const supportsResume = input.supportsNativeResume ?? false;
  if (!supportsResume || !VERIFIED_NATIVE_DEDUP_ADAPTERS.has(input.agent.adapter)) {
    return {
      ...base,
      action: 'disabled',
      reason: 'adapter_unverified',
      skipStatic: false,
      nextSkipsOnSuccess: 0,
      emitMemoryRemovedNotice: false,
      emitCompactionRemovedNotice: false,
      emitPinnedBriefRevokedNotice: false,
    };
  }

  const sameNativeThread = Boolean(
    input.hasNativeSession && prev && (!input.currentSessionId || prev.sessionId === input.currentSessionId),
  );
  const emitMemoryRemovedNotice = Boolean(sameNativeThread && prev?.hadProjectMemory && !hasProjectMemory);
  const emitCompactionRemovedNotice = Boolean(sameNativeThread && prev?.hadCompaction && !hasCompaction);
  const emitPinnedBriefRevokedNotice = Boolean(sameNativeThread && prev?.hadPinnedBrief && !hasPinnedBrief);

  if (!input.hasNativeSession) {
    return {
      ...base,
      action: 'full',
      reason: 'no_native_session',
      skipStatic: false,
      nextSkipsOnSuccess: 0,
      emitMemoryRemovedNotice,
      emitCompactionRemovedNotice,
      emitPinnedBriefRevokedNotice,
    };
  }

  if (!input.currentSessionId) {
    return {
      ...base,
      action: 'full',
      reason: 'missing_session_id',
      skipStatic: false,
      nextSkipsOnSuccess: 0,
      emitMemoryRemovedNotice,
      emitCompactionRemovedNotice,
      emitPinnedBriefRevokedNotice,
    };
  }

  if (!prev) {
    return {
      ...base,
      action: 'full',
      reason: 'no_prior_delivery',
      skipStatic: false,
      nextSkipsOnSuccess: 0,
      emitMemoryRemovedNotice,
      emitCompactionRemovedNotice,
      emitPinnedBriefRevokedNotice,
    };
  }

  if (prev.sessionId !== input.currentSessionId) {
    return {
      ...base,
      action: 'full',
      reason: 'session_changed',
      skipStatic: false,
      nextSkipsOnSuccess: 0,
      emitMemoryRemovedNotice,
      emitCompactionRemovedNotice,
      emitPinnedBriefRevokedNotice,
    };
  }

  if (prev.invalidated) {
    return {
      ...base,
      action: 'refresh',
      reason: 'prior_turn_incomplete',
      skipStatic: false,
      nextSkipsOnSuccess: 0,
      emitMemoryRemovedNotice,
      emitCompactionRemovedNotice,
      emitPinnedBriefRevokedNotice,
    };
  }

  if (prev.digest !== digest) {
    return {
      ...base,
      action: 'full',
      reason: 'digest_changed',
      skipStatic: false,
      nextSkipsOnSuccess: 0,
      emitMemoryRemovedNotice,
      emitCompactionRemovedNotice,
      emitPinnedBriefRevokedNotice,
    };
  }

  if (prev.skips >= maxSkips) {
    return {
      ...base,
      action: 'refresh',
      reason: 'periodic_refresh',
      skipStatic: false,
      nextSkipsOnSuccess: 0,
      emitMemoryRemovedNotice,
      emitCompactionRemovedNotice,
      emitPinnedBriefRevokedNotice,
    };
  }

  return {
    ...base,
    action: 'skip',
    reason: 'dedup_hit',
    skipStatic: true,
    nextSkipsOnSuccess: prev.skips + 1,
    emitMemoryRemovedNotice,
    emitCompactionRemovedNotice,
    emitPinnedBriefRevokedNotice,
  };
}

function buildSystemSections(input: AssemblePromptInput, decision?: StaticDeliveryDecision): string[] {
  const { agent, allAgents, permissionMode, projectMemory, pinnedBrief, scenario, remainingHops } = input;
  const skipStatic = decision?.skipStatic ?? false;

  const permLine =
    permissionMode === 'full'
      ? '当前执行权限：全自动模式 (FULL AUTO) — 允许读写文件、执行 Shell/Git 命令及使用可用工具'
      : permissionMode === 'edit'
        ? '当前执行权限：文件编辑模式 (EDIT FILES) — 允许创建/修改工作区文件及执行只读 Git 查询；任意 Shell 写命令仍受限'
        : '当前执行权限：只读安全模式 (READ-ONLY) — 允许读取文件与只读 Git 查询，禁止修改文件或执行写命令';

  const headerLines: string[] = [
    `[Brainstormic 多模型讨论室]`,
    `你的身份：${agent.name}（主柄：${agent.aliases[0] ?? `@${agent.id}`}）`,
    ...(!skipStatic ? [`你的角色定位：${agent.role}`] : []),
    permLine,
    ...(!skipStatic
      ? [``, `同场队友花名册：`, buildTeammateRoster(agent.id, allAgents)]
      : []),
    ``,
    buildScenarioRules(scenario, remainingHops),
    ...(!skipStatic && !input.hasNativeSession && permissionMode !== 'read-only'
      ? [
          `工程协作：合并只读排查，按需读文件。按影响范围定向验证，失败先复现失败用例，避免反复全量重跑。独立交付、跨模块或高风险变更做完整验收。交接时说明已验证范围、失败和剩余风险。`,
        ]
      : []),
  ];

  const sections: string[] = [headerLines.join('\n')];

  if (!skipStatic && projectMemory?.trim()) {
    sections.push(`[项目级长期记忆（跨会话生效）]\n${projectMemory.trim()}`);
  } else if (decision?.emitMemoryRemovedNotice) {
    sections.push(
      `[项目级长期记忆已移除]\n项目级长期记忆已禁用或清空，本轮起不再适用先前注入的项目记忆内容。`,
    );
  }

  if (pinnedBrief?.trim()) {
    sections.push(`[钉住的讨论背景与硬约束（始终有效）]\n${pinnedBrief.trim()}`);
  } else if (decision?.emitPinnedBriefRevokedNotice) {
    sections.push(
      `[钉住的讨论背景与硬约束已撤销]\n先前钉住的背景约束已被清空，本轮起不再将其视为有效硬约束。`,
    );
  }

  if (!skipStatic && input.activeCompaction?.summary.trim()) {
    const endTag = `#${String(input.activeCompaction.upToSeq).padStart(3, '0')}`;
    sections.push(
      `[前序阶段里程碑压缩摘要（已折叠 #001–${endTag}，共 ${input.activeCompaction.coveredMessageCount} 条）]\n${input.activeCompaction.summary.trim()}`,
    );
  } else if (decision?.emitCompactionRemovedNotice) {
    sections.push(
      `[前序阶段里程碑压缩摘要已清除]\n先前的压缩里程碑已解除，请以当前讨论室时间线为准。`,
    );
  }

  return sections;
}

function formatLivePeerProgress(
  peers: readonly ActiveTurnSnapshot[] | undefined,
  options?: { readonly includeThinking?: boolean },
): string {
  if (!peers || peers.length === 0) return '';
  const includeThinking = Boolean(options?.includeThinking);
  const blocks: string[] = [
    '[队友实时工作进度快照（正在后台执行中，尚未最终落盘）]',
  ];
  for (const peer of peers.slice(0, 6)) {
    const elapsedSec = Math.max(0, Math.round((Date.now() - peer.startedAt) / 1000));
    const tags: string[] = [];
    if (peer.phase) tags.push(peer.phase);
    if (peer.model) tags.push(peer.model);
    tags.push(`已运行 ${elapsedSec}s`);
    if (peer.hasWriteLease) tags.push('持有工作区写锁');
    else if (peer.writeScope === 'room') {
      tags.push(peer.overlapped ? '同目录并行写入中' : '持有本室写许可');
    }
    if (peer.tool) tags.push(`正在调用 ${peer.tool}`);
    if (peer.pendingInboxCount && peer.pendingInboxCount > 0) {
      tags.push(`信箱待读 ${peer.pendingInboxCount} 条`);
    }
    if (peer.hookSupported === false) {
      tags.push('步间Hook未就绪·收尾带入');
    }

    const lines = [`- **${peer.agentName}**（@${peer.agentId} · ${tags.join(' · ')}）`];
    if (peer.steps.length > 0) {
      const recentSteps = peer.steps
        .slice(-12)
        .map((s) => s.name.slice(0, 64))
        .join(' → ');
      lines.push(`  - 最近工具轨迹：${recentSteps}`);
    }
    const thinkingTail = includeThinking ? peer.thinking.trim() : '';
    if (thinkingTail) {
      const thinkingExcerpt = thinkingTail.length > 600 ? `…${thinkingTail.slice(-600)}` : thinkingTail;
      lines.push(`  - 最近思考摘要：\n${thinkingExcerpt}`);
    }
    const textTail = peer.text.trim();
    if (textTail) {
      const excerpt = textTail.length > 1000 ? `…${textTail.slice(-1000)}` : textTail;
      lines.push(`  - 已输出正文片段：\n${excerpt}`);
    }
    if (peer.steps.length === 0 && !thinkingTail && !textTail) {
      lines.push('  - 当前状态：运行中，尚无公开输出');
    }
    blocks.push(truncateHeadTail(lines.join('\n'), 2500));
  }
  blocks.push(
    '提示：若你发现上述执行中队友的方向偏差或有补充建议，可在新起一行的行首 `@该队友`，系统会通过步间信箱实时转交给他，不会打断其当前进度。',
  );
  return blocks.join('\n\n');
}

function buildDirectiveSections(input: AssemblePromptInput, windowed: readonly WindowedMessage[] = []): string[] {
  const { directMessageFrom, pingPongWarning, taskInstruction, livePeerTurns, writeLeaseHolderName, scenario } = input;
  const sections: string[] = [];

  if (writeLeaseHolderName) {
    sections.push(
      `[并发写锁说明] 队友 ${writeLeaseHolderName} 正在后台执行并持有工作区写权限，你本轮自动以只读参谋视角参与（可自由读文件、看 git diff 与分析进度，避免同时修改工作区文件）。`,
    );
  }

  const hasFreshVerification = windowed.some((w) => {
    if (w.message.phase !== 'verify:report') return false;
    const report = w.message.meta?.verification as VerificationReport | undefined;
    return Boolean(report && !report.stale);
  });
  if (hasFreshVerification) {
    sections.push(
      '[客观验证约束] 讨论室已附带真实命令验证证据（verify:report）。你的分析与结论不得与客观报错或测试结果相悖；若提出修改方案，必须明确说明如何消除上述真实失败。',
    );
  }

  const peerBlock = formatLivePeerProgress(livePeerTurns, {
    includeThinking: scenario === 'roundtable-aside',
  });
  if (peerBlock) {
    sections.push(peerBlock);
  }

  if (directMessageFrom) {
    sections.push(`[传球来源] 队友 ${directMessageFrom} 专门将讨论传球给你，请针对其内容直接回应。`);
  }

  if (pingPongWarning) {
    if (pingPongWarning.cycleNames && pingPongWarning.cycleNames.length >= 3) {
      sections.push(
        `[收敛提醒] 讨论传球已形成多成员环路（${pingPongWarning.cycleNames.join(' → ')}）。请避免继续原地打转——优先提炼共识与核心分歧，或直接交回给人类拍板。`,
      );
    } else {
      sections.push(
        `[收敛提醒] 你与 ${pingPongWarning.pairedWithName} 已经连续互传了 ${pingPongWarning.streak} 轮。请避免继续在细节上原地打转——优先提炼共识与核心分歧，邀请第三方队友，或直接交回给人类拍板。`,
      );
    }
  }

  if (taskInstruction) {
    sections.push(`[本轮指令]\n${taskInstruction}`);
  }

  return sections;
}

function isRoundtableProtocolScenario(scenario: PromptScenario): boolean {
  return (
    scenario === 'roundtable-blind' ||
    scenario === 'roundtable-cross' ||
    scenario === 'roundtable-cross-strict' ||
    scenario === 'roundtable-synthesis' ||
    scenario === 'roundtable-synthesis-strict'
  );
}

function getRelevantTimelineMessages(input: AssemblePromptInput): readonly Message[] {
  const { agent, messages, lastSeenSeq, hasNativeSession, scenario } = input;
  const excludeAside = isRoundtableProtocolScenario(scenario);
  // Exclude failed/canceled diagnostic trace cards so broken turns do not pollute future LLM context.
  return messages.filter((m) =>
    !input.relaySeqs?.includes(m.seq) &&
    (!input.activeCompaction || m.seq > input.activeCompaction.upToSeq) &&
    m.phase !== 'session:compaction' &&
    (!hasNativeSession || (m.seq > lastSeenSeq && !input.deliveredSeqs?.includes(m.seq) &&
      (m.senderId !== agent.id || (m.meta?.sessionSlot && m.meta.sessionSlot !== (input.sessionSlot ?? 'primary'))))) &&
    m.meta?.status !== 'failed' && m.meta?.status !== 'canceled' &&
    (!excludeAside || (m.phase !== 'roundtable:aside' && m.meta?.aside !== true)),
  );
}

/**
 * Assemble the prompt delivered to an agent CLI for one turn:
 * 1. Compact identity + teammate roster + scenario rules (~200 tokens)
 * 2. Ping-pong warning / direct-pass provenance if applicable
 * 3. Unseen shared-room timeline delta (solves cross-CLI session blindness)
 * 4. Optional explicit task instruction (roundtable / vote / summarize)
 */
export function assemblePrompt(input: AssemblePromptInput): string {
  const decision = decideStaticDelivery(input, { includeStructured: false });
  return renderPrompt(input, selectWindowedMessages(getRelevantTimelineMessages(input), input.budgetChars), decision);
}

function renderPrompt(
  input: AssemblePromptInput,
  windowed: WindowSelectionResult,
  decision?: StaticDeliveryDecision,
): string {
  const { hasNativeSession } = input;
  const sections = buildSystemSections(input, decision);
  const directives = buildDirectiveSections(input, windowed.messages);
  const timelineText = windowed.entries
    .map((entry) => entry.block)
    .join('\n\n');

  // Preserve original section ordering: system -> live peer progress / provenance / warnings -> timeline -> taskInstruction
  const hasFreshVerification = windowed.messages.some((w) => {
    if (w.message.phase !== 'verify:report') return false;
    const report = w.message.meta?.verification as VerificationReport | undefined;
    return Boolean(report && !report.stale);
  });
  const provenanceCount =
    (input.writeLeaseHolderName ? 1 : 0) +
    (hasFreshVerification ? 1 : 0) +
    (input.livePeerTurns && input.livePeerTurns.length > 0 ? 1 : 0) +
    (input.directMessageFrom ? 1 : 0) +
    (input.pingPongWarning ? 1 : 0);
  sections.push(...directives.slice(0, provenanceCount));

  if (timelineText) {
    const label = hasNativeSession
      ? '[自你上次发言以来，讨论室新增的对话]'
      : '[讨论室当前对话记录]';
    sections.push(`${label}\n\n${timelineText}`);
  }

  sections.push(...directives.slice(provenanceCount));
  return sections.join('\n\n---\n\n');
}

/**
 * Assemble a role-separated prompt for stateless HTTP API adapters:
 * - `system`: stable identity, roster, scenario rules, and pinned brief (enables Prompt Caching)
 * - `messages`: strictly alternating `user` / `assistant` turns starting and ending with `user`
 *   (self replies -> `assistant`; human & teammate messages -> `user` with speaker headers)
 */
export function assembleStructuredPrompt(input: AssemblePromptInput): StructuredPrompt {
  const decision = decideStaticDelivery(input, { includeStructured: true });
  return renderStructured(input, selectWindowedMessages(getRelevantTimelineMessages(input), input.budgetChars), decision);
}

function renderStructured(
  input: AssemblePromptInput,
  windowed: WindowSelectionResult,
  decision?: StaticDeliveryDecision,
): StructuredPrompt {
  const { agent } = input;
  const system = buildSystemSections(input, decision).join('\n\n---\n\n');


  const turns: Array<{ role: 'user' | 'assistant'; content: string }> = [];
  for (const entry of windowed.entries) {
    if (entry.kind === 'omission') {
      const prev = turns[turns.length - 1];
      if (prev && prev.role === 'user') {
        prev.content = `${prev.content}\n\n${entry.block}`;
      } else {
        turns.push({ role: 'user', content: entry.block });
      }
      continue;
    }
    const item = entry.item;
    const isSelf = item.message.role === 'agent' && item.message.senderId === agent.id;
    const role: 'user' | 'assistant' = isSelf ? 'assistant' : 'user';
    const content = isSelf
      ? item.message.phase
        ? `[${item.message.phase}]\n${item.body}`
        : item.body
      : item.block;
    if (!content.trim()) continue;

    const prev = turns[turns.length - 1];
    if (prev && prev.role === role) {
      prev.content = `${prev.content}\n\n${content}`;
    } else {
      turns.push({ role, content });
    }
  }

  if (turns.length > 0 && turns[0]!.role === 'assistant') {
    turns.unshift({ role: 'user', content: '[讨论上下文继续]' });
  }

  const directives = buildDirectiveSections(input, windowed.messages).join('\n\n---\n\n');
  if (directives) {
    const last = turns[turns.length - 1];
    if (last && last.role === 'user') {
      last.content = `${last.content}\n\n---\n\n${directives}`;
    } else {
      turns.push({ role: 'user', content: directives });
    }
  } else if (turns.length === 0 || turns[turns.length - 1]!.role === 'assistant') {
    turns.push({ role: 'user', content: '请基于当前讨论继续发表你的观点。' });
  }

  const messages: StructuredPromptMessage[] = turns.map((t) => ({ role: t.role, content: t.content }));
  return { system, messages };
}

export interface AssembleTurnPromptsInput extends AssemblePromptInput {
  readonly includeStructured?: boolean;
  readonly sessionState: 'fresh' | 'resumed' | 'unbound';
  readonly sessionId?: string;
}

export interface AssembledTurnPrompts {
  readonly prompt: string;
  readonly structuredPrompt?: StructuredPrompt;
  readonly summary: TurnPromptSummary;
  readonly staticDecision: StaticDeliveryDecision;
}

/**
 * Assemble prompt(s) plus a redacted observability summary (`TurnPromptSummary`)
 * recording character sizes, inclusion/truncation counts, and session binding state
 * without exposing raw prompt content or secrets.
 */
export function assembleTurnPrompts(input: AssembleTurnPromptsInput): AssembledTurnPrompts {
  const { includeStructured, sessionState, sessionId, messages, budgetChars, hasNativeSession, scenario, pinnedBrief } =
    input;
  const candidates = getRelevantTimelineMessages(input);
  const windowed = selectWindowedMessages(candidates, budgetChars);
  const decision = decideStaticDelivery(input, { includeStructured });
  const prompt = renderPrompt(input, windowed, decision);
  const structuredPrompt = includeStructured ? renderStructured(input, windowed, decision) : undefined;

  const structuredChars = structuredPrompt
    ? structuredPrompt.system.length + structuredPrompt.messages.reduce((sum, m) => sum + m.content.length, 0)
    : prompt.length;

  let staticCharsSent = 0;
  let savedChars = 0;
  if (structuredPrompt) {
    const skippedSystem = buildSystemSections(input, {
      ...decision,
      skipStatic: true,
      emitMemoryRemovedNotice: false,
      emitCompactionRemovedNotice: false,
      emitPinnedBriefRevokedNotice: false,
    }).join('\n\n---\n\n');
    staticCharsSent = Math.max(0, structuredPrompt.system.length - skippedSystem.length);
    savedChars = 0;
  } else if (decision.skipStatic) {
    const fullPrompt = renderPrompt(input, windowed, {
      ...decision,
      skipStatic: false,
    });
    savedChars = Math.max(0, fullPrompt.length - prompt.length);
    staticCharsSent = 0;
  } else {
    const skippedPrompt = renderPrompt(input, windowed, {
      ...decision,
      skipStatic: true,
      emitMemoryRemovedNotice: false,
      emitCompactionRemovedNotice: false,
      emitPinnedBriefRevokedNotice: false,
    });
    staticCharsSent = Math.max(0, prompt.length - skippedPrompt.length);
    savedChars = 0;
  }

  const trimmedPinnedBrief = pinnedBrief?.trim() ?? '';
  const sessionIdPreview = sessionId
    ? sessionId.length > 20
      ? `${sessionId.slice(0, 14)}…`
      : sessionId
    : undefined;

  return {
    prompt,
    ...(structuredPrompt ? { structuredPrompt } : {}),
    staticDecision: decision,
    summary: {
      scenario,
      promptChars: structuredChars,
      totalMessages: messages.length,
      candidateMessages: candidates.length,
      includedMessages: windowed.messages.length,
      droppedMessages: Math.max(0, candidates.length - windowed.messages.length),
      truncatedMessages: windowed.messages.filter((w) => w.truncated).length,
      contextMode: includeStructured ? 'structured-http' : hasNativeSession ? 'native-delta' : 'full-window',
      budgetChars,
      hasPinnedBrief: Boolean(trimmedPinnedBrief),
      ...(trimmedPinnedBrief ? { pinnedBriefChars: trimmedPinnedBrief.length } : {}),
      sessionState,
      ...(sessionIdPreview ? { sessionIdPreview } : {}),
      staticAction: decision.action,
      staticReason: decision.reason,
      staticCharsSent,
      savedChars,
    },
  };
}
