<!-- Release-notes skeleton. Entries accumulate in ./Changelog.md as PRs land;
     before publishing a release, distill them:
     - user-visible changes only — no dev tooling, CI fixes, or refactors whose
       effect is already covered by another entry
     - describe outcomes, not internals: no internal module names, IPC or
       protocol details, or implementation mechanics — write what the user
       observes, not how the code achieves it
     - one line per theme: merge entries that share a root cause
     - each entry fits a single readable line (about 60 CJK characters); if it
       overflows, it is packing multiple themes or detail that belongs in the
       linked issue/PR — split it or drop the detail
     - line grammar: open with a verb (修复/新增/优化), with the platform
       first (Windows/macOS/Linux) when the change is platform-specific;
       merge sub-symptoms as 主题：症状、症状; full-width punctuation,
       「」 for UI labels, backticks for config keys and commands
     - platform entries sit under their platform heading (bold, emoji
       prefixed, ordered Windows/macOS/Linux, combined for pairs like
       macOS/Linux) at the end of their section;
       scripts-workflow/group_platforms.sh regroups, --check verifies
     HTML comments are stripped by the update dialog's sanitizer and hidden on
     GitHub, so they never reach users. -->
## v4.0.0 · Windows 正式版

- 新增「网络主页」，分别控制系统代理与 TUN，查看校园网络和远程连接状态。
- 新增「网络诊断」，可按域名或应用查看规则预测，和内核的实际连接对照。
- 支持按订阅设置 TUN 接管范围，并为多个业务组单独设置锁定和节点保持时间。
- 优化选线恢复，减少订阅切换时手动选择被覆盖的情况。
- 新增按应用汇总近期流量的视图，保留原有网站用量统计。
- 修复内核停止时修改 TUN 设置可能意外重启内核或在下次启动时重新接管的问题。

## v3.1.1 · Windows 正式版

- 新增一键安装，双击安装包即可按默认设置安装或在原目录升级，完成后自动打开客户端。
- 恢复签名自动更新，已开启自动更新的兼容旧版可后台下载，待下次完整启动时升级。
- 新增「一键 SSH」，可自动重连原网络、等待对端上线，验证登录后打开终端。
- 新增「开启自动接收」，授权一次后可在开机联网时恢复本机 SSH，已有配对无需重做。

## v3.1.0 · Windows 正式版

- 优化全站视觉设计，升级白瓷翡翠与黑曜极光双主题配色及半透明玻璃态卡片材质。
- 优化「控制中心」顶部概览区与侧边栏导航，新增动态极光光晕、发光指示条及快捷键帽样式。
- 优化实时流量折线图与统计卡片，新增渐变面积填充、柔和光晕与等宽数值展示。
- 统一「互联网代理」、「订阅管理」、「系统设置」和「流媒体解锁」页面暗色材质并消除选中抖动。
- 新增应用内 GitHub 发行版直连检查与下载通道，无更新签名密钥时也可校验 SHA-256 后自动升级。

## v3.0.1 · Windows 正式版

- 恢复「虚拟网卡模式」的「直连放行应用」，支持选择运行中的应用、程序文件或目录。
- 明确规则优先级，先匹配虚拟内网保护和自定义分流，再匹配应用绕行和订阅原规则。
- 优化 TUN 设置保存，取消时保留原名单，避免把临时设备路由写入手动排除网段。
- 修复按规则过滤 Fake-IP 的订阅添加远程控制应用后可能无法加载的问题。

## v3.0.0 · Windows 正式版

- 新增「控制中心」，集中显示代理、校园 VPN、虚拟内网和常用工作区，支持简洁与专业布局。
- 新增「网络场景」，提供六套预设、自定义条件和切换预览，失败时尝试回退并保留可核对的快照。
- 新增「可视化分流」，按订阅编排域名、进程和 IP 网段规则，保存前可预演匹配结果。
- 扩展智能选线，显示线路评分、响应波动与探测失败率，支持按场景调整选线权重。
- 新增「远程工作区」，收藏 VS Code 远程目录、SSH、SFTP、远程桌面和 HTTPS 网站。
- 新增「网络诊断」，支持域名与可信设备测试、修复预览和脱敏报告导出。
- 新增「任务中心」，集中跟踪组件、网络、配对和订阅等操作，切换页面保留进度。
- 新增分组导航和 `Ctrl + K` 搜索，可直接打开页面、场景和工作区。
- 新增「南大 VPN」和「组件管理」，集中检查六项组件，按需从南大门户获取 aTrust。
- 优化后台检测和用量采集，减少空闲轮询，单项组件检查失败时保留其他结果。

## v2.6.0 · Windows 正式版

- 新增「虚拟网卡模式」的「直连放行应用」，支持按运行中应用、程序或目录在开启 TUN 时强制走本地直连。

## v2.5.17 · Windows 正式版

- 新增 SSH 配对步骤和耗时显示，Windows 提供安装进度时同步显示百分比。
- 优化配对等待提示，说明本机准备完成后最多等待对方 3 分钟。
- 新增 OpenSSH 安装失败提示，可在缺少服务端时手动选择独立版服务端（预览）。
- 新增 Tailscale 连接较慢时的登录和设备审批提示。

## v2.5.16 · Windows 正式版

- 新增启动检查、后台下载和下次启动自动安装，可在设置中关闭或手动检查。
- 新增「虚拟内网」界面，支持安装 Tailscale、配对双向 SSH 和撤销授权。
- 新增「排除澳门节点」，可与「排除香港节点」分别设置。

## v2.5.15 · 双机互联测试版

- Windows 可在虚拟内网页安装 Tailscale，按需关闭 DNS 和子网接管。
- 两端核对配对码后自动配置 OpenSSH、验证公钥登录，支持在界面启动和撤销本机授权。

## v2.5.14 · 双机互联测试版

- Windows 新增虚拟内网，可从可信设备启动 SSH、SFTP 或 VS Code 远程开发。
- Windows 新增双机路由核验，可自动协调 TUN 排除地址并提示校园 VPN 冲突。

## v2.5.13

- Windows 发布 RelayPilot 正式版，升级后沿用 Preview 的订阅、策略组、自动切换记录和网站用量。

## v2.5.12

- 新增「规则」页的「排除香港节点」开关，可随时恢复订阅中的香港线路。

## v2.5.10

<details>
<summary><strong> 🐞 修复问题 </strong></summary>

- 修复全局模式缺少 `GLOBAL` 策略组，无法单独选择全局出口
- 修复服务模式下，SSH 节点的 `private-key` 使用私钥文件时内核无法启动
- 修复服务模式下，内核更新的 GEO 数据库不会同步回应用目录，导致使用新分类的规则无法通过校验
- 修复订阅的 DNS 配置变化后，「DNS 覆写」实际已关闭但开关仍显示开启且没有提示

**🖥️ Windows**

- Windows：修复安装程序重新安装或覆盖时未提示退出运行中应用，导致卸载报错或覆盖失败

</details>

<details>
<summary><strong> ✨ 新增功能 </strong></summary>


</details>

<details>
<summary><strong> 🚀 优化改进 </strong></summary>


</details>
