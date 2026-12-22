# RelayPilot

## 4.0.0 正式版 · Windows x64

**[下载 RelayPilot 4.0.0 安装包](https://github.com/ManYmf/RelayPilot/releases/download/v4.0.0/RelayPilot_4.0.0_x64-setup.exe)** · [发行说明](https://github.com/ManYmf/RelayPilot/releases/tag/v4.0.0) · [SHA-256 校验文件](https://github.com/ManYmf/RelayPilot/releases/download/v4.0.0/SHA256SUMS.txt) · [使用说明](./desktop/使用说明.md)

在「网络主页」分别管理系统代理和 TUN，查看校园网络与远程连接。4.0 支持按订阅设置 TUN 范围，按业务组锁定节点、调整保持时间。在「网络诊断」中输入域名或应用名，即可对照规则预测和内核实际连接。

**从 3.1.1 升级**　在「设置 → RelayPilot 基础设置 → 检查更新」中获取 4.0.0。开启自动更新后，客户端会在后台定期检查和下载，下次完整启动时尝试安装。无法访问更新服务时可手动下载安装包并核对 SHA-256。本版提供应用更新签名，未加 Windows 发布者签名。

**安装前**　保存远程工作并备份 `%APPDATA%\app.relaypilot.preview`。升级沿用原安装目录和用户数据，需确认 Windows 管理员授权，会暂时中断代理和隧道。4.0 与 3.1.1 共用系统服务，不能同时接管网络。只想并排查看界面时可使用[独立离线预览](./desktop/client/preview/README.md)。

## 双机 SSH

已有托管配对时，在需要接受登录的电脑上点「远程连接 → 开启自动接收」并确认 Windows 授权。两台都开启后，从任一端点击「一键 SSH」即可使用已配对的账户和密钥。对端需要开机、未休眠且已接入同一 Tailscale 网络，无需打开 RelayPilot。

在两台电脑的「远程连接」中安装 Tailscale，登录同一专用网络，分别选中对方并点击「配对 SSH」。核对两端的登录账户和 8 位码，确认后等待双方的公钥登录检查通过。无需手动运行脚本。安装或升级 RelayPilot 本身不会启用 SSH。

配对时可查看步骤和耗时。如果 Windows 找不到 OpenSSH 服务端安装文件，可以在配对选项中手动选择独立版服务端（预览）。默认仍使用 Windows 内置组件。

[配对与撤销授权](./desktop/使用说明.md) · [可选的自建控制端与中继](./desktop/mesh-server/README.md)

## 安装与升级

- **首次安装**　运行安装包，打开「订阅管理 → 导入配置与策略组」，导入自己的配置。启用配置后，在「网络主页」或「设置」中按需开启系统代理或 TUN。
- **从 Preview 2.5.12 升级**　从系统托盘退出 Preview，再运行正式版安装包。正式版沿用已有的订阅、策略组、自动换线记录和网站用量。
- **从 v1.0.0 便携版升级**　断开旧版系统代理并退出，随后在新版中导入原来的 `config.yaml`。首次使用网站用量时，已有统计记录会复制到新版。

## 源码与文档

- Windows 正式版的[使用说明](./desktop/使用说明.md)、[构建说明](./desktop/build/README.md)、[发布流程](./desktop/build/README.md#publish-a-windows-release)和[客户端源码](./desktop/client/)。
- v1.0.0 便携版的 [Windows x64 压缩包](https://github.com/ManYmf/RelayPilot/releases/download/v1.0.0/RelayPilot-Windows-x64.zip)、[使用说明](./使用说明.md)和[对应源码](https://github.com/ManYmf/RelayPilot/tree/v1.0.0)。
