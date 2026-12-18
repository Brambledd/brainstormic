# Brainstormic 长会话上下文优化实施方案

后续评审见 [V2 上下文方案](./CONTEXT_V2.md)。下文保留首轮 A–D 方案和当时的复核意见，V2 另行评审。

工程审查稿，供氖基米确认、氢基米实施。首批交付 A、B，独立验收。C 单独提交，D 有数据后再做。当前工作树已有用量统计和单节点重置相关修改，保留这些改动。

## 决策依据

- 当前工作树 src/core/context.ts 的 assemblePrompt 本地模拟。用当前启用成员和 Codex 节点，full、free-pass、remainingHops=3、预算 24000，每次只有一条来自 You 的“继续”，序号 i，游标 i−1，首轮新建，随后续接，无钉住背景和摘要。20 次调用无记忆共 10389 字符，加 3000 个“甲”后共 70869 字符。单次续接分别为 517 和 3541 字符。差额 60480 来自重复发送记忆段及分隔符。按 JS string.length 统计，未调用模型，不能换算为费用降幅。真实历史占用、缓存收益、工具输出占比仍未知。
- Clowder 的 invoke-single-cat.ts 第 4231、5061、7423 行分别处理身份摘要比对、占用下降与成功记录。借用其按会话判断是否重发的做法。Brainstormic 的 codex.ts、agy.ts 标记 cumulative，room.ts 第 2179 行附近对同会话计数做差，再跨尝试合并。一次工具密集调用后接一句短答，差值可能骤降，但历史仍在增长。maxWaveTokens 限制整波调用消耗，不能表示单节点剩余空间。
- room.ts 的 compactSession 参数只选择摘要生成者。成功后更新全房间 activeCompaction、清空持久化成员绑定，另有内存 asideSessions。摘要生成仍走普通窗口，upToSeq 取摘要回复序号，窗口丢弃和中途新消息都可能造成覆盖声明过大。首批不自动调用它，也不改现有手动压缩语义。

## A　先建立可比基线

1. 复用 types.ts 的 TurnPromptSummary 和 context.ts 的 assembleTurnPrompts，保留 promptChars、candidateMessages、includedMessages、droppedMessages、truncatedMessages。新增可选字段 staticAction（full / skip / refresh / disabled）、staticReason、staticCharsSent、savedChars。savedChars 用同一输入全发与实际渲染的长度差，包含分隔符。HTTP 按实际 structured 内容计数，节省为零。按尝试记录或明确只展示末次尝试，禁止用末次长度代表重试总量。
2. 仅记录长度、枚举和计数。摘要正文、原生 ID 全文、内容哈希不进入新增日志、SSE 或前端。新字段兼容旧 JSONL。无需新数据库、额外模型调用或更改 TokenUsage 的计算。
3. 固定测试成员、短消息和时间，分别跑空记忆、3000 字记忆、长代码及中英混合的 20 轮对照。留存全发与去重两列总字符、重发次数、丢弃和截断数。真实 CLI 另按适配器报告 input、cached、output、耗时和调用次数，缺值留空，缓存数不重复相加。

## B　仅在确认续接时跳过稳定内容

1. 在 config.ts、types.ts、示例配置和 README 增加 nativeContextDedup，默认关闭，先显式开启验证。仅允许支持 supportsNativeResume 且已验证续接行为的 CLI。首批测试 Codex、AGY，未验证者、HTTP、未知适配器始终全发。关闭时保持原组装结果并清除该槽去重记录，重新开启后首轮全发。
2. context.ts 将 buildSystemSections 拆分。每轮保留短身份和主柄、有效权限、场景规则和剩余跳数、钉住的硬约束、写锁、同伴进度、验证提示、传球来源、收敛提醒、本轮任务及选中消息。保持任务在末尾，保留 Codex 冷启动约定。只对角色说明、花名册、项目记忆、里程碑摘要去重。按原顺序渲染，三个 assemble 入口共用决策，HTTP 的 system 和角色交替保持原样。钉住内容过长单独统计，不静默裁剪。
3. 使用 Node crypto SHA-256 对固定顺序数组编码，纳入模板版本、身份及别名、实际稳定段文本、摘要 ID 和边界，空段用明确空值。排除动态字段。AgentSessionSlot 新增可选 staticDelivery，存 sessionId、digest、skips、已发送段的存在标记。旧记录缺字段则全发。删除记忆、清空摘要或移除成员时给出明确替换说明。钉住内容从有到无也需通知撤销。关闭记忆无法抹掉 CLI 已保存的旧文本，如要求遗忘必须换新会话。
4. room.ts 在绑定校验后、每次 attempt 内计算。仅相同槽、相同有效 sessionId、相同 digest、无刷新标记才跳过。无明确压缩事件时建议连续跳过最多 5 次，第 6 次续接全发，作为试验参数。明确检测到原生压缩则下次全发。周期补发无法保证压缩后立即恢复，因此硬约束每轮保留。禁止用 inputTokens 差分下降推断压缩。
5. 在 primary 的手工字段拷贝处读入记录，observer 独立持久化，aside 只存在内存。成功且有原生 ID 后经 saveAgentSlotState 一起提交。冷启动成功可绑定返回 ID。续接意外换 ID 时丢弃旧记录，下轮全发并提示本轮可能缺上下文，不自动重放有副作用的任务。失败、空回复、取消不确认新摘要，清除跳过资格，注意 persistIncompleteBaseline 分支和无 usage 分支，原累计基线与游标规则保持不变。
6. 失效自愈的第二次尝试按全新会话重组。权限、模型、命令、目录变更沿用绑定校验。重置、分叉、压缩后首次全发，检查 aside 内存槽失效。不得因省略静态段修改 lastSeenSeq、deliveredSeqs、relaySeqs 或兄弟回复的可见性。

