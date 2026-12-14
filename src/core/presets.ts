import type { AgentConfig } from './types.js';

export interface TeamPreset {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly roles: Record<string, string>;
}

/**
 * Assign preset roles across `agents` without letting multiple nodes on the same
 * adapter (or custom API/CLI ids) collapse onto identical roles:
 * 1. Enabled agents take priority over disabled ones so active seats stay distinct.
 * 2. Exact `agent.id` matches claim their slot first, then unclaimed `agent.adapter` slots.
 * 3. Remaining agents consume any unclaimed preset slots before rotating with a numbered
 *    perspective tag when a room has more agents than slots in the preset.
 */
export function assignPresetRoles(preset: TeamPreset, agents: AgentConfig[]): void {
  const slotEntries = Object.entries(preset.roles);
  if (slotEntries.length === 0) return;

  const enabled = agents.filter((a) => a.enabled);
  const disabled = agents.filter((a) => !a.enabled);
  const claimedSlots = new Set<string>();
  const assigned = new Map<AgentConfig, string>();
  const usedCounts = new Map<string, number>();

  const claim = (agent: AgentConfig, role: string, slotKey?: string) => {
    if (slotKey) claimedSlots.add(slotKey);
    assigned.set(agent, role);
    usedCounts.set(role, (usedCounts.get(role) ?? 0) + 1);
  };

  let overflowIdx = 0;
  const assignGroup = (group: readonly AgentConfig[]) => {
    // Pass 1: exact id match
    for (const agent of group) {
      if (agent.id in preset.roles && !claimedSlots.has(agent.id)) {
        claim(agent, preset.roles[agent.id]!, agent.id);
      }
    }

    // Pass 2: primary adapter match (only if that slot is still unclaimed)
    for (const agent of group) {
      if (assigned.has(agent)) continue;
      if (agent.adapter in preset.roles && !claimedSlots.has(agent.adapter)) {
        claim(agent, preset.roles[agent.adapter]!, agent.adapter);
      }
    }

    // Pass 3: distribute remaining unclaimed slots, then rotate with a perspective index
    for (const agent of group) {
      if (assigned.has(agent)) continue;
      const unclaimedEntry = slotEntries.find(([key]) => !claimedSlots.has(key));
      if (unclaimedEntry) {
        claim(agent, unclaimedEntry[1], unclaimedEntry[0]);
      } else {
        const baseRole = slotEntries[overflowIdx % slotEntries.length]![1];
        overflowIdx += 1;
        const count = (usedCounts.get(baseRole) ?? 0) + 1;
        usedCounts.set(baseRole, count);
        assigned.set(agent, count > 1 ? `${baseRole}（独立交叉视角 #${count}）` : baseRole);
      }
    }
  };

  // Enabled agents get first claim on distinct primary slots before disabled agents.
  assignGroup(enabled);
  assignGroup(disabled);

  for (const agent of agents) {
    const nextRole = assigned.get(agent);
    if (nextRole) {
      agent.role = nextRole;
    }
  }
}

export const TEAM_PRESETS: readonly TeamPreset[] = [
  {
    id: 'balanced',
    name: '均衡脑暴（默认）',
    description: '架构分析 + 工程审查 + 发散创意 + 全栈综合',
    roles: {
      claude: '系统架构与第一性原理分析，擅长拆解问题本质、识别隐含前提和长期演进成本',
      codex: '工程落地、边界条件与风险审查，擅长挑刺、找反例、评估实现复杂度与安全隐患',
      gemini: '发散联想、产品体验与跨领域视角，擅长提出跳出框架的替代方案与用户视角洞察',
      agy: '全栈协同与综合收敛，擅长把多方分歧整理成结构化取舍与可执行方案',
    },
  },
  {
    id: 'arch-review',
    name: '架构与代码评审',
    description: '专注耦合度、并发安全、性能瓶颈与可测试性',
    roles: {
      claude: '系统边界与数据流架构师：审视模块职责划分、单点真相源与长期可维护性',
      codex: '并发安全与缺陷猎手：专注竞态条件、错误处理、资源泄漏、边界 case 与安全漏洞',
      gemini: 'DX 与简化倡导者：识别过度设计与不必要的抽象，提出更简洁优雅的替代结构',
      agy: '发布门禁与验证官：核对测试覆盖、向后兼容性、迁移风险与最小验证清单',
    },
  },
  {
    id: 'red-blue',
    name: '红蓝对抗辩论',
    description: '正方建构 vs 反方拆台 vs 极端场景压力测试',
    roles: {
      claude: '蓝方主建构师：提出并捍卫最自洽的核心方案，明确前提与收益',
      codex: '红方攻击手：专门寻找方案在极端负载、故障恢复和恶意输入下的致命漏洞',
      gemini: '第三方破局者：跳出红蓝二元对立，提出完全不同维度的第三条路线',
      agy: '仲裁记录官：不偏袒任何一方，客观记录攻防胜负、未决风险与最终裁决条件',
    },
  },
  {
    id: 'product-ideation',
    name: '产品与创意发散',
    description: '用户痛点挖掘 + MVP 裁剪 + 商业与增长视角',
    roles: {
      claude: '问题定义专家：深挖真实用户痛点、核心价值主张与伪需求甄别',
      codex: 'MVP 裁剪官：用最低工程成本验证核心假设，坚决砍掉非必要复杂度',
      gemini: '产品体验与增长设计师：构思惊艳的交互细节、传播钩子与差异化体验',
      agy: '产品路线图统筹：串联短期 MVP、中期迭代节奏与关键验证指标',
    },
  },
];
