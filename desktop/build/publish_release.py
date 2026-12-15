"""Publish a Windows stable release without redirecting the signed updater to an unsigned build."""

import argparse
import hashlib
import http.client
import json
import os
import re
import subprocess
import sys
import time
import tomllib
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
CLIENT = ROOT / "desktop/client"
CACHE = ROOT / "desktop/.buildcache"
REPO = "ManYmf/RelayPilot"
WEB = f"https://github.com/{REPO}"
API = f"https://api.github.com/repos/{REPO}"
ENDPOINT = f"{WEB}/releases/latest/download/latest.json"
MANIFEST = "latest.json"


def require(condition, message):
    if not condition:
        raise ValueError(message)


def stable(version):
    require(
        isinstance(version, str) and re.fullmatch(r"(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}", version),
        f"Expected a stable X.Y.Z version, got {version!r}",
    )
    return tuple(map(int, version.split(".")))


def installer(version):
    return f"RelayPilot_{version}_x64-setup.exe"


def digest(data):
    return hashlib.sha256(data).hexdigest()


def credential():
    result = subprocess.run(
        ["git", "credential", "fill"],
        cwd=ROOT,
        capture_output=True,
        text=True,
        input=f"protocol=https\nhost=github.com\npath={REPO}.git\n\n",
        env={**os.environ, "GIT_TERMINAL_PROMPT": "0", "GCM_INTERACTIVE": "Never"},
    )
    token = next((line[9:] for line in result.stdout.splitlines() if line.startswith("password=")), "")
    require(
        result.returncode == 0 and token, "Provide GH_TOKEN, GITHUB_TOKEN or a Git credential for github.com."
    )
    return token


class GitHubRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        url = urllib.parse.urlsplit(newurl)
        if (
            req.has_header("Authorization")
            or url.scheme != "https"
            or url.hostname
            not in {"github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com"}
        ):
            return None
        return super().redirect_request(req, fp, code, msg, headers, newurl)


class GitHub:
    def __init__(self, *, writable=False):
        self.writable = writable
        self.token = os.getenv("GH_TOKEN") or os.getenv("GITHUB_TOKEN")
        if writable and not self.token:
            self.token = credential()
        self.http = urllib.request.build_opener(GitHubRedirect)

    def request(self, req):
        # A dropped connection can leave a POST or PATCH already applied. Only replay reads.
        for delay in (0, 1, 3):
            if delay:
                time.sleep(delay)
            try:
                with self.http.open(req, timeout=90 if req.get_method() == "GET" else 300) as response:
                    return response.read()
            except (OSError, http.client.HTTPException) as error:
                if (
                    req.get_method() != "GET"
                    or delay == 3
                    or isinstance(error, urllib.error.HTTPError)
                    and error.code not in (408, 500, 502, 503, 504)
                ):
                    raise

    def api(self, path, data=None, *, method="GET", missing_ok=False):
        require(self.writable or method == "GET", "Refusing GitHub writes in read-only mode")
        upload = isinstance(data, bytes)
        base = f"https://uploads.github.com/repos/{REPO}" if upload else API
        headers = {
            "User-Agent": "RelayPilot-release",
            "Accept": "application/vnd.github+json",
            "Content-Type": "application/octet-stream" if upload else "application/json",
            "X-GitHub-Api-Version": "2022-11-28",
        }
        if self.token:
            headers["Authorization"] = "Bearer " + self.token
        body = json.dumps(data).encode() if data is not None and not upload else data
        req = urllib.request.Request(base + path, body, headers, method=method)
        try:
            return json.loads(self.request(req))
        except urllib.error.HTTPError as exc:
            if missing_ok and exc.code == 404:
                return None
            if exc.code == 403 and not self.token and exc.headers.get("X-RateLimit-Remaining") == "0":
                self.token = credential()
                return self.api(path, missing_ok=missing_ok)
            raise ValueError(f"GitHub {method} {path} failed (HTTP {exc.code})") from exc

    def download(self, tag, name):
        url = ENDPOINT if tag == "latest" else f"{WEB}/releases/download/{tag}/{name}"
        return self.request(urllib.request.Request(url, headers={"User-Agent": "RelayPilot-release"}))

    def check_commit(self, tag, commit, *, required=False):
        ref = self.api(f"/git/ref/tags/{tag}", missing_ok=True)
        if ref:
            obj = ref["object"]
            sha = obj["sha"] if obj["type"] == "commit" else self.api(f"/commits/{tag}")["sha"]
            require(sha == commit, f"{tag} points to another commit")
        elif required:
            raise ValueError(f"Missing published tag {tag}")
        else:
            require(self.api(f"/git/commits/{commit}")["sha"] == commit, "Push the release commit first")

    def find_release(self, tag):
        # Authenticated release lists include unfinished drafts, unlike the public tag endpoint.
        page = 1
        while True:
            entries = self.api(f"/releases?per_page=100&page={page}")
            matches = [r for r in entries if r["tag_name"] == tag]
            require(len(matches) <= 1, f"Multiple releases for {tag}")
            if matches:
                return matches[0]
            if len(entries) < 100:
                return None
            page += 1


