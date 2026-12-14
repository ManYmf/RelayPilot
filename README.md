# RelayPilot

**[下载 RelayPilot 2.6.0 正式版 · Windows x64](https://github.com/ManYmf/RelayPilot/releases/download/v2.6.0/RelayPilot_2.6.0_x64-setup.exe)** · [发行说明与 SHA-256](https://github.com/ManYmf/RelayPilot/releases/tag/v2.6.0) · [使用说明](./desktop/使用说明.md)

RelayPilot 支持 Clash/Mihomo 订阅和 WireGuard 配置，可按规则分流、自动切换故障或变慢的节点，并按网站查看直连和代理用量。在「规则」中可以分别排除香港、澳门节点；开启 TUN 时，可在「虚拟网卡模式」中指定直连放行应用。

从 2.5.13 或双机预览版升级，请先备份配置，从托盘退出旧版，再运行上方安装包。2.5.16 开始默认在启动后检查正式版，在后台下载并核验更新。下次完整启动时自动安装，Windows 可能要求管理员确认。可在「设置 → RelayPilot 基础设置」中关闭自动更新，或点「检查更新」手动升级。

## 双机 SSH

在两台电脑的「虚拟内网」中安装 Tailscale，登录同一专用网络，分别选中对方并点击「配对 SSH」。核对两端的登录账户和 8 位码，确认后等待双方的公钥登录检查通过。无需手动运行脚本。安装或升级 RelayPilot 本身不会启用 SSH。

2.5.17 会显示配对步骤和耗时。如果 Windows 找不到 OpenSSH 服务端安装文件，可以在配对选项中手动选择独立版服务端（预览）。默认仍使用 Windows 内置组件。

[配对与撤销授权](./desktop/使用说明.md) · [可选的自建控制端与中继](./desktop/mesh-server/README.md)

## 安装与升级

- **首次安装**　运行安装包，打开「订阅 → 导入配置与策略组」，导入自己的配置。启用配置后，在首页点「连接系统代理」。需要 TUN 时，可在「网络设置」中开启。
- **从 Preview 2.5.12 升级**　从系统托盘退出 Preview，再运行正式版安装包。正式版沿用已有的订阅、策略组、自动换线记录和网站用量。
- **从 v1.0.0 便携版升级**　断开旧版系统代理并退出，随后在新版中导入原来的 `config.yaml`。首次使用网站用量时，已有统计记录会复制到新版。

## 源码与文档

- Windows 正式版的[使用说明](./desktop/使用说明.md)、[构建说明](./desktop/build/README.md)和[客户端源码](./desktop/client/)。
- v1.0.0 便携版的 [Windows x64 压缩包](https://github.com/ManYmf/RelayPilot/releases/download/v1.0.0/RelayPilot-Windows-x64.zip)、[使用说明](./使用说明.md)和[对应源码](https://github.com/ManYmf/RelayPilot/tree/v1.0.0)。
