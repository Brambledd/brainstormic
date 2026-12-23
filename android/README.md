# Brainstormic Android 预览版

在 Android 8.0 或更高版本安装 `android/release/Brainstormic-Android-preview.apk`（内置 `arm64-v8a` / `x86_64` 用户态 Tailscale `tsnet`，电脑与手机**无需单独下载安装 Tailscale App**，也不需要系统 VPN 权限）。公开版 v0.1.0 未包含此功能。

1. Windows 用户解压 `desktop/release/preview/Brainstormic-preview-win-x64.zip`，运行 `Brainstormic.exe`。也可用 Node.js 24+ 在本项目目录执行 `node start.mjs`。
2. 电脑打开要共享的讨论室，选择「工作区 → 连接手机」。
   - **局域网使用**：直接选择 Wi-Fi / 以太网地址即可，无需登录任何账号。
   - **跨网使用（4G/5G 远程连电脑）**：在电脑端弹窗点击「开启内嵌跨网连接」，首次按提示在浏览器登录你的免费 Tailscale 账号；手机端在应用首页同样点击「开启内嵌跨网连接」登录同一账号（首次登录会保存凭据，后续自动重连）。已安装官方 Tailscale 客户端时也可直接选对应网卡，不强制重复登录。
3. 默认仅查看。若希望在手机上发送消息、停止指定任务，勾选「允许发送消息和停止任务」。智能体会按电脑上该讨论室的权限执行任务。
4. 点击「生成二维码」。启用内嵌跨网时二维码会同时携带局域网与 Tailscale 双地址（`BS3` 协议），手机优先走局域网直连，切 4G/5G 自动切换内嵌跨网通道，并全程校验证书 SHA-256 指纹。二维码 5 分钟内有效，仅可使用一次，切勿分享。
5. 电脑保持运行。授权最长 12 小时，期间可以从应用首页重新连接。电脑端切换讨论室、刷新页面、变更执行权限或撤销授权后，请重新配对。撤销不会中止已提交的任务。

手机显示当前讨论室最近 100 条文字消息和进行中的回复。长消息截取至 16,000 字符。查看附件、完整历史或管理智能体请回到电脑。若连接失败，请检查网卡选择、两端时间和防火墙是否允许访问二维码所示端口。不要将服务直接暴露到公网。

旧命令 `node start.mjs --phone` 仍可使用。它会开启独立的 Web 远程模式，提供更广的项目访问权限，在应用内使用系统 WebView，通过明文 HTTP 通信，仅建议在可信加密通道上使用。

## 构建内嵌 Tailscale 与预览 APK

1. 编译内嵌 `tsnet` 原生组件（需要 Go 1.24+ 与 Android NDK r27+，或设置 `GO_BIN` / `ANDROID_NDK_HOME`）：
   - `node tsnet/build.mjs all`（编译 Windows `tsnet/dist/windows-amd64/brainstormic-tsnet.exe` 与 Android `arm64-v8a` JNI `.so`）
   - 如需在 x86_64 模拟器测试，额外执行 `node tsnet/build.mjs android-x86_64`
2. 构建 APK：在仓库根目录执行 `node android/build.mjs`。需要 JDK 17、curl、Android SDK Platform 35 和 Build Tools 35.0.0，设置 `ANDROID_HOME` 指向 SDK。会自动打入已编译的 `android/build/jniLibs/*/libbrainstormic_tsnet.so`。首次构建从 Maven Central 下载 ZXing Core 3.5.3 并核对 SHA-256。预览签名保存在用户目录的 `.android/brainstormic-preview.jks`，仅供本地测试，请勿用于正式分发。
3. 构建 Windows 桌面预览版：安装项目依赖并执行 `npm run desktop:setup` 后，用 `node desktop/build.mjs preview` 生成（自动内置 `brainstormic-tsnet.exe`），输出在 `desktop/release/preview/`。
