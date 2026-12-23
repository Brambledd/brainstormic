# Brainstormic Android 预览版

在 Android 8.0 或更高版本安装 `android/release/Brainstormic-Android-preview.apk`。安装包在本地构建，未包含在 v0.1.0 的公开下载中。请保持 Android 系统 WebView 更新。

1. 在电脑上的本项目目录执行 `node start.mjs --phone`。需要 Node.js 24+。使用这次启动的 Web 服务，当前 Windows 安装包里的讨论进程无法直接配对。
2. 在自动打开的本机页面点击「生成配对二维码」。电脑也可从这里进入讨论室，电脑登录码显示在启动终端。
3. 打开手机应用，选择「扫码连接电脑」或从图片识别。核对电脑地址，确认连接。配对码仅可使用一次，5 分钟内有效，切勿分享。
4. 在 12 小时授权期内，可在应用首页点「重新连接」。要使授权失效，请在电脑配对页点「撤销授权」，或停止电脑服务。新手机配对成功后会替换旧手机。撤销不会中止已提交的任务。

手机获得 Web 远程用户权限，可以读取项目讨论并发起智能体任务。请仅配对自己的设备。普通局域网使用明文 HTTP，不要对公网开放。跨网络请将电脑和手机接入同一个 Tailscale 网络，并确保手机能访问电脑所选端口。电脑保持运行即可。

程序优先选择名称含 Tailscale 的网卡，其他情况下只有一个候选地址时自动选择。多网卡或需要指定线路时，用 `node start.mjs --phone --host <电脑的私网 IPv4>`。默认端口为 3737，可用 `--port` 更改。重启服务后请重新配对。

## 构建预览 APK

在仓库根目录执行 `node android/build.mjs`。需要 JDK 17、curl、Android SDK Platform 35 和 Build Tools 35.0.0，设置 `ANDROID_HOME` 指向 SDK。首次构建从 Maven Central 下载 ZXing Core 3.5.3 并核对 SHA-256。预览签名保存在用户目录的 `.android/brainstormic-preview.jks`，仅供本地测试。请勿用于正式分发。
