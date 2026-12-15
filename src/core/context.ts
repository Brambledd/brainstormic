import type {
  ActiveTurnSnapshot,
  AgentConfig,
  Message,
  PermissionMode,
  PingPongWarning,
  SessionCompaction,
  StructuredPrompt,
  StructuredPromptMessage,
  TurnPromptSummary,
  VerificationReport,
} from './types.js';

export type PromptScenario =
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
  readonly sessionSlot?: 'primary' | 'observer' | 'aside';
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
  readonly message: Message;
  readonly header: string;
  readonly body: string;
  readonly block: string;
  readonly truncated: boolean;
}

function selectWindowedMessages(messages: readonly Message[], budgetChars: number): WindowedMessage[] {
  if (messages.length === 0) return [];

  const perMessageCap = Math.max(800, Math.floor(budgetChars * 0.45));
  const selected: WindowedMessage[] = [];
  let usedChars = 0;

  // Walk from newest to oldest so the most recent turns are always kept within budget.
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg) continue;
    const tag = msg.phase ? ` [${msg.phase}]` : '';
    const header = `### ${msg.senderName}${tag}`;
    const rawQuote = msg.meta?.quote as { seq?: number; senderName?: string; excerpt?: string } | undefined;
    const quotePrefix =
      rawQuote && typeof rawQuote.excerpt === 'string' && rawQuote.excerpt.trim()
        ? `> [引用${rawQuote.seq != null ? ` #${String(rawQuote.seq).padStart(3, '0')}` : ''}${rawQuote.senderName ? ` ${rawQuote.senderName}` : ''}] ${rawQuote.excerpt.trim()}\n\n`
        : '';
    const trimmed = `${quotePrefix}${msg.content.trim()}`;
    const body = truncateHeadTail(trimmed, perMessageCap);
    const block = `${header}\n${body}`;

    if (usedChars + block.length > budgetChars && selected.length > 0) {
      break;
    }
    selected.push({ message: msg, header, body, block, truncated: body.length < trimmed.length });
    usedChars += block.length + 2;
  }

  selected.reverse();
  return selected;
}

function buildSystemSections(input: AssemblePromptInput): string[] {
  const { agent, allAgents, permissionMode, projectMemory, pinnedBrief, scenario, remainingHops } = input;

  const permLine =
    permissionMode === 'full'
      ? '当前执行权限：全自动模式 (FULL AUTO) — 允许读写文件、执行 Shell/Git 命令及使用可用工具'
      : permissionMode === 'edit'
        ? '当前执行权限：文件编辑模式 (EDIT FILES) — 允许创建/修改工作区文件及执行只读 Git 查询；任意 Shell 写命令仍受限'
        : '当前执行权限：只读安全模式 (READ-ONLY) — 允许读取文件与只读 Git 查询，禁止修改文件或执行写命令';

  const sections: string[] = [
    [
      `[Brainstormic 多模型讨论室]`,
      `你的身份：${agent.name}（主柄：${agent.aliases[0] ?? `@${agent.id}`}）`,
      `你的角色定位：${agent.role}`,
      permLine,
      ``,
      `同场队友花名册：`,
      buildTeammateRoster(agent.id, allAgents),
      ``,
      buildScenarioRules(scenario, remainingHops),
    ].join('\n'),
  ];

  if (projectMemory?.trim()) {
    sections.push(`[项目级长期记忆（跨会话生效）]\n${projectMemory.trim()}`);
  }

  if (pinnedBrief?.trim()) {
    sections.push(`[钉住的讨论背景与硬约束（始终有效）]\n${pinnedBrief.trim()}`);
  }

  if (input.activeCompaction?.summary.trim()) {
    const endTag = `#${String(input.activeCompaction.upToSeq).padStart(3, '0')}`;
    sections.push(
      `[前序阶段里程碑压缩摘要（已折叠 #001–${endTag}，共 ${input.activeCompaction.coveredMessageCount} 条）]\n${input.activeCompaction.summary.trim()}`,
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
  return renderPrompt(input, selectWindowedMessages(getRelevantTimelineMessages(input), input.budgetChars));
}

function renderPrompt(input: AssemblePromptInput, windowed: readonly WindowedMessage[]): string {
  const { hasNativeSession } = input;
  const sections = buildSystemSections(input);
  const directives = buildDirectiveSections(input, windowed);
  const timelineText = windowed
    .map((item) => item.block)
    .join('\n\n');

  // Preserve original section ordering: system -> live peer progress / provenance / warnings -> timeline -> taskInstruction
  const hasFreshVerification = windowed.some((w) => {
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
  return renderStructured(input, selectWindowedMessages(getRelevantTimelineMessages(input), input.budgetChars));
}

function renderStructured(input: AssemblePromptInput, windowed: readonly WindowedMessage[]): StructuredPrompt {
  const { agent } = input;
  const system = buildSystemSections(input).join('\n\n---\n\n');


  const turns: Array<{ role: 'user' | 'assistant'; content: string }> = [];
  for (const item of windowed) {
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

  const directives = buildDirectiveSections(input, windowed).join('\n\n---\n\n');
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
  const prompt = renderPrompt(input, windowed);
  const structuredPrompt = includeStructured ? renderStructured(input, windowed) : undefined;

  const structuredChars = structuredPrompt
    ? structuredPrompt.system.length + structuredPrompt.messages.reduce((sum, m) => sum + m.content.length, 0)
    : prompt.length;

  const sessionIdPreview = sessionId
    ? sessionId.length > 20
      ? `${sessionId.slice(0, 14)}…`
      : sessionId
    : undefined;

  return {
    prompt,
    ...(structuredPrompt ? { structuredPrompt } : {}),
    summary: {
      scenario,
      promptChars: structuredChars,
      totalMessages: messages.length,
      candidateMessages: candidates.length,
      includedMessages: windowed.length,
      droppedMessages: Math.max(0, candidates.length - windowed.length),
      truncatedMessages: windowed.filter((w) => w.truncated).length,
      contextMode: includeStructured ? 'structured-http' : hasNativeSession ? 'native-delta' : 'full-window',
      budgetChars,
      hasPinnedBrief: Boolean(pinnedBrief?.trim()),
      sessionState,
      ...(sessionIdPreview ? { sessionIdPreview } : {}),
    },
  };
}
