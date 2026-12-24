# Stormic 桌面版

一套 Electron 外壳，支持 Windows x64 和 macOS（arm64、x64）。应用自带 Node.js 运行时，在独立进程中启动 `src/` 编译出的本地服务，界面与 Web 版相同。

## 目录

| 路径 | 内容 |
| --- | --- |
| `src/main.cjs` | 主进程，负责窗口、本地服务和系统对话框。WSL 切换仅在 Windows 启用 |
| `src/mac.cjs` | macOS 应用菜单，关闭窗口时隐藏 |
| `src/shell-env.cjs` | 从 Finder 启动时，读取登录 shell 的 PATH 和环境变量 |
| `src/backend.mjs` | 本地服务入口，由内置 Node.js 运行 |
| `scripts/targets.mjs` | 各平台的运行时、产物名称和目录 |
| `scripts/build.mjs` | 准备文件并打包 |
| `scripts/smoke.mjs` | 对打包后的应用做冒烟测试 |
| `electron-builder.yml` | 各平台打包配置 |
| `assets/` | 图标与随包许可证。`icon.png` 由 `icon.svg` 导出 |

## 运行与打包

需要 Node.js 24 和 pnpm。请在目标平台和架构上构建，应用只包含本机架构的 Node.js。

```bash
pnpm install
npm run desktop:setup
npm run desktop         # 从源码运行
npm run desktop:dist    # 输出到 desktop/release/v<版本>/
npm run desktop:test    # 测试上一步打出的应用
```

要包含内嵌 Tailscale，先安装 Go 1.24+，再在打包前执行 `node tsnet/build.mjs darwin`（macOS）或 `node tsnet/build.mjs windows`（Windows）。缺少该组件时构建会给出提示，应用的其他功能不受影响。

## macOS 说明

- **签名**　目前使用临时签名，没有 Developer ID，也未公证。用户首次打开需在「系统设置 → 隐私与安全性」放行。只提供 zip，因为 macOS 26 会把下载的未公证 dmg 报告为已损坏。
- **安装位置**　请放入「应用程序」再打开。直接从「下载」运行时，系统可能把应用映射到临时路径，写入智能体配置的 Hook 路径随后会失效。
- **找不到 CLI**　应用通过登录 shell 读取环境，5 秒内未完成则使用系统默认环境。请确认在新开的终端里能直接运行该命令，或点「浏览…」选择可执行文件。
- **数据目录**　`~/Library/Application Support/Stormic`。
