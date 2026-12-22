import type { AdapterInvokeRequest, CodexCapabilities, PermissionMode } from '../core/types.js';
import { isInsideGitRepository } from './codex-capabilities.js';

export interface CodexInvocationOptions {
  readonly isGitRepo?: boolean;
  readonly capabilities?: Partial<CodexCapabilities>;
}

/**
 * Map Brainstormic permission tiers to valid `codex exec` CLI flags
 * compatible with modern Codex CLI (no deprecated `--full-auto`).
 */
export function buildCodexPermissionFlags(permissionMode: PermissionMode): string[] {
  if (permissionMode === 'full') {
    return ['--dangerously-bypass-approvals-and-sandbox'];
  }
  if (permissionMode === 'edit') {
    return ['--sandbox', 'workspace-write'];
  }
  return ['--sandbox', 'read-only'];
}

/**
 * Construct `codex exec` / `codex exec ... resume ...` arguments in the exact
 * order accepted by Codex CLI (`--sandbox` and exec-level flags MUST appear before `resume`).
 */
export function buildCodexInvocationArgs(
  req: AdapterInvokeRequest,
  options: CodexInvocationOptions = {},
): string[] {
  const execOptions: string[] = ['--json', ...buildCodexPermissionFlags(req.permissionMode)];

  const isGitRepo = options.isGitRepo ?? options.capabilities?.isGitRepo ?? isInsideGitRepository(req.cwd);
  const supportsSkipGitCheck = options.capabilities?.supportsSkipGitRepoCheck ?? true;
  if (!isGitRepo && supportsSkipGitCheck) {
    execOptions.push('--skip-git-repo-check');
  }

  if (req.agent.model) {
    execOptions.push('-m', req.agent.model);
  }

  const effort = req.agent.reasoningEffort;
  if (effort && effort !== 'auto' && effort !== 'none') {
    execOptions.push('-c', `model_reasoning_effort="${effort}"`);
  }
  const tier = req.agent.codexServiceTier;
  if (tier === 'fast' || tier === 'default') {
    execOptions.push('-c', `service_tier="${tier}"`);
  }

  if (req.inbox?.codexBypassHookTrust && options.capabilities?.supportsBypassHookTrust !== false) {
    execOptions.push('--dangerously-bypass-hook-trust');
  }

  const args = req.sessionId
    ? ['exec', ...execOptions, 'resume', req.sessionId]
    : ['exec', ...execOptions];

  if (req.agent.extraArgs?.length) {
    args.push(...req.agent.extraArgs);
  }

  for (const image of req.images ?? []) args.push('--image=' + image.path);
  // Always read the prompt cleanly from stdin
  args.push('-');
  return args;
}

const CODEX_UNTRUSTED_CFG_RE = /Untrusted project-local configuration is disabled/i;
const CODEX_BENIGN_WARNING_RE =
  /^(?:warning:\s*Untrusted project-local configuration is disabled|Run\s+`?codex exec --trust`?\s+to allow project configuration|Explicitly untrusted projects must have their trust setting updated first\.|WARNING:\s*(?:failed to clean up stale arg0|proceeding, even though we could not create PATH aliases))/i;

/**
 * Separate benign Codex stderr preamble warnings (such as untrusted-config notice or Windows arg0 PATH alias warning)
 * from the actual failure message so user-facing error cards stay focused and actionable.
 */
export function formatCodexFailureMessage(rawStderr: string, exitCode: number | null): string {
  const lines = rawStderr
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) {
    return `codex 进程异常退出 (code=${exitCode})`;
  }

  const sawUntrustedCfg = lines.some((l) => CODEX_UNTRUSTED_CFG_RE.test(l));
  const coreLines = lines.filter((l) => !CODEX_BENIGN_WARNING_RE.test(l));

  if (coreLines.length > 0) {
    const base = coreLines.join('\n');
    return sawUntrustedCfg
      ? `${base}\n[提示：当前目录尚未信任，项目内 .codex/hooks.json 已自动回退为收尾接力；如需消除此提示并开启步间 Hook，请执行 codex exec --trust --skip-git-repo-check "ok"]`
      : base;
  }

  return lines.join('\n');
}