def check_asset(release, name, data):
    matches = [item for item in release["assets"] if item["name"] == name]
    require(len(matches) == 1, f"Missing or duplicate {name} on {release['tag_name']}")
    asset = matches[0]
    require(
        asset["state"] == "uploaded"
        and asset["size"] == len(data)
        and asset["digest"] == "sha256:" + digest(data),
        f"GitHub asset mismatch: {name}",
    )


def read_manifest(data):
    manifest = json.loads(data)
    try:
        version = manifest["version"]
        windows = manifest["platforms"]["windows-x86_64"]
        url, signature = windows["url"], windows["signature"]
    except (KeyError, TypeError) as error:
        raise ValueError("Missing Windows update fields in latest.json") from error
    stable(version)
    expected = f"{WEB}/releases/download/v{version}/{installer(version)}"
    require(
        url == expected and isinstance(signature, str) and signature.strip(),
        "Invalid Windows update URL or signature",
    )
    return version


def verify(folder, *flags):
    verifier = CACHE / "target/release/examples/verify-update.exe"
    subprocess.run([verifier, folder, *flags], check=True)


@dataclass
class Channel:
    release: dict
    version: str
    manifest: bytes


def check_release(release, tag):
    require(
        release["tag_name"] == tag and not release["draft"] and not release["prerelease"],
        f"Expected a published stable release at {tag}",
    )


def read_channel(gh, *, online=False):
    latest = gh.api("/releases/latest")
    tag = latest["tag_name"]
    check_release(latest, tag)
    require(tag.startswith("v"), "Latest is missing a version tag")
    current = stable(tag[1:])
    manifest = gh.download(tag, MANIFEST)
    check_asset(latest, MANIFEST, manifest)
    require(gh.download("latest", MANIFEST) == manifest, "Public updater endpoint disagrees with Latest")
    version = read_manifest(manifest)
    require(stable(version) <= current, "Signed update is newer than Latest")
    signed_tag = "v" + version
    source = latest if signed_tag == tag else gh.api(f"/releases/tags/{signed_tag}")
    check_release(source, signed_tag)
    # The original manifest must match byte for byte, even after several manual releases.
    check_asset(source, MANIFEST, manifest)
    folder = CACHE / "release-channel" / signed_tag
    folder.mkdir(parents=True, exist_ok=True)
    (folder / MANIFEST).write_bytes(manifest)
    for name in (installer(version) + ".sig", installer(version)):
        path = folder / name
        if path.exists():
            try:
                check_asset(source, name, path.read_bytes())
                continue
            except ValueError:
                pass
        data = gh.download(signed_tag, name)
        check_asset(source, name, data)
        path.write_bytes(data)
    verify(folder, "--channel", *(["--online"] if online else []))
    print(f"GitHub Latest {tag} | signed updater {signed_tag} | {MANIFEST} SHA-256 {digest(manifest)}")
    return Channel(latest, version, manifest)


def git(*args):
    return subprocess.check_output(["git", *args], cwd=ROOT, text=True, encoding="utf-8").strip()


def build_version():
    config = json.loads((CLIENT / "src-tauri/tauri.windows.conf.json").read_bytes())
    updater = config["plugins"]["updater"]
    require(
        config["productName"] == "RelayPilot"
        and updater["requireSignedVersion"] is True
        and updater["endpoints"] == [ENDPOINT],
        "Unexpected updater configuration",
    )
    version = json.loads((CLIENT / "src-tauri/tauri.conf.json").read_bytes())["version"]
    stable(version)
    cargo = tomllib.loads((CLIENT / "src-tauri/Cargo.toml").read_text("utf-8"))["package"]
    packages = tomllib.loads((CLIENT / "Cargo.lock").read_text("utf-8"))["package"]
    locked = [p["version"] for p in packages if p["name"] == cargo["name"]]
    require(
        locked == [version]
        and cargo["version"] == version
        and json.loads((CLIENT / "package.json").read_bytes())["version"] == version,
        "Version mismatch between Tauri, package.json, Cargo.toml and Cargo.lock",
    )
    return version


