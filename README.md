# RelayPilot

**[下载 RelayPilot 3.0.1 正式版 · Windows x64](https://github.com/ManYmf/RelayPilot/releases/download/v3.0.1/RelayPilot_3.0.1_x64-setup.exe)** · [发行说明与 SHA-256](https://github.com/ManYmf/RelayPilot/releases/tag/v3.0.1) · [使用说明](./desktop/使用说明.md)

RelayPilot 在「控制中心」集中管理系统代理、TUN、南大 VPN、虚拟内网和远程工作区，支持 Clash/Mihomo 订阅、WireGuard 配置、可视化分流、智能选线和网站用量统计。

**3.0.1 已合入 2.6.0 的 TUN 应用绕行。** 打开「设置 → 系统设置」，点「虚拟网卡模式」旁的齿轮，在「直连放行应用」选择正在运行的应用、程序文件或目录。开启 TUN 并使用规则模式时，先匹配虚拟内网保护与自定义分流，再匹配应用绕行和订阅原规则。

本版为手动安装的 Windows x64 正式版，无 Windows 发布者签名，不通过应用内自动更新推送。请从上方链接下载并核对 [SHA-256](https://github.com/ManYmf/RelayPilot/releases/download/v3.0.1/SHA256SUMS.txt)。从 2.6.0 或 3.0.0 升级前，请从托盘退出客户端并备份 `%APPDATA%\app.relaypilot.preview`，运行安装程序时保留用户数据。

## 双机 SSH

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
