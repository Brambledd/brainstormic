import type {
  AdapterHealth,
  AdapterKind,
  AgentAdapter,
  AgentConfig,
  BrainstormConfig,
  ReasoningEffort,
} from '../core/types.js';
import { AgyAdapter } from './agy.js';
import { AnthropicApiAdapter } from './anthropic-api.js';
import { ClaudeAdapter } from './claude.js';
import { DshAdapter } from './dsh.js';
import { CodexAdapter } from './codex.js';
import { CustomCliAdapter } from './custom-cli.js';
import { GeminiAdapter } from './gemini.js';
import { OpenAiApiAdapter } from './openai-api.js';
import { locateCommandPath } from './process.js';

/** Apply only to fresh defaults. Saved choices always win. */
export function detectLocalAgents(config: BrainstormConfig): void {
  for (const agent of config.agents) {
    agent.enabled = Boolean(locateCommandPath(agent.command ?? agent.adapter));
  }
}

export interface ProviderTemplate {
  readonly id: string;
  readonly category: 'cli' | 'api';
  readonly adapter: AdapterKind;
  readonly label: string;
  readonly badge: string;
  readonly description: string;
  readonly defaultCommand?: string;
  readonly defaultBaseUrl?: string;
  readonly defaultModel?: string;
  readonly modelOptions?: readonly string[];
  readonly effortOptions?: readonly ReasoningEffort[];
  readonly defaultAvatar: string;
  readonly defaultColor: string;
  readonly suggestedId: string;
  readonly suggestedName: string;
  readonly suggestedAliases: readonly string[];
  readonly suggestedRole: string;
  readonly extraArgsHint?: string;
  readonly apiKeyEnvHint?: string;
  readonly installHint?: string;
}

