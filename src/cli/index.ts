#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { CONFIG_NAME, PRODUCT_NAME } from '../core/brand.js';
import { resolve } from 'node:path';
import { createDefaultAdapters, detectLocalAgents, runDoctor } from '../adapters/registry.js';
import { detectCodexHookReadiness } from '../adapters/codex-capabilities.js';
import { loadConfig } from '../core/config.js';
import { detectAgyHookReadiness, ensureAdapterHooks, type HookInstallScope } from '../core/hooks.js';
import { BrainstormRoom } from '../core/room.js';
import { exportSessionMarkdown, SessionStore } from '../core/store.js';
import type { BrainstormConfig, FallbackTargetPolicy, PermissionMode } from '../core/types.js';
import { startWebServer } from '../web/server.js';
import { ansi, colorAgent } from './ansi.js';
import { startRepl } from './repl.js';

interface CliArgs {
  subcommand?: string;
  positionals: string[];
  cwd: string;
  configPath?: string;
  allowEdit: boolean;
  newSession: boolean;
  permissionMode?: PermissionMode;
  fallback?: FallbackTargetPolicy;
  hops?: number;
  port?: number;
  host?: string;
  phone?: boolean;
  open?: boolean;
  detect?: boolean;
  hookAgent?: 'codex' | 'agy' | 'all';
  hookScope?: HookInstallScope;
  help: boolean;
}

function parseCliArgs(argv: readonly string[]): CliArgs {
  const result: CliArgs = {
    positionals: [],
    cwd: process.cwd(),
    allowEdit: false,
    newSession: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg) continue;
    if (arg === '-h' || arg === '--help') {
      result.help = true;
    } else if (arg === '--new') {
      result.newSession = true;
    } else if (arg === '--open' || arg === '--no-open') {
      result.open = arg === '--open';
    } else if (arg === '--detect') {
      result.detect = true;
    } else if (arg === '--allow-edit') {
      result.allowEdit = true;
    } else if (arg === '--permission' && argv[i + 1]) {
      const m = argv[++i];
      if (m === 'read-only' || m === 'edit' || m === 'full') {
        result.permissionMode = m;
      }
    } else if (arg === '--cwd' && argv[i + 1]) {
      result.cwd = resolve(argv[++i]!);
    } else if ((arg === '--config' || arg === '-c') && argv[i + 1]) {
      result.configPath = argv[++i];
    } else if (arg === '--fallback' && argv[i + 1]) {
      result.fallback = argv[++i] as FallbackTargetPolicy;
    } else if (arg === '--hops' && argv[i + 1]) {
      result.hops = Number(argv[++i]);
    } else if (arg === '--port' || arg === '-p') {
      result.port = Number(argv[++i]);
      if (!Number.isInteger(result.port) || result.port < 0 || result.port > 65535) {
        throw new Error('请为 --port 指定 0 到 65535 的整数。');
      }
    } else if (arg === '--host' && argv[i + 1]) {
      result.host = argv[++i];
    } else if (arg === '--phone') {
      result.phone = true;
    } else if (arg === '--agent' && argv[i + 1]) {
      const a = argv[++i];
      if (a === 'codex' || a === 'agy' || a === 'all') {
        result.hookAgent = a;
      }
    } else if (arg === '--scope' && argv[i + 1]) {
      const s = argv[++i];
      if (s === 'workspace' || s === 'global') {
        result.hookScope = s;
      }
    } else if (!arg.startsWith('-')) {
      if (!result.subcommand && ['doctor', 'init', 'hooks', 'sessions', 'resume', 'export', 'web'].includes(arg)) {
        result.subcommand = arg;
      } else {
        result.positionals.push(arg);
      }
    }
  }

  return result;
}

