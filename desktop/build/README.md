# Build RelayPilot for Windows x64

Run these commands in PowerShell 7 from the repository's `desktop` directory. Prerequisites are Git, curl.exe, tar.exe, a full 7-Zip build capable of reading NSIS, and Visual Studio 2022 Build Tools with Desktop development with C++, MSVC and a Windows 10/11 SDK. The first build needs internet access. For the usage collector provide Python 3.14 and PyInstaller 6.22.3. The packaging script accepts the pinned stable binary in `upstream/relay-mihomo-x64.exe` or rebuilds it from `client/vendor/relay-mihomo` with Git and Go 1.26.10. Activate the Python build environment or pass its interpreter path to `package.ps1 -Python`. No installation or elevation is required to compile.

```powershell
.\build\setup.ps1
.\build\package.ps1
```

Pass `-SevenZip "C:\path\to\7z.exe"` to setup when 7-Zip is outside PATH and the usual install location. Setup verifies the input archive hashes before use. It provisions Node 26.13.0, pnpm 12.16.1, Rust 1.99.1 and NSIS 3.13 within `.buildcache`. It reads the upstream installer as an archive. Package builds the optional private service helpers first, builds the TypeScript frontend and Rust application from the local fork, and then invokes the pinned Tauri NSIS template with RelayPilot's launch and upgrade hooks. The release build uses 16 codegen units, optimization level 2, no LTO, and no Rust debug information. An unsigned Windows installer is written to `.buildcache\target\release\bundle\nsis\RelayPilot_4.0.0-beta.1_x64-setup.exe`.

