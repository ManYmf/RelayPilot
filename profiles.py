"""Read local Clash profiles into a private, loopback-only Mihomo configuration."""
from __future__ import annotations

import json
from pathlib import Path
import re
import shutil
import sys
import unicodedata

import yaml


GROUP = "RelayPilot 自动线路"
SAKURA_FALLBACK = "海外故障切换"
REGIONS = ("新加坡", "日本", "台湾", "美国")
DENIED = re.compile(r"香港|香[\s_-]*港|🇭🇰|hong[\s._-]*kong|(?<![a-z])hk(?:g|bn)?(?![a-z])|5\s*(?:倍|[x×])", re.I)
PHYSICAL = {"ss", "ssr", "vmess", "vless", "trojan", "http", "socks5", "hysteria",
            "hysteria2", "tuic", "wireguard", "snell", "anytls", "mieru"}
FIXED = {"DIRECT", "REJECT", "REJECT-DROP"}
RESERVED = FIXED | {"GLOBAL", "PASS", "COMPATIBLE", GROUP}
SIMPLE_RULES = {
    "DOMAIN", "DOMAIN-SUFFIX", "DOMAIN-KEYWORD", "DOMAIN-WILDCARD", "DOMAIN-REGEX",
    "IP-CIDR", "IP-CIDR6", "SRC-IP-CIDR", "SRC-PORT", "DST-PORT", "PROCESS-NAME",
    "PROCESS-PATH", "PROCESS-NAME-REGEX", "PROCESS-PATH-REGEX", "NETWORK", "GEOIP", "SRC-GEOIP",
}


class ProfileError(ValueError):
    """Safe to display to the user. Never include parser output or credentials."""


def _app_dir() -> Path:
    if getattr(sys, "frozen", False):
        return Path(sys.executable).resolve().parent
    return Path(__file__).resolve().parent


def _legacy_profile() -> Path:
    return Path.home() / ".config" / "com.vortex.helper" / "config.yaml"


def default_profile(saved: str | None = None) -> Path:
    if isinstance(saved, str) and saved and not saved.startswith(("\\\\", "//")):
        previous = Path(saved)
        if previous.is_file():
            return previous
    directory = _app_dir()
    for filename in ("config.yaml", "config.yml"):
        candidate = directory / filename
        if candidate.is_file():
            return candidate
    try:
        copies = [p for p in directory.iterdir() if p.suffix.lower() in (".yaml", ".yml") and p.is_file()]
    except OSError:
        copies = []
    if len(copies) == 1:
        return copies[0]
    legacy = _legacy_profile()
    return legacy if legacy.is_file() else directory / "config.yaml"


def default_core() -> Path:
    app = _app_dir()
    candidates = [app / "runtime" / "mihomo.exe", app / "Windows" / "runtime" / "mihomo.exe"]
    for candidate in candidates:
        if candidate.is_file():
            return candidate
    raise ProfileError("找不到 Mihomo 内核，请将 mihomo.exe 放入程序的 runtime 目录。")


class _LocalLoader(yaml.SafeLoader):
    def compose_node(self, parent, index):
        if self.check_event(yaml.AliasEvent):
            raise ProfileError("暂不支持 YAML 别名，请展开后重新导入。")
        return super().compose_node(parent, index)


def _read(path: Path) -> dict:
    if str(path).startswith(("\\\\", "//")):
        raise ProfileError("请选择本机磁盘上的 Clash YAML 配置。")
    try:
        with path.open("rb") as handle:
            data = handle.read(8 * 1024 * 1024 + 1)
        if len(data) > 8 * 1024 * 1024:
            raise ProfileError("配置超过 8 MB，请精简后导入。")
        source = yaml.load(data.decode("utf-8-sig"), Loader=_LocalLoader)
    except (OSError, UnicodeError, yaml.YAMLError, RecursionError, OverflowError) as exc:
        raise ProfileError("无法读取配置，请检查文件权限、UTF-8 编码和 YAML 格式。") from None
    if isinstance(source, list):
        source = {"proxies": source}
    if not isinstance(source, dict) or not isinstance(source.get("proxies"), list):
        raise ProfileError("需要含 proxies 节点列表的本地 Clash YAML；也可直接导入节点列表。")
    if any(source.get(key) for key in ("proxy-providers", "rule-providers", "sub-rules", "script")):
        raise ProfileError("配置依赖外部提供者、子规则或脚本，请先导出含内联节点和普通规则的版本。")
    return source


def _index(items, label: str) -> dict:
    if not isinstance(items, list):
        raise ProfileError(f"{label}必须是列表。")
    indexed = {}
    for item in items:
        if not isinstance(item, dict):
            raise ProfileError(f"{label}格式有误。")
        name = item.get("name")
        if (not isinstance(name, str) or not name.strip() or name != name.strip()
                or len(name) > 512 or any(ord(c) < 32 for c in name)):
            raise ProfileError(f"{label}含有空名称、控制字符或过长的名称。")
        if name.upper() in RESERVED or name == GROUP or name in indexed:
            raise ProfileError(f"{label}存在重名或占用了内核内置名称。")
        indexed[name] = item
    return indexed