@dataclass
class Release:
    tag: str
    commit: str
    body: str
    files: dict[str, bytes]


def stage(channel, installer_sha, notes, *, signed=False, dry_run=False):
    version = build_version()
    tag = "v" + version
    current = channel.release["tag_name"]
    require(
        stable(version) > stable(current[1:]) or (dry_run and tag == current),
        f"Refusing to replace {current} with {tag}",
    )
    commit = git("rev-parse", "HEAD")
    if git("status", "--porcelain"):
        require(dry_run, "Commit release changes before publishing")
        print("Dry run with local changes: the source archive will contain only HEAD.")
    name = installer(version)
    binary = (CACHE / "target/release/bundle/nsis" / name).read_bytes()
    require(digest(binary) == installer_sha.lower(), "Installer changed after package verification")
    files = {MANIFEST: channel.manifest, name: binary}
    if signed:
        folder = CACHE / f"release-{version}"
        files[MANIFEST] = (folder / MANIFEST).read_bytes()
        files[name + ".sig"] = (folder / (name + ".sig")).read_bytes()
        require(
            read_manifest(files[MANIFEST]) == version and stable(version) > stable(channel.version),
            "Expected a newer signed update for this exact build",
        )
        mode = f"本版提供签名自动更新，更新清单指向 {tag}。"
    else:
        mode = (
            f"本版请手动下载安装。为兼容旧版客户端，`latest.json` 沿用 v{channel.version} 的签名更新，"
            f"不会通过应用内更新推送 {tag}。"
        )

    prefix = f"RelayPilot-{version}"
    folder = CACHE / "publish" / tag / ("signed" if signed else "manual")
    folder.mkdir(parents=True, exist_ok=True)
    source = f"{prefix}-source.zip"
    guide = f"{prefix}-Guide.zh-CN.md"
    git("archive", "--format=zip", f"--prefix={prefix}/", f"--output={folder / source}", commit)
    files[source] = (folder / source).read_bytes()
    text = (ROOT / "desktop/使用说明.md").read_text("utf-8")
    download = f"{WEB}/releases/download/{tag}"
    require(f"{download}/{name}" in text, "Update the installer link in desktop/使用说明.md")
    files[guide] = text.replace("](./", f"]({WEB}/blob/{tag}/desktop/").encode()
    files["SHA256SUMS.txt"] = "".join(
        f"{digest(data)}  {key}\n" for key, data in sorted(files.items())
    ).encode()
    for key, data in files.items():
        if key != source:
            (folder / key).write_bytes(data)
    if signed:
        verify(folder)  # Strict build version and signature over the actual staged installer.
    notes = notes.strip().replace("\r\n", "\n")
    body = (
        f"{notes}\n\n{mode}\n\n"
        f"[Windows x64 安装包]({download}/{name}) · [使用说明]({download}/{guide}) · "
        f"[源码]({download}/{source}) · [校验文件]({download}/SHA256SUMS.txt)\n\n"
        f"安装包 SHA-256 `{digest(binary)}`"
    ).strip()
    print(f"Staged {tag} ({commit}) in {folder}\n{body}")
    return Release(tag, commit, body, files)


def check_files(remote, plan, *, partial=False):
    require(
        remote["tag_name"] == plan.tag and not remote["prerelease"], "Unexpected release tag or prerelease"
    )
    require(
        remote["target_commitish"] == plan.commit
        and (remote["body"] or "").replace("\r\n", "\n") == plan.body,
        f"Existing {plan.tag} has a different commit or release notes",
    )
    names = {asset["name"] for asset in remote["assets"]}
    require(
        names <= plan.files.keys() if partial else names == plan.files.keys(), "Unexpected release assets"
    )
    for name in names:
        check_asset(remote, name, plan.files[name])
    return names


def check_previous(gh, previous):
    current = gh.api("/releases/latest")
    require(current["id"] == previous.release["id"], "Latest changed during publication, please review")
    check_release(current, previous.release["tag_name"])
    check_asset(current, MANIFEST, previous.manifest)