Ordinary builds stay local. The [offline UI preview](../client/preview/README.md) has a separate entry point and mock data. Keep the 4.0 beta installer on a disposable Windows test machine or VM. The beta is distributed manually as a GitHub prerelease, with no updater manifest or Latest promotion. To publish the verified installer and preserve the signed update channel, see [Publish a Windows release](#publish-a-windows-release).

| Component | Source or location |
| --- | --- |
| Desktop code | Client fork of [Clash Verge Rev v2.5.10](https://github.com/clash-verge-rev/clash-verge-rev/tree/v2.5.10). Desktop and service sources include their GPL licenses. |
| Private service | `client/vendor/policydesk-service` derives from [clash-verge-service-ipc v2.7.7](https://github.com/clash-verge-rev/clash-verge-service-ipc/tree/3ed29700b093190b5e7addcaa892e77f172af544). The fork separates the production and development service names, persistent roots, firewall-rule names and service pipes from the original. It retains upstream's cross-client core execution lock. |
| Mihomo alpha, GeoIP/GeoSite files, loopback utility, WebView2 bootstrapper | Copied from [the upstream v2.5.10 Windows x64 release](https://github.com/clash-verge-rev/clash-verge-rev/releases/tag/v2.5.10). Setup verifies the source installer SHA-256 `929da9303b643b80ce309ab29f618e37a5562f515d1fa55ebf5b86c822504450`. The pinned core revisions are [Mihomo stable](https://github.com/MetaCubeX/mihomo/tree/3f27ef39f8c96bbfbc8b0b9bb10f5c9ef60149d8) and [Mihomo alpha](https://github.com/MetaCubeX/mihomo/tree/69c16319b12d10ec1ed05eefca3a482357f5ffbb). |
| Metered stable Mihomo | RelayPilot patch against the same stable revision. Rebuild script, complete upstream source archive, patch and license are in `client/vendor/relay-mihomo`. Packaging verifies the resulting SHA-256. The Windows stable core updates with the app. |
| Website usage | `client/vendor/relay-usage` contains the Python collector, SQLite schema and public suffix list. A first-use SQLite backup preserves legacy totals in an independent copy. |
| App installation | Fresh installs use `%ProgramFiles%\RelayPilot\RelayPilotDesk.exe`. Upgrades from Preview reuse its registered installation directory. The private service is optional and explicitly installed from Settings. |
| Per-user data | `%APPDATA%\app.relaypilot.preview` is retained so existing profiles, settings and WebView2 storage stay available after a Preview upgrade. |
| Service and system settings | `relaypilot_preview_service`, protected root `%ProgramData%\relaypilot-preview-service`, protocols `relaypilot://` and `relaypilot-preview://`. A custom client cannot simultaneously own Windows system proxy/TUN with another active proxy client. Exit or disconnect the other client before enabling either mode. TUN requires the optional service or launching RelayPilot as administrator. |
| Updating | Signed updates on startup are available starting with 2.5.16. Automatic installation runs at the next full launch before the proxy core starts. The uninstaller removes RelayPilot's optional service and its startup tasks. |

To verify a build without launching or installing it, run `build/verify-package.ps1 -Installer <path-to-setup.exe>`. This extracts the NSIS payload into the local cache and compares SHA-256 digests with the compiled application, fork-specific service tools, the metered stable and stock alpha Mihomo binaries, usage collector and its runtime, geographic databases, license and WebView2 bootstrapper.

## Isolated network lab

Use PowerShell 7.4 or later and a Windows Python with `pywin32` and `psutil`. Run from `desktop`. The lab starts only an allowlisted library test and copies of the bundled x64 stable core. It skips the desktop startup, services, updater, TUN and system proxy. Do not run the installer or desktop executable alongside a live installation.

```powershell
.\build\test-network-lab.ps1
.\build\test-network-lab.ps1 -Online
```

The first run requires an existing development checkout with populated Cargo caches, sidecar, resources, frontend artifacts and Windows SDK. It builds the Rust library test binary offline and embeds the common controls manifest in a private copy. Use `-Rebuild` after backend changes. If this worktree shares an existing toolchain, add `-ToolchainCache <path-to-desktop-.buildcache>` when building. Only the Rust toolchain and Cargo cache are shared. The target directory, prepared binaries and run results stay in the current worktree. The prepared lab verifies its binary hashes and backend inputs before reuse. No signing key or administrator access is required.

The default run checks the routing compiler and prediction, authenticated loopback listeners, group selection, traffic and history. `-Online` also probes the public HTTPS homepages at `www.nju.edu.cn` and `www.baidu.com`, and sends an HTTPS HEAD to `example.com` through a second local core after a simulated failure. Both cores use fresh temporary profiles with an explicit reject fallback. TLS verification stays enabled. The last hop uses the machine's existing network. No personal subscription is loaded. A Windows job controls each test core's lifetime.

The console prints a unique output directory. Its `report.json` records only verified phases, including the observed chains, switch evidence, cleanup and host checks. An interrupted online run may have only the loopback phase. `tlsConnectMs` includes proxy tunnel setup through the TLS handshake. State comparisons are point-in-time checks, with no automatic reset of system settings. Exercise the full desktop, production service, campus authentication and route changes inside a separate Windows VM.

## Publish a Windows release

Run from `desktop` in PowerShell 7.4+ with Python 3.11+ (the full package build uses the Python toolchain above). Use GitHub credentials with Contents write permission for `ManYmf/RelayPilot` through `GH_TOKEN`, `GITHUB_TOKEN` or Git Credential Manager. Keep tokens out of command lines, release notes and the checkout.

For a new stable release, update `client/package.json`, `client/src-tauri/tauri.conf.json`, `client/src-tauri/Cargo.toml` and its `client/Cargo.lock` entry. Update the release links and instructions in `使用说明.md` and the repository README. Commit and push the exact source revision before publishing. Keep previews and prereleases out of this workflow.

```powershell
# Build and publish a stable manual installer in one step.
.\build\package.ps1 -Publish -Notes "Summary of this release"
```

Add `-DryRun` to the build command to rehearse it without publishing. `-Offline` cannot be combined with publishing or a dry run. `-SevenZip` and `-Python` accept custom executable paths.

For a build already produced by `package.ps1`, use the separate entry point. The first and last commands below only read GitHub. A dry run can also stage the current version to rehearse a release.

```powershell
.\build\publish.ps1 -DryRun -Notes "Summary of this release"
.\build\publish.ps1 -Notes "Summary of this release"
.\build\publish.ps1 -VerifyOnly
```

- Default publication needs no signing key. The publisher checks the existing Latest manifest against the signed release it references, including the original GitHub asset digests, detached signature, version and installer. The Windows updater verifies the signature with the client's pinned key. Cached downloads under `.buildcache/release-channel` are reused only if they still match GitHub's digests.
- The new release includes a byte-for-byte copy of `latest.json`, the new installer, an archive of the committed source, the Chinese guide and `SHA256SUMS.txt`. Inspect the staged files under `.buildcache/publish/vX.Y.Z/manual`. Retain the original signed release, tag and downloads. Even after several manual releases, the updater continues to use its version-specific signed installer. The manual release becomes GitHub Latest without being offered as an in-app update.
- The publisher verifies the draft uploads before publishing, checks the public tag, assets and manifest, then promotes the release to Latest. If the public check fails after promotion, it attempts to restore the previously verified Latest only while the new release still owns that position. A failure before promotion can leave a draft or a published non-Latest release. Rerun `publish.ps1` with the **same build, source commit and notes** to resume. Conflicting assets are never overwritten. If another publisher changed Latest, inspect both releases first.
- `-VerifyOnly` checks the actual public endpoint and downloads the signed installer with the Tauri updater, without installing or launching it. It requires the configured build environment, but no locally packaged installer. `-DryRun` verifies the local installer, stages files and checks the existing channel. Neither mode creates a draft, tag or release.
- Run the publishing regression tests offline with `python -m unittest discover -s build -p test_publish_release.py`.

### Optional signed update

Only use this route when intentionally advancing automatic updates. Keep the existing private signing key, its matching `.pub` file and a backup outside the checkout. A replacement key cannot sign updates for clients that trust the current key. This Tauri signature is independent of Windows Authenticode.

```powershell
.\build\sign-update.ps1 -Notes "Release notes" -SigningKey "path/to/release.key" -Publish
```

Without `-Publish` the signing step only prepares `.buildcache/release-X.Y.Z`. To preview or publish those files separately, run `publish.ps1 -Signed -DryRun` or `publish.ps1 -Signed -Notes "Release notes"`. The signed route verifies the new manifest and detached signature against the exact staged installer before publication. Ordinary publishing ignores any leftover signed files.

## Check Windows mesh integration

From `desktop`, run `pwsh -NoProfile -File build/test-mesh.ps1` after setup and a successful desktop build. PowerShell 7.4 or newer and the Windows SDK manifest tool are required. The script runs offline PowerShell checks and the Rust tests for component detection, release metadata parsing, pairing, routing, campus detection and TUN. It embeds the Common Controls v6 manifest in an isolated test copy under `.buildcache` and leaves the release binary untouched. To reuse a compiled test executable, add `-TestBinary path/to/app_lib-<hash>.exe`. Use the [in-app pairing guide](../使用说明.md) for live testing. The native Windows PowerShell tests mock the component inventory, installation, firewall changes and service control. The component tests also cover WinGet scope selection, aTrust installer and uninstaller checks, Windows capability servicing and the VS Code extension CLI. They use fixtures and stubs without invoking installed component managers or opening Windows Settings. The NJU portal tests exercise redirect restrictions, response validation, temporary file cleanup, package identity and update ordering offline. The [production portal](https://vpn.nju.edu.cn/portal/#/down_client_new) issues a GET for `/resource/client/windows/aTrustInstaller.exe?upgradeType=gray` from its Windows download card. HEAD is not supported. On an initial connection failure with only synthetic TUN addresses, the downloader resolves just the portal host via Alibaba Public DNS over HTTPS and tries a direct TLS connection. It never disables certificate verification or changes system settings.

Run the isolated test copy with `--ignored --exact components::updates::tests::verify_nju_version_check --nocapture` to check the [Windows release metadata](https://vpn.nju.edu.cn/resource/client/getCdnConfig?detect=1&clientType=SDPBrowserClient&platform=Windows&lang=zh-CN) and test update decisions. This test never downloads the installer. The client only accepts a single stable Windows aTrust record pointing to the expected version-specific path. Failed or ambiguous checks stop automatic updates. No local version is sent.

Run the isolated test copy with `--ignored --exact components::windows::verify_nju_download --nocapture` on an off-campus network to download the entire Windows installer (about 201 MiB in December 2026). It prints the digest, checks the signed product and compares versions using the staging script with the launch line replaced by a cancellation result. The same or older package returns `UpToDate`. The optional `components::updates::tests::verify_ssh_metadata` test exercises the live system inventory, Windows Update Agent search, Microsoft extension gallery and other release feeds with no package installation. Use `--ignored --exact` with that test name and `--nocapture` to view timings. Windows Update is a separate read-only query with a 40-second timeout. A successful search without an explicit matching OpenSSH title does not rule out fixes in cumulative updates. The offline suite mocks Windows Update and verifies that the Remote - SSH CLI skips unchanged versions and installs only the requested stable release.

The other optional tests are `components::tests::inspect_local_windows` and `components::updates::tests::check_public_feeds`. They read the local inventory and request Tailscale, Microsoft and NJU release information. The Rust suite exercises the local named pipe, cancellation, key exchange and throwaway keys in the isolated temporary directory. The MSI integrity test can optionally check a downloaded official package using -Package on test-mesh-install.ps1.

### One-click installation and signed upgrades

Setup downloads the Tauri CLI 2.12.3 Windows installer template. Packaging verifies its SHA-256 before attaching three installer macros. An argument-free launch keeps the existing install directory, checks for downgrades, asks before closing an active client and starts the client as the user after installation. `/WIZARD` keeps the interactive pages. The updater supplies its own arguments and controls the restart.

To test an older version that shares the same updater configuration, pass `--from=3.1.0` to `verify-update.exe <signed-release-directory>`. The verifier checks the update's eligibility, signature, installer and version without installing anything. Append `--online` to check the public feed and download.

### Windows SSH recovery in 3.1.1

Use `build/package.ps1 -Offline` with a prepared Windows toolchain. The script first builds the workspace package `relaypilot-mesh-recovery` and stages its executable under the ignored sidecar directory. Tauri's `mesh-recovery` feature embeds that executable in the desktop binary. The administrator worker uses only the embedded copy. Development builds without that feature can pair and connect but cannot enable automatic reception. `build/verify-package.ps1 -Installer <path>` extracts the bundle and checks that the desktop binary contains the exact recovery executable built for this package.

The installer does not register an SSH service. After explicit approval the Windows worker records the existing Tailscale unattended setting, enables it if needed and registers `RelayPilotMeshRecovery`. It leaves the managed `sshd` service on manual startup so that the same identity, route, file and firewall checks run before each recovery. The service uses a fixed operation and has no network listener or external command channel. Disable recovery before replacing the helper with a newer build. A full uninstall asks the user to turn it off or revoke the local grant first.

Run `build/test-mesh.ps1` for isolated Windows checks. The managed SSH fixture exercises an offline peer, a changed profile, installation failures and revocation. A separate acceptance check needs two enrolled Windows PCs on different networks. Restart the receiving PC, leave the desktop client closed and use one-click SSH on the other PC. Repeat in reverse. Check that disabling recovery preserves the pairing, then revoke the grant on each PC and check that the scoped SSH listener and recovery service are gone.

### Optional OpenSSH server

Pairing uses the Windows OpenSSH capability by default. A user can opt into the independent [Microsoft Win32-OpenSSH 10.4.0.0p1 Preview](https://github.com/PowerShell/Win32-OpenSSH/releases/tag/10.4.0.0p1-Preview) server on a machine without an existing SSH service. This preview is for testing. It still requires the Windows OpenSSH client. The application downloads the archive on first use and never runs its installation scripts. Windows Update does not service this private copy.

To verify the published archive offline, run `build/test-standalone.ps1 -Package <path-to-OpenSSH-Win64.zip>` under Windows PowerShell 5.1. The test checks the pinned ZIP, extracted file hashes and publisher in a temporary directory without installing or starting a service. When updating the runtime, review the service requirements and dependencies, update the directory version, URL, size and hashes together, and preserve a way to revoke existing pairings.

## Offline rebuild on another Windows x64 machine

Prepare once while online with `setup.ps1` followed by a successful `package.ps1` (the compile also populates the Cargo caches for the private helpers). On the destination, install the same C++ build tools and SDK in advance, provide a full 7-Zip, and unpack the delivered source tree. Copy `upstream/Clash.Verge_2.5.10_x64-setup.exe`, the pinned `upstream/relay-mihomo-x64.exe`, a working Python 3.14/PyInstaller 6.22.3 environment and the following directories from the prepared machine into matching locations under the destination project:

- `.buildcache/bin`, `.buildcache/downloads`, and `.buildcache/rustup` for pinned tools and archives.
- `.buildcache/cargo` for the crates.io index, downloaded crates, and Git checkouts.
- `.buildcache/pnpm-home` and `.buildcache/localappdata` for pnpm's frozen dependencies and metadata.

Run as a normal user:

```powershell
.\build\setup.ps1 -Offline -SevenZip 'C:\Program Files\7-Zip\7z.exe'
.\build\package.ps1 -Offline
.\build\verify-package.ps1 -Installer '.\.buildcache\target\release\bundle\nsis\RelayPilot_3.1.1_x64-setup.exe'
```

Setup reports the missing filename if a required archive was not copied. This mode builds a new executable from source. The source archive intentionally excludes the multi-gigabyte caches and Windows SDK. For air-gapped end-user installations, preinstall the Microsoft WebView2 Evergreen runtime using Microsoft's standalone installer. The small bootstrapper embedded in the RelayPilot installer requires a network connection on machines missing WebView2.