def _candidate_names(nodes: dict, groups: dict, sakura: bool) -> list[str]:
    names = list(nodes)
    if any(g.get("use") or g.get("include-all-providers") for g in groups.values()):
        raise ProfileError("策略组使用动态提供者，请先将节点展开为本地列表。")
    if SAKURA_FALLBACK in groups:
        group = groups[SAKURA_FALLBACK]
        members = group.get("proxies")
        if (group.get("type") != "fallback" or not isinstance(members, list)
                or any(not isinstance(n, str) or n not in nodes for n in members)):
            raise ProfileError("原有海外故障切换组必须只包含已定义的实体节点。")
        names = list(dict.fromkeys(members))
        sakura = True
    names = [n for n in names if not DENIED.search(unicodedata.normalize("NFKC", n))]
    if sakura:
        names = [n for n in names if any(region in n for region in REGIONS)]
        if SAKURA_FALLBACK not in groups:
            names.sort(key=lambda n: next(i for i, r in enumerate(REGIONS) if r in n))
    if not names:
        raise ProfileError("按地区、倍率和原策略筛选后，没有可用的实体节点。")
    return names


def _check_node(node: dict):
    protocol = node.get("type")
    if not isinstance(protocol, str) or protocol not in PHYSICAL:
        raise ProfileError("节点列表包含暂不支持的协议或非实体出口。")
    if (not isinstance(node.get("server"), str) or not node["server"].strip()
            or type(node.get("port")) is not int or not 1 <= node["port"] <= 65535):
        raise ProfileError("实体节点需要服务器地址和有效的数字端口。")
    if any(k in node for k in ("dialer-proxy", "interface-name", "routing-mark", "peers",
                              "private-key-path", "ca", "ca-str", "cert", "key", "certificate", "private-key-file")):
        raise ProfileError("暂不支持节点的链式出口、外部证书、接口绑定或多对端依赖。")
    plugin = node.get("plugin")
    if plugin is not None and (not isinstance(plugin, str) or plugin not in {"obfs", "v2ray-plugin"}):
        raise ProfileError("节点需要暂不支持的插件。")
    try:
        json.dumps(node, allow_nan=False)
    except (TypeError, ValueError, OverflowError, RecursionError):
        raise ProfileError("节点含有无法导入的数据类型。") from None


def _route_rules(source: dict, targets: set) -> tuple[list[str], bool]:
    rules = source.get("rules", [])
    if not isinstance(rules, list):
        raise ProfileError("rules 必须是规则列表。")
    result = []
    geoip = False
    has_match = False
    for rule in rules:
        if not isinstance(rule, str):
            raise ProfileError("规则必须是 Clash 格式的字符串。")
        fields = [field.strip() for field in rule.split(",")]
        kind = fields[0].upper()
        fields[0] = kind
        if has_match:
            raise ProfileError("MATCH 后仍有规则，请将最终匹配规则移到末尾。")
        if kind == "MATCH" and len(fields) == 2:
            target_index = 1
            has_match = True
        elif kind in SIMPLE_RULES and 3 <= len(fields) <= 4 and fields[1]:
            target_index = 2
            if len(fields) == 4 and (fields[3] != "no-resolve" or kind not in {"IP-CIDR", "IP-CIDR6", "GEOIP", "SRC-GEOIP", "SRC-IP-CIDR"}):
                raise ProfileError("暂不支持该分流规则的附加参数。")
            if kind in {"GEOIP", "SRC-GEOIP"}:
                geoip = True
        else:
            raise ProfileError("配置含有不支持的分流规则；请展开规则集、逻辑规则或外部地理依赖。")
        target = fields[target_index]
        if target not in FIXED:
            if target not in targets and target != "GLOBAL":
                raise ProfileError("有规则指向未定义或不支持的出口。")
            fields[target_index] = GROUP
        result.append(",".join(fields))
    if not has_match:
        result.append(f"MATCH,{GROUP}")
    return result, geoip


def _prepare_geoip(profile: Path, runtime_dir: Path):
    dest = runtime_dir / "Country.mmdb"
    bundled = _app_dir() / ("runtime" if getattr(sys, "frozen", False) else "third-party")
    for directory in (profile.parent, _legacy_profile().parent, bundled):
        source = directory / "Country.mmdb"
        if source.is_file():
            try:
                if source.resolve() != dest.resolve():
                    runtime_dir.mkdir(parents=True, exist_ok=True)
                    shutil.copyfile(source, dest)
            except OSError:
                raise ProfileError("无法把本机 Country.mmdb 复制到运行目录。") from None
            return
    raise ProfileError("GEOIP 规则需要 Country.mmdb，请完整解压 Windows 下载包，或将数据库放在所选配置旁边。")


def build_config(profile: Path, mixed_port: int, api_port: int, secret: str, runtime_dir: Path) -> tuple[dict, list[str]]:
    if (any(type(p) is not int or not 1 <= p <= 65535 for p in (mixed_port, api_port))
            or mixed_port == api_port or not isinstance(secret, str) or not secret.strip()):
        raise ProfileError("本地监听端口必须有效且互不相同，控制接口需要独立口令。")
    profile = Path(profile)
    source = _read(profile)
    nodes = _index(source["proxies"], "节点")
    groups = _index(source.get("proxy-groups", []), "策略组")
    if nodes.keys() & groups.keys():
        raise ProfileError("节点和策略组之间存在重名。")
    names = _candidate_names(nodes, groups, profile.resolve() == _legacy_profile().resolve())
    for name in names:
        _check_node(nodes[name])
    rules, geoip = _route_rules(source, nodes.keys() | groups.keys())
    if geoip:
        _prepare_geoip(profile, Path(runtime_dir))
    config = {
        "mixed-port": mixed_port, "bind-address": "127.0.0.1", "allow-lan": False,
        "external-controller": f"127.0.0.1:{api_port}", "secret": secret, "mode": "rule",
        "log-level": "warning", "geo-auto-update": False, "geodata-mode": False,
        "profile": {"store-selected": False}, "proxies": [nodes[n] for n in names],
        "proxy-groups": [{"name": GROUP, "type": "select", "proxies": names}],
        "rules": rules,
    }
    return config, names
