// Run with node --test routing.test.cjs. Fixtures contain no subscription data.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const code = fs.readFileSync(path.join(__dirname, "RelayPilot-NJU.js"), "utf8");

function apply(input, script = code) {
  const context = {input: JSON.stringify(input)};
  const output = vm.runInNewContext(script + '\nJSON.stringify(main(JSON.parse(input), "Demo"))', context, {timeout: 2000});
  return JSON.parse(output);
}

function fixture() {
  return {
    proxies: [{type:"socks5", name:"Example", server:"127.0.0.1", port:1080}],
    "proxy-groups": [
      {name:"World 🌍", type:"select", proxies:["Example"]},
      {name:"Block", type:"select", proxies:["REJECT"]},
      {name:"AdBlock", type:"select", proxies:["Block", "DIRECT"]}
    ],
    rules: [
      "AND,((NETWORK,TCP),(DST-PORT,1234)),REJECT",
      "DOMAIN-SUFFIX,ads.example,AdBlock",
      "GEOSITE,geolocation-!cn,World 🌍",
      "MATCH,DIRECT"
    ],
    dns: {
      "enhanced-mode":"fake-ip", nameserver:["223.5.5.5"],
      "nameserver-policy":{"+.intranet.example":["system"]},
      "proxy-server-nameserver":["udp://127.0.0.1:7874"]
    },
    tun: {enable:true, "route-exclude-address":["192.0.2.5/32"]}
  };
}

test("campus, domestic and international decisions are ordered and repeatable", () => {
  const c = fixture();
  const result = apply(c);
  const r = result.rules;
  assert.deepEqual(r.slice(0,2), c.rules.slice(0,2));
  assert.deepEqual(r.filter(rule => rule.startsWith("MATCH,")), ["MATCH,World 🌍"]);
  assert.equal(r.at(-1), "MATCH,World 🌍");
  const order = ["DOMAIN-SUFFIX,nju.edu.cn,校园优先", "RULE-SET,NJU-Library,校园优先",
    "DOMAIN-SUFFIX,biligame.net,DIRECT", "GEOSITE,cn,DIRECT",
    "GEOSITE,geolocation-!cn,World 🌍", "GEOIP,CN,DIRECT", "MATCH,World 🌍"];
  const indices = order.map(rule => r.indexOf(rule));
  assert.ok(indices.every((i,n) => i >= 0 && (!n || i > indices[n-1])));
  const vpnIdx = r.indexOf("DOMAIN,vpn.nju.edu.cn,DIRECT");
  const campusIdx = r.indexOf("DOMAIN-SUFFIX,nju.edu.cn,校园优先");
  const mailRules = [
    "DOMAIN,mail.nju.edu.cn,DIRECT",
    "DOMAIN,imap.nju.edu.cn,DIRECT",
    "DOMAIN,smtp.nju.edu.cn,DIRECT",
    "DOMAIN,pop.nju.edu.cn,DIRECT",
    "DOMAIN,mail.smail.nju.edu.cn,DIRECT",
    "DOMAIN,imap.smail.nju.edu.cn,DIRECT",
    "DOMAIN,smtp.smail.nju.edu.cn,DIRECT",
    "DOMAIN,pop.smail.nju.edu.cn,DIRECT"
  ];
  assert.ok(vpnIdx >= 0 && campusIdx > vpnIdx);
  for (const mr of mailRules) {
    const idx = r.indexOf(mr);
    assert.ok(idx > vpnIdx && idx < campusIdx, `${mr} must be between vpn and nju.edu.cn`);
  }
  assert.ok(result["rule-providers"]["NJU-Library"].payload.includes("+.ieeexplore.ieee.org"));
  assert.deepEqual(result["proxy-groups"].at(-1).proxies, ["aTrust 本机接管","DIRECT"]);
  assert.equal(result.dns["enhanced-mode"], "redir-host");
  assert.deepEqual(result.dns["nameserver-policy"]["+.intranet.example"], ["system"]);
  assert.ok(!result.dns["proxy-server-nameserver"].join().includes("127.0.0.1"));
  assert.deepEqual(result.tun,c.tun);
  assert.deepEqual(apply(result), result);
});

test("direct-only, cyclic, incompatible or deny-by-default profiles remain intact", () => {
  for (const target of ["DIRECT","REJECT","Missing","Loop","Local"]) {
    const c = fixture();
    c.rules = ["MATCH," + target];
    c["proxy-groups"].push({name:"Loop",type:"select",proxies:["Loop"]},
      {name:"Local",type:"select",proxies:["DIRECT"]});
    assert.deepEqual(apply(c), c);
  }
  for (const rule of ["SUB-RULE,(NETWORK,TCP),internal", "MATCH,REJECT-DROP"]) {
    const c = fixture();
    c.rules.push(rule);
    assert.deepEqual(apply(c), c);
  }
});

test("explicit group override, provider-only profiles and user sniffer settings", () => {
  const c = fixture();
  c.rules = ["MATCH,DIRECT"];
  delete c.proxies;
  delete c.dns;
  c.sniffer = {enable:false};
  c["proxy-providers"] = {example:{type:"file",path:"./example.yaml"}};
  c["proxy-groups"] = [{name:"Manual", type:"select", use:["example"]}];
  const r = apply(c, code.replace('OVERSEAS_GROUP = ""','OVERSEAS_GROUP = "Manual"'));
  assert.equal(r.rules.at(-1), "MATCH,Manual");
  assert.deepEqual(r.sniffer,c.sniffer);
  assert.deepEqual(r["proxy-providers"],c["proxy-providers"]);
});

test("a catch-all selector cannot pick the local campus adapter", () => {
  const c = fixture();
  c["proxy-groups"][0] = {name:"Auto", type:"select", "include-all":true, "exclude-filter":"^old$"};
  c.rules = ["MATCH,Auto"];
  const out = apply(c);
  assert.equal(out.rules.at(-1), "MATCH,Auto");
  assert.equal(out["proxy-groups"][0]["exclude-filter"], "^old$\x60^aTrust 本机接管$");
});
