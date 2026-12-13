# 两台 Windows 电脑互连的手动工具

**使用 2.5.15 及以上双机预览版时，请先看[界面自动配对](../使用说明.md)。** 使用界面配对无需安装 PowerShell 7 或下载这些工具。以下操作供旧版与手动配置用户使用。已由界面管理的 SSH 配对应在界面撤销，请勿用脚本重复配置。

这些工具使用 Windows x64 和 PowerShell 7.4 或更新版本。将整个 `mesh-tools` 目录放在两台自己管理的电脑上。先在官方 Tailscale 客户端登录同一虚拟网络。仅为这两台机器互相授权 TCP 22，不启用出口节点、子网路由或 Tailscale SSH。这里使用 Windows 自带的 OpenSSH。

## 先观察，后开通

在两端分别运行。以下命令不修改服务、路由、防火墙和 SSH 设置。第一条仅在当前终端显示本机的稳定节点 ID 和虚拟 IPv4。第二条只查看本机路由和服务，未指定对端时不会试连。

```powershell
.\Set-MeshSsh.ps1 -ShowIdentity
.\Test-MeshPair.ps1 -Side A
```

通过可信渠道核对另一台的节点 ID、地址和用户公钥指纹。已有可用的 Ed25519 密钥时直接使用。需要新密钥时，在各自电脑用普通用户运行以下命令，设置口令，拒绝覆盖任何已有文件。

```powershell
New-Item -ItemType Directory -Force "$HOME\.ssh" | Out-Null
if (Test-Path -LiteralPath "$HOME\.ssh\relaypilot") { throw '已存在专用密钥，请勿覆盖。' }
ssh-keygen -t ed25519 -f "$HOME\.ssh\relaypilot"
ssh-keygen -lf "$HOME\.ssh\relaypilot.pub"
```

在 A 上把收到的 B 的用户公钥保存成 `from-b.pub`，在 B 上把收到的 A 的用户公钥保存成 `from-a.pub`。只交换 `relaypilot.pub` 的内容。私钥永远留在原机。验收仅支持非交互公钥认证，有口令的私钥需先在本机的 SSH 代理中解锁。建议使用专用的普通本地账户，避免为对端授予管理员权限。

## 可选的入站开通

