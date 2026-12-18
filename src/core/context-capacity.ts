import { assembleTurnPrompts, ContextCapacityError, type AssembleTurnPromptsInput } from './context.js';
import { DEFAULT_CONTEXT_POLICY } from './config.js';
import type { BrainstormConfig, WindowSample } from './types.js';

const SAMPLE_TTL = 30 * 60_000;

export function currentWindow(sample?: WindowSample, now = Date.now()): WindowSample | undefined {
  if (sample && Number.isSafeInteger(sample.sampledAt) && Number.isSafeInteger(sample.windowTokens) && Number.isSafeInteger(sample.usedTokens) &&
      sample.usedTokens > 0 && sample.usedTokens <= sample.windowTokens &&
      sample.sampledAt <= now && now - sample.sampledAt < SAMPLE_TTL) return sample;
}

export function anthropicThinkingTokens(effort?: string): number {
  const budgets: Record<string, number> = { low: 2048, medium: 6000, high: 12000, xhigh: 18000, max: 24000 };
  return effort && Object.hasOwn(budgets, effort) ? budgets[effort]! : 0;
}

/** Count the final text including commit instructions and HTTP role wrappers.
 * UTF-8 bytes are a conservative proxy, never a measurement of native occupancy. */
export function assembleWithinWindow(input: AssembleTurnPromptsInput, notes: string,
  policy: BrainstormConfig['contextPolicy'], previous?: WindowSample) {
  const sample = input.hasNativeSession || input.handoffSource ? currentWindow(previous) : undefined;
  const capacity = input.includeStructured ? input.agent.contextWindowTokens : sample?.windowTokens;
  const configured = policy?.reserveTokens ?? 0;
  const reserve = Number.isSafeInteger(configured) && configured > 0 ? configured : DEFAULT_CONTEXT_POLICY.reserveTokens;
  const minimum = input.agent.adapter === 'anthropic-api' ? 4096 + anthropicThinkingTokens(input.agent.reasoningEffort) : 0;
  const allowance = capacity && Number.isSafeInteger(capacity) && capacity > 0
    ? Math.max(0, capacity - (input.hasNativeSession ? sample?.usedTokens ?? 0 : 0) - Math.max(minimum, reserve)) : undefined;
  function render(optionalChars?: number) {
    const result = assembleTurnPrompts({ ...input, optionalChars });
    const prompt = notes ? notes.trim() + '\n\n' + result.prompt : result.prompt;
    const structuredPrompt = result.structuredPrompt && notes
      ? { ...result.structuredPrompt, system: result.structuredPrompt.system + notes } : result.structuredPrompt;
    const bytes = allowance === undefined ? undefined : Buffer.byteLength(
      structuredPrompt ? JSON.stringify(structuredPrompt) : prompt);
    return { ...result, prompt, structuredPrompt, summary: {
      ...result.summary,
      ...(allowance !== undefined ? { inputAllowance: allowance, estimatedInputBytes: bytes } : {}),
    } };
  }
  const normal = render();
  if (!(policy?.dynamicBudget ?? DEFAULT_CONTEXT_POLICY.dynamicBudget) ||
      allowance === undefined || normal.summary.estimatedInputBytes! <= allowance) return normal;
  const required = render(0);
  const available = allowance - required.summary.estimatedInputBytes!;
  if (available < 0) {
    throw new ContextCapacityError('按保守估算，剩余窗口不足以容纳必需内容，未发送。请缩短输入或切换会话。');
  }
  if (available < 128) return required;
  const reduced = render(Math.floor(available / 3));
  return reduced.summary.estimatedInputBytes! <= allowance ? reduced : required;
}
