import { state } from './state.js';

export const SWATCH_COLORS = [
  '#22d3ee', // cyan
  '#34d399', // emerald
  '#a78bfa', // violet
  '#fbbf24', // amber
  '#38bdf8', // sky
  '#f472b6', // pink
  '#60a5fa', // blue
  '#2dd4bf', // teal
  '#c084fc', // purple
  '#a3e635', // lime
  '#e879f9', // fuchsia
  '#818cf8', // indigo
];

const FALLBACK_LEGACY_COLORS = [
  '#38bdf8',
  '#c084fc',
  '#2dd4bf',
  '#a3e635',
  '#f472b6',
  '#818cf8',
  '#22d3ee',
  '#34d399',
];

const BUILTIN_VISUALS = {
  user: {
    id: 'user',
    name: 'You',
    handle: 'You',
    avatar: '',
    color: '#f97316',
    originalColor: '#f97316',
    colorAutoShifted: false,
    conflictWithName: '',
    deleted: false,
  },
  system: {
    id: 'system',
    name: 'System',
    handle: 'System',
    avatar: '',
    color: '#94a3b8',
    originalColor: '#94a3b8',
    colorAutoShifted: false,
    conflictWithName: '',
    deleted: false,
  },
};

function hashString(str) {
  let h = 2166136261;
  const s = String(str || '');
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function normalizeHex(hex) {
  const raw = String(hex || '').trim().toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(raw)) return raw;
  if (/^#[0-9a-f]{3}$/.test(raw)) {
    return `#${raw[1]}${raw[1]}${raw[2]}${raw[2]}${raw[3]}${raw[3]}`;
  }
  return '';
}

function hslToHex(h, s, l) {
  const sn = s / 100;
  const ln = l / 100;
  const k = (n) => (n + h / 30) % 12;
  const a = sn * Math.min(ln, 1 - ln);
  const f = (n) => ln - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  const toHex = (v) => Math.round(v * 255).toString(16).padStart(2, '0');
  return `#${toHex(f(0))}${toHex(f(8))}${toHex(f(4))}`;
}

function generateOverflowColor(index) {
  // Golden angle spread, skipping warm red/orange [0..36] and [342..360] to avoid clashing with user/error
  let hue = (index * 137.508 + 185) % 360;
  if (hue < 38 || hue > 340) {
    hue = (hue + 48) % 360;
  }
  return hslToHex(hue, 74, 64);
}

let cachedAgentsRef = null;
let cachedVisualMap = new Map();

export function resolveAllAgentVisuals(agents = state.config?.agents || []) {
  if (agents === cachedAgentsRef && cachedVisualMap.size === agents.length) {
    return cachedVisualMap;
  }

  const claimedByColor = new Map();
  const usedColors = new Set(['#f97316', '#ef4444']);

  // Pass 1: let the first owner of each valid color keep it
  for (const agent of agents) {
    if (!agent?.id) continue;
    const norm = normalizeHex(agent.color);
    if (norm && !claimedByColor.has(norm)) {
      claimedByColor.set(norm, agent);
      usedColors.add(norm);
    }
  }

  // Pass 2: resolve collisions or missing colors deterministically
  const map = new Map();
  let overflowIdx = 0;

  for (const agent of agents) {
    if (!agent?.id) continue;
    const norm = normalizeHex(agent.color);
    const owner = norm ? claimedByColor.get(norm) : null;
    const keepsOwn = Boolean(norm && owner?.id === agent.id);

    let resolvedColor = norm;
    let colorAutoShifted = false;
    let conflictWithName = '';

    if (!keepsOwn) {
      let picked = SWATCH_COLORS.find((hex) => !usedColors.has(hex.toLowerCase()));
      while (!picked) {
        const candidate = generateOverflowColor(overflowIdx++);
        if (!usedColors.has(candidate.toLowerCase())) {
          picked = candidate;
        }
      }
      resolvedColor = picked;
      usedColors.add(picked.toLowerCase());
      if (norm && owner) {
        colorAutoShifted = true;
        conflictWithName = owner.name || owner.id;
      }
    }

    const handle = agent.aliases?.[0] || `@${agent.id}`;
    map.set(agent.id, {
      id: agent.id,
      name: agent.name || agent.id,
      handle,
      avatar: agent.avatar || '',
      color: resolvedColor,
      originalColor: norm || resolvedColor,
      colorAutoShifted,
      conflictWithName,
      deleted: false,
    });
  }

  if (agents === state.config?.agents) {
    cachedAgentsRef = agents;
    cachedVisualMap = map;
  }
  return map;
}

export function invalidateVisualCache() {
  cachedAgentsRef = null;
  cachedVisualMap = new Map();
}

export function resolveAgentVisual(agentId, fallbackMeta = null) {
  const key = String(agentId || '');
  if (key === 'user') return BUILTIN_VISUALS.user;
  if (key === 'system') return BUILTIN_VISUALS.system;

  const map = resolveAllAgentVisuals();
  const hit = map.get(key);
  if (hit) return hit;

  const usedColors = new Set([...map.values()].map((v) => v.color.toLowerCase()));
  const startIdx = hashString(key) % FALLBACK_LEGACY_COLORS.length;
  let fallbackColor = FALLBACK_LEGACY_COLORS[startIdx];
  for (let i = 0; i < FALLBACK_LEGACY_COLORS.length; i += 1) {
    const candidate = FALLBACK_LEGACY_COLORS[(startIdx + i) % FALLBACK_LEGACY_COLORS.length];
    if (!usedColors.has(candidate.toLowerCase())) {
      fallbackColor = candidate;
      break;
    }
  }

  const name = fallbackMeta?.senderName || key || 'Unknown';
  return {
    id: key,
    name,
    handle: `@${key}`,
    avatar: fallbackMeta?.avatar || '',
    color: fallbackColor,
    originalColor: fallbackColor,
    colorAutoShifted: false,
    conflictWithName: '',
    deleted: true,
  };
}

export function resolveAgentDisplayName(agentId, fallbackName = '') {
  return resolveAgentVisual(agentId, fallbackName ? { senderName: fallbackName } : null).name;
}

export function resolveAgentHandle(agentId) {
  if (agentId === 'user') return 'You';
  if (agentId === 'system') return 'System';
  const agent = state.config?.agents?.find((a) => a.id === agentId);
  if (agent) return agent.aliases?.[0] || `@${agent.name || agent.id}`;
  return `@${agentId}`;
}

export function pickNextAvailableColor(preferredColor, agents = state.config?.agents || [], excludeAgentId = null) {
  const used = new Set();
  for (const a of agents) {
    if (!a || a.id === excludeAgentId) continue;
    const norm = normalizeHex(a.color);
    if (norm) used.add(norm);
  }
  const prefNorm = normalizeHex(preferredColor);
  if (prefNorm && !used.has(prefNorm)) return prefNorm;
  const free = SWATCH_COLORS.find((hex) => !used.has(hex.toLowerCase()));
  if (free) return free;
  return prefNorm || SWATCH_COLORS[0];
}

export function findColorConflictAgent(colorHex, agents = state.config?.agents || [], excludeAgentId = null) {
  const norm = normalizeHex(colorHex);
  if (!norm) return null;
  return agents.find((a) => a && a.id !== excludeAgentId && normalizeHex(a.color) === norm) || null;
}