## C　大增量窗口

- 在 getRelevantTimelineMessages 过滤之后执行，沿用现有 24000 字符配置。普通窗口能装下时结果不变。溢出才为最近用户要求、最新消息优先分配空间，再选候选中的首条用户开题和近期连续对话，按 seq 去重后恢复时间顺序。放不下时先舍弃开题，长正文保留头尾。不得从原始时间线捞回盲评隔离、已交付、失败或已压缩消息。
- 省略提示只写实际省略条数和序号范围，非连续区间不得宣称全部省略。头部、引用、分隔符、截断标记、提示都算入窗口；修复首条可超预算和 800 字下限冲突。极小预算优先最新正文，无法容纳提示时仅在统计显示。HTTP 提示合入用户上下文，保持角色约束。窗口预算不代表完整请求上限。
- 保持原游标快照语义，省略的旧消息不会自动补送。若后续用于自动交接，必须另行证明摘要覆盖范围，不能把省略提示当作已读证据。先比较召回与长度，再决定是否引入 token 估算。无额外 LLM 调用。

## D　水位与轮换的启用条件

独立采集每槽的 contextUsedTokens、contextLimitTokens、source 和采样时间。仅在适配器明确提供同一会话、同一模型的可信占用与有效上限时显示百分比。无数据标未知。先试 65% 提示、80% 强提示，每次跨档一次，复用现有单节点 reset-context 入口并说明会丢失原生历史。禁止根据计费量或缓存量自动重置。

未来自动轮换需单独开关。等节点空闲后锁定槽和可见序号快照，以已确认摘要加未覆盖消息生成有界交接。遗漏、截断、取消、绑定变更或交接失败均保留旧槽。新会话确认接收后才切换，快照后的新增消息正常增量送达。保持其他成员、其他槽和全局压缩边界不变。按槽实现前不得用整节点重置替代。HTTP 缓存策略另案验证。

## 验收与回退

| 场景 | 必须通过 |
|---|---|
| 20 轮稳定记忆，开启 B，固定同一 ID | 第 1、7、13、19 轮全发，另 16 轮跳过，3000 字记忆正文少发 48000 字符。独立检查实际 prompt 和统计 |
| 场景、跳数、权限和内容变化 | 动态规则逐轮准确，权限变化重新绑定，记忆修改或清除立即生效，钉住硬约束始终出现或明确撤销 |
| 失败、取消、重试、换 ID、旧存档、重启、分叉 | 无错误确认，无跨槽污染，同一有效持久槽可恢复，原用量差分、收件回执和并行消息不回退 |
| HTTP、功能关闭、无原生 ID | 全量行为与原快照一致，角色顺序正确 |
| 长代码、极小预算、盲评、并行插话 | C 开启后窗口不超限，无隔离泄露，最新指令可追踪，省略与截断数准确 |
| 用量突降或缺失 | 不自动压缩、不自动重置、不伪造水位 |

新增 tests/context-dedup.test.ts、tests/context-window.test.ts，结合 tests/token-accounting.test.ts、tests/room-execution.test.ts、tests/live-collaboration.test.ts 做定向回归，再跑 pnpm verify。提交验收记录时区分模拟与真实 CLI 结果、列出未验证适配器。异常时关闭 nativeContextDedup，下一轮全发，保留历史与累计基线。C 独立回退。

## 氖基米复核共识与实施补充（已确认，供氢基米执行）

已核对 `src/core/context.ts`、`src/core/room.ts`、`src/core/types.ts`、`src/adapters/codex.ts`、`src/adapters/agy.ts`，完全认可上述三项工程修正与 A→B→C 实施顺序（D 暂不启用自动轮换）。落地时补充锁定 4 个边界细节：

1. **已验证适配器白名单显式化**：B 阶段不要仅以 `capabilities.supportsNativeResume` 放行，须单独维护 `VERIFIED_NATIVE_DEDUP_ADAPTERS`（首批仅 `'codex' | 'agy'`），避免误命中未验证的 `claude`/`gemini`。
2. **`pinnedBrief` 撤销通知与开关隔离**：`pinnedBrief` 虽不参与静态去重（有值时仍每轮保留），但需在 `staticDelivery` 中记录 `hadPinnedBrief?: boolean`；仅在 `nativeContextDedup` 开启且续接原生会话时，若由有变无则补发一次显式撤销提示并在成功后清除标记，确保开关关闭时与原输出字节级一致。
3. **`room.ts` 三处写槽位点的提交边界**：`session_init` 提前落盘（~2111 行）和 `persistIncompleteBaseline`（~2293 行）不得提交新 `staticDelivery`；仅在回合 `completed` 且 `discoveredSessionId` 与预期一致时（~2339 行）写入/递进 `skips`，失败、取消、空回复或意外换 ID 均清除跳过资格。
4. **分步验证与保留工作树现状**：保持当前工作区已有未提交改动不受干扰；优先完成并验证 **A + B**，再落地 **C**（注意核查 `tests/context-guards-vote.test.ts` 中现有窗口用例的兼容性）。