def check_latest(gh, release, manifest):
    # GitHub's release metadata and the public download redirect can propagate separately.
    for delay in (0, 1, 2, 4, 8):
        if delay:
            time.sleep(delay)
        try:
            latest = gh.api("/releases/latest")
            require(latest["id"] == release["id"], "Latest did not switch to the expected release")
            check_release(latest, release["tag_name"])
            check_asset(latest, MANIFEST, manifest)
            require(
                gh.download("latest", MANIFEST) == manifest, "Unexpected public latest.json after publication"
            )
            return
        except (OSError, http.client.HTTPException, ValueError):
            if delay == 8:
                raise


def promote(gh, previous, remote, manifest):
    check_previous(gh, previous)
    path = f"/releases/{remote['id']}"
    try:
        gh.api(path, {"make_latest": "true"}, method="PATCH")
        check_latest(gh, remote, manifest)
    except (OSError, http.client.HTTPException, ValueError):
        # Only revert our own switch, and only to the unchanged, previously verified release.
        old = gh.api(f"/releases/{previous.release['id']}")
        check_release(old, previous.release["tag_name"])
        check_asset(old, MANIFEST, previous.manifest)
        if gh.api("/releases/latest")["id"] == remote["id"]:
            gh.api(f"/releases/{old['id']}", {"make_latest": "true"}, method="PATCH")
            check_latest(gh, old, previous.manifest)
            print(f"Restored Latest to {old['tag_name']}", file=sys.stderr)
        raise


def publish(gh, previous, plan):
    gh.check_commit(plan.tag, plan.commit)
    remote = gh.find_release(plan.tag)
    if not remote:
        remote = gh.api(
            "/releases",
            {
                "tag_name": plan.tag,
                "target_commitish": plan.commit,
                "name": f"RelayPilot {plan.tag}",
                "body": plan.body,
                "draft": True,
                "prerelease": False,
                "make_latest": "false",
            },
            method="POST",
        )
    path = f"/releases/{remote['id']}"
    uploaded = check_files(remote, plan, partial=remote["draft"])
    if remote["draft"]:
        for name, data in plan.files.items():
            if name not in uploaded:
                gh.api(f"{path}/assets?name={urllib.parse.quote(name)}", data, method="POST")
        remote = gh.api(path)
        require(remote["draft"], "Draft changed during upload")
        check_files(remote, plan)
        gh.check_commit(plan.tag, plan.commit)
        check_previous(gh, previous)
        gh.api(path, {"draft": False, "prerelease": False, "make_latest": "false"}, method="PATCH")

    # A retry can also resume after publication but before promotion. Never overwrite public assets.
    published = gh.api(f"/releases/tags/{plan.tag}")
    require(published["id"] == remote["id"], "Published release ID changed")
    check_release(published, plan.tag)
    check_files(published, plan)
    gh.check_commit(plan.tag, plan.commit, required=True)
    manifest = plan.files[MANIFEST]
    require(gh.download(plan.tag, MANIFEST) == manifest, "Public release manifest mismatch")
    if manifest != previous.manifest:
        name = installer(plan.tag[1:])
        require(gh.download(plan.tag, name) == plan.files[name], "Public signed installer mismatch")
    promote(gh, previous, published, manifest)
    print(f"Published {WEB}/releases/tag/{plan.tag} as Latest | signed updater v{read_manifest(manifest)}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--verify-only", action="store_true")
    mode.add_argument("--dry-run", action="store_true")
    parser.add_argument("--signed", action="store_true")
    parser.add_argument("--installer-sha")
    parser.add_argument("--notes", default="")
    args = parser.parse_args()
    if not args.verify_only and not args.installer_sha:
        parser.error("Run publish.ps1 to verify the installer first.")
    gh = GitHub(writable=not (args.dry_run or args.verify_only))
    channel = read_channel(gh, online=args.verify_only)
    if args.verify_only:
        return
    plan = stage(channel, args.installer_sha, args.notes, signed=args.signed, dry_run=args.dry_run)
    if args.dry_run:
        print("Dry run complete. No changes made to GitHub.")
        return
    publish(gh, channel, plan)


if __name__ == "__main__":
    try:
        main()
    except (ValueError, KeyError, OSError, http.client.HTTPException, subprocess.CalledProcessError) as error:
        sys.exit(f"Release stopped: {error}")