首次开通要求已安装 Windows 内置 OpenSSH Server，服务位于默认路径、手动且已停止，TCP 22 空闲，电脑没有现有 `%ProgramData%\ssh\sshd_config`。没有服务时可参照 [Microsoft 的安装说明](https://learn.microsoft.com/windows-server/administration/openssh/openssh_install_firstuse) 只安装服务器组件，**不要启动默认监听、启用自动启动或另行添加宽泛的入站规则**。已有 SSH 服务请保留既有配置，由管理员按需限制来源。此工具不会接管已有配置。

入站工具和验收脚本仅使用虚拟 IPv4。若应用因冲突只能使用 IPv6，请先解决 IPv4 路由冲突，或者使用由管理员另行配置的 IPv6 监听服务。

管理员终端示例。把占位值替换为另一台电脑刚刚核对过的资料，`LocalUser` 使用本机小写账户名。

```powershell
$options = @{
    PeerIp = '100.80.0.2'
    PeerId = '<对端节点 ID>'
    LocalUser = 'alice'
    PeerPublicKey = '.\from-b.pub'
    PeerKeyFingerprint = 'SHA256:<从 B 端独立核对的用户密钥指纹>'
}
.\Set-MeshSsh.ps1 -Enable @options -WhatIf
$server = .\Set-MeshSsh.ps1 -Enable @options
$server
$server.HostPublicKey | Out-File -LiteralPath .\host-a.pub -Encoding ascii -NoClobber
```

执行前先核对 `-WhatIf` 的对象。正式执行会再次确认。程序校验对端在线状态和 Windows 实际最佳路由，为此配对生成独立的服务器密钥与设置，保存在 `%ProgramFiles%\RelayPilotMeshSSH`。它将系统 `sshd` 的启动参数指向独立设置，临时禁用 Windows 自带的通用 SSH 放行规则，添加按应用、本地虚拟 IP、网卡、对端虚拟 IP 和端口限制的规则，并核对唯一监听。仅允许配对账户从该对端使用指定公钥登录。VS Code 可转发至远端本机回环端口。其他现有防火墙策略、Tailscale 访问策略及校园策略均保持生效。

两端完成后再通过可信渠道交换 `host-a.pub` 和 `host-b.pub`，并在接收端运行 `ssh-keygen -lf .\host-b.pub` 等命令，与对方屏幕上的 **服务器** 指纹核对。不要将用户公钥当作服务器公钥。首次在图形界面通过 SSH、SFTP 或 VS Code 连接时也要核对指纹。测试使用单独的临时信任文件，不更新个人 `known_hosts`。

工具为新建的配置、公钥、主机密钥和状态文件逐个设置所有者为本机 Administrators 组，仅该组和 SYSTEM 具有访问权限。普通登录账户无需读取这个目录。请勿放宽目录权限或把私钥复制给对端。

监听服务保持手动启动。重启后如需接收登录，请等两端 Tailscale 上线，在管理员终端运行 `.\Set-MeshSsh.ps1 -Start`。撤销用 `.\Set-MeshSsh.ps1 -Undo`，会停止本工具管理的服务、断开会话、还原原服务启动路径和原有内置规则状态、删除新增规则与独立配对设置和服务器密钥。重新配对必须重新核对主机密钥。若设置中途被外部程序修改，请先核对服务归属。

Windows 首次启动服务时可能自行在 `%ProgramData%\ssh` 生成系统默认配置和密钥。工具不会修改或删除这些系统文件。若启动时能确认新出现的配置与内置模板完全一致，撤销后会在工具目录保留一份受保护的 `windows-template.stamp`，只含模板哈希和时间信息。再次执行 `-Enable` 时，服务仍需处于原始手动停止状态且 TCP 22 空闲。工具目录只能剩这份记录，系统配置的内容和时间信息必须与记录吻合，内容也必须仍与当前内置模板一致。若缺少记录、模板已更新或配置已变动，请保留原文件，请管理员核对现有 SSH 服务。

## 两个方向分别验收

以下是 A 登录 B 的示例。B 端把 `Side`、地址、远端用户名、服务器公钥和报告文件名换成相反方向。使用已有服务时，以管理员通过可信渠道提供的 Ed25519 主机公钥替代上面生成的文件。仅检测对端在线和本机选路时只传 `Side` 和 `PeerIp`。

```powershell
$probe = @{
    Side = 'A'
    PeerIp = '100.80.0.2'
    RemoteUser = 'bob'
    IdentityFile = "$HOME\.ssh\relaypilot"
    PeerHostPublicKey = '.\host-b.pub'
}
.\Test-MeshPair.ps1 @probe -OutFile .\a-base.json
```

工具绑定本机 Tailscale 源地址，以固定主机公钥、非交互公钥认证和随机回显验证真实会话。默认远端命令解释器为 Windows 的 `cmd.exe`。测试已授权的 Unix 对端可加 `-RemoteShell Unix`。脚本不自动更改网络、开启服务、重试密码或接受未知主机密钥。

在 TUN 和 aTrust 同时启用时分别生成基线报告。收齐 A、B 两份后检查设备身份是否交叉匹配、两个方向是否都实际登录、各自的代表性路由是否命中预期网卡。

```powershell
.\Compare-MeshPair.ps1 -ReportA .\a-base.json -ReportB .\b-base.json -RequireBothVpn
```

## 验证切网期间的持续连接

两台机器先对时，并在各自终端同时运行测试。两边都看到 `SSH established` 后再等约 10 秒，然后只在 A 上切换 TUN。B 端保留自己的 `$probe`，把报告名改为 `b-tun.json`，省略 `-RequireChange Tun`。测试不会主动切换网络。

```powershell
.\Test-MeshPair.ps1 @probe -ObserveSeconds 90 -RequireChange Tun -OutFile .\a-tun.json
.\Compare-MeshPair.ps1 -ReportA .\a-tun.json -ReportB .\b-tun.json -RequireChange Tun
```

把 `Tun` 换成 `Campus`、`Uplink`，逐项测试 aTrust 连接变化和物理网络切换。每次使用新文件名。两份报告的持续会话窗口需要覆盖变化前后的有效采样。换订阅或节点时可只用 `-ObserveSeconds 90`，另行记录操作时间，工具无法从系统路由证明应用内部确实换线。持续会话测试不会用新连接替代断开的会话，断开后请分别生成新的基线报告检查恢复。

## 结果解释

- `Test-MeshPair.ps1` 退出码 0 表示所请求的 SSH 试验通过，1 表示检查失败或未观察到所要求的变化，2 表示仅检查了就绪条件、没有登录。仅有 `not-tested` 不能证明连通。`Compare-MeshPair.ps1` 的 `passed` 仅覆盖指定的比较条件，`bothListenersMeshOnly` 单独标记两端监听范围。
- 诊断 JSON 仅记录经哈希截断的节点标签、路由类别、时间、心跳和结果，不记录明文 IP、用户名、主机名、密钥或外部命令输出。标签可用于关联报告。已有文件不会被覆盖。
- 公网与校园代表目标分别为 `1.1.1.1` 和 `202.119.32.7`，只读取 Windows 最佳路由。路由归属无法证明所有流量、DNS 或网站可达。物理切换根据默认接口和网关变化识别，短暂变化、同网关切换或非标准网卡名称可能无法判定。
- `.\Test-MeshOffline.ps1` 使用合成数据验证地址边界、选路、指纹、SSH 模板和双向报告，不接触远端，也不配置系统。
