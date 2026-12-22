# RelayPilot 4.0 独立界面预览

这个程序只演示界面。它用本地模拟数据代替桌面命令，独立的窗口、托盘和 WebView2 数据目录与已安装的客户端分开。它不包含 Mihomo、Windows 服务或应用更新器。连接按钮、线路状态和统计数字只在预览内变化。关闭窗口即退出。

在 Windows x64 上按[构建说明](../../build/README.md)准备工具链和前端依赖。然后从 `desktop/client` 在新的 PowerShell 7 窗口中运行以下命令。

```powershell
$ErrorActionPreference = 'Stop'
. ../build/local-env.ps1
pnpm exec tsrs -p preview --noEmit
if ($LASTEXITCODE) { throw 'Preview type check failed' }
pnpm exec vite build --config preview/vite.config.mts
if ($LASTEXITCODE) { throw 'Preview frontend build failed' }
$env:CARGO_TARGET_DIR = Join-Path $cache 'preview-target'
cargo build --locked --release --manifest-path preview/host/Cargo.toml
if ($LASTEXITCODE) { throw 'Preview host build failed' }
Copy-Item -LiteralPath "$env:CARGO_TARGET_DIR/release/relaypilot-preview.exe" -Destination ../RelayPilot4Preview.exe
```

只运行生成的 `desktop/RelayPilot4Preview.exe` 可以与 3.1.1 同时查看界面。不要在正在使用 VPN 的机器上运行 4.0 安装包或主程序。预览版数据目录位于 `%LOCALAPPDATA%\RelayPilot4Preview\WebView`。
