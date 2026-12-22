# Binary-Safe Runtime and Bundled Workspaces

Happier ships binary installers. First-party runtime paths must work on machines that do not have system `node`, `npm`, `npx`, `pnpm`, `yarn`, or `bunx`.

## Runtime contract

In current development source, `scripts/pipeline/release/bun-standalone.entitlements.plist`
owns the macOS hardened-runtime permissions for standalone Bun executables.
Tauri uses `apps/ui/src-tauri/Entitlements.plist` for desktop signing across
stable, preview and dev. The desktop policy includes the same JIT grant for
bundled `hsetup` and adds audio input for voice. Tauri can apply this policy
to bundled external binaries as well. Keep standalone signing JIT-only and
check the effective permissions on the app and helper during release validation.
The desktop `Info.plist` declares microphone and speech recognition usage.
Signature validity and notarization alone do not prove startup: release validation
must inspect the bundled helper's JIT entitlement and execute `hsetup --help` on
the native target without disabling JIT.

Do not introduce direct product-runtime calls to:

- `spawn('node', ...)`
- `npm`, `npx`, `pnpm`, `yarn`, `bunx`
- shell installers from UI/daemon/runtime code
- PATH-only provider detection as the sole source of truth

These calls require the canonical runtime/tooling owner. Happier-owned prerequisites
use managed runtimes; explicitly configured external commands retain the user's
chosen executable and its prerequisites.

Before adding or changing a provider/runtime/install/update flow, classify it as one of:

- system-first backend CLI
- managed-first internal prerequisite
- managed package
- vendor install recipe
- managed JS-runtime dependent

Provider detection, install status, daemon validation, runtime spawning, and UI/installables must reuse the same source of truth. Backend CLIs should prefer user/system installs by default over Happier-managed installs unless an explicit setting says otherwise.

In current development source, the shared provider catalog selects `@opencode/cli`
for managed OpenCode installs, latest-version lookup, and package-manager attribution.
The managed installer approves only that package's build through pnpm; OpenCode's
own postinstall selects and verifies its native binary, including AVX2/baseline
and libc variants. Happier does not duplicate that selection. Other managed
packages retain `--ignore-scripts`. Existing `opencode-ai` package-manager installs
retain their original owner, update command, and latest-version source; managed
updates select OpenCode 2. CLI version probing accepts the vendor's `opencode v2.x.y`
output and exposes the normalized version.

In current development source (not yet released), MCP package-runner resolution
honors configured `npx`, `npm`, `yarn`, `pnpm`, and `bunx` commands, including explicit
executable paths. `normalizePackageRunnerInvocation` resolves the executable using
the configured environment while preserving its arguments; MCP materialization
launches it in the session directory. A missing executable produces an actionable
prerequisite warning, or an error in strict mode. It never triggers managed pnpm
bootstrap or a substitute runner, including after an execution error. Managed pnpm
remains the installation tool for Happier-owned managed packages.

In current development source (not yet released), managed pnpm and JavaScript
runtime bootstrap accept the shared `ManagedToolBootstrapOptions`: an abort signal
and progress callbacks for lock waiting, release lookup, download bytes, and
installation. Their lock waits and downloads honor cancellation; failed bootstrap
propagates its error instead of silently falling back to a PATH command. Installers
that expose progress and errors consume these signals through their existing
output. This adds no elapsed-time cutoff, persistent cooldown, or download resume.

In current development source, Windows command discovery and invocation share
`packages/cli-common/windowsCommandInvocation.mjs`. A recognized npm wrapper that
only forwards arguments to an existing native `.exe` resolves to that executable,
avoiding `cmd.exe`'s smaller command-line limit (including Claude Code's native npm
installation). Other command scripts retain shell execution and its existing
quoting, including npm JavaScript wrappers and wrappers whose target is missing
or still a text placeholder. Recognition does not choose a different installation
or modify the subprocess environment.

In current development source (not yet released), managed JavaScript runtime
selection returns `current/runtime/node.exe` directly on Windows, for both existing
installations and first bootstrap. The generated `.cmd` wrapper remains an install
artifact; internal launches bypass it so multiline arguments and trailing protocol
flags reach the child intact. POSIX selection and explicit runtime overrides keep
their existing behavior.

In current development source (not yet released), filtered Claude and terminal
launcher environments share `apps/cli/src/utils/env/windowsSystemEnv.ts` for the
Windows system-variable baseline. They retain inherited installation and shared
data paths, including `ProgramFiles` (used by Docker CLI plugin discovery) and
`ProgramFiles(x86)`, with Windows case-insensitive key matching. This does not
copy arbitrary ambient secrets or synthesize missing variables such as `HOME`.

In current development source, vendor installers preserve the Windows process
environment's `Path` spelling; cloning that environment and replacing it with an
empty `PATH` prevents executable resolution. Only POSIX recipes prepend user
install directories. Windows recipes declare `powershell.exe` in the shared
provider catalog, which also supplies the copyable installation guidance.

