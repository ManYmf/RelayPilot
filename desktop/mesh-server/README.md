# 两台设备的自建控制端与中继

如果两台电脑使用托管的 Tailscale 已能稳定连接，可以继续用托管服务。需要自行管理设备审批、控制端数据或中继位置时，再启用这一套独立部署。它使用固定版本 [Headscale 0.29.8](https://github.com/juanfont/headscale/releases/tag/v0.29.8) 及内置 DERP。只配置这一处中继，服务器停机时没有公共中继兜底。

## 准备服务器

在有公网可达地址的 Linux 主机上安装 Docker Engine、Docker Compose v2 和 Python 3.9+。准备专用域名，例如 `mesh.your-domain.tld`，将 A 记录指向服务器。只有在 IPv6 可达时才添加 AAAA。把整个 `mesh-server` 目录复制到服务器的受限目录，后续操作都在其中完成。

| 入站端口 | 功能 |
| --- | --- |
| TCP 443 | 控制端、加密中继与 Let's Encrypt TLS-ALPN-01 证书校验 |
| UDP 3478 | STUN 地址发现，帮助建立端到端直连 |

域名应直接到达 Headscale，避免 CDN 或其他 HTTPS 服务抢占验证流量。此服务不发布 gRPC 管理端口、监控端口或设备 SSH 端口。管理命令通过容器内的 Unix 套接字执行，仅给可信管理员 Docker 权限。

## 初始化

将下面的域名替换为自己的域名，不带协议、路径或端口。第一次部署时将域名写入目录中的 `.env`，以后复用同一文件。不要覆盖已有环境文件。

```sh
umask 077
test -e .env || printf '%s\n' 'MESH_DOMAIN=mesh.your-domain.tld' > .env
docker compose config --quiet
docker compose pull
docker compose run --rm --no-deps headscale configtest
docker compose up -d --wait
docker compose exec headscale headscale policy check --file /etc/headscale/policy.json
docker compose exec headscale headscale users create relay
```

`configtest` 会在持久卷中初始化数据库和密钥，只在服务尚未启动时执行。若已有名为 `relay` 的用户，跳过创建步骤。用 `docker compose ps` 和 `docker compose exec headscale headscale health` 查看运行情况。从外网访问 `https://你的域名/health` 验证域名、证书和端口映射。容器健康检查本身不能证明公网可达。

## 登记和配对

1. 在电脑 A 上安装官方 Tailscale，进入 RelayPilot 的虚拟内网页面。使用尚未登录的客户端，填写控制端完整地址，例如 `https://mesh.your-domain.tld`，再登录。已连接其他网络的电脑请先确认切换账号不会切断当前管理会话。
2. 在受信任的管理终端核对浏览器中显示的注册请求。下列命令中的 `AUTH_ID_A` 替换为本次请求的 Auth ID。禁止将注册链接、注册 ID 或私钥写入共享记录。

```sh
docker compose exec headscale headscale auth register --user relay --auth-id AUTH_ID_A
docker compose exec headscale headscale nodes list
```

3. 对电脑 B 重复上述操作，使用 B 的新 Auth ID。分别核对设备名称、虚拟地址和数字 ID。未打标签的节点没有访问授权。两台设备都不应接受或发布子网、使用出口节点或接管 DNS。
4. 假设确认 A 的数字 ID 为 `1`、B 为 `2`，执行下面的命令。脚本仅允许恰好两个已登记的指定 ID。发现已有其他标签、路线发布或策略变动时会停止。若只成功设置了第一个标签，修正问题后可用相同参数重试。

```sh
python3 pair.py 1 2
python3 pair.py 1 2 --check
docker compose exec headscale headscale nodes list
```

5. 在每台 RelayPilot 中选择另一台已核对的设备、保存对端 SSH 用户名并启用配对。两端各自配置 OpenSSH 服务、公钥和只允许指定对端的入站规则，首次连接通过可信渠道核对 SSH 主机密钥指纹。两边分别实际登录一次，并用 `tailscale ping 对端虚拟IP` 查看直连或中继情况。检测到中继时可用 `tailscale netcheck` 检查是否显示 RelayPilot 区域。只看到直连时还未验证中继回退。

[访问策略](config/policy.json) 仅允许两个标签之间双向访问 TCP 22，SSH、SFTP 和 VS Code Remote - SSH 可共用此端口。两个标签都没有自助分配权限。策略按标签授权，无法自动限制每个标签只能有一台设备，务必用脚本配对，禁止给第三台设备重复添加标签。不要移除 `grants` 或策略文件路径，空白默认策略可能放行所有节点间流量。此部署关闭 MagicDNS 和 Taildrop，未授予子网或互联网出口权限。

## 撤销与恢复

设备丢失或更换时，先在仍可控制的电脑上撤销丢失设备的 SSH 公钥、清除配对并关闭对应入站许可。再查验数字 ID，删除对应节点，以下以 ID `2` 为例。确认提示前复核设备。

```sh
docker compose exec headscale headscale nodes list
docker compose exec headscale headscale nodes delete --identifier 2
docker compose exec headscale headscale nodes list
```

带标签的设备默认不会按普通设备的有效期失效，请及时手工撤销。替代设备重新登记后，用新的数字 ID 运行配对脚本，更新防火墙、主机指纹和公钥，再在 RelayPilot 中重新配对。现有 SSH 会话如需立即终止，需在目标系统上单独结束。

数据库、Noise 与 DERP 密钥、证书及 ACME 账户信息保存在命名卷 `relaypilot-mesh_state`。维护前先执行 `docker compose stop`，对整个卷及配置做加密备份，之后用 `docker compose up -d --wait` 恢复。保留原域名和卷，不要使用 `down -v`。变更策略前后均检查文件，重启服务使变更生效，重新执行 `pair.py 1 2 --check` 和双向 SSH 验证。

可参阅官方的[容器安装说明](https://headscale.net/stable/setup/install/container/)、[证书设置](https://headscale.net/stable/ref/tls/)、[DERP 配置](https://headscale.net/stable/ref/derp/)、[节点登记](https://headscale.net/stable/ref/registration/)及[访问策略](https://headscale.net/stable/ref/policy/)。