function printUsage(): void {
  console.log(`
${ansi.bold(PRODUCT_NAME)} — 轻量级多 Agent CLI 协同脑暴工具

${ansi.bold('用法：')}
  stormic [options]                  启动新的交互式多模型脑暴讨论室
  stormic web [--port 3737]          启动本地 Web 控制台（HTTP + SSE）
  stormic doctor                     探测已配置的智能体（含 claude / codex / gemini / agy / dsh）
  stormic init                       根据本机可用 CLI 生成配置并自动挂载可用步间 Hook
  stormic hooks [status|install]     查看或安装步间实时插话 Hook（支持 --agent / --scope）
  stormic sessions                   列出历史讨论会话
  stormic resume [sessionId]         恢复最近一次或指定 ID 的讨论会话
  stormic export [sessionId] [out]   将历史会话导出为 Markdown 纪要

${ansi.bold('选项：')}
  --cwd <dir>                             指定讨论所围绕的工作目录（默认当前目录）
  -c, --config <path>                     指定配置文件路径
  -p, --port <n>                          Web 服务端口（默认 3737，0 为系统分配）
  --host <addr>                           Web 服务监听地址（默认 127.0.0.1）
  --phone                                 启用 Android 配对，优先使用 Tailscale 或指定私网地址
  --open / --no-open                      本机 Web 服务启动后打开 / 不打开浏览器
  --detect                                无配置时仅启用 PATH 中找到的内置 CLI（Web）
  --permission <read-only|edit|full>      执行权限档位：只读 / 改文件 / 全自动含命令（默认 read-only）
  --allow-edit                            等同于 --permission edit（兼容旧参数）
  --new                                   强制开启全新空对话（默认重启自动恢复最近会话）
  --fallback <last-responder|all|first>   无 @ 时的默认回复目标策略
  --hops <n>                              单轮最大自动传球跳数（默认 6）
  -h, --help                              显示帮助
`);
}

function openBrowser(url: string): void {
  const command = process.platform === 'win32' ? 'rundll32.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  const args = process.platform === 'win32' ? ['url.dll,FileProtocolHandler', url] : [url];
  execFile(command, args, { windowsHide: true }, (error) => {
    if (error) console.error('无法自动打开浏览器，请手动访问 ' + url);
  });
}