In current development source, managed Codex archives retain the shared extractor's
path, link, entry-count, checksum, and decompression protections. The provider
catalog allows 384 MiB per file and 512 MiB across all archive files, including
members that are not published into the managed runtime. The digest-verified
Windows x64 `rust-v0.163.0` archive expands to 465,689,987 bytes and therefore
exceeds the previous 384 MiB total. Extraction failures preserve the previous
managed runtime. The shared extractor's `archive-expanded-byte-limit` failure is
carried through install/update responses so the Updates UI can show localized
upgrade guidance while keeping raw diagnostics behind View log.

In current development source, Pi's vendor-managed launcher is a system-install candidate
in the shared provider resolver: `PI_CODING_AGENT_DIR/bin/pi`, then `~/.pi/agent/bin/pi`,
when `PATH` has no matching executable. Explicit `HAPPIER_PI_PATH` remains exclusive and
the existing Happier-managed source preference remains authoritative. Detection, version
probing and launch all consume that resolution; the launcher owns its pinned Pi release.
An unresolved required CLI throws `ProviderCliNotFoundError` at the shared command/launch
boundary. The primary-session classifier preserves it as `dependency_failure` with code
`provider_cli_not_found` and the canonical remediation, without exposing raw paths or
mistaking runner turn allocation for provider prompt acceptance.

