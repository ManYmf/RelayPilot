"""Offline release tests. No credentials, remote writes or installer processes."""

import io
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import publish_release as p


def manifest(version="2.5.17", owner="ManYmf"):
    url = f"https://github.com/{owner}/RelayPilot/releases/download/v{version}/{p.installer(version)}"
    windows = {"url": url, "signature": "signature"}
    data = {"version": version, "platforms": {"windows-x86_64": windows}}
    return (json.dumps(data, indent=2, separators=(",", " : ")) + "\n").replace("\n", "\r\n").encode()


def asset(name, data):
    return {"name": name, "state": "uploaded", "size": len(data), "digest": "sha256:" + p.digest(data)}


def release(tag, assets):
    return {"tag_name": tag, "draft": False, "prerelease": False, "assets": assets}


class FakeGH:
    def __init__(self, latest, releases, downloads):
        self.latest, self.releases, self.downloads = latest, releases, downloads
        self.api_calls, self.download_calls = [], []

    def api(self, path, *args, **kwargs):
        self.api_calls.append(path)
        return self.latest if path == "/releases/latest" else self.releases[path.rsplit("/", 1)[1]]

    def download(self, tag, name):
        self.download_calls.append((tag, name))
        return self.downloads[(tag, name)]


class ReadChannelTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.enterContext(patch.object(p, "CACHE", Path(tmp.name)))
        self.enterContext(patch("builtins.print"))
        self.verify = self.enterContext(patch.object(p, "verify"))

    def fixture(self, data=None):
        data = manifest() if data is None else data
        exe, sig = b"installer bytes", b"signature bytes"
        exe_name, sig_name = p.installer("2.5.17"), p.installer("2.5.17") + ".sig"
        assets = [asset(p.MANIFEST, data), asset(sig_name, sig), asset(exe_name, exe)]
        downloads = {
            ("v3.0.1", p.MANIFEST): data,
            ("latest", p.MANIFEST): data,
            ("v2.5.17", sig_name): sig,
            ("v2.5.17", exe_name): exe,
        }
        latest = release("v3.0.1", [asset(p.MANIFEST, data)])
        return FakeGH(latest, {"v2.5.17": release("v2.5.17", assets)}, downloads), data, exe, sig

    def test_carries_v2_5_17_exact_manifest_and_signed_files(self):
        gh, data, exe, sig = self.fixture()
        self.assertIn(b'\r\n  "version" :', data)
        channel = p.read_channel(gh)
        folder = p.CACHE / "release-channel" / "v2.5.17"
        self.assertEqual(
            (channel.version, channel.manifest, channel.release["tag_name"]), ("2.5.17", data, "v3.0.1")
        )
        self.assertEqual((folder / p.MANIFEST).read_bytes(), data)
        self.assertEqual((folder / p.installer("2.5.17")).read_bytes(), exe)
        self.assertEqual((folder / (p.installer("2.5.17") + ".sig")).read_bytes(), sig)
        self.assertIn("/releases/tags/v2.5.17", gh.api_calls)
        self.verify.assert_called_once_with(folder, "--channel")

    def test_reuses_cached_installer_and_signature(self):
        gh, data, exe, sig = self.fixture()
        folder = p.CACHE / "release-channel" / "v2.5.17"
        folder.mkdir(parents=True)
        (folder / p.installer("2.5.17")).write_bytes(exe)
        (folder / (p.installer("2.5.17") + ".sig")).write_bytes(sig)
        self.assertEqual(p.read_channel(gh).manifest, data)
        self.assertEqual(gh.download_calls, [("v3.0.1", p.MANIFEST), ("latest", p.MANIFEST)])
        self.verify.assert_called_once_with(folder, "--channel")

    def test_rejects_wrong_owner_url(self):
        gh, *_ = self.fixture(manifest(owner="Other"))
        with self.assertRaisesRegex(ValueError, "Invalid Windows update URL or signature"):
            p.read_channel(gh)
        self.verify.assert_not_called()

    def test_rejects_bad_digest(self):
        gh, *_ = self.fixture()
        gh.releases["v2.5.17"]["assets"][2]["digest"] = "sha256:" + "0" * 64
        with self.assertRaisesRegex(ValueError, "GitHub asset mismatch"):
            p.read_channel(gh)
        self.verify.assert_not_called()

    def test_rejects_missing_manifest(self):
        gh, *_ = self.fixture()
        gh.latest["assets"] = [a for a in gh.latest["assets"] if a["name"] != p.MANIFEST]
        with self.assertRaisesRegex(ValueError, "Missing or duplicate latest.json"):
            p.read_channel(gh)
        self.verify.assert_not_called()

    def test_rejects_signature_verification_failure(self):
        gh, *_ = self.fixture()
        self.verify.side_effect = RuntimeError("bad signature")
        with self.assertRaisesRegex(RuntimeError, "bad signature"):
            p.read_channel(gh)
        self.verify.assert_called_once_with(p.CACHE / "release-channel" / "v2.5.17", "--channel")

    def test_latest_can_itself_be_a_new_signed_release(self):
        data = manifest("3.1.0")
        name = p.installer("3.1.0")
        files = {p.MANIFEST: data, name: b"new installer", name + ".sig": b"signature"}
        latest = release("v3.1.0", [asset(key, value) for key, value in files.items()])
        downloads = {("v3.1.0", key): value for key, value in files.items()}
        downloads[("latest", p.MANIFEST)] = data
        gh = FakeGH(latest, {}, downloads)
        self.assertEqual(p.read_channel(gh, online=True).manifest, data)
        self.assertEqual(gh.api_calls, ["/releases/latest"])
        self.verify.assert_called_once_with(p.CACHE / "release-channel" / "v3.1.0", "--channel", "--online")

    def test_rejects_reformatted_copy_of_the_signed_manifest(self):
        gh, data, *_ = self.fixture()
        gh.releases["v2.5.17"]["assets"][0] = asset(p.MANIFEST, data.strip())
        with self.assertRaisesRegex(ValueError, "asset mismatch"):
            p.read_channel(gh)
        self.verify.assert_not_called()


