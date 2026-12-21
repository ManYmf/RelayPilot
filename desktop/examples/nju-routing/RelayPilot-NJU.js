// RelayPilot NJU routing 1.0.0 — Windows, per-profile extension script.
// This replaces traffic classification. Back up custom rules and read README.md first.
function main(config, profileName) {
  // Leave empty to reuse a recognized international group or the final MATCH group.
  const OVERSEAS_GROUP = "";
  const LOOPBACK = "Loopback Pseudo-Interface 1";
  const LIBRARY = "NJU-Library";
  const CAMPUS = "校园优先";
  const LOCAL = "aTrust 本机接管";
  const groups = config["proxy-groups"] || [];
  const nodes = config.proxies || [];
  const rules = config.rules || [];
  const sets = config["rule-providers"] || {};
  const skipped = reason => {
    console.warn("NJU 分流未应用：" + reason);
    return config;
  };

  if (!Array.isArray(rules) || !Array.isArray(nodes) || !Array.isArray(groups)) {
    return skipped("仅支持标准 Mihomo 订阅。");
  }
  if (sets[LIBRARY] || groups.concat(nodes).some(p => p.name === LOCAL || p.name === CAMPUS)) {
    return skipped("已应用或名称冲突，请检查 NJU-Library、校园优先和 aTrust 本机接管。");
  }

  // A named selector can itself be a DIRECT-only alias. Accept a path to a real
  // node or a provider, never synthesize a global group or switch the user's choice.
  function hasNode(name, seen) {
    if (!name || /^(DIRECT|REJECT|REJECT-DROP|PASS|GLOBAL|COMPATIBLE)$/i.test(name)) return false;
    if (seen.indexOf(name) !== -1) return false;
    const node = nodes.find(p => p.name === name);
    if (node) return !/^(direct|reject|pass|dns)$/i.test(node.type);
    const group = groups.find(g => g.name === name);
    if (!group) return false;
    seen.push(name);
    if ((group.use || []).some(id => (config["proxy-providers"] || {})[id])) return true;
    if ((group["include-all"] || group["include-all-providers"]) &&
        Object.keys(config["proxy-providers"] || {}).length) return true;
    if ((group["include-all"] || group["include-all-proxies"]) &&
        nodes.some(p => !/^(direct|reject|pass|dns)$/i.test(p.type))) return true;
    return (group.proxies || []).some(id => hasNode(id, seen));
  }

  const candidates = [];
  if (OVERSEAS_GROUP) {
    candidates.push(OVERSEAS_GROUP);
  } else {
    for (const rule of rules) {
      const m = /^(?:GEOSITE,(?:geolocation-!cn|gfw)|DOMAIN-SUFFIX,(?:google\.com|github\.com)),([^,]+)$/i.exec(rule);
      if (m) candidates.push(m[1].trim());
    }
    const last = /^MATCH,([^,]+)$/i.exec(rules[rules.length - 1] || "");
    if (last) candidates.push(last[1].trim());
  }
  const abroad = candidates.find(name => !/[,#&\r\n]/.test(name) &&
    groups.some(g => g.name === name) && hasNode(name, []));
  if (!abroad) return skipped("请填写 OVERSEAS_GROUP，使用含代理节点的现有策略组全名。");

  // Only use university access for the listed resources. Keep other overseas
  // services, including search engines and general-purpose CDNs, on the proxy.
  const lib = [
    "nature.com", "springer.com", "link.springernature.com", "pubs.rsc.org",
    "cnki.net", "sciencedirect.com", "engineeringvillage.com", "scopus.com",
    "webofscience.com", "iopscience.iop.org",
    "ebscohost.com", "search.ebsco.com", "proquest.com", "wanfangdata.com.cn",
    "jove.com", "reaxys.com", "dl.acm.org", "pubs.acs.org", "emerald.com",
    "ieeexplore.ieee.org", "iresearchbook.cn", "tandfonline.com",
    "taylorfrancis.com", "opg.optica.org",
    "itextbook.cn", "pishu.com.cn", "onlinelibrary.wiley.com",
    "ovid.com", "gale.com", "westlaw.com", "airitilibrary.cn", "ascelibrary.org",
    "patyee.com", "pubs.aip.org", "pnas.org", "science.org",
    "journals.aps.org", "journals.sagepub.com", "cambridge.org",
    "jstor.org", "academic.oup.com", "annualreviews.org"
  ];

  // Keep explicit blocking rules, including logical rules with nested commas.
  // A terminal reject is a deliberate access policy, not a routing default.
  const blocking = ["REJECT", "REJECT-DROP"];
  for (let i = 0; i < groups.length; i++) {
    const before = blocking.length;
    for (const g of groups) {
      if (blocking.indexOf(g.name) !== -1) continue;
      if ((g.proxies || []).some(p => blocking.indexOf(p) !== -1) ||
          /广告过滤|广告拦截|拦截广告|ad[-_ ]?(?:block|filter)/i.test(g.name)) blocking.push(g.name);
    }
    if (before === blocking.length) break;
  }
  function policyName(rule) {
    const parts = rule.split(",");
    while (/^(no-resolve|src|tcp|udp)$/i.test(parts[parts.length - 1])) parts.pop();
    return (parts.pop() || "").trim();
  }
  if (rules.some(r => /^MATCH,/i.test(r) && blocking.indexOf(policyName(r)) !== -1)) {
    return skipped("原订阅默认拒绝连接，请保留其访问策略。");
  }
  if (rules.some(r => /^(?:SUB-RULE|SCRIPT),/i.test(r)) ||
      (config["sub-rules"] && Object.keys(config["sub-rules"]).length)) {
    return skipped("当前订阅含子规则或脚本规则，请手动合并。");
  }
  const protectedRules = rules.filter(r => blocking.indexOf(policyName(r)) !== -1);
  const dns = config.dns || {};
  const domestic = Array.isArray(dns.nameserver) && dns.nameserver.length
    ? dns.nameserver.slice() : ["https://223.5.5.5/dns-query", "https://doh.pub/dns-query"];
  const campusKey = ["nju.edu.cn"].concat(lib).map(d => "+." + d).join(",");
  const policy = {};
  policy[campusKey] = ["system"];
  const oldPolicy = dns["nameserver-policy"] || {};
  for (const key of Object.keys(oldPolicy)) {
    if (key !== campusKey && key !== "geosite:cn" && key !== "geosite:geolocation-!cn") {
      policy[key] = oldPolicy[key];
    }
  }
  policy["geosite:cn"] = domestic;
  policy["geosite:geolocation-!cn"] = ["https://1.1.1.1/dns-query#" + encodeURIComponent(abroad)];
  dns.enable = true;
  dns.ipv6 = config.ipv6 !== false;
  dns["enhanced-mode"] = "redir-host";
  dns.nameserver = domestic;
  dns["nameserver-policy"] = policy;
  // Resolve the proxy endpoint without calling the proxy's own DNS listener.
  const bootstrap = dns["proxy-server-nameserver"];
  if (!Array.isArray(bootstrap) || !bootstrap.length ||
      bootstrap.some(s => /^(?:\w+:\/\/)?(?:127\.|localhost\b|\[::1\])/i.test(s))) {
    dns["proxy-server-nameserver"] = ["https://223.5.5.5/dns-query", "https://doh.pub/dns-query"];
  }
  config.dns = dns;

  sets[LIBRARY] = {type:"inline", behavior:"domain", payload:lib.map(d => "+." + d)};
  config["rule-providers"] = sets;
  // aTrust redirects its resources to a local socket. An outbound bound to the
  // physical Wi-Fi interface cannot follow that Windows redirect.
  for (const g of groups) {
    if (g["include-all"] || g["include-all-proxies"]) {
      g["exclude-filter"] = (g["exclude-filter"] ? g["exclude-filter"] + "\x60" : "") + "^" + LOCAL + "$";
    }
  }
  nodes.push({name:LOCAL, type:"direct", "interface-name":LOOPBACK, "ip-version":"ipv4"});
  config.proxies = nodes;
  groups.push({
    name:CAMPUS, type:"fallback", proxies:[LOCAL, "DIRECT"],
    url:"https://lib.nju.edu.cn/", interval:600, lazy:true, timeout:4000
  });
  config["proxy-groups"] = groups;

  // Respect explicit sniffer preferences. Otherwise recover the requested host
  // when Windows returns a stale IP for a TUN connection.
  if (!config.sniffer) {
    config.sniffer = {
      enable:true, "force-dns-mapping":true, "parse-pure-ip":true,
      sniff:{TLS:{ports:[443], "override-destination":true}, QUIC:{ports:[443], "override-destination":true}},
      "skip-domain":["+.nju.edu.cn", "+.biligame.com", "+.biligame.net", "+.lan", "+.local"],
      "skip-dst-address":["10.0.0.0/8", "127.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16",
                          "100.64.0.0/10", "198.18.0.0/15", "fc00::/7", "fe80::/10"]
    };
  }
  config.rules = protectedRules.concat([
    "PROCESS-NAME,aTrustXtunnel.exe,DIRECT",
    "PROCESS-NAME,aTrustAgent.exe,DIRECT",
    "PROCESS-NAME,aTrustTray.exe,DIRECT",
    "DOMAIN,ztna.nju.edu.cn,DIRECT",
    "DOMAIN,vpn.nju.edu.cn,DIRECT",
    // Tencent Exmail-hosted NJU mail endpoints are outside aTrust's loopback routes.
    "DOMAIN,mail.nju.edu.cn,DIRECT",
    "DOMAIN,imap.nju.edu.cn,DIRECT",
    "DOMAIN,smtp.nju.edu.cn,DIRECT",
    "DOMAIN,pop.nju.edu.cn,DIRECT",
    "DOMAIN,mail.smail.nju.edu.cn,DIRECT",
    "DOMAIN,imap.smail.nju.edu.cn,DIRECT",
    "DOMAIN,smtp.smail.nju.edu.cn,DIRECT",
    "DOMAIN,pop.smail.nju.edu.cn,DIRECT",
    "DOMAIN-SUFFIX,nju.edu.cn," + CAMPUS,
    "RULE-SET," + LIBRARY + "," + CAMPUS,
    "IP-CIDR,202.119.32.0/19," + CAMPUS + ",no-resolve",
    "IP-CIDR,114.212.0.0/16," + CAMPUS + ",no-resolve",
    "IP-CIDR,210.28.128.0/20," + CAMPUS + ",no-resolve",
    "GEOSITE,private,DIRECT",
    "GEOIP,LAN,DIRECT,no-resolve",
    "IP-CIDR,100.64.0.0/10,DIRECT,no-resolve",
    "IP-CIDR,198.18.0.0/15,DIRECT,no-resolve",
    "DOMAIN-SUFFIX,biligame.com,DIRECT",
    "DOMAIN-SUFFIX,biligame.net,DIRECT",
    "DOMAIN-SUFFIX,cn,DIRECT",
    "GEOSITE,cn,DIRECT",
    "GEOSITE,geolocation-!cn," + abroad,
    "GEOIP,CN,DIRECT",
    "MATCH," + abroad
  ]);
  console.log("NJU 分流已生成，境外组 " + abroad + "，学术域名 " + lib.length);
  return config;
}
