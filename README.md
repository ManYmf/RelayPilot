# RelayPilot

**双机 SSH 测试版**　[下载 Windows x64 安装包](https://github.com/ManYmf/RelayPilot/releases/tag/v2.5.15-mesh.2) · [界面配对说明](./desktop/使用说明.md) · [可选的自建控制端与中继](./desktop/mesh-server/README.md)

此分支以 2.5.13 正式版为基础。测试版会原位升级同一安装，沿用现有订阅和设置。先备份配置，从托盘退出旧版，再运行安装包。两台电脑在「虚拟内网」内安装 Tailscale，登录同一专用网络，分别选中对方并点击「配对 SSH」。核对屏幕上的 8 位码和登录账户，两端确认后等待各自的公钥登录检查通过。新装环境无需下载脚本或另装 PowerShell 7。

RelayPilot 是 Windows x64 代理客户端。可以导入 Clash/Mihomo 订阅和 WireGuard 配置，按规则分流，自动切换故障或变慢的节点，并按网站查看直连和代理用量。

**[下载 RelayPilot 2.5.13 正式版](https://github.com/ManYmf/RelayPilot/releases/download/v2.5.13/RelayPilot_2.5.13_x64-setup.exe)** · [发行说明、源码包和 SHA-256](https://github.com/ManYmf/RelayPilot/releases/tag/v2.5.13)

## 安装与升级

- **首次安装**　运行安装包，打开「订阅 → 导入配置与策略组」，导入自己的配置。启用配置后，在首页点「连接系统代理」。需要 TUN 时，可在「网络设置」中开启。
- **从 Preview 2.5.12 升级**　从系统托盘退出 Preview，再运行正式版安装包。正式版沿用已有的订阅、策略组、自动换线记录和网站用量。
- **从 v1.0.0 便携版升级**　断开旧版系统代理并退出，随后在新版中导入原来的 `config.yaml`。首次使用网站用量时，已有统计记录会复制到新版。

## 源码与文档

- Windows 正式版的[使用说明](./desktop/使用说明.md)、[构建说明](./desktop/build/README.md)和[客户端源码](./desktop/client/)。
- v1.0.0 便携版的 [Windows x64 压缩包](https://github.com/ManYmf/RelayPilot/releases/download/v1.0.0/RelayPilot-Windows-x64.zip)、[使用说明](./使用说明.md)和[对应源码](https://github.com/ManYmf/RelayPilot/tree/v1.0.0)。
