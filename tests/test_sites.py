import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from sites import site_for_host


class SiteGroupingTests(unittest.TestCase):
    def test_groups_related_hosts_and_keeps_unrelated_sites_distinct(self):
        cases = {
            "API.BILIBILI.COM.": "哔哩哔哩（B站）",
            "i0.hdslb.com": "哔哩哔哩（B站）",
            "video.bilivideo.com": "哔哩哔哩（B站）",
            "bilibili.com.example.org": "example.org",
            "cdn.store.example.co.uk": "example.co.uk",
            "cdn.alice.github.io": "alice.github.io",
            "assets.bob.github.io": "bob.github.io",
            "img.shop.store.ck": "shop.store.ck",
            "img.www.ck": "www.ck",
            "10.0.0.1": "10.0.0.1",
            "2001:db8::1": "2001:db8::1",
        }
        for host, expected in cases.items():
            with self.subTest(host=host):
                self.assertEqual(site_for_host(host), expected)
