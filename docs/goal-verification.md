# 自主目标的外部回执与验证证据

## 等待外部评测

外部评测脚本负责提交实验、保存提交编号和回传分数。在提交时保存讨论室 ID、目标 ID、实验 ID 及请求使用的工作区和视图信息。回调时沿用同一作用域，切勿将其他讨论室的当前目标当成原目标。服务不会代为提交评测或定时轮询。

主理人可以在 `<team-ops>` 中给出以下决策。省略 `expId` 时，系统只在有唯一待评测实验时推断它。等待时限可省略，设置时取 1 到 1440 的整数分钟。

```json
{"tasks":[],"decision":{"action":"wait_external","reason":"等待实验平台评分","expId":"exp-01","autoResume":true,"waitTimeoutMinutes":60}}
```

在已绑定原讨论室的本地服务上向 `POST /api/goal/receipt` 发送 JSON。以下 ID 为示例，替换为提交时的真实值。使用独立的稳定 `receiptId` 标记每次评测，重试时沿用它。

```json
{
  "sessionId": "bs-example",
  "goalId": "goal-d23680ef",
  "expId": "exp-01",
  "score": 92.6,
  "receiptId": "evaluation-124",
  "autoResume": true,
  "evidence": {"checks":[{"name":"官方评测完成","ok":true}]}
}
```

- 视图、会话或目标已切换时，先检查绑定。不要改写目标编号来绕过冲突。
- `autoResume: true` 要求 `goalId`。只有匹配的外部等待、预算充足、尚未超时且房间空闲时才会自动继续。检查 `autoResumed` 和 `autoResumeSkippedReason`。HTTP 200 也可能仅表示回执已记录。房间忙碌时回执会保留，空闲后手动继续。
- 不传续跑标志时只记录。人工「录入并续跑」使用 `resume: true`，不要在评测脚本中使用该选项。两种续跑方式互斥。重复回执不会触发续跑。
- 相同实验再次评测时，脚本应核对外部任务编号并过滤过期事件。服务端按目标及实验匹配，无法识别同一实验下首次到达的旧任务结果。

## 验证命令

白名单验证命令可以在标准输出独占一行打印以下内容。每条 JSON 最多 32 KiB，读取最后一条有效记录，最多 16 项指标、32 项检查和 8 个附件。

```text
BRAINSTORMIC_EVIDENCE_JSON:{"metrics":[{"name":"latency","value":72,"unit":"ms"}],"checks":[{"name":"弹窗可见","ok":true}],"artifacts":[{"kind":"screenshot","path":"reports/dialog.png"}]}
```

任一检查明确失败会阻止通过，原始命令退出码仍会保留。只有可信的成功验证才会在实验尚无本地分数时按同名指标自动计分。外部最佳成绩单独维护。

附件路径相对于实际执行目录。日志、报告和普通文件只记录路径。合法截图可随验证报告保存并提供给下一轮主理人，最多 4 张、单张 5 MiB、合计 8 MiB。只让验证器输出适合交给该模型的脱敏截图。外部 HTTP 回执不会凭路径读取截图内容。
