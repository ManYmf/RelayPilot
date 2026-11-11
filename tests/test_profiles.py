import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import yaml

from profiles import GROUP, ProfileError, build_config, default_core, default_profile


def node(name):
    return {"name": name, "type": "socks5", "server": "127.0.0.1", "port": 1080}


class ImportTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.base = Path(temporary.name)
        self.runtime = self.base / "runtime"
        self.runtime.mkdir()
        self.path = self.base / "input.yaml"

    def build(self, source):
        self.path.write_text(yaml.safe_dump(source, allow_unicode=True), encoding="utf-8")
        return build_config(self.path, 17890, 19090, "local-test", self.runtime)

    def test_rules_endpoints_and_geodata(self):
        db = self.base / "Country.mmdb"
        db.write_bytes(b"local database fixture")
        source = {
            "proxies": [node("New York"), node("HK01"), node("Seattle 5 倍")],
            "proxy-groups": [{"name": "original", "type": "select", "proxies": ["New York"]}],
            "rules": ["DOMAIN,local.test,DIRECT", "DOMAIN-SUFFIX,ads.test,REJECT",
                      "IP-CIDR,10.0.0.0/8,original,no-resolve", "GEOIP, CN, DIRECT",
                      "MATCH, original"],
            "mode": "direct", "allow-lan": True, "external-controller": "0.0.0.0:9999",
            "listeners": [{"port": 9000}], "tun": {"enable": True}
        }
        cfg, names = self.build(source)
        self.assertEqual(names, ["New York"])
        self.assertEqual([p["name"] for p in cfg["proxies"]], names)
        self.assertEqual(cfg["rules"], ["DOMAIN,local.test,DIRECT", "DOMAIN-SUFFIX,ads.test,REJECT",
                         f"IP-CIDR,10.0.0.0/8,{GROUP},no-resolve", "GEOIP,CN,DIRECT", f"MATCH,{GROUP}"])
        self.assertEqual(cfg["proxy-groups"], [{"name": GROUP, "type": "select", "proxies": names}])
        self.assertEqual(cfg["mode"], "rule")
        self.assertFalse(cfg["allow-lan"])
        self.assertEqual(cfg["external-controller"], "127.0.0.1:19090")
        self.assertFalse(cfg.get("tun", {}).get("enable"))
        self.assertNotIn("listeners", cfg)
        self.assertEqual((self.runtime / "Country.mmdb").read_bytes(), db.read_bytes())
        json.dumps(cfg)

    def test_node_providers_without_groups_have_proxied_default(self):
        nodes = [node("Paris"), node("Hong-Kong"), node("東京 5x")]
        for source in (nodes, {"proxies": nodes}):
            cfg, names = self.build(source)
            self.assertEqual(names, ["Paris"])
            self.assertEqual(cfg["rules"], [f"MATCH,{GROUP}"])

    def test_existing_fallback_respects_physical_membership_and_regions(self):
        nodes = [node(n) for n in ("日本 B", "日本 A", "新加坡 5倍", "德国", "新加坡")]
        cfg, names = self.build({"proxies": nodes, "proxy-groups": [
            {"name": "海外故障切换", "type": "fallback", "proxies": ["日本 B", "新加坡 5倍", "德国", "新加坡"]}]})
        self.assertEqual(names, ["日本 B", "新加坡"])
        self.assertEqual(cfg["rules"], [f"MATCH,{GROUP}"])

    def test_rejects_dependencies_ambiguous_rules_and_nonnodes(self):
        for additions in (
                {"proxy-providers": {"secret-url": {"type": "http"}}},
                {"rule-providers": {"network": {"type": "http"}}},
                {"rules": ["AND,((NETWORK,TCP),(DST-PORT,80)),DIRECT"]},
                {"rules": ["DOMAIN,example.org,missing-target"]},
                {"rules": ["MATCH,PASS"]},
                {"proxies": [dict(node("A"), **{"dialer-proxy": "B"})]},
                {"proxies": [dict(node("A"), type="direct")]},
                {"proxies": [node("香港")]}):
            with self.subTest(case=list(additions)):
                with self.assertRaises(ProfileError):
                    self.build({"proxies": [node("A")], **additions})

    def test_parse_failure_does_not_echo_content(self):
        self.path.write_text("proxies: [ secret-password", encoding="utf-8")
        with self.assertRaises(ProfileError) as caught:
            build_config(self.path, 12345, 12346, "token", self.runtime)
        self.assertNotIn("secret-password", str(caught.exception))

    def test_portable_discovery_and_saved_preference(self):
        app_dir = self.base / "Windows"
        app_dir.mkdir()
        other = self.base / "other.yaml"
        other.touch()
        legacy = self.base / "old" / "config.yaml"
        legacy.parent.mkdir()
        legacy.touch()
        with patch("profiles._app_dir", return_value=app_dir), patch("profiles._legacy_profile", return_value=legacy):
            self.assertEqual(default_profile(), legacy)
            profile = app_dir / "我的线路.YML"
            profile.touch()
            self.assertEqual(default_profile(), profile)
            self.assertEqual(default_profile(str(other)), other)
            self.assertEqual(default_profile(str(self.base / "moved.yaml")), profile)
            (app_dir / "other.yml").touch()
            self.assertEqual(default_profile(), legacy)
            config = app_dir / "config.yaml"
            config.touch()
            self.assertEqual(default_profile(), config)

    def test_portable_geoip_and_generic_yaml_when_no_legacy_client(self):
        legacy = self.base / "missing" / "config.yaml"
        exe = self.base / "Windows" / "RelayPilot.exe"
        bundle_runtime = exe.parent / "runtime"
        bundle_runtime.mkdir(parents=True)
        (bundle_runtime / "mihomo.exe").touch()
        (bundle_runtime / "Country.mmdb").write_bytes(b"bundled database")
        profile = exe.parent / "config.yml"
        profile.write_text(yaml.safe_dump({"proxies": [node("Paris")], "rules": ["GEOIP,CN,DIRECT"]}), encoding="utf-8")
        with patch("profiles.sys.executable", str(exe)), patch("profiles.sys.frozen", True, create=True), \
                patch("profiles._legacy_profile", return_value=legacy):
            self.assertEqual(default_core(), bundle_runtime / "mihomo.exe")
            self.assertEqual(default_profile(), profile)
            config, names = build_config(default_profile(), 17890, 19090, "local-test", self.runtime)
            self.assertEqual(names, ["Paris"])
            self.assertEqual(config["rules"], ["GEOIP,CN,DIRECT", f"MATCH,{GROUP}"])
            self.assertEqual((self.runtime / "Country.mmdb").read_bytes(), b"bundled database")

    @unittest.skipUnless(os.environ.get("RELAYPILOT_TEST_SAKURA_PROFILE"), "optional local integration test")
    def test_real_profile_remains_unchanged(self):
        path = Path(os.environ["RELAYPILOT_TEST_SAKURA_PROFILE"])
        original = path.read_bytes()
        cfg, names = build_config(path, 17890, 19090, "test", self.runtime)
        self.assertGreater(len(names), 0)
        self.assertEqual(set(names), {p["name"] for p in cfg["proxies"]})
        self.assertTrue(all(any(r in n for r in ("新加坡", "日本", "台湾", "美国")) for n in names))
        self.assertTrue(any(r.startswith("GEOIP,") for r in cfg["rules"]))
        self.assertEqual(cfg["rules"][-1], f"MATCH,{GROUP}")
        self.assertTrue((self.runtime / "Country.mmdb").is_file())
        self.assertEqual(original, path.read_bytes())
