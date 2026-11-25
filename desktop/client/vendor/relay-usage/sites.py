"""Group observed hosts into sites using an offline Public Suffix List."""
from functools import cache
from ipaddress import ip_address
from pathlib import Path


BILIBILI_DOMAINS = frozenset({
    "bilibili.com", "b23.tv", "hdslb.com", "hdslb.net", "bilivideo.com", "bilivideo.cn",
})


@cache
def _suffix_rules():
    rules = set()
    path = Path(__file__).with_name("third-party") / "public_suffix_list.dat"
    with path.open(encoding="utf-8") as source:
        for line in source:
            rule = line.strip()
            if rule and not rule.startswith("//"):
                rules.add(rule if rule.isascii() else rule.encode("idna").decode("ascii"))
    return rules


def site_for_host(host):
    """Return a display name for a validated, port-free destination host."""
    host = host.lower().rstrip(".")
    try:
        return str(ip_address(host))
    except ValueError:
        pass
    if not host.isascii():
        host = host.encode("idna").decode("ascii")
    rules = _suffix_rules()
    labels = host.split(".")
    # Walk from the most specific suffix. An exception is itself registrable.
    for index in range(len(labels) - 1):
        suffix = ".".join(labels[index:])
        if "!" + suffix in rules:
            return suffix
        if suffix in rules or "*." + ".".join(labels[index + 1:]) in rules:
            domain = ".".join(labels[max(0, index - 1):])
            break
    else:
        domain = ".".join(labels[-2:])
    return "哔哩哔哩（B站）" if domain in BILIBILI_DOMAINS else domain
