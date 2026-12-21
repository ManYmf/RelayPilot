# RelayPilot 南大校园三级分流 · 1.0.0

在 Windows 上同时使用南京大学 aTrust 和 RelayPilot 时，可以把这份脚本加到**一条订阅**里。它把校内服务和常用学术资源交给 aTrust，国内站点直连，境外站点使用订阅已有的代理组。

[下载脚本和说明](https://github.com/ManYmf/RelayPilot/releases/download/nju-routing-v1.0.0/RelayPilot-NJU-routing-1.0.0.zip) · [查看脚本源码](https://github.com/ManYmf/RelayPilot/blob/nju-routing-v1.0.0/desktop/examples/nju-routing/RelayPilot-NJU.js) · [校验值](https://github.com/ManYmf/RelayPilot/releases/download/nju-routing-v1.0.0/SHA256SUMS.txt)

## 安装前

- 适用于 **Windows 版 RelayPilot** 的「扩展脚本」，使用支持 GeoSite、GeoIP 和内联规则集的 Mihomo 内核。建议开启规则模式、TUN 和系统代理。请自行准备有效订阅，并按[南大信息中心的说明](https://itsc.nju.edu.cn/21601/listm.htm)登录 aTrust。
- **先备份目标订阅的原扩展脚本。** 本脚本会替换订阅生成的常规分流规则，包括原先的流媒体、应用、端口和特定网站选线。它会保留显式拒绝规则及能识别的广告拦截策略。已有自定义脚本、企业访问控制、特殊 DNS 或复杂分流时，请先审阅并手动合并。可保留原订阅，先在单独的测试订阅上试用。
- 下载后解压，用文本编辑器打开 `RelayPilot-NJU.js`。可以在 PowerShell 里运行 `Get-FileHash .\RelayPilot-NJU.js -Algorithm SHA256`，与同一版本的 `SHA256SUMS.txt` 比对。无需双击执行 JS 文件，也无需下载 GitHub 自动生成的整个项目源码。

## 添加到一个订阅

1. 在 RelayPilot 打开「订阅管理」。旧版入口名为「订阅」。右键目标订阅卡片，选「扩展脚本」。请避开「全局扩展脚本」，以免影响其他订阅。
2. 另存编辑器中的旧内容，复制 `RelayPilot-NJU.js` **全文**，选中编辑器中的全部内容后粘贴。订阅链接输入框只用于订阅地址。
3. 默认保留 `const OVERSEAS_GROUP = "";`。脚本会从原有境外规则或末尾的 `MATCH` 查找可用组。如果想指定出口，把引号内的内容改成代理页中的完整组名，例如 `const OVERSEAS_GROUP = "节点选择";`。保留组名中的空格和表情，在该组中选一个可用代理节点。
4. 点击「保存」。若目标订阅尚未启用，选择「使用」。打开「查看运行时订阅」，搜索 `NJU-Library`、`校园优先` 和 `redir-host`。如未生效，点订阅页顶部的「重新激活订阅」，再查看脚本日志。

## 确认流量走向

在客户端的「连接」或「日志」里查看新建连接。已打开的网页可能复用旧连接，建议重新打开测试页面。

| 访问目标 | 应看到的出口 | 如何核对 |
| --- | --- | --- |
| [南大图书馆](https://lib.nju.edu.cn/)、[IEEE Xplore](https://ieeexplore.ieee.org/)、[Nature](https://www.nature.com/) | 校园优先 → aTrust 本机接管 | 核对 aTrust 的连接记录或网站显示的机构身份。aTrust 先接走的连接可能不会出现在 RelayPilot 中。 |
| 百度、哔哩哔哩、B 站游戏登录 | DIRECT | 登录组件使用真实地址，不再依赖 RelayPilot 的虚拟 IP。 |
| GitHub、Google、ChatGPT | 所选境外代理组 → 节点 | 检查最终节点。如果显示 DIRECT，请核对组名和组内选择。 |

规则覆盖南大域名、三个校园公网段和 **42 个学术资源域名后缀**。学术名单参考[南大图书馆的校外资源说明](https://lib.nju.edu.cn/info/1012/2764.htm)，并在一台已连接 aTrust 的 Windows 电脑上核对了解析路径。它是静态选集，学校授权和可访问的全文范围以[图书馆数据库目录](https://libdb.nju.edu.cn/)和个人权限为准。可在脚本的 `lib` 数组里按需增减域名。

## 兼容性和网络行为

- **校园路径**使用 Windows 的回环接口配合 aTrust 本机接管。校园组按需用南大图书馆主页做健康检查，间隔 10 分钟。校园入口不可用时会尝试普通直连。这个检查只反映探测站点的可达性。VPN 登录入口以及托管在腾讯企业邮的南大邮箱域名（`mail.nju.edu.cn`、`mail.smail.nju.edu.cn` 及其 IMAP/SMTP/POP 域名）优先直连，避免被回环接口拦截导致无法访问。脚本不会代为登录，也不会修改学校策略。
- **DNS** 使用 `redir-host`，校园和名单中的学术域名用系统 DNS。国内沿用订阅的常规解析器，缺省使用阿里和腾讯的加密 DNS。已知境外域名通过所选代理组向 Cloudflare 的 `1.1.1.1` 发起加密 DNS 查询。如果节点引导解析未设置或指向本机回环，会改用上述国内加密解析器以避免循环。客户端 DNS 页面中的显式覆盖可能优先于脚本。
- **域名识别**在订阅未指定 `sniffer` 时启用，限于 443 端口的 TLS 和 QUIC，用于在共享 IP 或缓存过期时恢复目标域名。脚本不安装证书，不解密网页内容。
- **优先级**由客户端和脚本共同决定。虚拟内网保护、客户端可视化分流、TUN 应用绕行等可能先匹配。脚本保留的阻断规则在三级分流之前。普通域名先按国内、境外域名库分类，再按中国 IP 判断，剩余连接用所选境外组。
- **没有生成规则时**，先看脚本日志。缺少有效代理组、默认拒绝访问、名称冲突或包含子规则的配置会保留原样。若校园组一直选直连，请先检查 aTrust 和学校授权，再用 `netsh interface ipv4 show interfaces` 核对回环接口名称，将脚本顶部的 `LOOPBACK` 改为本机实际名称。

## 更新和恢复

脚本随当前订阅保存。正常刷新订阅后会重新计算规则，删除该订阅并重建时需要重新添加。脚本本身不随 GitHub 发行版自动升级。

恢复时，打开同一订阅的「扩展脚本」，粘回原备份并保存。如果原来使用默认空脚本，可以保存以下内容，然后重新激活订阅。

```js
function main(config, profileName) {
  return config;
}
```

此发行包只包含脚本、说明和校验值，不含节点、订阅地址、校园账号或客户端安装程序。