export const EFFORT_OPTIONS_BY_ADAPTER: Record<AdapterKind, readonly ReasoningEffort[]> = {
  claude: ['auto', 'low', 'medium', 'high', 'max'],
  codex: ['auto', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
  dsh: ['auto'],
  gemini: ['auto'],
  agy: ['auto', 'none', 'low', 'medium', 'high', 'xhigh', 'max'],
  'custom-cli': ['auto'],
  'openai-api': ['auto', 'low', 'medium', 'high'],
  'anthropic-api': ['auto', 'none', 'low', 'medium', 'high', 'max'],
};

export const PROVIDER_TEMPLATES: readonly ProviderTemplate[] = [
  // ── Local Agent CLIs ────────────────────────────────────────────────────
  {
    id: 'tpl-claude',
    category: 'cli',
    adapter: 'claude',
    label: 'Claude Code CLI',
    badge: 'LOCAL CLI',
    description: '复用本机 Claude Code 订阅与工具能力（支持流式思考与 --effort 调节）',
    defaultCommand: 'claude',
    defaultModel: 'claude-opus-4-6',
    modelOptions: ['claude-opus-4-6', 'claude-sonnet-4-6', 'claude-haiku-4-5'],
    effortOptions: EFFORT_OPTIONS_BY_ADAPTER.claude,
    defaultAvatar: '🐱',
    defaultColor: '#22d3ee',
    suggestedId: 'claude',
    suggestedName: 'Claude',
    suggestedAliases: ['@claude', '@opus'],
    suggestedRole: '系统架构与第一性原理分析，擅长拆解问题本质、识别隐含前提和长期演进成本',
    installHint: 'npm install -g @anthropic-ai/claude-code',
  },
  {
    id: 'tpl-dsh',
    category: 'cli',
    adapter: 'dsh',
    label: 'DeepSeek Harness (DSH)',
    badge: 'LOCAL CLI',
    description: '通过本机 dsh 使用 DeepSeek 或 OpenAI 兼容服务，支持工具、步间纸条和续聊',
    defaultCommand: 'dsh',
    defaultModel: 'deepseek-flash',
    modelOptions: ['deepseek-flash', 'deepseek-v4-pro'],
    effortOptions: EFFORT_OPTIONS_BY_ADAPTER.dsh,
    apiKeyEnvHint: 'env:DEEPSEEK_API_KEY',
    defaultAvatar: 'DS',
    defaultColor: '#597ca5',
    suggestedId: 'dsh',
    suggestedName: 'DSH',
    suggestedAliases: ['@dsh'],
    suggestedRole: '独立验证方案、复现问题并给出可执行的改进建议',
    installHint: '请确认已安装 DeepSeek Harness (dsh)，或点击「浏览…」直接选择 dsh 可执行文件',
  },
  {
    id: 'tpl-codex',
    category: 'cli',
    adapter: 'codex',
    label: 'OpenAI Codex CLI',
    badge: 'LOCAL CLI',
    description: '复用本机 Codex CLI 与沙箱能力（支持推理摘要与工程代码审查）',
    defaultCommand: 'codex',
    defaultModel: 'gpt-6.3-astra',
    modelOptions: ['gpt-6.3-astra', 'gpt-5.3-codex', 'gpt-5.2-codex', 'o3', 'gpt-4.1'],
    effortOptions: EFFORT_OPTIONS_BY_ADAPTER.codex,
    defaultAvatar: '🦊',
    defaultColor: '#34d399',
    suggestedId: 'codex',
    suggestedName: 'Codex',
    suggestedAliases: ['@codex', '@gpt'],
    suggestedRole: '工程落地、边界条件与风险审查，擅长挑刺、找反例、评估实现复杂度与安全隐患',
    installHint: 'npm install -g @openai/codex',
  },
  {
    id: 'tpl-gemini',
    category: 'cli',
    adapter: 'gemini',
    label: 'Gemini CLI',
    badge: 'LOCAL CLI',
    description: '复用本机 Google Gemini CLI（擅长多角度发散与跨领域类比）',
    defaultCommand: 'gemini',
    defaultModel: 'gemini-2.5-pro',
    modelOptions: ['gemini-2.5-pro', 'gemini-2.5-flash'],
    effortOptions: EFFORT_OPTIONS_BY_ADAPTER.gemini,
    defaultAvatar: '🦉',
    defaultColor: '#a78bfa',
    suggestedId: 'gemini',
    suggestedName: 'Gemini',
    suggestedAliases: ['@gemini'],
    suggestedRole: '发散联想、产品体验与跨领域视角，擅长提出跳出框架的替代方案与用户视角洞察',
    installHint: 'npm install -g @google/gemini-cli',
  },
  {
    id: 'tpl-agy',
    category: 'cli',
    adapter: 'agy',
    label: 'AGY CLI',
    badge: 'LOCAL CLI',
    description: '复用本机 Antigravity CLI（支持 stream-json 双向协议与 --effort 调节）',
    defaultCommand: 'agy',
    defaultModel: 'gemini-4-neon',
    modelOptions: ['gemini-4-neon', 'gemini-4-hydrogen', 'gemini-3.1-pro'],
    effortOptions: EFFORT_OPTIONS_BY_ADAPTER.agy,
    defaultAvatar: '⚡',
    defaultColor: '#fbbf24',
    suggestedId: 'agy',
    suggestedName: 'AGY',
    suggestedAliases: ['@agy'],
    suggestedRole: '全栈协同与综合收敛，擅长把多方分歧整理成结构化取舍与可执行方案',
    installHint: '请确认已安装 Antigravity CLI (agy)，或点击「浏览…」直接选择 agy 可执行文件',
  },
  {
    id: 'tpl-custom-cli',
    category: 'cli',
    adapter: 'custom-cli',
    label: '自定义本地 CLI',
    badge: 'GENERIC CLI',
    description: '接入任意本地命令（如 opencode、kimi、ollama run、自定义脚本；支持 stdin 或 {prompt}）',
    defaultCommand: '',
    effortOptions: EFFORT_OPTIONS_BY_ADAPTER['custom-cli'],
    defaultAvatar: '🤖',
    defaultColor: '#60a5fa',
    suggestedId: 'custom-cli',
    suggestedName: 'CustomCLI',
    suggestedAliases: ['@cli'],
    suggestedRole: '独立专家视角，按你自定义的本地 CLI 工具或脚本参与讨论',
    extraArgsHint: '例：run --model deepseek-r1（留空则通过 stdin 传入 prompt）',
    installHint: '可输入命令名，或点击「浏览…」选择本机可执行文件（.exe / .cmd / .bat / 脚本）',
  },

  // ── Direct HTTP APIs ────────────────────────────────────────────────────
  {
    id: 'tpl-deepseek',
    category: 'api',
    adapter: 'openai-api',
    label: 'DeepSeek API',
    badge: 'HTTP API',
    description: '直连 DeepSeek（支持 deepseek-reasoner 思考过程实时流式展示）',
    defaultBaseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-reasoner',
    modelOptions: ['deepseek-reasoner', 'deepseek-chat'],
    effortOptions: EFFORT_OPTIONS_BY_ADAPTER['openai-api'],
    defaultAvatar: '🐋',
    defaultColor: '#38bdf8',
    suggestedId: 'deepseek',
    suggestedName: 'DeepSeek',
    suggestedAliases: ['@deepseek', '@ds'],
    suggestedRole: '深度逻辑推演与反证专家，擅长严密推导与发现方案逻辑漏洞',
    apiKeyEnvHint: 'env:DEEPSEEK_API_KEY',
  },
  {
    id: 'tpl-openai-compat',
    category: 'api',
    adapter: 'openai-api',
    label: 'OpenAI 兼容 API',
    badge: 'HTTP API',
    description: '通吃 OpenAI / OpenRouter / 智谱 GLM / Kimi / Qwen / SiliconFlow / vLLM',
    defaultBaseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o',
    modelOptions: ['gpt-4o', 'o3-mini', 'glm-4-plus', 'qwen-max', 'moonshot-v1-auto'],
    effortOptions: EFFORT_OPTIONS_BY_ADAPTER['openai-api'],
    defaultAvatar: '🧠',
    defaultColor: '#10b981',
    suggestedId: 'openai-api',
    suggestedName: 'OpenAI',
    suggestedAliases: ['@openai'],
    suggestedRole: '通用架构与产品顾问，快速提供结构化方案对比',
    apiKeyEnvHint: 'env:OPENAI_API_KEY',
  },
  {
    id: 'tpl-ollama',
    category: 'api',
    adapter: 'openai-api',
    label: 'Ollama 本地模型',
    badge: 'LOCAL API',
    description: '零成本直连本机 Ollama OpenAI 兼容接口（无需 API Key）',
    defaultBaseUrl: 'http://127.0.0.1:11434/v1',
    defaultModel: 'qwen2.5:14b',
    modelOptions: ['qwen2.5:14b', 'deepseek-r1:14b', 'llama3.3:70b'],
    effortOptions: EFFORT_OPTIONS_BY_ADAPTER['openai-api'],
    defaultAvatar: '🦙',
    defaultColor: '#f472b6',
    suggestedId: 'ollama',
    suggestedName: 'Ollama',
    suggestedAliases: ['@ollama', '@local'],
    suggestedRole: '本机离线推理节点，保护敏感上下文并快速提供独立对照观点',
  },
  {
    id: 'tpl-anthropic-api',
    category: 'api',
    adapter: 'anthropic-api',
    label: 'Anthropic Messages API',
    badge: 'HTTP API',
    description: '直连原生 Claude API 或 Anthropic 协议中转站（支持流式思考与正文）',
    defaultBaseUrl: 'https://api.anthropic.com',
    defaultModel: 'claude-sonnet-4-5-20250929',
    modelOptions: ['claude-opus-4-6', 'claude-sonnet-4-5-20250929', 'claude-haiku-4-5-20251001'],
    effortOptions: EFFORT_OPTIONS_BY_ADAPTER['anthropic-api'],
    defaultAvatar: '🎭',
    defaultColor: '#fb923c',
    suggestedId: 'claude-api',
    suggestedName: 'ClaudeAPI',
    suggestedAliases: ['@claude-api'],
    suggestedRole: '严谨架构师与文本精炼专家，擅长拆解复杂权衡',
    apiKeyEnvHint: 'env:ANTHROPIC_API_KEY',
  },
];

export function createDefaultAdapters(): Map<AdapterKind, AgentAdapter> {
  const map = new Map<AdapterKind, AgentAdapter>();
  map.set('claude', new ClaudeAdapter());
  map.set('dsh', new DshAdapter());
  map.set('codex', new CodexAdapter());
  map.set('gemini', new GeminiAdapter());
  map.set('agy', new AgyAdapter());
  map.set('custom-cli', new CustomCliAdapter());
  map.set('openai-api', new OpenAiApiAdapter());
  map.set('anthropic-api', new AnthropicApiAdapter());
  return map;
}

export interface AgentDoctorReport {
  readonly agent: AgentConfig;
  readonly health: AdapterHealth;
}

export async function runDoctor(
  config: BrainstormConfig,
  adapters: ReadonlyMap<AdapterKind, AgentAdapter> = createDefaultAdapters(),
  cwd: string = process.cwd(),
): Promise<AgentDoctorReport[]> {
  return Promise.all(
    config.agents.map(async (agent) => {
      const adapter = adapters.get(agent.adapter);
      if (!adapter) {
        return {
          agent,
          health: { ok: false, error: `未知适配器类型：${agent.adapter}` },
        };
      }
      const health = await adapter.checkAvailable(agent.command ?? agent.adapter, agent, cwd);
      return { agent, health };
    }),
  );
}