class FakeGitHub:
    """Only the draft, public release, and Latest operations used by the publisher."""

    def __init__(self, old):
        self.old = self.latest = old
        self.release = None
        self.uploads = {}
        self.changes = []
        self.failure = None

    def check_commit(self, tag, commit, *, required=False):
        if self.failure == "wrong-tag":
            raise ValueError("tag conflict")
        if required:
            assert not self.release["draft"]

    def find_release(self, tag):
        return self.release

    def download(self, tag, name):
        if tag == "latest" and self.latest is self.old:
            return self.original
        assert not self.release["draft"]
        if tag == self.release["tag_name"] and self.failure == "bad-public-file":
            return b"broken"
        if tag == "latest" and self.failure == "bad-latest":
            return b"broken"
        return self.uploads[name]

    def api(self, path, data=None, *, method="GET"):
        if method == "GET":
            if path == "/releases/latest":
                return self.latest
            if path == "/releases/1":
                return self.old
            assert path in ("/releases/2", "/releases/tags/" + self.release["tag_name"])
            return self.release
        if method == "POST" and path == "/releases":
            assert data["draft"] and data["make_latest"] == "false" and self.release is None
            self.changes.append("draft")
            self.release = dict(data, id=2, assets=[])
        elif method == "POST":
            assert self.release["draft"]
            name = path.removeprefix("/releases/2/assets?name=")
            assert name not in self.uploads
            if name == self.failure:
                raise OSError("upload stopped")
            self.uploads[name] = data
            self.release["assets"].append(asset(name, data))
            self.changes.append(name)
            if self.failure == "concurrent":
                self.latest = {"id": 3}
            if self.failure == "changed-draft":
                self.release["target_commitish"] = "another-sha"
        elif method == "PATCH" and data["make_latest"] == "false":
            assert path == "/releases/2" and not data["draft"] and not data["prerelease"]
            self.changes.append("public")
            self.release.update(data)
        else:
            assert method == "PATCH" and data == {"make_latest": "true"}
            assert not self.release["draft"]
            self.changes.append("latest " + path[-1])
            self.latest = self.release if path == "/releases/2" else self.old
            if self.failure == "concurrent-promotion":
                self.latest = {"id": 3}
        return self.release


class PublicationTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.cache = self.root / "desktop/.buildcache"
        self.binary = b"manual installer"
        self.name = p.installer("3.0.2")
        nsis = self.cache / "target/release/bundle/nsis"
        nsis.mkdir(parents=True)
        (nsis / self.name).write_bytes(self.binary)
        (self.root / "desktop/使用说明.md").write_text(
            f"{p.WEB}/releases/download/v3.0.2/{self.name} [docs](./mesh-server/README.md)", "utf-8"
        )
        original = manifest("2.5.17")
        old = dict(
            id=1, tag_name="v3.0.1", draft=False, prerelease=False, assets=[asset(p.MANIFEST, original)]
        )
        self.previous = p.Channel(old, "2.5.17", original)
        self.gh = FakeGitHub(old)
        self.gh.original = original

        def git(*args):
            if args[0] == "archive":
                Path(args[3].removeprefix("--output=")).write_bytes(b"archive")
            return "abc123" if args[0] == "rev-parse" else ""

        for patcher in (
            patch.object(p, "ROOT", self.root),
            patch.object(p, "CACHE", self.cache),
            patch.object(p, "git", git),
            patch.object(p, "build_version", return_value="3.0.2"),
            patch.object(p.time, "sleep"),
            patch("builtins.print"),
        ):
            self.enterContext(patcher)
        self.plan = p.stage(self.previous, p.digest(self.binary), "notes")

    def run_publish(self):
        p.publish(self.gh, self.previous, self.plan)

    def test_manual_release_preserves_exact_bytes_and_promotes_last(self):
        self.run_publish()
        self.assertEqual(self.gh.changes, ["draft", *self.plan.files, "public", "latest 2"])
        self.assertEqual(self.gh.uploads[p.MANIFEST], self.previous.manifest)
        self.assertNotIn(self.name + ".sig", self.gh.uploads)
        sums = self.gh.uploads["SHA256SUMS.txt"].decode().splitlines()
        self.assertEqual(
            sorted(sums),
            sorted(f"{p.digest(v)}  {k}" for k, v in self.gh.uploads.items() if k != "SHA256SUMS.txt"),
        )
        self.assertIn(
            b"/blob/v3.0.2/desktop/mesh-server/", self.gh.uploads["RelayPilot-3.0.2-Guide.zh-CN.md"]
        )

    def test_interruption_resumes_without_replacing_files(self):
        self.gh.failure = self.name
        with self.assertRaises(OSError):
            self.run_publish()
        self.assertEqual(self.gh.changes, ["draft", p.MANIFEST])
        self.gh.failure = None
        self.run_publish()
        self.assertEqual(self.gh.changes.count(p.MANIFEST), 1)
        self.assertIs(self.gh.latest, self.gh.release)

    def test_conflicting_asset_is_never_overwritten(self):
        self.gh.failure = self.name
        with self.assertRaises(OSError):
            self.run_publish()
        self.gh.release["assets"][0]["digest"] = "sha256:changed"
        with self.assertRaisesRegex(ValueError, "mismatch"):
            self.run_publish()
        self.assertEqual(self.gh.changes, ["draft", p.MANIFEST])

    def test_published_release_can_resume_after_public_download_failure(self):
        self.gh.failure = "bad-public-file"
        with self.assertRaisesRegex(ValueError, "manifest mismatch"):
            self.run_publish()
        self.assertIs(self.gh.latest, self.gh.old)
        self.gh.failure = None
        self.run_publish()
        self.assertEqual(self.gh.changes[-2:], ["public", "latest 2"])

    def test_switch_is_reverted_if_the_public_endpoint_breaks(self):
        self.gh.failure = "bad-latest"
        with self.assertRaisesRegex(ValueError, "public latest.json"):
            self.run_publish()
        self.assertEqual(self.gh.changes[-2:], ["latest 2", "latest 1"])
        self.assertIs(self.gh.latest, self.gh.old)

    def test_concurrent_publication_stops_before_promoting(self):
        self.gh.failure = "concurrent"
        with self.assertRaisesRegex(ValueError, "Latest changed"):
            self.run_publish()
        self.assertTrue(self.gh.release["draft"])
        self.assertEqual(self.gh.latest["id"], 3)

    def test_draft_edited_while_uploading_stays_a_draft(self):
        self.gh.failure = "changed-draft"
        with self.assertRaisesRegex(ValueError, "different commit"):
            self.run_publish()
        self.assertTrue(self.gh.release["draft"])
        self.assertIs(self.gh.latest, self.gh.old)

    def test_rollback_does_not_replace_another_publishers_latest(self):
        self.gh.failure = "concurrent-promotion"
        with self.assertRaisesRegex(ValueError, "Latest did not switch"):
            self.run_publish()
        self.assertEqual(self.gh.latest["id"], 3)
        self.assertNotIn("latest 1", self.gh.changes)

    def test_bad_tag_and_republishing_are_rejected(self):
        self.gh.failure = "wrong-tag"
        with self.assertRaisesRegex(ValueError, "tag conflict"):
            self.run_publish()
        self.previous.release["tag_name"] = "v3.0.2"
        with self.assertRaisesRegex(ValueError, "Refusing to replace"):
            p.stage(self.previous, p.digest(self.binary), "notes")
        self.assertFalse(self.gh.changes)

    def test_signed_manifest_requires_explicit_flag_and_strict_verifier(self):
        folder = self.cache / "release-3.0.2"
        folder.mkdir()
        (folder / p.MANIFEST).write_bytes(manifest("3.0.2"))
        (folder / (self.name + ".sig")).write_bytes(b"signature")
        with patch.object(p, "verify") as verify:
            manual = p.stage(self.previous, p.digest(self.binary), "")
            self.assertEqual(manual.files[p.MANIFEST], self.previous.manifest)
            self.plan = p.stage(self.previous, p.digest(self.binary), "", signed=True)
            verify.assert_called_once_with(self.cache / "publish/v3.0.2/signed")
        self.run_publish()
        self.assertEqual(self.gh.uploads[p.MANIFEST], manifest("3.0.2"))
        self.assertIn(self.name + ".sig", self.gh.uploads)

    def test_dry_run_on_current_version_never_invokes_publication(self):
        self.previous.release["tag_name"] = "v3.0.2"
        with (
            patch.object(p, "GitHub") as client,
            patch.object(p, "read_channel", return_value=self.previous),
            patch.object(p, "publish") as publish,
            patch.object(
                sys, "argv", ["publish_release.py", "--dry-run", "--installer-sha", p.digest(self.binary)]
            ),
        ):
            p.main()
            client.assert_called_once_with(writable=False)
            publish.assert_not_called()

    def test_verified_package_digest_cannot_change(self):
        with self.assertRaisesRegex(ValueError, "Installer changed"):
            p.stage(self.previous, "0" * 64, "notes")
        self.assertFalse(self.gh.changes)


