function clipUtf16(text, maxUnits) {
  const s = String(text || '');
  if (s.length <= maxUnits) return s;
  let cut = maxUnits;
  if (cut > 0) {
    const code = s.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  }
  return s.slice(0, cut);
}

export function normalizeRepoPath(relPath) {
  return String(relPath || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

const MAX_SUBJECT_LEN = 46;

const GENERIC_HEADING_RE =
  /^(?:验证结果|核心改动|核心交付|具体改动|主要改进|实测截图|实测界面截图|边界与限制|尚存边界与限制|尚存边界与生效说明|尚存边界|说明|总结|结论|概览|注意|新版界面|新版\s*Git\s*面板|先解释.*)$/i;

const STOP_SECTION_RE =
  /^(?:验证结果|实测|尚存边界|边界与限制|边界说明|生效说明|新版界面|附注|先解释)/i;

const FEATURE_SECTION_RE =
  /^(?:核心改动|核心交付|具体改动|主要改进|本次新增与改进|新增功能|修复内容|(?:发现了|修复了).{0,8}问题|\d+[.、]\s*\S+)/i;

// Lines that are genuinely in-flight status updates during multi-step tool execution
const IN_FLIGHT_PROGRESS_RE =
  /(?:正在(?:运行|后台|执行|等待|重新|检查|核查|定位|复现|收尾|测|单独|抓包|模拟|适配)|等待(?:执行|测试|推送)?结果|稍等|稍候|完成后(?:立即)?同步|随后(?:运行|跑)|接下来(?:补充|接入|继续|会|将|运行|核对|检查|把)|测试(?:已)?全部通过[，,]|回归(?:都)?已通过|截图已检查|超时上限|单独复跑|320px\s*下我把)/i;

const OPENING_PLAN_RE = /^(?:我会(?:先|把|按|让|继续|再)|我先(?:看|查|追|复现|核对)|我将|先(?:复现|查一下|看一眼)|我理解你的意思)/;

const PURE_DISCLAIMER_RE =
  /^(?:未修改.*任何文件|未向仓库|未提交|未重启|重启.*服务|刷新(?:前端)?页面即可|本次涉及后端接口|以上数字来自|以上耗时不包含|验证通过|验证结果|查看移动端|查看优化后|仅覆盖|全程仅使用)/i;

const VAGUE_SUMMARY_RE =
  /^(?:(?:确实)?有\s*Bug.*(?:修复|解决)了?|(?:两个|几个|上述|这些)?问题(?:都)?(?:已)?(?:优化|修复|解决|处理)了?|(?:已)?(?:完成)?(?:优化|修复|修改|更新|改动|实现|调整|重构|改造)(?:了)?(?:[，,].{0,16})?|改好了|搞定了|方案完成|全栈实现|done|fixed|updated)$/i;

function stripMarkdownInline(raw) {
  let s = String(raw || '');
  s = s.replace(/!\[[^\]]*\]\([^)]*\)/g, '');
  s = s.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  s = s.replace(/[*_`~]/g, '');
  s = s.replace(/^(?:@[a-zA-Z0-9_\u4e00-\u9fff-]+\s+)+/, '');
  return s.replace(/\s+/g, ' ').trim();
}

function stripNoisyParens(text, aggressive = false) {
  let s = String(text || '');
  const stripOne = (match, inner) => {
    const t = String(inner || '').trim();
    if (!t) return '';
    if (
      aggressive ||
      /\.(?:ts|js|mjs|cjs|tsx|jsx|css|html|json|md|jsonl)\b/i.test(t) ||
      /\/api\/|pnpm|vitest|e2e|Multi-Workspace|FULL AUTO|tsc|reg\.exe|stderr|stdout|PROXY|^P\d+/i.test(t) ||
      t.length >= 14
    ) {
      return '';
    }
    return match;
  };
  s = s.replace(/（([^）]*)）/g, stripOne);
  s = s.replace(/\(([^)]*)\)/g, stripOne);
  s = s.replace(/[（(]\s*[）)]/g, '');
  return s.replace(/\s+/g, ' ').trim();
}

function smartTrimLength(text, maxLen = MAX_SUBJECT_LEN) {
  const s = String(text || '').trim().replace(/[。.;；:：,，、\s]+$/, '');
  if (s.length <= maxLen) return s;

  const seps = ['，', '；', '、', ',', ';', ' + ', ' · ', ' '];
  for (const sep of seps) {
    const idx = s.lastIndexOf(sep, maxLen);
    if (idx >= Math.max(10, Math.floor(maxLen * 0.45))) {
      return s.slice(0, idx).replace(/[。.;；:：,，、+·\s]+$/, '').trim();
    }
  }
  return `${clipUtf16(s, maxLen - 1).trimEnd()}…`;
}

function getFirstSentence(text) {
  const s = String(text || '').trim();
  const sent = /^(.{4,}?)(?:[。！？]|(?:\.|!|\?)(?:\s|$))/.exec(s);
  return (sent ? sent[1] : s).trim();
}

function normalizeLeadingVerb(s) {
  const doneMatch = /^完成(?:了)?\s*(.+)$/.exec(s);
  if (doneMatch) {
    const rest = doneMatch[1].trim();
    if (/^(?:修复|优化|改造|新增|添加|支持|实现|重构|升级|清理|移除|调整|补齐|修准|适配|接入)/.test(rest)) {
      return rest;
    }
    if (/(?:修复|改造|优化|适配|重构|升级|隔离|预填|清理)$/.test(rest)) {
      return rest;
    }
    return rest ? `实现${/^[A-Za-z0-9]/.test(rest) ? ' ' : ''}${rest}` : '';
  }
  const addMatch = /^补(?:上|齐)(?:了)?\s*(.+)$/.exec(s);
  if (addMatch) {
    const rest = addMatch[1].trim();
    return /^(?:新增|支持|修复|优化)/.test(rest) ? rest : `新增${/^[A-Za-z0-9]/.test(rest) ? ' ' : ''}${rest}`;
  }
  return s;
}

function condenseClause(rawLine, maxLen = MAX_SUBJECT_LEN, { aggressiveParens = false } = {}) {
  let s = stripMarkdownInline(rawLine);
  if (!s) return '';
  s = s.replace(/^#{1,6}\s+/, '').replace(/^>\s*/, '').replace(/^(?:[-*+•]|\d+[.、)])\s+/, '').trim();
  if (!s || /^[-*_]{3,}$/.test(s) || /^\[![A-Z]+\]/i.test(s)) return '';

  s = getFirstSentence(s);

  // Strip stage prefixes like "P0 · "
  s = s.replace(/^(?:P\d+(?:\s*[+＋/]\s*P\d+)?)\s*[·:：\-—]\s*/i, '');

  // Strip conversational & report lead-ins
  s = s
    .replace(/^(?:好的|收到|是的|结论先说|结论|总结|小结)[，,：:\s]*/i, '')
    .replace(/^(?:已|已经|现已|本次已?|我已(?:直接)?)\s*按(?:照)?[^，。：]*?(?:方案|约束|要求|决策|建议|准则|规划)[的\s]*/i, '')
    .replace(/^(?:我已(?:直接)?|我们已(?:经)?|本次(?:已)?|现已|已经|已)(?:经)?\s*/, '')
    .replace(/^直接\s*/, '');

  // Strip trailing process, verification, or call-to-action tails
  s = s
    .replace(/(?:，|,|；|;)\s*(?:并(?:在[^，。]*?前提下|按[^，。]*?)?(?:通过|补齐|运行|完成|同步|进入|附)|正在|接下来|随后|请打开|现在|目前|全程|未向|不修改|不污染|无需|彻底).*$/, '')
    .replace(/(?:，|,)?\s*重点解决(?:了)?/, '，解决')
    .replace(/(?:的)?(?:全栈(?:实现|落地)|全部(?:六步|五步|四步|三步)?落地实施|落地实施|全量验证|完整验证|自动化测试|文档更新|回归测试)(?:[与、和及][^，。]*)?$/, '')
    .replace(/(?:的)?(?:能力|方案)(?:实现|落地)?$/, '')
    .replace(/[「」]/g, '');

  s = stripNoisyParens(s, aggressiveParens);
  s = s.replace(/[。.;；:：,，、\s]+$/, '').trim();
  s = normalizeLeadingVerb(s);

  // Avoid awkward "实现 Git 面板改造" -> "改造 Git 面板"
  s = s.replace(/^实现\s*(.+?)改造([，,].*)?$/, '改造 $1$2');
  s = s.replace(/\s+/g, ' ').trim();

  if (!s || GENERIC_HEADING_RE.test(s)) return '';
  return smartTrimLength(s, maxLen);
}

function extractFinalLineFeature(rawLine) {
  const firstSentRaw = getFirstSentence(rawLine);
  // Check paired bold phrases like "完成 **Commit（...）** 与 **Push（...）** 功能的全栈实现"
  const pairedBold = /(?:完成|补上|补齐|新增|实现|修复|优化|改造|支持)\s*\*\*([^*]{2,36})\*\*\s*([与和及])\s*\*\*([^*]{2,36})\*\*/.exec(
    firstSentRaw,
  );
  if (pairedBold) {
    const a = stripNoisyParens(stripMarkdownInline(pairedBold[1]), true);
    const b = stripNoisyParens(stripMarkdownInline(pairedBold[3]), true);
    if (a && b && !/^P\d+/i.test(a)) {
      return smartTrimLength(`新增 ${a} 与 ${b} 功能`, MAX_SUBJECT_LEN);
    }
  }

  // Single matched **...** or 「...」 after deliverable verb
  const singleBold = /(?:完成|补上|补齐|新增|实现|修复|优化|改造|支持)\s*(?:\*\*([^*]{4,48})\*\*|「([^」]{4,48})」)/.exec(
    firstSentRaw,
  );
  if (singleBold) {
    let phrase = stripNoisyParens(stripMarkdownInline(singleBold[1] || singleBold[2]), true);
    phrase = phrase.replace(/[「」]/g, '').replace(/^(?:P\d+(?:\s*[+＋/]\s*P\d+)?)\s*[·:：\-—]?\s*/i, '').trim();
    if (phrase && !/^P\d+/i.test(phrase) && phrase.length >= 4) {
      const hasVerb = /(?:新增|添加|修复|修准|优化|改造|适配|实现|支持|重构|升级|隔离|预填|清理|移除|生成|同步|接入)/.test(
        phrase,
      );
      const full = hasVerb ? phrase : `实现${/^[A-Za-z0-9]/.test(phrase) ? ' ' : ''}${phrase}`;
      return smartTrimLength(full, MAX_SUBJECT_LEN);
    }
  }

  return condenseClause(firstSentRaw, MAX_SUBJECT_LEN, { aggressiveParens: true });
}

function extractFeatureHeadings(lines) {
  const items = [];
  let inFeatureZone = false;
  let isProblemZone = false;
  let stopped = false;

  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed) continue;

    const hMatch = /^#{2,4}\s+(.+)$/.exec(trimmed);
    if (hMatch) {
      const heading = stripMarkdownInline(hMatch[1]);
      if (STOP_SECTION_RE.test(heading)) {
        stopped = true;
        inFeatureZone = false;
        isProblemZone = false;
        continue;
      }
      if (FEATURE_SECTION_RE.test(heading)) {
        inFeatureZone = true;
        isProblemZone = /问题/.test(heading);
        if (/^\d+[.、]\s*\S+/.test(heading)) {
          const c = condenseClause(heading, 22, { aggressiveParens: true });
          if (c && !VAGUE_SUMMARY_RE.test(c)) items.push(c);
        }
      } else {
        inFeatureZone = false;
        isProblemZone = false;
      }
      continue;
    }

    if (stopped) continue;

    if (inFeatureZone) {
      const topItem =
        /^(?:\d+[.)]|[-*+•])\s+\*\*([^*]{3,60})\*\*/.exec(trimmed) ||
        /^\*\*\d+[.、)]\s*([^*]{3,60})\*\*$/.exec(trimmed);
      if (topItem && !/^\s{2,}/.test(raw)) {
        const primaryPart = topItem[1].split(/\s+[+＋]\s+/)[0] || topItem[1];
        let cleaned = condenseClause(primaryPart, 22, { aggressiveParens: true });
        if (cleaned && isProblemZone && !/^(?:修复|解决|优化|处理)/.test(cleaned)) {
          cleaned = `修复${cleaned}`;
        }
        if (cleaned && !VAGUE_SUMMARY_RE.test(cleaned) && !IN_FLIGHT_PROGRESS_RE.test(cleaned)) {
          items.push(cleaned);
        }
      }
    }
  }

  return [...new Set(items)];
}

function combineFeatureItems(items, maxLen = MAX_SUBJECT_LEN) {
  if (!items.length) return '';
  if (items.length === 1) return smartTrimLength(items[0], maxLen);
  const first = items[0];
  let second = items[1];
  const sharedVerb = /^(修复|新增|优化|支持|清理|更新)/.exec(first)?.[1];
  if (sharedVerb && second.startsWith(sharedVerb) && second.length > sharedVerb.length + 2) {
    second = second.slice(sharedVerb.length);
  }
  const hasConjunction = /[与和及]/.test(first) || /[与和及]/.test(second);
  const joined = hasConjunction ? `${first}，${second}` : `${first}与${second}`;
  if (joined.length <= maxLen) return joined;
  return smartTrimLength(first, maxLen);
}

function condenseUserPrompt(rawPrompt) {
  let s = stripMarkdownInline(rawPrompt);
  if (!s) return '';
  if (/^(?:确认|好|好的|可以|同意|行|按方案|按默认|直接开工|继续|根据你的建议)/.test(s) && s.length < 28) {
    return '';
  }
  // Never turn conversational troubleshooting questions into commit titles
  if (/(?:进行到哪里|为什么|怎么(?:一点|会|老|还是)|是不是|有没有|什么原因)/.test(s)) {
    return '';
  }
  s = s
    .replace(/^(?:请|麻烦|帮我|请帮我|你能|你可以|我希望|我需要|我们(?:需要|应该|能否)|现在(?:我们的)?)\s*/g, '')
    .replace(/[？?！!。]+$/, '')
    .replace(/(?:，|,)?\s*(?:你能理解吗|可以吗|吗|吧|呢)$/, '')
    .trim();
  if (s.length < 4) return '';
  return smartTrimLength(s, MAX_SUBJECT_LEN);
}

export function extractTurnFeatureSummary(rawContent, fallbackPrompt = '') {
  const withoutCode = String(rawContent || '').replace(/```[\s\S]*?```/g, '\n');
  const lines = withoutCode.split(/\r?\n/);

  // 1. Collect preamble lines before the first section heading (### / ##)
  const preambleRaw = [];
  for (const line of lines) {
    const t = line.trim();
    if (/^#{2,4}\s+/.test(t)) break;
    if (!t || /^[-*_]{3,}$/.test(t) || /^!\[/.test(t)) continue;
    preambleRaw.push(t);
  }

  const featureHeadings = extractFeatureHeadings(lines);

  // Filter out intermediate progress updates, opening plans, and pure disclaimers
  const finalCandidates = preambleRaw.filter((line) => {
    const plain = stripMarkdownInline(line);
    if (plain.length < 4) return false;
    if (/^[-*+•]\s+/.test(line)) return false;
    if (IN_FLIGHT_PROGRESS_RE.test(plain)) return false;
    if (OPENING_PLAN_RE.test(plain)) return false;
    if (PURE_DISCLAIMER_RE.test(plain)) return false;
    return true;
  });

  // 2. Inspect ONLY the final summary line in the preamble.
  // If the final summary is vague (e.g. "两个问题都已优化"), do NOT walk back into earlier
  // intermediate progress chatter; fall straight through to structured feature headings/bullets.
  if (finalCandidates.length > 0) {
    const lastLine = finalCandidates[finalCandidates.length - 1];
    const extracted = extractFinalLineFeature(lastLine);
    if (extracted && !VAGUE_SUMMARY_RE.test(extracted) && !/^P\d+/i.test(extracted)) {
      if (extracted.length < 8 && featureHeadings.length > 0) {
        return combineFeatureItems(featureHeadings);
      }
      return extracted;
    }
  }

  // 3. Structured feature headings (e.g. "### 1. 修复文字遮挡" + "### 2. 加速添加工作区", or P0/P1 items)
  if (featureHeadings.length > 0) {
    return combineFeatureItems(featureHeadings);
  }

  // 4. Top-level bold bullets right after preamble (e.g. "- **添加工作区**：...")
  const bulletTopics = [];
  for (const line of preambleRaw) {
    const m = /^[-*+•]\s+\*\*([^*]{2,28})\*\*/.exec(line);
    if (m) {
      const topic = condenseClause(m[1], 18, { aggressiveParens: true });
      if (topic && !VAGUE_SUMMARY_RE.test(topic)) bulletTopics.push(topic);
    }
  }
  if (bulletTopics.length > 0) {
    return smartTrimLength(`优化${combineFeatureItems(bulletTopics, MAX_SUBJECT_LEN - 2)}`, MAX_SUBJECT_LEN);
  }

  // 5. Triggering user request
  const fromPrompt = condenseUserPrompt(fallbackPrompt);
  if (fromPrompt) return fromPrompt;

  // 6. Last resort: clean last preamble line
  for (let i = preambleRaw.length - 1; i >= 0; i -= 1) {
    const c = condenseClause(preambleRaw[i], MAX_SUBJECT_LEN, { aggressiveParens: true });
    if (c && !VAGUE_SUMMARY_RE.test(c)) return c;
  }
  return '';
}

const AREA_RULES = [
  { re: /^(?:src\/core\/git\/|src\/web\/git\.ts$|src\/web\/public\/modules\/git-)/i, label: 'Git 功能' },
  { re: /^(?:src\/web\/workspace-|src\/web\/public\/modules\/workspaces\.js$)/i, label: '多工作区' },
  { re: /^src\/adapters\//i, label: '模型适配器' },
  { re: /^(?:src\/core\/hooks\.ts$|scripts\/inbox-hook\.mjs$)/i, label: '步间 Hook' },
  { re: /^src\/core\/checkpoint\.ts$/i, label: '回合检查点' },
  { re: /^src\/core\/memory\.ts$/i, label: '项目记忆' },
  { re: /^src\/core\//i, label: '讨论室核心' },
  { re: /^src\/web\/public\//i, label: 'Web 界面' },
  { re: /^src\/web\//i, label: 'Web 服务' },
  { re: /^src\/cli\//i, label: 'CLI 终端' },
  { re: /^(?:tests\/|scripts\/e2e)/i, label: '自动化测试' },
  { re: /^(?:docs\/|[^/]+\.md$)/i, label: '项目文档' },
];

function classifyFileArea(relPath) {
  const norm = normalizeRepoPath(relPath);
  for (const rule of AREA_RULES) {
    if (rule.re.test(norm)) return rule.label;
  }
  const parts = norm.split('/').filter(Boolean);
  if (parts.length >= 2) {
    if ((parts[0] === 'packages' || parts[0] === 'apps' || parts[0] === 'src') && parts[1]) {
      return `${parts[1]} 模块`;
    }
    return `${parts[0]} 模块`;
  }
  const base = parts[0] || norm;
  return base.replace(/\.[^.]+$/, '') || base;
}

export function summarizeStagedFiles(files) {
  const list = Array.isArray(files) ? files : [];
  if (list.length === 0) return '';

  const allAdded = list.every((f) => f.kind === 'added');
  const allDeleted = list.every((f) => f.kind === 'deleted');
  const verb = allAdded ? '新增' : allDeleted ? '清理' : '更新';

  const areaCounts = new Map();
  for (const f of list) {
    const area = classifyFileArea(f.path);
    areaCounts.set(area, (areaCounts.get(area) || 0) + 1);
  }
  const secondaryAreas = new Set(['自动化测试', '项目文档']);
  const sortedAreas = [...areaCounts.entries()]
    .sort((a, b) => {
      const aSec = secondaryAreas.has(a[0]) ? 1 : 0;
      const bSec = secondaryAreas.has(b[0]) ? 1 : 0;
      if (aSec !== bSec) return aSec - bSec;
      return b[1] - a[1];
    })
    .map(([name]) => name);

  const primary = sortedAreas.slice(0, 2);
  if (primary.length === 1) {
    return smartTrimLength(`${verb}${/^[A-Za-z0-9]/.test(primary[0]) ? ' ' : ''}${primary[0]}`, MAX_SUBJECT_LEN);
  }
  return smartTrimLength(`${verb}${/^[A-Za-z0-9]/.test(primary[0]) ? ' ' : ''}${primary[0]}与${primary[1]}`, MAX_SUBJECT_LEN);
}

function getTurnTouchedFiles(msg) {
  const ws = msg?.meta?.workspaceChanges;
  if (!ws || !(ws.changedFiles > 0)) return [];
  if (ws.attribution === 'shared' || ws.attribution === 'unknown') return [];
  const files = [...(ws.added || []), ...(ws.modified || []), ...(ws.deleted || [])]
    .map(normalizeRepoPath)
    .filter(Boolean);
  return [...new Set(files)];
}

function findTriggeringUserPrompt(messages, turnIndex) {
  for (let i = turnIndex - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m?.role === 'user' && typeof m.content === 'string' && m.content.trim()) {
      return m.content;
    }
  }
  return '';
}

export function collectEditingTurnSummaries(messages, sinceTs = 0) {
  const list = Array.isArray(messages) ? messages : [];
  const entries = [];
  for (let i = 0; i < list.length; i += 1) {
    const m = list[i];
    if (!m || m.role === 'user') continue;
    const ws = m.meta?.workspaceChanges;
    if (!ws || !(ws.changedFiles > 0)) continue;
    if (ws.attribution === 'shared' || ws.attribution === 'unknown') continue;
    if (sinceTs > 0 && typeof m.timestamp === 'number' && m.timestamp <= sinceTs) continue;
    const prompt = findTriggeringUserPrompt(list, i);
    const summary = extractTurnFeatureSummary(m.content, prompt);
    if (!summary) continue;
    entries.push({
      msg: m,
      files: new Set(getTurnTouchedFiles(m)),
      summary,
    });
  }
  return entries;
}

export function composeCommitSummaryFromTurns(matchedTurns) {
  if (!matchedTurns || matchedTurns.length === 0) return '';
  const latest = matchedTurns[matchedTurns.length - 1];
  const uniqueDetails = [];
  const seen = new Set([latest.summary]);
  for (let i = matchedTurns.length - 2; i >= 0 && uniqueDetails.length < 2; i -= 1) {
    const text = matchedTurns[i].summary;
    if (!text || seen.has(text)) continue;
    seen.add(text);
    uniqueDetails.push(`- ${text}`);
  }
  if (uniqueDetails.length === 0) return latest.summary;
  return `${latest.summary}\n\n${uniqueDetails.reverse().join('\n')}`;
}

export function buildCommitMessageSuggestion({
  planFiles = [],
  messages = [],
  sessionTitle = '',
  lastCommitAtMs = 0,
  headCommittedAtMs = 0,
} = {}) {
  const sinceTs = Math.max(Number(lastCommitAtMs) || 0, Number(headCommittedAtMs) || 0);
  const turns = collectEditingTurnSummaries(messages, sinceTs);
  const stagedPaths = new Set((planFiles || []).map((f) => normalizeRepoPath(f.path)).filter(Boolean));

  if (turns.length > 0) {
    let matched = turns;
    if (stagedPaths.size > 0) {
      matched = turns.filter((t) => {
        if (t.files.size === 0) return true;
        for (const p of t.files) {
          if (stagedPaths.has(p)) return true;
        }
        return false;
      });
    }
    if (matched.length > 0) {
      const text = composeCommitSummaryFromTurns(matched);
      if (text) return { text, fromSession: true };
    }
  }

  const areaFallback = summarizeStagedFiles(planFiles);
  if (areaFallback) {
    return { text: areaFallback, fromSession: false };
  }

  const titleFallback = condenseUserPrompt(sessionTitle);
  return { text: titleFallback, fromSession: Boolean(titleFallback) };
}
