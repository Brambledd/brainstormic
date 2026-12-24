import { evidenceCollector } from './verification-evidence.js';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { killProcessTree } from '../adapters/process.js';
import type { VerificationReport, VerifierConfig } from './types.js';

export interface ResolvedVerifier extends VerifierConfig {
  readonly source: 'config' | 'auto';
}

const DEFAULT_VERIFIER_TIMEOUT_MS = 90_000;
const MAX_CAPTURE_BYTES = 128 * 1024;
const MAX_EXCERPT_CHARS = 3000;

function detectNodeRunner(cwd: string): 'pnpm' | 'yarn' | 'npm run' {
  if (existsSync(join(cwd, 'pnpm-lock.yaml'))) return 'pnpm';
  if (existsSync(join(cwd, 'yarn.lock'))) return 'yarn';
  return 'npm run';
}

const CANDIDATE_SCRIPTS: ReadonlyArray<{
  readonly script: string;
  readonly id: string;
  readonly name: string;
  readonly readOnly: boolean;
}> = [
  { script: 'typecheck', id: 'typecheck', name: '类型检查 (typecheck)', readOnly: true },
  { script: 'check:web', id: 'check:web', name: '前端语法检查 (check:web)', readOnly: true },
  { script: 'lint', id: 'lint', name: '代码规范检查 (lint)', readOnly: true },
  { script: 'test', id: 'test', name: '单元测试 (test)', readOnly: true },
  { script: 'verify:quick', id: 'verify:quick', name: '快速检查 (L0)', readOnly: true },
  { script: 'verify:unit', id: 'verify:unit', name: '定向测试 (L1)', readOnly: true },
  { script: 'verify:changed', id: 'verify:changed', name: '变更验收 (L2)', readOnly: true },
  { script: 'verify:failed', id: 'verify:failed', name: '复测失败项', readOnly: true },
  { script: 'verify', id: 'verify', name: '全量验收 (L3)', readOnly: true },
  { script: 'build', id: 'build', name: '构建检查 (build)', readOnly: false },
];

export function discoverDefaultVerifiers(cwd: string): VerifierConfig[] {
  const found: VerifierConfig[] = [];

  const pkgPath = join(cwd, 'package.json');
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8')) as { scripts?: Record<string, unknown> };
      const scripts = pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
      const runner = detectNodeRunner(cwd);
      for (const item of CANDIDATE_SCRIPTS) {
        // Other projects may use "verify" for arbitrary work. Only advertise the
        // levels supplied by this runner under these names.
        if (item.script.startsWith('verify') &&
            scripts[item.script] !== `node scripts/verify.mjs ${item.script.split(':')[1] ?? 'full'}`) continue;
        if (typeof scripts[item.script] === 'string' && scripts[item.script]) {
          found.push({
            id: item.id,
            name: item.name,
            command: runner === 'npm run' ? `npm run ${item.script}` : `${runner} ${item.script}`,
            readOnly: item.readOnly,
            timeoutMs: item.script === 'test' ? 300_000
              : item.script.startsWith('verify') ? 900_000 : DEFAULT_VERIFIER_TIMEOUT_MS,
          });
        }
      }
    } catch {
      // Ignore invalid package.json
    }
  }

  if (existsSync(join(cwd, 'Cargo.toml'))) {
    found.push(
      { id: 'cargo-check', name: 'Cargo 检查', command: 'cargo check', readOnly: true, timeoutMs: DEFAULT_VERIFIER_TIMEOUT_MS },
      { id: 'cargo-test', name: 'Cargo 测试', command: 'cargo test', readOnly: true, timeoutMs: DEFAULT_VERIFIER_TIMEOUT_MS },
    );
  }

  if (existsSync(join(cwd, 'pyproject.toml')) && !found.some((v) => v.id === 'pytest')) {
    found.push({ id: 'pytest', name: 'Pytest 测试', command: 'pytest', readOnly: true, timeoutMs: DEFAULT_VERIFIER_TIMEOUT_MS });
  }

  return found;
}

export function resolveAvailableVerifiers(
  cwd: string,
  configured?: readonly VerifierConfig[],
): ResolvedVerifier[] {
  const result: ResolvedVerifier[] = [];
  const seen = new Set<string>();

  for (const v of configured ?? []) {
    if (!v.id || !v.command || seen.has(v.id)) continue;
    seen.add(v.id);
    result.push({ ...v, source: 'config' });
  }

  for (const v of discoverDefaultVerifiers(cwd)) {
    if (seen.has(v.id)) continue;
    seen.add(v.id);
    result.push({ ...v, source: 'auto' });
  }

  return result;
}

