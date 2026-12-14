const supportsColor = process.stdout.isTTY && process.env.NO_COLOR === undefined;

function wrap(code: string, text: string): string {
  return supportsColor ? `\x1b[${code}m${text}\x1b[0m` : text;
}

export const ansi = {
  bold: (s: string) => wrap('1', s),
  dim: (s: string) => wrap('2', s),
  red: (s: string) => wrap('31', s),
  green: (s: string) => wrap('32', s),
  yellow: (s: string) => wrap('33', s),
  blue: (s: string) => wrap('34', s),
  magenta: (s: string) => wrap('35', s),
  cyan: (s: string) => wrap('36', s),
  gray: (s: string) => wrap('90', s),
};

const AGENT_COLORS: Record<string, (s: string) => string> = {
  claude: ansi.cyan,
  codex: ansi.green,
  gemini: ansi.magenta,
  agy: ansi.yellow,
};

export function colorAgent(agentId: string, text: string): string {
  const fn = AGENT_COLORS[agentId.toLowerCase()] ?? ansi.blue;
  return ansi.bold(fn(text));
}
