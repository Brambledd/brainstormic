import { resolveSecretValue } from '../core/config.js';
import type { AgentConfig } from '../core/types.js';

/** Validate before saving or spawning. Never silently route a missing credential to a logged-in account. */
export function validateCliProvider(agent: Partial<AgentConfig>): void {
  const { adapter, apiBaseUrl, model, apiKey } = agent;
  if (adapter !== 'dsh' && adapter !== 'claude') return;
  if (adapter === 'dsh' && agent.extraArgs?.length) throw new Error('DSH 的启动参数由讨论室管理。');
  if (!apiBaseUrl && !apiKey) return;
  if (apiKey?.includes('••••')) throw new Error('请重新填写 API Key。');
  if (apiBaseUrl) {
    let url: URL;
    try { url = new URL(apiBaseUrl); } catch { throw new Error('请填写有效的 API 地址。'); }
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error('API 地址只支持 HTTP(S)，请移除账号、查询参数及片段。');
    }
    if (!model?.trim()) throw new Error('使用自定义 API 时需指定模型。');
  }
  if (adapter === 'claude' && !apiKey) throw new Error('Claude Code 自定义地址需单独配置 API Key。');
}

export function cliProviderKey(agent: Partial<AgentConfig>): string | undefined {
  validateCliProvider(agent);
  const key = resolveSecretValue(agent.apiKey);
  if (agent.apiKey && !key?.trim()) throw new Error('配置的 API Key 环境变量为空或不存在。');
  return key;
}

/** Keep runtime essentials and explicit overrides. Do not forward other members' keys. */
export function cliProviderEnv(agent: Partial<AgentConfig>): NodeJS.ProcessEnv {
  const allowed = /^(path|pathext|systemroot|windir|comspec|temp|tmp|tmpdir|programfiles(\(x86\))?|programdata|systemdrive|username|user|os|home|userprofile|appdata|localappdata|lang|lc_.*|shell|term|https?_proxy|no_proxy|node_extra_ca_certs|electron_run_as_node)$/i;
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => allowed.test(key))),
    ...agent.env,
  };
}