In current development source (not yet released), Windows x64 CLI and hstack payloads carry
`happier-service-launcher.exe`, the native task launcher described in
[CLI architecture](cli-architecture.md), beside their executable; the npm CLI and stack packages
carry it under the bundled cli-common package at `native/windows/bin/windows-x64/`. It is a
release-time artifact built from `packages/cli-common/native/windows/service-launcher.cpp` by
`scripts/pipeline/release/build-windows-service-launcher.mjs` in the Windows release job, and the
existing Ubuntu jobs consume that exact build. Installed hosts never compile it, and source
checkouts must run the build script before installing a Windows service. A self-contained binary
resolves the launcher from its runtime root
(`packages/cli-common/src/firstPartyRuntime/resolveSelfContainedCliRuntimeRoot.ts`, the same root
the CLI's `resolveCliRuntimeAssetPath` uses): a `~/.happier/bin/happier|hprev|hdev` shortcut is a
hardlink or copy, so it maps to the active payload under that shim's install home. The default
`happier` shortcut follows that home's `default-cli-release-channel.json` (stable when missing);
channel shortcuts and their legacy aliases retain their own channel. Asset reads and packaged
child entrypoints share `resolveInstalledCliRuntimeRootPath`, which uses the existing install
layout and `current.version` resolver to bypass Windows junctions, falling back to `current`
for legacy installs without a marker. The process's data home does not redirect a launched shim
to another install. Any other self-contained binary
uses its own directory. Node and Bun processes use the package asset. Windows hstack has no
supported shortcut installer today, so a binary hstack resolves the launcher beside itself; a
future Windows hstack shortcut must be added to that runtime-root mapping.

## Installer GitHub authentication

In current development source, the standalone Bash and PowerShell installers prefer
`HAPPIER_GITHUB_TOKEN` over `GITHUB_TOKEN`. A token rejected with HTTP 401 triggers
an anonymous retry and a visible warning, including outside verbose mode. Other
failures retain authentication for the existing retry policy. Bash buffers metadata
responses so a failed transfer cannot contaminate a later successful response.
The canonical request helpers live in `scripts/release/installers/install.sh` and
`install.ps1`; website copies are generated by `release:sync:installers`.

## Installer state home

Both shell installers resolve the data home from an explicit `HAPPIER_HOME_DIR`,
otherwise following `HAPPIER_INSTALL_DIR` or the default `.happier` directory.
In current development source, the POSIX installer uses that same resolved home
for daemon commands and shell startup-file exports, preserving an explicit data
home when the binary install directory differs.

In current development source, `install.ps1` persists its resolved state home as
the user-scoped `HAPPIER_HOME_DIR` and applies it to the installer process before
post-install CLI commands. The background service and new terminals therefore
read the same credentials. An explicit `HAPPIER_HOME_DIR` selects the data home;
otherwise it follows `HAPPIER_INSTALL_DIR`, falling back to `%USERPROFILE%\.happier`.
The binary install directory can remain separate from an explicit data home.
On Windows, `HAPPIER_NO_PATH_UPDATE` skips PATH changes only, not state-home persistence.
This does not copy or migrate credentials from a previous data home.

## Desktop executable identity

In current development source, desktop builds retain the full dev/preview semantic
version in Tauri's app configuration for installed-runtime identity; the custom build has no updater feed.
The Windows build pipeline sets the separate `bundle.windows.wix.version` numeric
MSI version without replacing the app's full semantic version. Build preparation and bundle finalization use the same
version projection in `scripts/pipeline/tauri/build-updater-artifacts.mjs`.

Current development source configures `mainBinaryName` per desktop channel:
`happier-desktop`, `happier-desktop-preview`, and `happier-desktop-dev`. These names
keep Linux executables and icons distinct between channels and from the `happier`
CLI. The Tauri configs own the names; candidate transfer, AppImage diagnostics, and
macOS artifact architecture inspection read them through the shared channel-config
resolver instead of assuming the Cargo template name `app`.

After an upgrade, open the app once so it can observe the computer's login-start
setting. The existing autostart writer re-enables the same channel's login item
with the current executable and `--menu-bar`, or removes it when login start is
off. An unknown setting leaves the item untouched; failures remain visible in
the tray and retry on the next setting observation. This reuses the existing
login-item migration rather than adding another startup preference or writer.

## Linux desktop rendering runtime

In development source, the desktop release pipeline prepares WebKitGTK 2.54.1
for AppImage bundling. The trusted Linux finalizer opts into
`.github/actions/install-tauri-linux-dependencies`; its checksum-pinned source
recipe builds on Ubuntu 22.04 with Clang 18 and GCC 12's standard library.
An exact Actions cache reuses the staged SDK. Missing helpers, unresolved native
dependencies, the wrong engine version or a newer libc ABI fail validation rather
than falling back to the distribution engine. The AppImage artifact audit repeats
the runtime validation after bundling.

Candidate compilation keeps Ubuntu's native WebKit headers. DEB and RPM packages
continue to use the installed distribution runtime; the SDK and additional GPU
helper are bundled only into AppImage. Direct Tauri development commands retain
their system-runtime behavior; the pinned runtime contract belongs to the release
pipeline. This source change does not establish availability in a published release.

WebKit can migrate IndexedDB when opening an existing desktop profile. An older
engine may then be unable to open that database; replacing the executable does
not reverse the migration. Follow the downgrade warning on the
[downloads page](../apps/docs/content/docs/getting-started/get-the-apps.mdx),
preserve pending drafts and messages, and do not delete the profile to diagnose
rendering performance. No second storage writer or profile migration is added.

## Desktop-initiated CLI acquisition

The unreleased custom development branch retires automatic acquisition. Bootstrap's
`ensureLocalFirstPartyComponentCommand` resolves an already installed command; a missing
CLI or relay fails with `happier_updates_disabled` before release requests, ownership writes,
installation callbacks, or service restarts. Status inspection must not install a runtime.
Legacy direct acquisition and update entry points refuse too, regardless of environment,
release channel, exact version, or injected acquisition callback.

`resolveVersionedLocalHappierCli` establishes the selected executable and the version it actually
reports. The shared SemVer normalizer accepts custom build metadata. Setup retains
`SETUP_CLI_VERSION_FLOOR` (0.2.13), but an incompatible installed CLI is not upgraded: setup
reports the requirement for an externally deployed compatible custom CLI. Read-only status
and installed-runtime identity remain separate from setup readiness.

### One CLI per computer (plan R12)

Existing selection authority is preserved. An explicit development override or recorded
**Keep my own** command is not silently replaced by a managed copy. A missing recorded own
CLI remains an explicit choice/missing-runtime failure. Managed provenance requires the
existing installation record, not merely an executable planted at a managed path.
Repo-local commands remain development overrides; normal installed resolution and service
runtime convergence continue to use their existing owners.

Desktop choice inspection can name usable binaries already present on the computer. It must
not offer acquisition of a missing managed CLI, record such a choice before refusing, or
turn a version-floor error into an update action. The installed default-channel record remains
an identity/selection fact, not a release lookup. Origin inspection preserves npm/Homebrew
ownership and removal diagnostics, but `updateCommand` is always null.

`cli.update.v1` and `relay.runtime.installOrUpdate.v1` are no longer bootstrap task registrations.
Their retained direct entry points refuse before acquisition or restart. SSH machine setup
uses the installed remote CLI for authentication and pairing, without an `ssh.installCli` phase;
a missing command fails rather than installing one. A legacy enabled remote-relay installation
option refuses before trust or pairing side effects.

This does not disable ordinary service installation for an already supplied runtime, explicit
service lifecycle controls, reconnect, or recovery. `installVersionedPayload` and the explicit
local-binary remote payload installer remain local-payload promotion owners for separately
authorized external custom deployment; the latter refuses a missing local binary before any SSH
probe or copy. The app does not provide an alternative online custom updater.

Only the existing optional memory-runtime/difftastic dependency owners retain exact-version
release acquisition, pinned by the invoking CLI. Their checksum/signature verification and
extraction remain real; rolling helper lookup is refused. Product replacements (`happier-cli`,
`happier-daemon`, `happier-server`, `hstack`) cannot use the release-source override or another
repository to bypass the ban.

These are current-source contracts, not evidence of deployment or native-device acceptance.
See [custom update policy](../apps/docs/content/docs/releases/updates.mdx) for external store,
package-manager and already-installed updater-job limits.

## Homebrew-owned CLIs

Status: prepared, not published. `scripts/pipeline/release/render-homebrew-packages.mjs` renders
the formula (tap `happier-dev/homebrew-tap`) and the cask (intended for `homebrew/cask`) from a
stable release's real assets and its signed `checksums-*.txt`.

- The formula is a release product, never checked in. `release.yml` job `publish_homebrew_tap`
  renders it from the verified stable `cli-v<version>` release (the one this run promoted, or the
  one a resumed run's origin already promoted) and commits it to the tap. The job does nothing
  until the repository variable `HOMEBREW_TAP_REPO_NAME` is set.
- The generator refuses CLI releases before `HOMEBREW_FORMULA_MIN_CLI_VERSION` (0.2.13), the first
  whose upstream `self update` and service launcher were correct under Homebrew. That updater is retired in the custom branch. The 0.2.12 rendering is kept
  only as a test fixture.
- Happier requires macOS 13 (Ventura), from one owner: `HAPPIER_MIN_MACOS` in the generator
  renders `depends_on macos: :ventura` for the formula (inside `on_macos`) and the cask alike.
  The darwin CLI binaries (Bun) declare LC_BUILD_VERSION minos 13.0, and desktop setup requires
  an already installed compatible CLI, so `apps/ui/src-tauri/tauri.conf.json` declares
  `bundle.macOS.minimumSystemVersion: "13.0"` too (decided 2026-09-26). A generator test binds the
  Tauri value to `HAPPIER_MIN_MACOS`. The preview and publicdev configs merge over it without
  overriding `bundle.macOS`.
- The cask submission candidate is `packaging/homebrew/Casks/happier.rb`. Submit it for the first
  desktop release built with that minimum. Earlier DMGs declare `LSMinimumSystemVersion` 10.13,
  which `brew audit --online` would flag against `:ventura`.

- **Layout.** The formula installs the unmodified `cli-v<version>` payload for darwin/linux ×
  arm64/x64 into `Cellar/happier/<version>/libexec` (the compiled `happier` with its
  `package-dist`, `node_modules`, `tools` and `scripts`; `skip_clean` keeps Homebrew's cleaner out
  of it) and links `bin/happier` to it. The runtime root comes from `process.execPath`, which Bun
  resolves through the links to the real file in the keg, so the payload is found without the
  managed `~/.happier/cli` layout. Optional runtimes (difftastic, local embeddings) are still
  acquired on first use into `<happier home>`, as for any install.
- **Origin.** `describeHappierCliOrigin` recognises Homebrew from the `Cellar/<formula>/` segment of
  the resolved path. A compiled `happier` reports `argv[1]` as its embedded bundle
  (`/$bunfs/root/happier`), so the running CLI's package-manager origin
  (`resolveRunningCliPackageManagerOrigin`, `apps/cli/src/cli/runtime/update/cliUpdateFacts.ts`)
  reads both the invoked path and `execPath`. In the custom branch this remains an origin fact;
  it emits no upgrade command, and remote `cli.update.v1` is not registered.
- **Desktop.** A Homebrew `happier` remains an externally installed CLI; existing installed-only
  selection follows [One CLI per computer](#one-cli-per-computer-plan-r12), without acquisition.
- **No `brew services`.** The CLI owns its background service (`happier service install`).
  The running executable resolves into the versioned keg (`Cellar/<formula>/<version>/…`), which
  `brew upgrade` cleans up by default, so the service runtime owner
  (`resolveDaemonServiceInstallRuntimeTarget`) records the same file through Homebrew's opt prefix
  instead (`<prefix>/opt/<formula>/libexec/happier`, the `optPath` of the brew origin; the opt
  prefix is a link to the active keg). Like the managed shim, the service launches that binary
  directly with no entry path. An installed managed shim still takes precedence unless this
  computer chose **Keep my own**. The expected definition the drift check builds resolves
  to the same path before and after an upgrade, so an upgrade is not drift; a definition an older
  CLI wrote with the keg path is ordinary drift between two user-installed launchers (not a
  managed ↔ user runtime replacement) and is refreshed by `service start`/`restart`.

## Optional CLI runtimes

Current development source acquires local semantic-memory inference and Difftastic through
the existing installables policy, capability, and first-party release owners. Capability
enumeration does not download either runtime. Local inference acquires its runtime when enabled
and initialized; disabled embeddings and remote embeddings do not. Difftastic acquires on its
first RPC invocation. Development/npm installations can still use their existing package/tool
copies. Ripgrep remains in every base CLI as the target-native `rg` executable. Zellij remains in
macOS and Linux base CLIs; native Windows omits it because the terminal-host owner rejects zellij
there and uses the Windows console host.

`optionalRuntimeInstallables.ts` owns both explicit preinstallation from Machine Details →
Installables and first-use acquisition. Both use the invoking CLI's exact version under the
immutable `cli-vVERSION` release, verified signed checksums, target-specific archives, and the
existing versioned installation/promotion layout. There is no system Node or package-manager
requirement. The memory component's entrypoint is imported in the running CLI; Difftastic is
spawned directly. Optional components do not expose PATH shims or independently auto-update.

First use may wait for release lookup, download, verification and installation. Installation
status reports pending acquisition and retains the install log; failed acquisition can be
retried from Installables or on the next use. Memory initialization errors retain keyword-search
fallback; Difftastic retains its existing RPC error response. Memory worker startup and settings
reload expose their RPC diagnostics before heavyweight inference initialization completes;
pending initialization must not prevent daemon RPC registration. A matching installed runtime is
resolved without contacting the release service, including offline. Preinstalling inference
does **not** prefetch model weights: enable and warm the selected model online before offline
use. Local model inference does not send indexed text to the artifact or model download hosts;
custom remote embeddings retain their configured endpoint behavior.

The release producer emits separate `happier-memory-runtime` and `happier-difftastic` products
alongside `happier`, with each product's signed checksum envelope. Artifact production and
consumer acquisition must land together before omitting the corresponding bytes from the base
CLI. Historical releases without these optional products remain usable with their bundled copies.

The development release verifier opens each component's signed checksum envelope and extracts
all target archives through the same first-party extractor used by acquisition. Entrypoint layout
checks run for every target, including with `--skip-smoke`. On a matching host, the optional
smokes run `difft --version` and import the Transformers Node entrypoint to construct an ONNX-backed
tensor without downloading a model. `--skip-smoke` skips these optional executions; the matching
base CLI still has to attest both binary and Node-entrypoint versions, load the native command
catalog through `--help`, execute packaged `rg`
through both its version and search paths, execute packaged zellij's version path on POSIX, and run
its isolated Claude-SDK/MCP, Sharp, and PTY runtime smoke. The smoke clears `NODE_PATH`, so repository-hoisted
dependencies cannot hide an incomplete archive, and also checks the stable target-projection
invariants for unused Claude native fallbacks and Windows-only PTY inputs.

## PATH exposure

`packages/cli-common/src/firstPartyRuntime/ensureHappierCliPathExposure.ts` is the sole owner of
making `happier` resolve in a new terminal after desktop setup. It is deliberately **not** part of
`installVersionedPayload`: that installs every first-party payload, while PATH exposure is
CLI-specific and must never block setup.

What it guarantees:

- **Never shadows another `happier` unasked, never duplicates the managed one.** Before writing
  anything the owner resolves `happier` on the process PATH. If it already is the managed shim (for
  example the POSIX installer's `~/.local/bin/happier` link to `<happier home>/bin/happier`), nothing
  is added. If it is another CLI (npm, Homebrew, a checkout), what happens follows this computer's
  R12 answer: with no answer nothing is added — prepending the managed directory would silently
  change which CLI the user's terminal runs; after **Let Happier manage it** the line is written so
  the managed CLI comes first; after **Keep my own** nothing is ever written. The result names the
  other CLI as `existingCommand`, which the `cli.pathExposure.ensure.v1` result carries to machine
  settings › Terminal. The PATH checked is the desktop process's own; a GUI launch whose PATH lacks a shell
  directory can still write a line for a `happier` that shells already resolve.
- **Byte-identical lines.** The POSIX export line and shell/rc-file selection are a transcription
  of `apps/website/public/install.sh`, so if the shell installer already wrote that exact line the
  desktop writes nothing. Deduplication is exact-line equality, and on Windows a case-insensitive
  entry comparison against the user `Path`. On POSIX the installer writes its line for its own
  `BIN_DIR` (`~/.local/bin`), not `<happier home>/bin`, so the two lines are not byte-identical;
  the PATH check above, not line equality, is what keeps the desktop from adding a second one.
- **Provenance, in both directions.** A Desktop-written POSIX line is preceded by
  `# Added by Happier Desktop`; on Windows the entries Desktop added are listed in the user
  environment variable `HAPPIER_DESKTOP_PATH_ENTRIES`. Removal
  (`removeHappierCliPathExposure`, exposed as the `cli.pathExposure.remove.v1` task and a settings
  action) strips only Desktop-created entries; a pre-existing installer-owned line is never
  marked, re-added, or deleted. Exposure writes the profiles of the shell the user runs today;
  removal scans every profile file in that same table (`.zshrc`, `.zprofile`, `.bashrc`,
  `.bash_profile`, `.profile`), so switching shells after setup cannot strand a marked line.
  Windows needs no equivalent: the user `Path` and `HAPPIER_DESKTOP_PATH_ENTRIES` live in
  `HKCU\Environment` and are shell-independent. A reorder Desktop made there after **Let Happier
  manage it** is recorded in `HAPPIER_DESKTOP_PATH_MOVES` and undone by the same removal, only while
  it still holds (see [One CLI per computer](#one-cli-per-computer-plan-r12)).
- **Never gating.** The setup executor starts PATH exposure alongside the remaining service work
  and never waits for it: the app begins its readiness proof from the task result, so a
  shell-profile write must not sit between setup and the reveal. A read-only profile therefore
  produces a settings repair action, not a failed setup and not a blocked reveal. The setup result
  carries no PATH field. What *is* observable of a failure: the run emits one
  `setup.thisComputer.pathExposure` progress event just before its result **if** the write has
  settled by then (the desktop bridge stops reading hsetup's stdout at the result line), and machine
  settings › Terminal reports the current state and repairs it through the `cli.pathExposure.*`
  tasks — the surface that owns it whether or not the run got to say anything.
- **`HAPPIER_NO_PATH_UPDATE=1` suppresses writes** (`changed: false`, no failure). It is read from
  the environment of the process that performs the write — the desktop app / `hsetup` — not from
  your shell rc files, so an `export` in `~/.zshrc` is invisible to an app launched from Finder,
  the Dock or a desktop launcher (macOS needs `launchctl setenv`, Linux `~/.profile` or
  `environment.d`; the Windows user environment works as expected). The reachable opt-out on every
  platform is the remove action in machine settings › Terminal. Removal is an explicit user action
  and is not suppressed by the variable.

Limits, stated so they are not assumed away:

- **Desktop cleanup is implemented in development source, not yet released.** Machine settings ›
  Terminal offers cleanup before app removal; success quits the app. The native owner excludes
  running setup tasks and blocks new ones through shutdown. Windows NSIS/MSI removal invokes the
  same `hsetup desktop uninstall` owner before deleting app files; updates preserve components.
  Real Windows removal refuses a running Desktop app; quit normally and retry. Normal Quit waits
  for active native setup or component removal, so it cannot abandon an in-flight helper.
  Older NSIS installers can invoke a newer uninstaller in place during replacement without an
  update flag. Those ambiguous in-place invocations preserve components; explicit in-place
  administrative removal therefore needs the settings action or helper cleanup first.
  Moving the macOS app to the Trash or deleting a Linux AppImage does not invoke Happier's
  component cleanup in the current implementation: use the settings action first. macOS supports
  bundle-contained helpers through `SMAppService`, but Happier currently uses external LaunchAgent
  definitions and separately installed CLI files; app deletion does not run their cleanup owner.
  Explicit `--uninstall-desktop-components` also requires quitting the app first.
- `desktopInstallations.ts` records the native bundle identity and the actual state/install homes
  in the app's platform data directory for setup, then records the already installed selected CLI executor. Missing-runtime refusal precedes ownership writes.
  `desktopResourceOwnership.ts` records creation and participating Desktop consumers beside CLI
  roots and service definitions. Attribution and `managedBy` alone never authorize deletion.
  Existing unclaimed resources remain user/legacy controlled; a standalone install relinquishes
  its Desktop claim, while owner-controlled updates preserve it. Service claims bind the exact
  definition, so an unrecognized replacement fails cleanup visibly.
- Cleanup first invokes the installed CLI's capability-advertised Desktop service selector for
  every recorded data home, then refreshes surviving launchers before removing any shared CLI.
  The app's existing installation record saves that successful service-cleanup result before
  deleting executables, so a subsequent record-write failure can be retried without reacquisition.
  Only after those CLI children exit does the shared component uninstaller release CLI claims
  and remove the last consumer's files.
  Surviving services protect their CLI dependency. Scoped PATH cleanup uses the existing exposure
  owner and retains entries for surviving CLI installations. Failed targets stay retryable;
  successful targets are removed from the app's installation record. Credentials, settings,
  sessions and other user data remain intact.
- Older Desktop versions do not register consumers. Their legacy resources are retained without
  an ownership claim; arbitrary older portable apps cannot be inventoried reliably. Do not infer
  their absence from the new consumer list. Windows enterprise removal as SYSTEM cannot clean
  another user's resources; perform cleanup as that user before removing the app.
- The installer's default POSIX `BIN_DIR` (`~/.local/bin`) differs from the Desktop-managed shim
  directory (`<happier home>/bin`). When a `happier` already resolves the desktop adds nothing
  (INV5). On macOS, where an app opened from the Dock gets launchd's PATH, that check also searches
  the service PATH owner's locations (`buildServicePath`: `~/.local/bin`, `~/bin`, Homebrew's
  `/opt/homebrew/bin` and `/usr/local/bin`), so the installer link and an npm or Homebrew `happier`
  in the standard locations are detected. A version manager's shim (nvm, fnm, volta) lives only on
  the login shell's PATH and is **not** detected: the desktop then writes its line and the managed
  CLI comes first in new terminals. On Linux the check reads the desktop's own PATH; when that
  lacks `~/.local/bin`, two valid lines can coexist — both resolve the same managed binary.
- **fish is not exposed.** `install.sh` routes every shell that is not bash or zsh to
  `~/.profile`, and the desktop transcribes that table verbatim (INV5), so a fish user gets a
  `~/.profile` line fish never reads and a reload hint that is not fish syntax. Changing this means
  changing `install.sh` first — it owns the policy — and the desktop following it; until then fish
  users invoke the CLI by path or add `<happier home>/bin` to `fish_user_paths` themselves.
- On Windows the two PowerShell helpers receive their inputs (the new `Path` value, its registry
  value kind, the provenance variable name and value) through the child process environment, read
  back as `$env:HAPPIER_PATH_*`. Nothing is passed as an argument after `-Command`: PowerShell
  folds later arguments into the command text it parses, and a `Path` value contains `;`.

## Internal workspace packages

Private workspace packages such as `packages/protocol`, `packages/agents`, `packages/cli-common`, and `packages/release-runtime` are not published independently, but they must ship inside published npm packages that import them at runtime.

Published hosts currently include:

- `apps/cli`
- `apps/stack`
- `packages/relay-server`

Their `prepack` scripts run `scripts/bundleWorkspaceDeps.mjs` to copy bundled workspaces into the host package and vendor each bundled workspace's external runtime dependency tree under that workspace's bundled `node_modules`.

Current source bundling preserves package-local `imports` declarations and their conditional order, alongside `exports`. The existing workspace copier and bootstrap sync include exact relative import targets outside `dist`; external package targets still use the package's declared dependency closure. Stack bundle freshness also observes those package-root targets, so changing only an imported runtime helper requires a refresh.

## Dependency ownership

Add dependencies to the package that imports them:

- If `packages/protocol` imports a library, add it to `packages/protocol/package.json#dependencies`.
- If `apps/cli` imports a library directly, add it to `apps/cli/package.json#dependencies`.
- Do not mirror protocol-only dependencies into `apps/cli` merely because CLI bundles protocol.

Bundled workspaces are copied into the host package and are not installed by npm as independent workspace packages. The bundler vendors their external runtime dependencies based on each bundled workspace's own `package.json`.

The current source also corrects one upstream metadata gap in the shared vendoring owner:
Transformers 3.8.1's Node distribution imports `onnxruntime-common` directly without declaring it.
The vendor resolves that dependency from ONNX Runtime Node and makes it available to Transformers;
ONNX Runtime Web retains its separately required Common version. This correction applies to both
host dependency vendoring and explicit external-package bundles. Remove it when the supported
Transformers distribution declares the dependency or stops importing it. Validate this closure
outside the repository's hoisted `node_modules`, which otherwise masks the missing dependency.

Current development source keeps each Sharp dependency tree together with Yarn's existing
`nohoist` policy: the CLI, server and website use Sharp 0.35.5, while older transitive consumers
retain their own native addon and matching libvips. `sharpRuntimeSidecars.ts` resolves the
CLI/server closure from the importing workspace and stages the target packages together beside
the executable. CLI packaging excludes Sharp from its generic dependency copier so this shared
projection owns both binary layouts. Target validation resolves packages within the payload;
dependencies in the source checkout cannot satisfy a missing packaged native dependency.

Both binaries use `packages/cli-common/scripts/buildBunBinary.mjs`. It bundles Sharp's public
CJS entry, preserving Sharp's platform selection, CPU checks and error reporting, and redirects
only the resolved native addon import to its staged file. The filename comes from the actual
native import, preserving libvips adjacency without embedding renamed Bun native assets.
These redirects are virtual modules: compilation does not read optional foreign-platform
addon files that Sharp never selects on the requested target. A selected missing addon still
fails visibly through Sharp's runtime loading path. The platform shims' guarded
`require.resolve('@img/sharp-libvips-*/binary')` hints stay external, so the executable does not
embed every installed platform's libvips; the selected library ships only as its sidecar.
This does not enable Bun's package-json autoloader; the CLI also keeps dotenv autoloading
disabled. The canonical Bun compiler defaults disable bunfig autoloading for standalone CLI, server, hsetup, hstack and Prisma
migration executables, so a working directory cannot inject a preload before startup.
Both custom Bun build adapters consume the same defaults.

Binary artifact finalization projects native dependencies from the requested artifact target,
not the build host: ONNX Runtime Node retains its target OS/architecture directory with all
support libraries, and PTY packages retain target prebuilds plus source-built Release/Debug
assets. POSIX artifacts omit PTY's Windows-only ConPTY, winpty, and `src/win` inputs, plus
the Windows terminal/agent modules, console workers, and their corresponding source and tests.
Windows omits the Unix terminal modules and tests, POSIX-only prebuild loader, and `src/unix`;
it keeps the selected ConPTY architecture and its build inputs. Both retain shared entrypoints,
types and helpers, including Homebridge's unconditionally imported `prebuild-file-path` module.
The shared PTY permission owner
repairs `spawn-helper` in both build and prebuild locations during package installation and
artifact finalization. Foreign `ps-list` fastlist executables are omitted on non-Windows targets;
Windows keeps them. In current development source, the shared Bun compiler loads `ps-list`
on Windows from the existing on-disk dependency payload through the canonical CLI runtime-root resolver,
including installed channel shortcuts. This preserves the dependency's own parser and Windows
helper lookup: bundling its `import.meta.url` would point at Bun's virtual filesystem instead.
POSIX keeps the dependency's JavaScript embedded, including in detached installer runners.
The shared process-tree cleanup owner retains recognized OS/import error codes and numeric
helper exit codes when discovery fails. The CLI's existing file diagnostic includes that code
without exposing native error messages, paths, command arguments or stderr; cleanup still fails
closed when descendant discovery cannot be verified.
The legacy Claude SDK launcher records unverified process cleanup through the existing
primary-session turn lifecycle, allocating a failed turn when idle, before preserving the
resume identity and exiting. Failed issue publication is logged and does not admit a replacement.
Happier's Agent SDK runner always supplies the separately installed Claude
Code executable, so standalone artifacts keep the SDK's JavaScript package but omit its unused
optional native CLI fallback packages. Target-specific standalone payloads retain executable
source maps for Bun and Node diagnostics and dependency declarations for SDK/plugin authoring.
They omit only dependency declaration maps and TypeScript incremental build metadata, which are
neither compiler inputs nor runtime diagnostics. The binary payload's root `package-dist` also
loses its redundant CJS build and declarations because its supported runtime entrypoints use ESM.
Apart from those package-specific foreign-platform inputs,
runtime JavaScript, JSON and native assets, licenses, documentation, examples, tests, dependency
CJS sidecars, and npm/library output remain intact. We deliberately do
not use a generic directory-name denylist for third-party packages. A small audited set of nested
dependency copies is removed only when the surviving ancestor is reachable from that consumer,
the two trees are recursively byte-identical without symbolic links, and direct peer resolution is
unchanged; missing, shadowed, divergent, peer-dependent, or linked copies are retained.

In current development source, the PTY provider uses the existing Python relay on
POSIX Bun. Both native packages use `tty.ReadStream` for a nonblocking PTY master;
Bun can return a successful spawn without working input/output
([upstream issue](https://github.com/oven-sh/bun/issues/25822), reported on macOS through
Bun 1.4.2 and still open). On Linux x64, a `node-pty` interactive input/output and exit probe
passes on both Bun 1.4.2 and the bundled 1.4.4, so it cannot show the issue is fixed; macOS has
not been re-checked on 1.4.4. Module-load success
therefore cannot establish backend usability. Re-enable native POSIX selection
only after the bundled runtime passes interactive input/output and cleanup checks.
The relay requires Python 3. It sets the child's `TERM` from the requested PTY
name when provided, applies the initial window size, and reports
`terminal_resize_unavailable` for subsequent resizes. Node-hosted and Windows
backend selection are unchanged.

## Internal dependency closure

`vendorBundledPackageRuntimeDependencies(...)` vendors external dependencies only. It intentionally ignores `@happier-dev/*`.

If a bundled workspace imports another internal workspace at runtime, the host package must also bundle that internal dependency. For example, a host that bundles `@happier-dev/cli-common` may also need `@happier-dev/agents` and `@happier-dev/protocol` if they are in the runtime import closure.

## Adding a bundled internal workspace to CLI

When introducing a new `packages/<name>` that must ship with CLI:

1. Add it to `apps/cli/package.json#bundledDependencies`.
2. Add it to `apps/cli/package.json#dependencies` with workspace version `"0.0.0"`.
3. Add it to the `bundles` list in `apps/cli/scripts/bundleWorkspaceDeps.mjs`.
4. Update CLI bundling and published-dependency tests.

## Missing `dist` / invalid exports

Internal package `exports` point at `dist/**`. If `dist` is missing, consumers can fail with invalid-export errors.

Fix by building the workspace, for example:

```bash
yarn workspace @happier-dev/protocol build
```

Stack builds should fail fast or build missing internal workspace outputs through the stack build helpers.

## Bundling sanity checks

When touching bundling or dependencies, run the relevant source-level script and dependency-closure tests. For CLI changes, the check should prove that protocol dependencies are projected under the bundled protocol workspace path, not duplicated at the host root unless the host imports them directly. Feature QA does not produce or install a local release archive; release automation owns the archive it publishes.