async function main(): Promise<void> {
  const cli = parseCliArgs(process.argv.slice(2));
  if (cli.help) {
    printUsage();
    return;
  }

  const { config, sourcePath, hasExplicitWorkspaceConcurrency } = loadConfig(cli.cwd, cli.configPath);
  // Flags are per-run overrides: they apply in memory only and are kept out of the
  // config file unless the user later picks that same setting in the Web UI.
  const cliOverrides: (keyof BrainstormConfig)[] = [];
  if (cli.permissionMode) {
    config.permissionMode = cli.permissionMode;
    config.allowEdit = cli.permissionMode !== 'read-only';
    cliOverrides.push('permissionMode', 'allowEdit');
  } else if (cli.allowEdit) {
    config.permissionMode = 'edit';
    config.allowEdit = true;
    cliOverrides.push('permissionMode', 'allowEdit');
  }
  if (cli.fallback) {
    config.fallbackTarget = cli.fallback;
    cliOverrides.push('fallbackTarget');
  }
  if (cli.hops !== undefined && Number.isInteger(cli.hops) && cli.hops >= 0) {
    config.maxAutoHops = cli.hops;
    cliOverrides.push('maxAutoHops');
  }

  const adapters = createDefaultAdapters();
  const store = new SessionStore(cli.cwd);

  if (cli.subcommand === 'doctor') {
    console.log(`\n${ansi.bold('Stormic CLI 环境自检')}`);
    if (sourcePath) console.log(ansi.dim(`配置文件：${sourcePath}`));
    const reports = await runDoctor(config, adapters, cli.cwd);
    for (const r of reports) {
      const icon = r.health.ok ? ansi.green('✔') : ansi.red('✖');
      const enabledLabel = r.agent.enabled ? ansi.green('启用') : ansi.gray('未启用');
      const detail = r.health.ok
        ? `${r.health.version ?? 'ok'}  ${ansi.dim(r.health.path ?? '')}`
        : ansi.red(r.health.error ?? '未检测到');
      console.log(`  ${icon} ${colorAgent(r.agent.id, r.agent.name)} [${r.agent.adapter}] (${enabledLabel}) — ${detail}`);
      if (r.health.detail) {
        console.log(`      ${ansi.dim(r.health.detail)}`);
      }
    }
    console.log('');
    return;
  }

  if (cli.subcommand === 'init') {
    const outPath = sourcePath ?? resolve(cli.cwd, cli.configPath ?? CONFIG_NAME);
    if (existsSync(outPath)) {
      console.log(ansi.yellow(`配置文件已存在：${outPath}`));
      return;
    }
    const reports = await runDoctor(config, adapters);
    for (const r of reports) {
      r.agent.enabled = r.health.ok;
    }
    writeFileSync(outPath, `${JSON.stringify(config, null, 2)}\n`, 'utf-8');
    const enabledNames = reports.filter((r) => r.agent.enabled).map((r) => r.agent.name);
    console.log(ansi.green(`✔ 已生成配置文件：${outPath}`));
    console.log(ansi.dim(`自动启用已检测到的 CLI：${enabledNames.join(', ') || '无（请手动编辑）'}`));

    const hookAdapters = new Set(
      reports
        .filter((r) => r.agent.enabled && (r.agent.adapter === 'codex' || r.agent.adapter === 'agy'))
        .map((r) => r.agent.adapter),
    );
    for (const adapterKind of hookAdapters) {
      const res = ensureAdapterHooks({ adapter: adapterKind, cwd: cli.cwd });
      if (res.ok) {
        console.log(ansi.green(`✔ ${res.message}`));
        if (res.warning) console.log(ansi.yellow(`  ! ${res.warning}`));
      } else {
        console.log(ansi.yellow(`! ${res.message}${res.error ? `（${res.error}）` : ''}`));
      }
    }
    return;
  }

  if (cli.subcommand === 'hooks') {
    const action = cli.positionals[0] ?? 'status';
    if (action === 'install') {
      const targets: ('codex' | 'agy')[] =
        cli.hookAgent === 'codex' ? ['codex'] : cli.hookAgent === 'agy' ? ['agy'] : ['codex', 'agy'];
      let hasError = false;
      for (const target of targets) {
        const res = ensureAdapterHooks({
          adapter: target,
          cwd: cli.cwd,
          ...(cli.hookScope ? { scope: cli.hookScope } : {}),
        });
        if (res.ok) {
          console.log(ansi.green(`✔ [${target}] ${res.message}`));
          if (res.warning) console.log(ansi.yellow(`  ! ${res.warning}`));
        } else {
          hasError = true;
          console.log(ansi.red(`✖ [${target}] ${res.message}${res.error ? `（${res.error}）` : ''}`));
        }
      }
      if (hasError) process.exitCode = 1;
      return;
    }

    const codexReadiness = detectCodexHookReadiness(cli.cwd);
    const agyReadiness = detectAgyHookReadiness(cli.cwd);
    console.log(`\n${ansi.bold('Stormic 步间实时插话 Hook 状态')}`);
    console.log(`  ${ansi.cyan('claude')} : 运行时自动注入临时 --settings（无需配置）`);
    console.log(`  ${ansi.cyan('dsh')}    : 运行时通过 --patch 挂载原生信箱插件（无需配置）`);
    console.log(
      `  ${ansi.cyan('codex')}  : ${codexReadiness.hookUsable ? ansi.green('可用') : ansi.yellow('未就绪')} — ${codexReadiness.inboxModeLabel}`,
    );
    console.log(
      `  ${ansi.cyan('agy')}    : ${agyReadiness.hookUsable ? ansi.green('可用') : ansi.yellow('未就绪')} — ${agyReadiness.inboxModeLabel}`,
    );
    console.log(ansi.dim('\n提示：运行 stormic hooks install 可自动安装或修复 Codex / AGY Hook。\n'));
    return;
  }

  if (cli.subcommand === 'sessions') {
    const sessions = store.listSessions();
    if (sessions.length === 0) {
      console.log(ansi.dim('暂无历史会话。'));
      return;
    }
    console.log(`\n${ansi.bold('历史讨论会话：')}`);
    for (const s of sessions) {
      const time = new Date(s.updatedAt).toLocaleString('zh-CN', { hour12: false });
      console.log(`  ${ansi.cyan(s.id)}  ${ansi.bold(s.displayTitle)}  ${ansi.dim(`(${s.messageCount}条 · ${time})`)}`);
    }
    console.log('');
    return;
  }

  if (cli.subcommand === 'export') {
    const sessions = store.listSessions();
    const targetId = cli.positionals[0] ?? sessions[0]?.id;
    if (!targetId) {
      console.log(ansi.yellow('未找到可导出的会话。'));
      return;
    }
    const record = store.loadSession(targetId);
    if (!record) {
      console.log(ansi.red(`会话不存在：${targetId}`));
      return;
    }
    const outFile = resolve(cli.cwd, cli.positionals[1] ?? `${targetId}.md`);
    writeFileSync(outFile, exportSessionMarkdown(record), 'utf-8');
    console.log(ansi.green(`✔ 已导出至：${outFile}`));
    return;
  }

  if (cli.subcommand === 'web') {
    const port = cli.port ?? 3737;
    if (cli.detect && !sourcePath && !cli.configPath) {
      detectLocalAgents(config);
    }
    const handle = await startWebServer({
      config,
      cwd: cli.cwd,
      configPath: sourcePath ?? cli.configPath,
      host: cli.host,
      phone: cli.phone,
      port,
      adapters,
      store,
      newSession: cli.newSession,
      cliOverrides,
      workspaceConcurrencyExplicit: hasExplicitWorkspaceConcurrency,
    });

    console.log(`
${ansi.bold(ansi.cyan('╭──────────────────────────────────────────────────────╮'))}
${ansi.bold(ansi.cyan('│'))}  ${ansi.bold('STORMIC // WEB TELEMETRY CONSOLE')}                   ${ansi.bold(ansi.cyan('│'))}
${ansi.bold(ansi.cyan('╰──────────────────────────────────────────────────────╯'))}
  URL     : ${ansi.bold(ansi.green(handle.url))}
  工作目录: ${ansi.dim(cli.cwd)}
  会话模式: ${cli.newSession ? ansi.yellow('强制新开 (--new)') : ansi.green('自动恢复最近会话')}
  权限模式: ${config.permissionMode === 'full' ? ansi.red('FULL AUTO') : config.permissionMode === 'edit' ? ansi.yellow('EDIT FILES') : ansi.green('READ-ONLY (默认)')}
  已启用成员: ${config.agents.filter((a) => a.enabled).map((a) => colorAgent(a.id, a.name)).join('  ') || ansi.yellow('暂无，请在「智能体管理」中接入 CLI 或模型 API')}

  ${ansi.dim('按 Ctrl+C 停止 Web 服务')}
`);

    if (cli.open && !handle.issueLoginCode) openBrowser(handle.url);
    if (handle.pairingUrl) {
      console.log('手机配对与撤销（仅限本机）：' + handle.pairingUrl);
      if (cli.open) openBrowser(handle.pairingUrl);
    }
    if (handle.issueLoginCode) {
      const issue = handle.issueLoginCode;
      const printCode = () => console.log('一次性登录码（仅交给可信用户）：' + issue());
      console.log(ansi.yellow('非回环监听。HTTP 未加密，请通过受信任的加密通道访问。按回车可生成新登录码。'));
      printCode();
      if (process.stdin.isTTY) process.stdin.on('data', printCode);
    }
    const shutdown = () => {
      console.log(ansi.dim('\n正在关闭 Stormic Web 服务...'));
      void handle.close().finally(() => process.exit(0));
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
    return;
  }

  let existingSession = undefined;
  if (cli.subcommand === 'resume' || (!cli.subcommand && !cli.newSession)) {
    const sessions = store.listSessions();
    const targetSummary = cli.positionals[0]
      ? sessions.find((s) => s.id === cli.positionals[0])
      : sessions.find((s) => s.messageCount > 0) ?? sessions[0];
    const targetId = cli.positionals[0] ?? targetSummary?.id;

    if (!targetId) {
      if (cli.subcommand === 'resume') {
        console.log(ansi.yellow('没有可恢复的历史会话，将创建新会话。'));
      }
    } else {
      const loaded = store.loadSession(targetId);
      if (!loaded) {
        console.log(ansi.red(`未找到会话：${targetId}`));
        process.exitCode = 1;
        return;
      }
      existingSession = loaded;
      console.log(
        ansi.green(`✔ 已自动恢复会话「${targetSummary?.displayTitle ?? targetId}」（历史消息 ${loaded.messages.length} 条）`),
      );
    }
  }

  const room = new BrainstormRoom({
    config,
    adapters,
    cwd: cli.cwd,
    store,
    existingSession,
  });

  await startRepl(room, cli.cwd);
}

main().catch((err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(ansi.red(`端口 ${err.port} 已被占用。请先关闭已运行的服务，或使用 --port 0 自动选择空闲端口。`));
  } else {
    console.error(ansi.red(err instanceof Error ? err.stack ?? err.message : String(err)));
  }
  process.exitCode = 1;
});