export function clipVerificationOutput(raw: string, maxChars = MAX_EXCERPT_CHARS): string {
  const normalized = raw.replace(/\r\n/g, '\n').trim();
  if (!normalized) return '（无终端输出）';
  if (normalized.length <= maxChars) return normalized;
  const marker = '\n...[中间输出已省略]...\n';
  const avail = Math.max(100, maxChars - marker.length);
  const head = Math.floor(avail * 0.25);
  const tail = avail - head;
  return `${normalized.slice(0, head).trimEnd()}${marker}${normalized.slice(normalized.length - tail).trimStart()}`;
}

export function formatVerificationMessageMarkdown(report: VerificationReport): string {
  const statusTag = report.ok ? '✅ 验证通过' : report.timedOut ? '⏱️ 验证超时' : '❌ 验证失败';
  const concurrentTag = report.hadConcurrentWriters ? ' · [验证时目录有并行任务]' : '';
  const staleTag = report.stale ? ' · [STALE 已过时]' : '';
  return [
    `**[${statusTag}${concurrentTag}${staleTag}] ${report.name}** (\`${report.command}\`) · ${report.summary}`,
    '',
    ...(report.evidence?.metrics ?? []).map(m => '- ' + m.name + ' = ' + m.value + (m.unit || '')),
    ...(report.evidence?.checks ?? []).map(c => (c.ok ? '- ✓ ' : '- ✗ ') + c.name + (c.detail ? ' · ' + c.detail : '')),
    ...(report.evidence?.artifacts ?? []).map(a => '- 附件 ' + a.path),
    '```text',
    report.outputExcerpt,
    '```',
  ].join('\n');
}

export async function runVerifierCommand(
  cwd: string,
  verifier: VerifierConfig,
  externalSignal?: AbortSignal,
): Promise<VerificationReport> {
  const timeoutMs = verifier.timeoutMs ?? DEFAULT_VERIFIER_TIMEOUT_MS;
  const startedAt = Date.now();

  const child = spawn(verifier.command, {
    cwd,
    env: process.env,
    shell: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  let outputBuf = '';
  const appendChunk = (chunk: Buffer | string) => {
    const str = typeof chunk === 'string' ? chunk : chunk.toString('utf-8');
    outputBuf += str;
    if (outputBuf.length > MAX_CAPTURE_BYTES) {
      outputBuf = outputBuf.slice(outputBuf.length - MAX_CAPTURE_BYTES);
    }
  };
  const collector = evidenceCollector(cwd);
  child.stdout?.setEncoding('utf8').on('data', (text: string) => {
    collector.push(text);
    appendChunk(text);
  });
  child.stderr?.on('data', appendChunk);

  let timedOut = false;
  let timer: NodeJS.Timeout | undefined;
  const onAbort = () => killProcessTree(child);

  if (externalSignal?.aborted) {
    killProcessTree(child);
  } else {
    externalSignal?.addEventListener('abort', onAbort, { once: true });
  }

  if (timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child);
    }, timeoutMs);
    timer.unref();
  }

  const exitCode = await new Promise<number | null>((resolve) => {
    let settled = false;
    let exitedCode: number | null = null;
    let forceCloseTimer: NodeJS.Timeout | undefined;
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      if (forceCloseTimer) clearTimeout(forceCloseTimer);
      resolve(code);
    };
    child.once('error', (err) => {
      appendChunk(`\n[spawn error] ${err.message}\n`);
      finish(1);
    });
    child.once('close', (code) => finish(code));
    child.once('exit', (code) => {
      exitedCode = code;
      if (timedOut || externalSignal?.aborted) {
        forceCloseTimer = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish(exitedCode);
        }, 300);
        forceCloseTimer.unref();
      }
    });
  });

  if (timer) clearTimeout(timer);
  externalSignal?.removeEventListener('abort', onAbort);

  const durationMs = Math.max(0, Date.now() - startedAt);
  const secLabel = `${(durationMs / 1000).toFixed(1)}s`;
  const evidence = collector.finish();
  const failedCheck = evidence?.checks?.some(c => !c.ok);
  const ok = !failedCheck && !timedOut && !externalSignal?.aborted && exitCode === 0;
  const summary = ok
    ? `通过 (${secLabel})`
    : timedOut
      ? `超时 (${Math.round(timeoutMs / 1000)}s)`
      : externalSignal?.aborted
        ? `已中止 (${secLabel})`
        : failedCheck && exitCode === 0 ? `检查项未通过 (${secLabel})`
        : `失败 (exit ${exitCode ?? 'null'}, ${secLabel})`;

  return {
    id: randomUUID(),
    verifierId: verifier.id,
    name: verifier.name,
    command: verifier.command,
    ok,
    exitCode,
    ...(timedOut ? { timedOut: true } : {}),
    durationMs,
    executedAt: Date.now(),
    summary,
    ...(evidence ? { evidence } : {}),
    outputExcerpt: clipVerificationOutput(evidence ? outputBuf.replace(/^(?:BRAIN)?STORMIC_EVIDENCE_JSON:.*$/gm, '') : outputBuf),
  };
}
