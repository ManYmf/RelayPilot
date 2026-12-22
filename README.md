# RelayPilot

## 4.0 Beta 1 · Windows x64 预发布版

[4.0.0-beta.1 发行页与校验文件](https://github.com/ManYmf/RelayPilot/releases/tag/v4.0.0-beta.1) · [新功能与验证范围](./desktop/使用说明.md#40-beta-1) · [独立界面预览](./desktop/client/preview/README.md)

**仅在独立测试机或虚拟机安装 Beta。** 安装会沿用 3.1.1 的程序目录、用户配置和服务，不能与正在使用的 VPN 并行。只想查看界面时可构建独立离线预览。正式版和应用内自动更新仍为 3.1.1。

## 3.1.1 正式版

**[一键安装 RelayPilot 3.1.1 正式版 · Windows x64](https://github.com/ManYmf/RelayPilot/releases/download/v3.1.1/RelayPilot_3.1.1_x64-setup.exe)** · [发行说明与 SHA-256](https://github.com/ManYmf/RelayPilot/releases/tag/v3.1.1) · [使用说明](./desktop/使用说明.md)

RelayPilot 在「控制中心」集中管理系统代理、TUN、南大 VPN、虚拟内网和远程工作区，支持 Clash/Mihomo 订阅、WireGuard 配置、可视化分流、智能选线和网站用量统计。

**3.1.1 新增一键安装、一键 SSH 和自动接收。** 下载上方安装包后双击，确认 Windows 管理员授权即可。首次安装使用默认目录，升级沿用原目录和用户数据，完成后自动打开客户端。若需要自选目录，可使用 `/WIZARD` 启动安装向导。

**旧版升级**　Windows x64 的 2.5.16、2.5.17、3.0.0、3.0.1 和 3.1.0 共用签名更新通道。开启自动更新后，后台检查并下载，下次完整启动时尝试安装。也可以在「设置 → RelayPilot 基础设置 → 检查更新」主动升级。更早版本或无法访问更新通道时，请直接下载安装包。升级前请备份 `%APPDATA%\app.relaypilot.preview`。本版提供应用更新签名，未加 Windows 发布者签名。手动下载可核对 [SHA-256](https://github.com/ManYmf/RelayPilot/releases/download/v3.1.1/SHA256SUMS.txt)。

## 双机 SSH

已有托管配对时，在需要接受登录的电脑上点「虚拟内网 → 开启自动接收」并确认 Windows 授权。两台都开启后，从任一端点击「一键 SSH」即可使用已配对的账户和密钥。对端需要开机、未休眠且已接入同一 Tailscale 网络，无需打开 RelayPilot。

在两台电脑的「虚拟内网」中安装 Tailscale，登录同一专用网络，分别选中对方并点击「配对 SSH」。核对两端的登录账户和 8 位码，确认后等待双方的公钥登录检查通过。无需手动运行脚本。安装或升级 RelayPilot 本身不会启用 SSH。

配对时可查看步骤和耗时。如果 Windows 找不到 OpenSSH 服务端安装文件，可以在配对选项中手动选择独立版服务端（预览）。默认仍使用 Windows 内置组件。

[配对与撤销授权](./desktop/使用说明.md) · [可选的自建控制端与中继](./desktop/mesh-server/README.md)

## 安装与升级

- **首次安装**　运行安装包，打开「订阅 → 导入配置与策略组」，导入自己的配置。启用配置后，在「控制中心」或「设置」中按需开启系统代理或 TUN。
- **从 Preview 2.5.12 升级**　从系统托盘退出 Preview，再运行正式版安装包。正式版沿用已有的订阅、策略组、自动换线记录和网站用量。
- **从 v1.0.0 便携版升级**　断开旧版系统代理并退出，随后在新版中导入原来的 `config.yaml`。首次使用网站用量时，已有统计记录会复制到新版。

## 源码与文档

- Windows 正式版的[使用说明](./desktop/使用说明.md)、[构建说明](./desktop/build/README.md)、[发布流程](./desktop/build/README.md#publish-a-windows-release)和[客户端源码](./desktop/client/)。
- v1.0.0 便携版的 [Windows x64 压缩包](https://github.com/ManYmf/RelayPilot/releases/download/v1.0.0/RelayPilot-Windows-x64.zip)、[使用说明](./使用说明.md)和[对应源码](https://github.com/ManYmf/RelayPilot/tree/v1.0.0)。
