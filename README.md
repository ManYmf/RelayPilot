# RelayPilot

Windows 系统代理客户端。RelayPilot 从本地 Clash / Mihomo YAML 读取节点，在当前线路失效或持续变慢时自动选择备用节点。流量面板按网站统计直连与代理的上传、下载量，支持查看本次、本月和历史累计。

## 在另一台电脑上使用

1. 下载 [Windows x64 便携包](https://github.com/ManYmf/RelayPilot/releases/latest/download/RelayPilot-Windows-x64.zip)，将整个 ZIP 解压到一个文件夹。
2. 把自己的节点配置复制到 `RelayPilot.exe` 旁边，命名为 `config.yaml`。
3. 双击 `RelayPilot.exe`，点击「连接并启用系统代理」。窗口显示当前节点和「系统代理 · 已启用」后即可使用。

压缩包内含代理内核和 GEOIP 国家数据库。配置文件需要包含内联的 `proxies` 节点列表。使用外部 provider 或规则集时，请先在原客户端导出为内联节点和普通规则。使用订阅地址、节点密码与访问令牌的配置仅保存在自己的电脑上。

## 从源码构建

在 Windows x64 上准备 Python 3.14（含 Tk）、Git 和 Go 1.26.10，然后在源码目录运行以下 PowerShell 命令。编译好的程序位于 `Windows\RelayPilot.exe`。

```powershell
python -m pip install PyYAML==6.0.3 PyInstaller==6.22.3
.\third-party\rebuild-mihomo.ps1 -Output "$PWD\mihomo.exe"
.\build.ps1 -Mihomo "$PWD\mihomo.exe"
python -B -X utf8 -m unittest discover -s tests -v
```

节点选择、代理恢复、分流与流量记录的详细说明见[使用说明](./使用说明.md)。第三方内核、数据来源与许可见 [third-party](./third-party/)。