class TransportTests(unittest.TestCase):
    def test_only_read_requests_retry_after_network_interruption(self):
        gh = p.GitHub()
        gh.token = "test"
        with patch.object(p.time, "sleep"), patch.object(gh.http, "open") as send:
            send.side_effect = [OSError("disconnected"), io.BytesIO(b"{}")]
            self.assertEqual(gh.api("/releases/latest"), {})
            self.assertEqual(send.call_count, 2)
            send.reset_mock()
            send.side_effect = OSError("disconnected")
            gh.writable = True
            with self.assertRaises(OSError):
                gh.api("/releases/1", {"make_latest": "true"}, method="PATCH")
            send.assert_called_once()

    def test_public_download_does_not_forward_credentials(self):
        gh = p.GitHub()
        gh.token = "test"
        with patch.object(gh.http, "open", return_value=io.BytesIO(b"manifest")) as send:
            self.assertEqual(gh.download("latest", p.MANIFEST), b"manifest")
            request = send.call_args.args[0]
            self.assertEqual(request.full_url, p.ENDPOINT)
            self.assertFalse(request.has_header("Authorization"))
        request.add_header("Authorization", "Bearer test")
        self.assertIsNone(
            p.GitHubRedirect().redirect_request(
                request, None, 302, "", {}, "https://release-assets.githubusercontent.com/file"
            )
        )

    def test_read_only_mode_blocks_writes_before_any_request(self):
        gh = p.GitHub()
        with patch.object(gh.http, "open") as send:
            for method in ("PATCH", "POST", "DELETE"):
                with self.assertRaisesRegex(ValueError, "read-only"):
                    gh.api("/releases", {}, method=method)
            send.assert_not_called()


if __name__ == "__main__":
    unittest.main()
