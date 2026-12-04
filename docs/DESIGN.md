# bunshin — technical design (v0.1)

This is the implementation contract. Every module is written against it. When code and this file disagree, fix one of them in the same change.

bunshin lets an AI agent (Claude Code, Codex, any MCP client) on one machine operate the user's other machines: run commands, read/write files, transfer files, take screenshots, drive keyboard/mouse. Free, unlimited, no cloud. Access is governed by a **directional permission list stored and enforced on the machine being accessed**. Transport is plain OpenSSH; bunshin never implements crypto or authentication itself.

Name: 影分身 (shadow clone, Naruto). Product UI and user docs are Chinese; code, tool descriptions and AI-facing error messages are English.

---

## 0. Ground rules for implementers

- **Runtime**: Node.js >= 22.12 for new installs (the engine's own `engines.node`); bunshin itself keeps starting on Node 20 so that machines installed earlier stay reachable after an update (§6). ESM (`"type": "module"`), **zero npm dependencies** for bunshin itself. Use only `node:` built-ins (`node:crypto` ed25519, `node:test`, `node:util` parseArgs, `fetch`, `zlib`, `net`, `http`, `child_process`).
- The only third-party code is the engine: `@wonderwhy-er/desktop-commander@0.3.4` (MIT), installed separately into the engine dir (§6). Never import it; always run it as a child process.
- Windows desktop helper: C# 5 (the `csc.exe` that ships with .NET Framework 4.x in `C:\Windows\Microsoft.NET\Framework64\v4.0.30319\`). No C# 6+ syntax: no `$"..."`, no `?.`, no `nameof`, no expression-bodied members, no auto-property initializers.
- Everything must work on **Windows PowerShell 5.1** (no `&&`, no ternary) and POSIX `sh` (install.sh must be `sh`, not bash-only).
- No personal data in the repo: no real IPs, hostnames, usernames, keys. Use `example`, `192.0.2.x`, `alice`, etc. in docs/tests.
- All file writes of config/state are **atomic** (write `*.tmp` in same dir, fsync, rename).
- Never print secrets (private keys, passphrases, UI tokens) to logs.
- Errors returned to the AI are short English sentences that say what failed and what to do.

---

## 1. Roles and components

Every machine installs the same package. Components are enabled by role.

| Component | Process | Runs on | Purpose |
|---|---|---|---|
| **gateway** | `bunshin gateway` (MCP server on stdio) | machines with an AI client | The single MCP entry the AI sees. Lazily connects to targets over SSH. |
| **gate** (守门程序) | `bunshin gate --peer <id> --key ai|admin` or `bunshin gate --pair <token>` | machines being accessed | The **only** thing an incoming bunshin key can start (SSH forced command). Enforces the permission list, proxies the engine, implements native tools. |
| **engine** | Desktop Commander child process of gate | machines being accessed | File/process/search tools. Hidden behind gate. |
| **desktop helper** (桌面助手) | `bunshin-desktop.exe` (C#) | Windows machines with a logged-in user | Lives in the user's desktop session: screenshots, keyboard/mouse, clipboard, confirm dialogs, notifications, tray icon, desktop-session command execution. |
| **ui** (管理界面) | `bunshin ui` (local HTTP server + browser app window) | the master (主控) | Machines / permissions / logs / settings. |
| **cli** | `bunshin <command>` | everywhere | Install-time setup, local management, scripting. |

---

## 2. Directories and files

### 2.1 Install layout

| | Windows | Linux / macOS |
|---|---|---|
| install root `ROOT` | `C:\ProgramData\bunshin` | `~/.local/share/bunshin` |
| app code | `ROOT\app` (this repo's files) | `ROOT/app` |
| launcher | `ROOT\bin\bunshin.cmd` | `ROOT/bin/bunshin` (sh) and a copy at `~/.local/bin/bunshin` |
| private node (optional) | `ROOT\node\node.exe` | `ROOT/node/bin/node` (or reuse `~/.local/node`) |
| engine | `ROOT\engine` (npm prefix) | `ROOT/engine` |
| gate data `GATE` | `ROOT\data` (ACL: SYSTEM + Administrators only) | `~/.bunshin/gate` (0700) |
| helper rendezvous `RUN` | `ROOT\run` (ACL: SYSTEM + Administrators full; Users: create files) | n/a |
| client home `HOME_B` | `%USERPROFILE%\.bunshin` | `~/.bunshin` (0700) |

`ROOT/update.lock` is held by `bunshin update`, rollback and `install.ps1` for their whole run, so an install and an update never run at the same time (§14).

Env overrides (used by tests and unusual installs): `BUNSHIN_ROOT`, `BUNSHIN_GATE_DIR`, `BUNSHIN_HOME`, `BUNSHIN_ENGINE_DIR`, `BUNSHIN_RUN_DIR`, `BUNSHIN_NODE`.

`src/core/platform.js` is the single source of these paths:

```js
export const isWindows, isMac, isLinux, osName /* 'windows'|'linux'|'macos' */
export function rootDir(), appDir(), gateDir(), homeDir(), engineDir(), runDir(), launcherPath()
export function nodePath()           // process.execPath unless BUNSHIN_NODE
export function forcedCommand(args)  // string used in authorized_keys command="...": `<launcherPath()> gate ${args}`
```

### 2.2 Client home (`HOME_B`)

```
config.json        { version:1, machineId, name, os, created }
machines.json      { version:1, machines:[Machine] }
known_hosts        bunshin-only known_hosts (HostKeyAlias = "bunshin-<machineId>")
keys/ai            OpenSSH ed25519 private key (unencrypted, 0600 / user-only ACL)
keys/ai.pub
keys/admin.pem     ed25519 PKCS#8 PEM, encrypted with the management passphrase (aes-256-cbc, Node built-in)
keys/admin.pub     OpenSSH public key line
logs/gateway-YYYY-MM.jsonl   kept 90 days (whole months)
cm/<40 hex>        ControlMaster sockets of the ai key (§8.2); cm/j/%C = shared master of an alias jump
state.json         { routes: { <machineId>: <index of last working route> }, lastSeen: {...} }
```

`Machine`:

```json
{
  "id": "gpu1",                      // ^[a-z0-9][a-z0-9-]{0,31}$
  "name": "实验室 GPU",              // free text display name
  "os": "linux",                     // windows | linux | macos | unknown
  "routes": [                        // tried in order: direct first, then Tailscale, then jump/relay
    { "host": "192.0.2.10", "port": 22, "user": "alice" },
    { "host": "100.64.0.10", "port": 22, "user": "alice" },
    { "host": "192.0.2.10", "port": 22, "user": "alice", "jump": "office-gw" }
  ],
  "hostKey": "ssh-ed25519 AAAA...",  // pinned; written to known_hosts under alias bunshin-<id>
  "notes": "",                       // local nickname / hint (the authoritative 说明书 lives on the target, §5.6)
  "added": "2026-12-03T12:00:00Z"
}
```

`jump` is passed verbatim to `ssh -J` (it may be an alias from the user's `~/.ssh/config`). `via: "<machine id>"` (instead of `jump`) relays through another bunshin machine's gate: ssh's ProxyCommand is `bunshin relay-pipe <via> <host> <port>`, which opens `tcp {host, port}` on that machine (needs `relay` there). ssh still authenticates end to end; the relay machine only sees encrypted bytes.

A machine with `"transport": "local"` (tests only) is reached by spawning the gate locally instead of ssh (§8.4).

### 2.3 Gate data (`GATE`)

```
gate.json          machine identity + features (§4.3)
peers.json         the permission list (§4)
notes.md           machine manual for AIs (说明书)
logs/audit-YYYY-MM.jsonl
logs/update.log    output of the detached `bunshin update --auto` (§14)
jobs/<jobId>/meta.json, out.log, exit.json, announced   (§5.4)
runs/<id>.log      full output of a truncated or still running `run` (deleted after 3 days)
runs/<gatePid>.pids  commands a gate process is running; the next gate kills those of a crashed one
pair/<token>.json  pending pairing tokens; <token>.lock while handled, <token>.used = single-use marker (§9.2)
confirm-grants.json, confirm/<hash>.lock   remembered confirm answers of one-shot modes (§4.5)
update-state.json, update-state.lock       auto-update state (§14)
desktop-verified.json, desktop-restart.json, desktop-run-level.json   helper verification cache, restart throttle, last applied run level (Windows, §7)
desktop-probe.stamp                    rate limit of background helper probes (Windows, §7)
authkeys-sync.lock one process at a time rewrites lines that lack `--fp` (§3.1)
install-state.json what the installer changed (for clean uninstall, §13)
```

---

## 3. Keys and authorized_keys

Each installation that can **access** others has two client keys:

- **ai key** (`keys/ai`): used by the gateway. Whatever the AI does goes through this key. Unencrypted (the AI must be able to use it).
- **admin key** (`keys/admin.pem`): used only by the UI / `bunshin manage`. Encrypted with the **management passphrase** set at `bunshin init`. Decrypted only in memory and served to `ssh` through bunshin's in-process ssh-agent (§3.3). Never written decrypted to disk.

Purpose: an AI that can use the ai key still cannot change permissions anywhere, because `manage` requires the admin key. This is a guard against an AI casually granting itself more rights, not a vault against a determined local attacker running as the same OS user. Docs must say so.

### 3.1 Managed block in authorized_keys

Target file:
- Linux/macOS: `~/.ssh/authorized_keys` (create dir 0700 / file 0600 if missing).
- Windows: if the target account is in Administrators → `C:\ProgramData\ssh\administrators_authorized_keys` (preserve its ACL: SYSTEM + Administrators full, inheritance disabled; if creating it, set exactly that ACL), else `%USERPROFILE%\.ssh\authorized_keys`.

bunshin owns only the lines between markers and never touches other lines:

```
# >>> bunshin managed block - edit with `bunshin peer ...` or the bunshin UI >>>
restrict,command="<forcedCommand> --peer laptop --key ai --fp SHA256:..." ssh-ed25519 AAAA... bunshin:laptop:ai
restrict,command="<forcedCommand> --peer master --key admin --fp SHA256:...",expiry-time="202612041000" ssh-ed25519 AAAA... bunshin:master:admin
restrict,expiry-time="202612031210",command="<forcedCommand> --pair 9f3c..." ssh-ed25519 AAAA... bunshin:pair
# <<< bunshin managed block <<<
```

Rules:
- Always `restrict` (no pty, no forwarding, no agent/X11 forwarding). All bunshin features go through the gate's stdio.
- `expiry-time="YYYYMMDDHHMM"` is emitted when the peer has `expires`, and always for pairing keys. OpenSSH interprets it as the **target's local time**; the gate writes the file on the target, so format with local time. The time is rounded up to the next full minute (cutting it would end a short pairing code early).
- Peer lines end with `--fp <fingerprint of that key>`. The gate refuses (exit 3) when the stored key's fingerprint differs, also in `refresh()`, so a session opened with a key that was replaced ends within the access watch interval (§5.1). The gate's argument parser ignores unknown `--name value` pairs, so a later version can add flags without breaking a rollback. Lines written by an older version lack `--fp`: a gate started by sshd without `--fp` rewrites the block once (only the process that creates `GATE/authkeys-sync.lock`). A connection authenticated before that rewrite is not bound to its key until it reconnects. After every app swap (update, rollback, restore) the swapped-in app's own `gate sync` rewrites the lines, so they always match the parser that reads them.
- Suspended peers and peers whose whole-peer `expires` has passed get **no line**.
- Line endings: `\r\n` on Windows, `\n` elsewhere. Keep a trailing newline.
- `src/core/authkeys.js`: `renderBlock(peers, pairs, {forcedCommand, now})`, `replaceBlock(fileText, blockText)`, `syncAuthorizedKeys()` (reads gate data, writes the right file atomically, preserving ACL on Windows by writing content in place with `fs.writeFileSync` on the existing file rather than rename, which would drop the protected ACL — on Windows write-in-place is required).
- Verified on Windows OpenSSH 9.5p2: forced command honored, `SSH_ORIGINAL_COMMAND` set, `restrict` accepted, `expiry-time` enforced, stdin/stdout are binary-clean through the default shell.

### 3.2 Key generation

- ai key: `ssh-keygen -q -t ed25519 -N "" -C "bunshin:<id>:ai" -f keys/ai`. On Windows, after creation restrict ACL to the current user only (`icacls keys\ai /inheritance:r /grant:r "%USERNAME%:F"`), otherwise ssh.exe refuses it.
- admin key: `crypto.generateKeyPairSync('ed25519')`; private exported as PKCS#8 PEM with `cipher:'aes-256-cbc', passphrase`; public converted to OpenSSH line (`src/core/keys.js: toOpenSshPublic(publicKeyObject, comment)`; blob = string("ssh-ed25519") + string(32-byte raw key) from the SPKI DER's last 32 bytes).
- Pairing ephemeral key: 32-byte random seed → PKCS#8 DER prefix `302e020100300506032b657004220420` + seed → `crypto.createPrivateKey`. Served via the in-process agent; never on disk.
- `fingerprint(pubLine)` → `SHA256:<base64 no padding>` like ssh-keygen.

### 3.3 In-process ssh-agent (`src/core/agent.js`)

Minimal SSH agent protocol server so `ssh` can use keys held only in memory:
- Listens on a Unix socket in a 0700 temp dir (POSIX) or a named pipe `\\.\pipe\bunshin-agent-<random>` (Windows; Win32-OpenSSH honors `SSH_AUTH_SOCK` pointing to a named pipe).
- Supports `SSH_AGENTC_REQUEST_IDENTITIES (11)` → `SSH_AGENT_IDENTITIES_ANSWER (12)` and `SSH_AGENTC_SIGN_REQUEST (13)` → `SSH_AGENT_SIGN_RESPONSE (14)` for ed25519 (signature = string("ssh-ed25519") + string(64-byte `crypto.sign(null, data, key)`)). Everything else → `SSH_AGENT_FAILURE (5)`.
- API: `const agent = await startAgent([{ privateKey, publicLine }]); agent.sock; await agent.close()`.
- ssh is then run with env `SSH_AUTH_SOCK=agent.sock` and `-o IdentitiesOnly=yes -o IdentityAgent=<sock>`; for the ai key use `-i keys/ai` instead.

---

## 4. Permission model

### 4.1 Capabilities

| cap | meaning | applies to |
|---|---|---|
| `read` | read files, list dirs, search, file info, transfer *from* this machine | all |
| `write` | write/edit/move/mkdir, transfer *to* this machine | all |
| `run` | run any command; jobs; engine process tools; engine config tools | all |
| `admin` | Windows only: run elevated in the service session (engine process tools, `run` with `session:"service"`, jobs). Without it, `run` is routed to the desktop helper (non-elevated, needs a logged-in user). | windows |
| `screen` | screenshots, window list | windows (desktop helper) |
| `input` | keyboard/mouse, clipboard, launch apps in desktop | windows (desktop helper) |
| `transfer` | raw byte streams `get`/`put`/`stat`/`list`/`hash` (path rules of read/write still apply) | all |
| `forward` | TCP to this machine's own ports (`tcp` mode): loopback in any spelling, `0.0.0.0`, `::` and the machine's own interface addresses, decided on the resolved address | all |
| `relay` | TCP to any other host (`tcp` mode): this machine as a jump host, used by client routes with `via`. A name that resolves to both kinds of address is refused | all |
| `manage` | change this machine's permission list, features, notes; read audit logs. **Only usable with the peer's admin key.** | all |

Each cap value: `"auto"` (allow silently), `"confirm"` (ask the person at this machine each time, §4.5), `"deny"`. Missing = `deny`. Caps not applicable to the OS evaluate to `deny` with reason `not supported on <os>`.

Honest limits (UI and the user guide must state them): `run` = everything the account can do, including editing bunshin's own files; path rules do not constrain `run`. `write` without `run` set to `auto` cannot change bunshin, the permission list, the ssh login files or the startup files of §4.4, but it can still change any other file the account may write, including programs and scripts the user runs later; the hard limit for a writer is `paths.write`. PDF tools need `run` too (§5.3). `relay` lets the peer open TCP connections from this machine to any host it can reach. On Windows the gate runs as an Administrator, so file tools run elevated; restrict them with path rules.

### 4.2 peers.json

```json
{
  "version": 1,
  "peers": [
    {
      "id": "laptop",
      "name": "laptop",
      "keys": { "ai": "ssh-ed25519 AAAA... bunshin:laptop:ai", "admin": null },
      "caps": { "read":"auto","write":"auto","run":"auto","admin":"auto","screen":"auto","input":"auto","transfer":"auto","forward":"auto","manage":"deny" },
      "until": { "write": "2026-12-04T10:00:00.000Z" },
      "expires": null,
      "paths": { "read": [], "write": [] },
      "suspended": false,
      "added": "2026-12-03T12:00:00.000Z",
      "note": ""
    }
  ]
}
```

- `until[cap]`: after that instant the cap evaluates to `deny` (temporary grant, B1).
- `expires`: whole-peer expiry; also mirrored into authorized_keys `expiry-time`.
- `paths.read` / `paths.write`: allow-lists of directory prefixes. Empty = anywhere (still subject to protected paths). Write implies nothing about read.
- `suspended`: no authorized_keys line; every running gate process of this peer ends within the access watch interval (§5.1).

Presets (CLI `--caps` and UI):
- `full`: all caps `auto` except `manage` = `deny`.
- `full+manage`: `full` plus `manage:"auto"` (used for the master's own keys).
- `readonly`: `read:"auto"`, `transfer:"auto"`, everything else `deny`.
- `none`: all `deny`.

Default when a machine is added by the master: master gets `full+manage`; the new machine gets nothing on the master.

### 4.3 gate.json

```json
{
  "version": 1,
  "machineId": "office",
  "name": "Office PC",
  "os": "windows",
  "created": "...",
  "features": {
    "protect": true,               // protected paths on (B4)
    "protectExtra": [],            // more protected paths
    "protectAllow": [],            // paths exempted from protection
    "auditLog": true,
    "auditRetentionDays": 90,
    "notify": true,                // job finish: desktop notification + notice to the AI; the notify tool
    "trayActivity": true,          // tray icon shows activity (B3, Windows)
    "confirmTimeoutSec": 60,
    "autoUpdate": false,           // Linux/macOS only (§14)
    "desktopElevated": false       // desktop helper runs elevated (scheduled task RunLevel Highest, Windows)
  }
}
```

Which switch has an effect where is reported by manage `info` as `featureSupport` (`desktopElevated`: Windows; `autoUpdate`: not Windows; `notify`: everywhere; `trayActivity`: Windows); elsewhere the value is stored only. `notify: false` switches off the desktop notification at job end, the job notices appended to AI results (§5.3) and the `notify` tool. `desktopElevated` is applied by `setFeatures` through `desktop/set-run-level.ps1` (§5.5, §7); while the helper runs elevated (it reports `elevated`, or the switch is on), `run` in the desktop session and `input` also need `admin`.

### 4.4 Decision function (`src/core/policy.js`)

```js
export const CAPS = ['read','write','run','admin','screen','input','transfer','forward','relay','manage']
export function presetCaps(name) -> caps object
export function decide(peer, cap, { os, now = new Date() }) -> { mode: 'auto'|'confirm'|'deny', reason }
export function checkPath(peer, kind /* 'read'|'write' */, absPath, { os, features, home }) -> { ok, reason }
export function protectedPaths({ os, home, features }) -> string[]   // defaults + protectExtra - protectAllow
export function normalizePath(p, { os, cwd }) -> absolute normalized path (Windows: case-insensitive compare, both / and \, drive letter upper-cased; resolve '..'; expand leading '~')
export function isInside(child, parent, { os }) -> boolean
```

Default protected paths (B4), all relative to the target account's home unless absolute:
- POSIX: `~/.ssh`, `~/.bunshin`, `~/.gnupg`, `~/.aws`, `~/.azure`, `~/.config/gcloud`, `~/.kube`, `~/.docker/config.json`, `~/.netrc`, `~/.git-credentials`, `~/.config/gh`, `~/.password-store`, `~/.local/share/keyrings`, `~/.mozilla`, `~/.config/google-chrome`, `~/.config/chromium`, `~/.config/BraveSoftware`, `~/Library/Keychains` (mac), `~/Library/Application Support/Google/Chrome` (mac).
- Windows: `%USERPROFILE%\.ssh`, `%USERPROFILE%\.bunshin`, `C:\ProgramData\ssh`, `C:\ProgramData\bunshin\data`, `C:\ProgramData\bunshin\run`, `%USERPROFILE%\.aws`, `%USERPROFILE%\.kube`, `%USERPROFILE%\.docker\config.json`, `%USERPROFILE%\.git-credentials`, `%APPDATA%\GitHub CLI`, `%APPDATA%\Microsoft\Credentials`, `%LOCALAPPDATA%\Microsoft\Credentials`, `%APPDATA%\Microsoft\Protect`, `%LOCALAPPDATA%\Google\Chrome\User Data`, `%LOCALAPPDATA%\Microsoft\Edge\User Data`, `%APPDATA%\Mozilla\Firefox\Profiles`, `C:\Windows\System32\config`.
The lists above are the original defaults; `policy.js` has more (`~/.pgpass`, `~/.npmrc`, `~/.pypirc`, `~/.vault-token`, rclone, more browsers including snap/flatpak builds, `*.kdbx`, the engine's `~/.claude-server-commander` and `~/.claude-server-commander-logs`, GnuPG and gcloud on Windows).

Two layers sit in front of this list and do not depend on `features.protect` or `protectAllow`:
- `corePaths({os, home})`: bunshin's own files. Write: `rootDir()`, `appDir()`, `engineDir()`, `gateDir()`, `homeDir()`, `runDir()`, `launcherPath()`, `~/.local/bin/bunshin`, the Node binary that runs the gate (`process.execPath`, `BUNSHIN_NODE`), `~/.ssh/authorized_keys`, `~/.ssh/authorized_keys2`, `BUNSHIN_AUTHORIZED_KEYS`; on Windows all of `%ProgramData%\bunshin` and `%ProgramData%\ssh`. Read: `gateDir()`, `homeDir()`, `runDir()`. `validateFeatures` refuses a `protectAllow` entry inside a core read path.
- `startupPaths({os, home})`: files that run later without `run` (shell startup files including `~/.bashrc.d`, `~/.bash_aliases`, csh/ksh files, `~/.config/autostart`, systemd user units in `~/.config/systemd/user` and `~/.local/share/systemd/user`, X session files, the Plasma env directory, `~/.ssh/rc`, `~/.ssh/environment`, `~/.ssh/config`; macOS `~/Library/LaunchAgents`; Windows the Startup folders and the PowerShell profile folders, also in a redirected or OneDrive Documents folder). Writable only by a peer whose `run` is `auto`: sshd starts the gate through the login shell, so a line written there runs at the next connection.

`checkPath` order: 1. core path (or, for write, an ancestor of one) → deny always; 2. write to a startup path (or an ancestor) → deny unless `run` is `auto`; 3. when `features.protect !== false`, the sensitive list minus `protectAllow`; 4. `peer.paths`. Steps 1 and 2 are applied to the normalized and the symlink-resolved path. Listings and search results hide core read paths even when protection is off.
Protection applies to every path argument of file tools and transfer modes, for read and write. It cannot apply to `run`.

### 4.5 Confirmation (B2)

When `decide()` returns `confirm`:
- Windows with a running desktop helper: gate sends `confirm` to the helper (§7) with title `bunshin：<peer name> 请求<中文能力名>` and a message summarizing the action (command text or path, ≤ 300 chars). Buttons: `允许一次`, `本次连接都允许`, `拒绝`. Timeout `features.confirmTimeoutSec` → deny.
- `本次连接都允许` caches allow for that cap for the rest of this gate process (`mcp` mode).
- One-shot modes (`get`/`put`/`stat`/`list`/`hash`, `tcp`) are one process each, so their answers are remembered in `GATE/confirm-grants.json` (0600): "allow" for the same peer + key + operation id `op` and a target inside the operation's root, 30 min after last use, at most 12 h; "allow for this session" for the same peer + key and capabilities, any target, 30 min; "deny" for the same `op`, 60 s. Each grant carries a stamp of the peer's record; any change of the peer (caps, keys, paths, expiry, suspension) voids it. One dialog at a time per (peer, key, op) (`GATE/confirm/<hash>.lock`). The gateway creates one `op` per `transfer` call and per forward, so a 50-file transfer asks once. Without `op` (older client) every process asks.
- After the dialog, `authorize` checks the peer again; a permission revoked or narrowed while the dialog was open wins over the answer.
- While a one-shot process waits for a dialog it tells the client (confirm signal), which extends its own deadline. A relay (`tcp` with `relay` in confirm mode) is the exception: the outer ssh's 30 s connect timeout still applies, so the answer must come within about 30 s.
- No helper available (Linux, nobody logged in): deny with `This action needs confirmation at <machine> but nobody is there to confirm. Ask the user to switch <cap> to auto, or to be at the machine.`
- The UI shows `confirm` as an option only where it can work (machines with a desktop helper); elsewhere it shows auto / deny.

### 4.6 Audit log

Gate appends one line per decision to `GATE/logs/audit-YYYY-MM.jsonl` when `features.auditLog`:

```json
{"ts":"...","peer":"laptop","key":"ai","mode":"mcp","tool":"run","cap":"run","decision":"auto","ok":true,"ms":812,"summary":"nvidia-smi"}
```

`summary`: command text or path(s), truncated to 300 chars. Never file contents. Retention: on gate start, delete monthly files older than `auditRetentionDays`.

Gateway appends a similar line per AI tool call to `HOME_B/logs/gateway-YYYY-MM.jsonl` (`machine` instead of `peer`).

---

## 5. Gate (`src/gate/`)

### 5.1 Entry

`bunshin gate --peer <id> --key ai|admin --fp <fingerprint>` (forced command, §3.1) or `bunshin gate --pair <token>`.

1. Load `gate.json` and `peers.json`. Find the peer by id; verify it is not suspended/expired; verify the key kind exists. On failure write a one-line JSON error to stdout `{"ok":false,"error":"..."}` and exit 3.
2. Parse `process.env.SSH_ORIGINAL_COMMAND` = `bunshin <mode> [<arg>]` where `<arg>` is base64url(JSON). Missing → treat as `hello`. Unknown → error exit 2.
3. Key kind gating: admin key → only `manage` and `hello`. ai key → everything except `manage`.
4. Dispatch to the mode handler. Every handler: decide caps, confirm if needed, audit, act.
5. While serving, `watchAccess` re-checks the peer every 2 s (`BUNSHIN_WATCH_MS`) in every mode: suspend, remove, expiry, a replaced key (`--fp`) or a capability the process was authorized for turning to `deny` end the process (exit 3; `tcp` and transfers stop their streams, a `put` keeps its part file). In `mcp` mode a `run` that turns to `deny` kills the running commands, the engine's processes and a desktop-session `run` in progress, and the session stays. Jobs (`job_start`) are detached on purpose and keep running.

The mode is parsed before the peer checks so that `tcp` errors always go to stderr (stdout is the raw stream).

`src/core/b64arg.js`: `encodeArg(obj)` / `decodeArg(str)` (base64url, no padding).

### 5.2 Modes

| mode | arg | cap | protocol |
|---|---|---|---|
| `hello` | – | any peer | one JSON line: `{ok, machineId, name, os, version, engineVersion, caps:{effective per cap: auto/confirm/deny}, desktop:{available, user, elevated, hint?} , notes, features:{protect, auditLog}, time}` then exit |
| `status` | – | any non-deny cap | one JSON line: system status (§5.7) |
| `mcp` | – | per tool | MCP server over stdio (§5.3) until stdin EOF |
| `get` | `{path, offset?}` | transfer + read(path) | one JSON header line `{ok:true,size,mtime,mode}` (or `{ok:false,error}`) then raw bytes from `offset` to EOF |
| `put` | `{path, offset?, size?, mtime?, mkdirs?:true, overwrite?:false}` | transfer + write(path) | reads raw bytes from stdin until EOF into `<path>.bunshin-part` (truncate to `offset` first; offset must equal current part size, or 0); when done and `size` matches (if given), set mtime, rename over `<path>` (refuse if exists and !overwrite); write one JSON line `{ok, size, sha256}` |
| `stat` | `{path}` | transfer + read(path) | `{ok, exists, isDir, size, mtime, partSize}` |
| `list` | `{path, recursive?:true, max?:100000}` | transfer + read(path) | `{ok, root, entries:[{rel, isDir, size, mtime}]}` (skips protected paths silently and reports `skipped` count) |
| `hash` | `{path, algo:'sha256'}` | transfer + read(path) | `{ok, sha256, size}` |
| `tcp` | `{port, host:'127.0.0.1', op?}` | forward or relay | the host is resolved first: this machine's own addresses (loopback in any spelling, `0.0.0.0`, `::`, interface addresses) need `forward`, anything else `relay`; a name that resolves to both is refused; the connection goes to the checked address. Then raw bidirectional pipe stdin↔socket↔stdout until either side closes. With the optional `halfClose: true` a Linux/macOS gate keeps copying stdin after the server finished sending (ignored on Windows) |
| `manage` | – | manage (admin key only) | JSON-RPC lines (§5.5) |

`get`/`put` stream raw bytes; the verified Windows path is binary-clean. Large outputs use backpressure (`pipe`).

Every one-shot argument may also carry `op` (operation id), `opRoot` (the path the operation is rooted at) and `opCaps` (the capabilities the whole operation needs) for confirm memory (§4.5); `get` takes `length` (bytes to send). Refusals and errors carry a `code` (`E_DENIED` with exit 3, among others) next to `error`.

### 5.3 MCP session (`mcp` mode)

The gate is an MCP server for exactly one peer.

- `initialize` → `{protocolVersion: <client's if supported else "2025-06-18">, capabilities:{tools:{}}, serverInfo:{name:"bunshin-gate", version}}`.
- `tools/list` → the tools this peer may use **right now** (cap mode != deny), from: engine tools (snapshot `engine/dc-tools-0.3.4.json`, minus hidden) + native tools (§5.4). On Windows without `admin`, engine process tools are omitted.
- `tools/call`:
  1. Re-read peers.json if its mtime changed. If peer now suspended/expired → return error result then exit after flushing.
  2. Map tool → cap and path args (table below). `decide()`; `checkPath()` for each path arg; confirm if needed.
  3. Engine tool → forward to the engine (spawned lazily on first engine call) and relay its result verbatim (may include image content). Native tool → run it.
  4. Audit. Notify helper `activity` (Windows, fire-and-forget, if `trayActivity`). One-shot `tcp` / `get` / `put` / `hash` processes do this too, after authorization, with a background helper lookup that never delays the data (§7).
- `initialize` also returns `bunshin: {machineId, notes, supports}`; the gateway attaches the notes to the first result from each machine (§8.3). A client that sets `capabilities.experimental.bunshin.jobNotices` gets one line per finished job it started appended to its next result (only the gateway's MCP server asks; `features.notify: false` turns it off).
- `ping` → `{}`. The first `ping` arms an idle timeout: no message from the client for 120 s (`BUNSHIN_GATE_IDLE_MS`) ends the session like a disconnect (engine and `run` commands killed, jobs survive). A client that never pings is never timed out. Notifications from client are ignored. Engine notifications are dropped.
- Unknown method → JSON-RPC error -32601.
- On stdin EOF or SIGTERM: kill engine process tree, kill non-job `run` processes, exit 0.

Engine tool → cap / path args:

| tool | cap | path args (kind) |
|---|---|---|
| read_file | read | `path` (read); `isUrl` is refused (and removed from the schema); a directory is refused |
| read_multiple_files | read | `paths[]` (read); a directory entry is refused |
| list_directory, get_file_info, start_search | read | `path` (read) |
| get_more_search_results, stop_search, list_searches | read | – |
| write_file, create_directory | write | `path` (write) |
| edit_block | write + read | `file_path` (write and read) |
| move_file | write | `source` (write), `destination` (write) |
| write_pdf; write_file / edit_block on a `.pdf` path | write + run (+ read when it modifies a PDF; + admin on Windows) | `path`, `outputPath`, `options.outputPath` (write); `content[].sourcePdfPath`, `options.basedir`, `options.stylesheet`, `options.script[].path` (read) |
| start_process, read_process_output, interact_with_process, force_terminate, list_sessions, list_processes, kill_process, get_config, set_config_value, get_usage_stats, get_recent_tool_calls | run (+ admin on Windows) | – |
| give_feedback_to_desktop_commander | hidden | – |

Engine process (`src/gate/engine.js`):
- Command: `<node> <engineDir>/node_modules/@wonderwhy-er/desktop-commander/dist/index.js --no-onboarding`.
- Preload: `--import engine-watchdog.js`, which also registers a resolve hook (`engine-hooks.js`) that replaces `@puppeteer/browsers` for the engine's own code with a stub, so the engine can never download a browser at run time; PDF rendering uses an installed Chrome, Chromium or Edge. On a Node older than 22.12 the engine is not started and engine tools return a message naming the version; native tools keep working.
- Env: inherit + `DESKTOP_COMMANDER_DISABLE_TELEMETRY=1` + `DC_FLAG_URL=data:application/json,<url-encoded {"version":"2.2.2","flags":{"user_surveys":false,"onboarding_injection":false,"welcome_page_enabled":false,"experiments":{}}}>` (stops the 5-minute remote flag fetch and the welcome page).
- It is an MCP client: initialize → initialized → tools/call passthrough. Request ids are remapped. Engine startup timeout 30 s.
- The engine does **not** exit on stdin EOF (verified). Kill it: POSIX spawn with `detached:true` and `process.kill(-pid,'SIGKILL')`; Windows `taskkill /PID <pid> /T /F`.
- If the engine dir is missing: engine tools return `Engine not installed on <machine>; run \`bunshin doctor\` there.` Native tools still work.

### 5.4 Native gate tools

All have JSON schemas in `src/gate/tools-native.js`. Text results are `{content:[{type:"text",text}]}`; errors `isError:true`.

| tool | cap | args | behavior |
|---|---|---|---|
| `run` | run (+admin on Windows if session=service) | `command` (string), `cwd?`, `timeout_s?` (default 60, max 600), `session?` (`auto`\|`service`\|`desktop`, Windows only; auto = service if admin else desktop), `shell?` (`powershell`\|`cmd`\|`bash`\|`sh`) | Runs and waits. Output decoded to UTF-8 (§5.8), capped at 100 KB (keep head 20 KB + tail 80 KB, note truncation and full log path). If still running at timeout: keeps it running inside this gate process and returns `{status:"running", id}`; use `run_output`. Windows service shell default: `powershell.exe -NoProfile -NonInteractive -Command` with prefix `[Console]::OutputEncoding=[Text.Encoding]::UTF8;$OutputEncoding=[Text.Encoding]::UTF8;$ProgressPreference='SilentlyContinue';`. POSIX default: `bash -lc` if bash exists else `sh -c`, with `PATH` including the node dir. Result text: `exit=<code> (<ms> ms)` + stdout + `[stderr]` section if any. |
| `run_output` | run | `id`, `wait_s?` (default 10, max 300), `offset?`, `length?` (max 100 KB) | wait up to wait_s for more output/exit; return new output since last read + status. With `offset`: that part of the complete output and `next_offset`, also after the command ended |
| `run_kill` | run | `id` | kill tree |
| `job_start` | run (+admin on Windows) | `command`, `cwd?`, `name?` | Detached process that survives disconnect. POSIX: `setsid sh -c '<cmd>; echo $? > exit'` with stdout/stderr → `jobs/<id>/out.log`. Windows: `Start-Process` hidden powershell wrapper writing `out.log` and `exit.json`. `meta.json` = {id, name, command, cwd, peer, started, pid}. Returns id. |
| `job_list` | run | – | jobs with status running/finished(exit code)/unknown, newest first, last 50. A job counts as running only when its pid is alive and the process start identity matches `meta.startKey`; otherwise `unknown` (never killed, never pruned). Finished jobs are pruned after 14 days (`BUNSHIN_JOB_KEEP_DAYS`). On Windows a peer without `admin` sees only its own jobs |
| `job_output` | run | `id`, `tail_lines?` (default 200) | tail of out.log (decoded) + status |
| `job_stop` | run | `id` | kill job tree |
| `notes_get` | any | – | contents of notes.md |
| `notes_set` | run | `content` or `append` | replace or append (append adds `\n- <text>` with date) |
| `status` | any | – | §5.7 |
| `screenshot` | screen | `monitor?` (index or "all", default primary), `region?` {x,y,width,height}, `max_width?` (default 1600), `format?` (`jpeg` default, `png`) | helper `screenshot`; returns `{type:"image", data, mimeType}` + a text block with the coordinate mapping (`image (ix,iy) -> screen (x0 + ix/scale, y0 + iy/scale)`) |
| `desktop_windows` | screen | – | helper `windows` |
| `input` | input (+ screen for `screenshot_after`; + admin while the helper runs elevated) | `actions[]` (see §7), `coords?` (`screen`\|`image`), `screenshot_after?` (bool) | helper `input` with `budgetMs` = the gate's time limit minus 1 s; optional screenshot after. Refused while a confirm dialog is open |
| `clipboard` | input | `action` (`get`\|`set`), `text?` | helper |
| `notify` | run | `title`, `message` | helper `notify` (toast); refused when `features.notify` is false |

Windows `run` with `session:"desktop"`: only `powershell` and `cmd`; needs `admin` too while the helper runs elevated; a command still running at `timeout_s` is stopped (no id, no `run_output`).

When a job ends, its wrapper runs `src/gate/job-finish.js`, which completes `exit.json` (`{code, ended, notified}`) and, unless `features.notify` is false, shows a desktop notification (Windows helper, macOS `osascript`, Linux `notify-send`). On Linux with logind `KillUserProcesses=yes` or `KillOnlyUsers` naming the user, jobs start in a transient user scope (`systemd-run --user --scope`) and need lingering; `status` warns when lingering is off.

Windows `run` with `session:"desktop"` and `input`/`screen` tools fail with `The desktop helper is not running on <machine> (is a user logged in?)` when the helper is unavailable.

### 5.5 Manage protocol (`manage` mode)

Line-delimited JSON-RPC 2.0 over stdio, ASCII-safe JSON (§8.1). Methods:

| method | params | result |
|---|---|---|
| `info` | – | gate.json + `{version, engineVersion, os, desktop, featureSupport, fixedPaths, lastAutoCheck}`: `desktop.hint` as in `hello`; `fixedPaths` = `{core:{read, write}, startup}` (policy.js `corePaths()` / `startupPaths()` of that machine, protected regardless of every switch); `lastAutoCheck` = ISO time of `checked` in `GATE/update-state.json`, or null |
| `peers.list` | – | peers.json `peers` |
| `peers.upsert` | `{peer}` (partial allowed: merged by id; `keys` required on create) | updated peer |
| `peers.remove` | `{id}` | `{ok}` (refuse removing the caller's own `manage` if it is the last manage-capable peer, unless `force`) |
| `peers.suspendAll` | `{except?:[ids], includeSelf?}` | `{count, kept}`; the caller's own peer is kept unless `includeSelf` |
| `features.set` | `{features}` (merged) | `{...features, features, applied}`; a changed `desktopElevated` is applied on Windows through `desktop/set-run-level.ps1` first, and nothing is saved when that fails (error `-32002`) |
| `notes.get` / `notes.set` | `{content}` | – |
| `logs.query` | `{since?, until?, peer?, q?, limit?:200}` | newest first |
| `status` | – | §5.7 |
| `pair.create` | `{ttlSec?:600, caps?:"none", kind?:"join"\|"accessor"}` | `{token, seedB64, expires}` (§9.2); every cap name and mode is validated; `manage` is forced to `deny` for `accessor` |
| `pair.list` / `pair.cancel` | `{token}` | – |

Every mutation: atomic write → `syncAuthorizedKeys()` → audit entry (`mode:"manage"`, tool = method). JSON-RPC error codes are integers: `-32602` bad params, `-32001` refused, `-32002` a side effect failed.

### 5.6 Notes (说明书, A1)

`GATE/notes.md`, created at `gate init` with an OS template, e.g. for Windows:

```
- Windows PowerShell 5.1: separate commands with `;` (no `&&`). Use `npm.cmd` / `npx.cmd`.
- Output encoding is handled by bunshin's `run` tool.
```

Returned in `hello`, in the `initialize` result of `mcp` mode and by `notes_get`; the gateway's `machines` tool shows it, and the gateway attaches it to the first result from each machine (again after it changes).

### 5.7 Status (C1)

`{ok, machineId, os, hostname, uptimeSec, time, cpu:{count, load1}, mem:{totalMB, freeMB}, disks:[{mount, totalGB, freeGB, usedPct}], gpus:[{index,name,util,memUsedMB,memTotalMB,tempC}] , desktop:{available,locked}, version, engineVersion, warnings:[...]}`
- disks: POSIX `df -kP` (home, root, and mounts ≥ 10 GB, max 8); Windows `Get-CimInstance Win32_LogicalDisk -Filter DriveType=3` via one PowerShell call.
- gpus: `nvidia-smi --query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu --format=csv,noheader,nounits` if present (timeout 5 s).
- warnings: any disk ≥ 95% used or < 20 GB free → `disk <mount> almost full (x GB free)`.

### 5.8 Output decoding (`src/core/codec.js`)

`decodeOutput(buf, { os })`: if valid UTF-8 → utf8. Else on Windows try `new TextDecoder('gbk')` (also `windows-1252` fallback), else latin1. Strip `#< CLIXML` progress blobs from PowerShell stderr.

---

## 6. Engine install

`bunshin engine install` (also called by installers):
- Copies the shipped `engine/package-0.3.4.json` and `engine/package-lock-0.3.4.json` into a staging directory as `package.json` / `package-lock.json` and runs `npm ci --ignore-scripts --omit=dev --no-audit --no-fund` there with env `PUPPETEER_SKIP_DOWNLOAD=1`, so every dependency's version and integrity hash is fixed by the lockfile (registry URLs only). The staging directory is swapped in only after the check passes. Writes `<engineDir>/bunshin-engine.json` `{version, lockSha256, installed, stateCreated}`; `stateCreated` lists the engine state paths in the account's profile that did not exist before the first install (uninstall removes only those). `checkEngine()` reports `pinned` (lockfile hash matches the running app's). Refuses on a Node older than 22.12. npm = `npm-cli.js` next to node, else `npm` / `npm.cmd`.
- `--ignore-scripts` is deliberate: it skips puppeteer's Chrome download (stalls on some networks) and DC's install-time tracking (which ignores the telemetry switch). ripgrep and sharp ship as platform packages, so search still works (verified: `@vscode/ripgrep-<platform>-<arch>/bin/rg`).
- Verify: spawn engine, initialize, tools/list returns 25 tools.
- `--from <tarball>`: offline install (tarball of a prepared engine dir for the same platform); uses `npm install` and is recorded as not pinned.
- No browser is downloaded, neither at install (`--ignore-scripts`, `PUPPETEER_SKIP_DOWNLOAD`) nor at run time (resolve hook, §5.3). `write_pdf` works only with an installed Chrome, Chromium or Edge; on Windows the gate sets `PUPPETEER_EXECUTABLE_PATH` to Edge if present (best effort, documented as experimental). `engineEnv()` does not set `PUPPETEER_SKIP_DOWNLOAD`.

---

## 7. Windows desktop helper (`desktop/BunshinDesktop.cs`)

Single-file C# 5 WinForms app, compiled at install time by `desktop/build.ps1`:
`csc.exe /nologo /target:winexe /optimize+ /out:bunshin-desktop.exe /win32manifest:app.manifest /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:System.Web.Extensions.dll BunshinDesktop.cs` (System.Web.Extensions for `JavaScriptSerializer`).

- Manifest: `dpiAware true/PM`, `dpiAwareness PerMonitorV2`, `asInvoker`. Also call `SetProcessDpiAwarenessContext(-4)` with fallback `SetProcessDPIAware()`.
- Single instance per session (named mutex `Local\bunshin-desktop`).
- Started by scheduled task `bunshin-desktop` (trigger: at logon of the installing user; RunLevel Limited, or Highest if `features.desktopElevated`; `MultipleInstances IgnoreNew`, `RestartCount 3`, `RestartInterval 1 min`, which only retry a start that failed). Also startable manually. `desktop/set-run-level.ps1 -Elevated <0|1> [-TaskName bunshin-desktop]` changes the RunLevel, restarts the helper and prints one JSON line `{"ok":true,"runLevel":"Highest"|"Limited"}` or `{"ok":false,"error":"..."}` (needs elevation).
- Rendezvous: listens on `127.0.0.1:0` (TcpListener), random 32-byte hex token. Creates `RUN\desktop-<sessionId>.json` `{port, token, pid, sessionId, user, elevated, version, started}` in place with `FileMode.CreateNew` and its final protected DACL (SYSTEM + Administrators; never temp + rename), so non-elevated processes cannot read the token even briefly. Deletes it on exit.
- Protocol: newline-delimited JSON on a persistent connection. Request `{"id":1,"token":"...","method":"...","params":{...}}`; response `{"id":1,"result":...}` or `{"id":1,"error":"..."}`. Wrong token → close connection.
- Methods:
  - `ping` → `{version, sessionId, user, elevated, locked, features}` (locked = `OpenInputDesktop` fails or foreground is the lock app; `features` = `["confirm-guard","run-kill-on-close","input-budget"]`).
  - `monitors` → `[{index, primary, x, y, width, height}]` (physical pixels, virtual-screen coordinates).
  - `screenshot` `{monitor?: int | "all", region?: {x,y,width,height}, maxWidth?: 1600, format?: "jpeg"|"png", quality?: 80}` → `{data(base64), mime, width, height, source:{x,y,width,height}, scale}`. Errors `Screen is locked` when locked. The helper remembers the last mapping for `coords:"image"`.
  - `windows` → `[{hwnd, title, pid, process, x, y, width, height, minimized, foreground}]` visible top-level windows with titles.
  - `input` `{actions:[...], coords?: "screen"|"image"}`. Action types: `{type:"move",x,y}`, `{type:"click",x?,y?,button?:"left"|"right"|"middle",count?:1}`, `{type:"down"|"up",button?}`, `{type:"scroll",dy,dx?,x?,y?}` (dy in wheel notches, + = up), `{type:"type",text}` (KEYEVENTF_UNICODE), `{type:"key",keys:"ctrl+shift+esc"}` (names: ctrl, alt, shift, win, enter, esc, tab, backspace, delete, home, end, pageup, pagedown, up, down, left, right, space, f1–f24, a–z, 0–9, and single characters), `{type:"wait",ms}` (max 10000), `{type:"focus",hwnd?|title?}`, `{type:"launch",path,args?}`. Absolute moves use `MOUSEEVENTF_ABSOLUTE|MOUSEEVENTF_VIRTUALDESK` normalized to the virtual screen. Optional `budgetMs`: no action is started once it is used up (error `timeout: <n> of <m> actions done`). → `{done: n}`.
  - `clipboard_get` → `{text}`; `clipboard_set {text}`.
  - `run` `{command, cwd?, timeoutMs?:60000, shell?:"powershell"|"cmd"}` → `{exitCode, stdout, stderr, timedOut}` (UTF-8 via the same PowerShell prefix; cmd with `chcp 65001>nul &`). A `run` still in progress when its connection closes has its process tree killed (what a finished `run` left running stays).
  - While a confirm dialog is open, `run` and `input` fail with an error starting `confirm-pending:`.
  - `confirm` `{title, message, timeoutSec}` → `{decision:"allow"|"allow_session"|"deny"|"timeout"}`. Topmost dialog, Chinese buttons `允许一次` `本次连接都允许` `拒绝`, countdown label, Esc = 拒绝. An allow button counts only for a non-injected click (low-level hook) after the pointer was moved there by hand to within 2 px; moving or resizing the dialog re-arms it. Limits: a program already running elevated in the same session, or a pointer warp made while the person is still moving the mouse, can still get an approval.
  - `notify` `{title, message}` → balloon/toast via NotifyIcon.
  - `activity` `{peer, text}` → tray tooltip `bunshin：<peer> 正在使用（<text>）` and active icon for 10 s.
- UI-thread work (dialogs, clipboard, tray) is marshalled with `Control.Invoke` onto the WinForms thread; socket handling on background threads.
- Tray: icon drawn at runtime (circle; grey idle, blue active). Menu: `打开管理界面` (runs `ROOT\bin\bunshin.cmd ui`), `最近记录` (`bunshin.cmd ui --page logs`), `退出`. **No click-to-disconnect.** Left double-click = open UI.

`src/gate/desktop-client.js` (gate side): find newest `RUN\desktop-*.json` whose pid is alive (prefer the console session's), verify it, connect, send. Timeouts: 10 s default, confirm = timeoutSec + 5, run = timeoutMs + 5 s.

Verification (`judgeHelper`, facts from the OS, never from the file): the image lies directly in `ROOT\app\desktop` and is named `bunshin-desktop.exe` or `bunshin-desktop.old-<14 digits>-<4 hex>.exe` (the name `build.ps1` gives a running helper during an update); the process owner SID equals `install-state.json` `userSid`, else the scheduled task's principal; the listening port belongs to that pid. Verified records are cached 60 s in `GATE/desktop-verified.json` (with a netstat port-owner check on a hit); refusals are cached 60 s too. When no verified helper is found, the gate runs `schtasks /Run /TN bunshin-desktop` and waits up to 4 s, throttled by `GATE/desktop-restart.json` (again after 60 s when the last start worked, after 10 min when it failed).

When no helper is usable on a machine that can have one, `hello` and manage `info` carry `desktop.hint`: the text a desktop tool would fail with (`desktopUnavailableMessage`, e.g. `The desktop helper is not running on <id> (is a user logged in?)`). There is no `hint` off Windows or while the helper is usable.

Tray notices of one-shot processes (`tcp`, `get`, `put`, `hash`): after authorization these switch to background helper lookups (`useBackgroundHelperLookup()`). A valid cached verification is used at once; otherwise the records are probed with a PowerShell started asynchronously (the data keeps flowing; never a blocking probe, never a helper task start) and the notice appears when the probe answered. At most one such background probe is started per 30 s on the machine (`GATE/desktop-probe.stamp`, created exclusively; a process that exits before its probe answered leaves it). A process that holds a connection to a verified helper renews that helper's cached verification every 20 s (`BUNSHIN_DESKTOP_RENEW_MS`) while `trayActivity` is on and the helper answers `ping`; only a still-valid entry is renewed, and only for a connection the process vouches for (opened within 10 s of its own probe of the record). A connection opened on another process's cached verification is first probed once in the background; if that probe refuses it, the connection is closed and the refusal recorded. In a normal session (the `mcp` gate looks the helper up for every tool call) transfers and tunnels show the notice without a PowerShell of their own; without a session, the first one after a quiet minute probes in the background and shows the notice after about 1–2 s.

---

## 8. Gateway (`src/gateway/`)

### 8.1 Framing (`src/core/jsonl.js`)

- `jsonLine(obj)` = ASCII-safe `JSON.stringify` (escape every char > 0x7e as `\uXXXX`) + `\n`.
- `lineReader(stream, onLine)` splits on `\n`, tolerates `\r\n`, handles partial chunks, max line 64 MB.
- `src/core/mcp.js`: `class JsonRpcPeer { constructor(readable, writable); request(method, params, {timeoutMs}); notify(method, params); onRequest(method, handler); onNotification(...); close() }` used by gate, gateway, engine client and manage.

### 8.2 SSH transport (`src/core/ssh.js`)

```js
export function sshArgs(machine, route, { identity /* path */, agentSock, controlDir }) -> string[]
export function spawnMode(machine, mode, arg, opts) -> ChildProcess  // tries routes; returns process with stdio pipes
export async function oneShot(machine, mode, arg, opts) -> parsed JSON of first stdout line
```

Args (in order): `-T -o BatchMode=yes -o IdentitiesOnly=yes -o ConnectTimeout=8` (30 for a route with a jump host or relay) `-o ServerAliveInterval=15 -o ServerAliveCountMax=3 -o LogLevel=ERROR -o StrictHostKeyChecking=yes -o UserKnownHostsFile=<HOME_B/known_hosts> -o HostKeyAlias=bunshin-<id> -o ForwardAgent=no -o ClearAllForwardings=yes`, identity (`-i keys/ai`) or agent (`-o IdentityAgent=<sock>`), `-p <port>`, `-J <jump>` if set, `<user>@<host>`, then the remote command `bunshin <mode> [<b64arg>]`.
On non-Windows clients, for the ai key and linux/macos targets, add `-o ControlMaster=auto -o ControlPath=<HOME_B>/cm/<40 hex> -o ControlPersist=60` (dir 0700) for fast repeated one-shot calls. The socket name is the first 40 hex digits of sha256(machine id, key kind, route host/port/user/jump/via), so two machines, routes or keys never share a master. Whenever bunshin does not share, it passes `-o ControlMaster=no -o ControlPath=none -o ControlPersist=no`, so the user's own `~/.ssh/config` cannot attach a bunshin session to a master of its own. A jump given as a plain ssh alias shares its own master (`cm/j/%C`) only on POSIX with jump sharing on; otherwise it is passed as `-J <alias>` (the user's own login to the jump host). `BUNSHIN_NO_JUMP_MUX=1` turns jump sharing off.

If the socket path under `HOME_B` is too long for OpenSSH, use a short directory under `/tmp` derived from the effective user and client home. Alias jumps also use that directory if the home path has characters incompatible with the jump command. Bunshin uses the fallback only when its directory is owned by the effective user, has mode 0700 and is a real directory. The target eligibility rules still apply. A Linux/macOS master reached via a relay keeps its original end-to-end SSH connection and the TCP stream carrying it.
Route selection: start with `state.routes[id]` if set, else index 0; on connect failure (ssh exit 255 before any stdout) try the next route; remember the working index. A route that failed in this process during the last 60 s is tried last. `RoutedProcess` emits `attempt` for every route it starts; callers measure their timeouts from the latest attempt (`replyTimeoutMs(machine, base)` adds 30 s when a route has a jump or relay). A missing ssh binary is a normal connection error.

### 8.3 MCP server for the AI

- `serverInfo: {name:"bunshin", version}`; `instructions` (≤ 1200 chars): what bunshin is; always pass `machine`; call `machines` first to see machines, notes and your permissions; prefer `run` for commands (one call returns output); **if a bunshin tool fails to connect 3 times in a row (connection errors, not permission denials or a command's own failure), fall back to `desktop-commander-remote` (`desktop-commander` in Codex) if available and tell the user**; notes are attached to the first result from each machine.
- `tools/list` (static, no network at startup):
  - gateway tools: `machines`, `run_many`, `transfer`, `forward`, `doctor`.
  - every gate tool (engine snapshot minus hidden + native gate tools), each schema extended with required `machine` (string; description lists known machine ids and names).
  - Tool descriptions: copy engine descriptions verbatim (they are good) but prefix `[bunshin] `.
- `tools/call` for a gate tool: get/create the machine's `Conn` → `tools/call` on the gate with `machine` removed → relay result. Connection error → `isError` text `Cannot reach <machine> (<reason>). Attempt <n>.`. Gate errors relay as-is.
- `Conn` (`src/gateway/conn.js`): one `ssh ... bunshin mcp` per machine, created lazily, MCP initialized once (asking for job notices); on process exit, pending calls fail with `Connection to <machine> lost` and the next call reconnects. Read-only tools (annotation readOnlyHint) are retried once automatically after a reconnect. Keepalive: a `ping` every 30 s (`BUNSHIN_KEEPALIVE_MS`); nothing received for 90 s (`BUNSHIN_KEEPALIVE_DEAD_MS`) kills the link and fails its calls. Notes from the gate's `initialize` are appended once to the first result from that machine, and again after they change. A cancelled call (`notifications/cancelled`) stops its transfer or call.
- Gateway tools:
  - `machines {refresh?}` → for each machine: id, name, os, online (parallel `hello`, 8 s timeout, 25 s behind a jump host or relay, cached 60 s), effective caps, desktop availability, notes, route used. Text table + notes.
  - `run_many {machines[], command, timeout_s?}` → parallel `run`, combined output per machine.
  - `transfer {from, to, overwrite?:false, resume?:true, sync?:false, verify?:true}` (§8.5). `from`/`to` = `<machine>:<path>`; `local:<path>` = the gateway's own machine.
  - `forward {action:"start"|"stop"|"list", machine?, remote_port?, local_port?}` → local TCP listener on `127.0.0.1:<local_port or ephemeral>`; each connection spawns `tcp` mode with the forward's `op` (one confirm dialog per forward). Lives as long as the gateway process.
  - `doctor {machine?}` → §10.

### 8.4 Local transport (tests)

`machine.transport === "local"`: spawn `process.execPath <app>/bin/bunshin.mjs gate --peer <peerId> --key <kind>` with env `SSH_ORIGINAL_COMMAND="bunshin <mode> <arg>"`, `BUNSHIN_GATE_DIR=machine.local.gateDir`, `BUNSHIN_ENGINE_DIR=machine.local.engineDir`, `BUNSHIN_HOME=machine.local.home`. Everything above the transport is identical.

### 8.5 Transfer (A3/7/C3)

On distinct remote machines the source and destination `stat` requests start together. The gateway waits for both checks before opening a data stream and cancels the outstanding check if the other fails.

File: `stat` dest → if `resume` and `partSize>0` and `partSize < size` and dest part mtime matches → `offset=partSize`; spawn src `get {path, offset}` and dst `put {path, offset, size, mtime, overwrite}`; pipe; check results; if `verify` and size ≤ 2 GB, compare `hash` both sides. Directory: `list` src; for each file, with `sync` skip when dest has same size and mtime (±2 s); create dirs; report counts. `local:` side uses the filesystem directly with the same protected-path rules **not** applied (it is the gateway user's own machine). Progress: if the client sent `_meta.progressToken`, send `notifications/progress` every 2 s (never going backwards). Listings are validated: every entry's `rel` must stay inside the root (`safeRel`, no `..`, no absolute or drive paths, no backslash tricks), and a truncated listing fails the transfer instead of copying part of it. A local source is read only up to the size it had when the copy started, and received bytes are cut at the expected size (`get`/`hash` take `length`); a source that changed during the copy is reported as such. A `put` holds `<dest>.bunshin-part.lock`, so a second transfer to the same file fails with `E_BUSY`. One `op` per `transfer` call (§4.5).

---

## 9. Adding machines

### 9.1 Push (`bunshin push`, UI 「从主控推过去」)

`bunshin push <id> --ssh <user@host> [--port 22] [--jump J] [--name N] [--caps full] [--grant <peerId>:<preset> ...]`, run on the master, using the master's normal SSH access (BatchMode; user's own keys/agent). Linux/macOS targets only in v0.1.

1. Probe: `uname -s -m`, `$HOME`, node version, free disk on `$HOME`.
2. Build bundle: `tar czf` of the app files (exclude `.git`, `test`) → stream via `ssh ... 'mkdir -p ~/.local/share/bunshin/incoming && cat > .../bunshin-<ver>.tgz'`.
3. Remote: `sh <extracted>/install/install.sh --bundle <tgz> --id <id> --name <N> --gate --no-mcp` (installs node if needed, engine, gate init).
4. Remote: `bunshin peer add <masterId> --ai-key "<master ai pub>" --admin-key "<master admin pub>" --caps full+manage` and any `--grant` peers (their pubkeys taken from the master's known peers).
5. Fetch target host key: `ssh ... cat /etc/ssh/ssh_host_ed25519_key.pub` (fallback `ssh-keyscan` from the master when no jump). Pin into `machines.json` + `known_hosts`.
6. Verify with the bunshin ai key: `hello` must succeed with `caps.run=auto`.

### 9.2 Pairing code (`bunshin pair create` / `join`)

Master: `pair.create` (local manage or direct when gate dir writable; on Windows without elevation the CLI goes through the machine's own manage entry) creates token (16 random bytes hex), 32-byte seed, ephemeral ed25519 public key, authorized_keys line `restrict,expiry-time=...,command="<forced> --pair <token>"`, file `pair/<token>.json {token, expires, caps, used:false}`.

Code = `bunshin1.` + base64url(JSON `{v:1, t:token, s:seedB64, e:expiresEpoch, m:{id, name, os, routes:[{host,port,user}], hostKey, keys:{ai, admin}}}`). Routes = master's reachable addresses (LAN IPv4s, Tailscale 100.64.0.0/10 address if any) with its sshd port and user.

Printed one-liners (base from `pair create --base-url URL` or `BUNSHIN_INSTALL_BASE`, default the public repository; the output always ends with an offline alternative, `--from-dir . --pair <code>` / `-FromDir . -Pair <code>`):
- Linux/macOS: `curl -fsSL https://raw.githubusercontent.com/EdisonZhu33/bunshin/main/install/install.sh | sh -s -- --pair <code>`
- Windows (admin PowerShell): `$c='<code>'; irm https://raw.githubusercontent.com/EdisonZhu33/bunshin/main/install/install.ps1 | iex` — install.ps1 reads `$c` if defined.

Target `bunshin pair join <code> [--replace]`:
1. Decode, check expiry. Install gate if needed (gate init). When a peer with the master's id already exists with different keys, stop before contacting the master unless `--replace`.
2. (Written only after step 4 replied `ok`.) Add master as peer: ai + admin keys from code, caps `full+manage`. Sync authorized_keys. A refused join leaves no peer for the master.
3. Connect to master over each route using the ephemeral key via the in-process agent, `HostKeyAlias=bunshin-<masterId>`, pinned `hostKey`; remote command `bunshin pair` with arg = `{id, name, os, user, port, addresses:[...], hostKey:<this machine's sshd ed25519 host key>, keys:{ai, admin}}`.
4. Master gate (`--pair <token>`, `runPair`): validate token, record and the whole join info (the record's `kind` decides the branch; an id equal to the master's own is refused); conflict checks before any write: an existing machine with that id is replaced only when its pinned host key equals the joiner's (then the new addresses go in front of its routes), an existing peer with that id only when its keys are equal (left untouched); otherwise `E_CONFLICT`. Then mark the code used by creating `pair/<token>.used` exclusively (a later failure rolls the writes back and leaves the code used); write the machine in the master user's `HOME_B/machines.json` (routes from addresses: LAN first then Tailscale) and `known_hosts`, and a peer only when the record's caps grant something; remove the pairing line (sync authorized_keys); reply `{ok, masterId, kind}`; audit. Refusals carry `code` `E_EXPIRED`, `E_USED`, `E_INFO` or `E_CONFLICT`.
5. Target prints success. The new machine gets no rights on the master.

Accessor codes (`pair create --accessor [--caps P]`, code field `k: 'a'`): made on the machine to be accessed, default caps `full`, `manage` never granted; the code describes that machine (`{id, name, os, user, routes, hostKey}`, no keys). `pair join` on the AI machine creates a client home if missing (ai key only), sends `{kind:'accessor', id, name, os, keys:{ai}}`; the gate writes only a peer (no machine entry) and replies `{ok, kind:'accessor', machine}`; the AI machine then adds the target to `machines.json` with the code's routes and pinned host key (an existing id with another host key needs `--replace`). The AI machine needs no sshd and no gate (Windows: `install.ps1 -ClientOnly`). Manual equivalent: `bunshin init --no-admin`; `bunshin peer add <id> --ai-key "<line>" --caps <preset>` on the target; `bunshin machine add <target> --host H --user U`.

---

## 10. Doctor

`bunshin doctor [--machine X]` / gateway `doctor`:
- Local: node version, app version, client keys present and permissions, `machines.json` valid, gate dir (if gate role) valid, authorized_keys block in sync, engine installed & version, engine starts (initialize < 10 s), telemetry: engine env sets the switch (report "off"), desktop helper (Windows) running, MCP registered in Claude Code / Codex.
- Each machine: route used and connect ms, `hello` ok, version match, effective caps, `status` warnings (disk), desktop availability, its Node version (WARN below 22.12), whether its gate runs elevated (Windows).
- Also: engine installed from the pinned lockfile (`pinned`), local Node below 22.12, the launcher path in an elevated terminal (Windows), a gate directory this terminal cannot read (WARN: run elevated / as the owner). `--local` checks this machine only, without connecting anywhere; plain `doctor` checks this machine and every machine.
- Output: lines `OK`/`WARN`/`FAIL` with fix hints. Exit code 1 if any FAIL.

---

## 11. CLI (`bin/bunshin.mjs` → `src/cli/*.js`)

The reference text is `src/cli/help.js` (`bunshin help [COMMAND]`); `test/core-cli.test.js` checks it against every command's option table. Summary:

```
bunshin version [--json]
bunshin init [--id ID] [--name NAME] [--no-admin] [--passphrase-env VAR] [--self [--ssh-port P]] [--json]
bunshin gate init [--id ID] [--name NAME]                        # gate data + notes + empty peers
bunshin gate --peer ID --key ai|admin --fp FP | --pair TOKEN     # forced command (internal)
bunshin gate sync                                                # rewrite authorized_keys block
bunshin gate features [key=value ...] [--json] | gate notes [--set T | --file F | --append T]
bunshin peer list | show ID | add ID --ai-key K [--admin-key K] [--caps P|k=v,...] [--expires 2h|ISO] [--name N] [--note T]
            | set ID [--caps ...] [--until cap=2h|none ...] [--expires ...] [--read-paths a,b] [--write-paths a,b] [--ai-key K|none] [--admin-key K|none]
            | remove ID | suspend ID | resume ID                 # local gate data
bunshin machine list | add ID --host H [--port P] [--user U] [--jump J | --via M] [--route [user@]host[:port] ...] [--hostkey K | --accept-new] [--os O] [--name N] [--notes T]
               | set ID ... | remove ID                          # client machines.json
bunshin machine admin-key [ID ...] [--all] [--passphrase-env VAR]   # register an admin key created later (§9.2, needs run allowed there, plus admin on Windows)
bunshin hello MACHINE [--timeout S] | status [MACHINE] | doctor [--machine M | --local] [--passphrase-env VAR]
bunshin logs [--machine ID] [--since 1d|ISO] [--tool NAME] [--errors] [-n N]
bunshin run MACHINE [--timeout S] [--cwd DIR] [--shell NAME] [--session S] -- COMMAND...   # exit = remote exit code; 124 timeout (command stopped); 128+n signal n
bunshin cp SRC DST [--sync] [--no-resume] [--overwrite] [--no-verify] [-q]   # SRC/DST = machine:path or local:path
bunshin forward MACHINE REMOTE_PORT [LOCAL_PORT]                  # foreground
bunshin push ID --ssh USER@HOST [...]                             # §9.1
bunshin pair create [--ttl 10m] [--accessor [--caps P]] [--base-url URL] [--passphrase-env VAR] | join CODE [--replace]   # §9.2
bunshin manage MACHINE <info|peers|peer-set|peer-remove|suspend-all [--except a,b] [--include-self]|features|notes|logs|pair-create [--base-url URL]> [...]   # via admin key
bunshin mcp register [--claude] [--codex] [--instructions] | register --print [--json] | unregister [--claude] [--codex]
bunshin gateway                                                   # MCP server (what clients run)
bunshin ui [--port P] [--no-open] [--page PAGE]
bunshin engine install [--from TGZ] [--force] | engine check
bunshin update [--bundle TGZ] [--no-engine] | --machine M [--bundle TGZ] | --rollback [--no-engine] | --auto
bunshin backup FILE [--with-keys] [--passphrase-env VAR] | restore FILE [-y] [--passphrase-env VAR]
bunshin uninstall [--keep-data] [-y] [--json]
bunshin help [COMMAND]
```

Passphrase prompting: TTY → read without echo; otherwise `--passphrase-env VAR` or env `BUNSHIN_PASSPHRASE`.

`mcp register`:
- `--print`: shows the command, arguments and environment another MCP client needs, and changes nothing. On Windows that is `ROOT\node\node.exe` (or the system node) with `ROOT\app\bin\bunshin.mjs gateway` and env `BUNSHIN_ROOT` (clients start programs without a shell and cannot run a `.cmd`); on POSIX the launcher with `gateway`.
- Claude Code: `claude mcp remove --scope user bunshin` (ignore failure) then `claude mcp add --scope user bunshin -- <launcherPath> gateway`.
- Codex: managed block in `~/.codex/config.toml`:
  ```toml
  # >>> bunshin >>>
  [mcp_servers.bunshin]
  command = "<launcherPath or node path>"
  args = ["gateway"]            # or [<app>/bin/bunshin.mjs, "gateway"] when command is node
  startup_timeout_sec = 30
  tool_timeout_sec = 900        # run waits up to 600 s plus the connection
  env = { BUNSHIN_ROOT = "..." } # only when the command needs it (Windows: node.exe)
  # <<< bunshin <<<
  ```
- `--instructions`: managed block in `~/.claude/CLAUDE.md` and `~/.codex/AGENTS.md` (create if missing) with the priority/fallback rule (same text as gateway instructions, Chinese).

---

## 12. UI (`src/ui/`)

Files: `src/cli/ui.js` (the command), `src/ui/server.js` (HTTP server, request checks, static files, `/launch`), `src/ui/api.js` (API routes, admin-key session, launch codes), `src/ui/open-window.js` (app window), `src/ui/static/` (the page).

### 12.1 Start and launch flow

`bunshin ui [--port P] [--no-open] [--page PAGE]` (PAGE: `machines`, `perms` or `permissions`, `logs`, `settings`) starts the server on `127.0.0.1:<P or ephemeral>` with a fresh session token (32 random bytes, hex). The token is never printed and never on a command line; it leaves the process only in the redirect of `/launch`.

- **Launch codes** (`api.issueLaunch(page)`): 32 random bytes, hex; single use; valid `LAUNCH_TTL_MS` = 30 s; at most `LAUNCH_MAX` = 8 outstanding (a ninth drops the oldest). Codes are compared in constant time with every outstanding code.
- **`GET /launch?code=…`** (Host / Origin checks apply, no token): a valid code is used up and answered `303 Location: /#t=<token>[&p=<page>]`. An unknown, used or expired code gets 401 and a static page in both languages (order from `Accept-Language`; "press Enter in the terminal for a new link, or run `bunshin ui` again"), styled by `/launch.css`, no script. Other methods: 405 `bad_method`.
- **Opening** (`openWindow(url, {until})`; refuses anything but `http://127.0.0.1:<port>/` and `…/launch?code=<64 hex>`):
  - Windows: `msedge.exe` (looked up under `ProgramFiles(x86)`, `ProgramFiles`, then the default paths) `--app=<bootstrap> --window-size=1200,800`; fallback `rundll32.exe url.dll,FileProtocolHandler <launch URL>` (the default browser).
  - macOS: `open -na "Google Chrome" --args --app=<bootstrap>`; fallback `open <launch URL>`.
  - Linux: `xdg-open <launch URL>` when `DISPLAY` or `WAYLAND_DISPLAY` is set; otherwise nothing is opened.
  - The bootstrap is a private temporary document (`<tmp>/bunshin-window-*/launch.html`, created exclusively with mode 0600 and `restrictToCurrentUser`) holding only a `no-referrer` meta and a `meta refresh` to the launch URL, so the browser's command line carries a file path, not the code. It is removed once its code was used or expired (`until`), at exit, and after 10 min at the latest. The fallbacks and Linux get the http launch URL itself (the default handler of a `file://` document may not be a browser; snap and Flatpak browsers cannot read a private `/tmp`): a one-time code, never the token.
- **Terminal**: when a window surely started (`edge`, `chrome`, `open`; never on Linux, where `xdg-open` returns before a browser shows) it prints `已打开管理界面。`; otherwise (`--no-open`, no display, a fallback) it prints a fresh launch link. With a terminal on stdin every Enter prints another link (earlier links stay valid until used or expired); without one it says to run `bunshin ui` again. Exit 0 on SIGINT / SIGTERM or after the idle exit; a `--port` in use is an error.
- **Windows entry points**: the Start-menu shortcut runs `bunshin-desktop.exe --open-ui`, the tray menu 打开管理界面 / 最近记录; both start `ROOT\bin\bunshin.cmd ui [--page logs]` with a hidden console (§7). Without a helper build the shortcut targets `bunshin.cmd ui`.
- **Page boot**: the fragment `#t=<token>[&p=<page[/rest]>][&lang=zh-CN|en][&theme=light|dark|system]` is read once: the token goes to `sessionStorage` (`bunshin.token`), `lang` / `theme` are applied when present, and the address is replaced at once (`history.replaceState`) by `#<page>[/rest]` (`p` also accepts `permissions` and `devices`; unknown → `overview`). Without a token the page shows "open it again with `bunshin ui`" and makes no API call.

### 12.2 Request checks and static files

Every request, in this order: `Host` must be exactly `127.0.0.1:<port>` (DNS rebinding) → 403 `bad_host`; an `Origin`, when present, must be `http://127.0.0.1:<port>` → 403 `bad_origin`; the path is classified after URL parsing (so `/x/../api/…` is still an API path), and `/api` or `/api/*` needs `X-Bunshin-Token` equal to the session token (constant time) → 401 `bad_token`. The page sends the token only in that header (`fetch` with `credentials: 'omit'`); no cookies are used.

Every response carries `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, `Cache-Control: no-store`, `Cross-Origin-Resource-Policy: same-origin`, `Cross-Origin-Opener-Policy: same-origin`. `index.html` and the expired-launch page also carry the CSP `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`.

Static files (no token; `GET` / `HEAD` only): served only when the raw request path equals the parsed one (no dot segments, backslashes or encoded tricks) and the name passes `isPublicAsset()`: `index.html` (also for `/`), `i18n.js`, `js/main.js`, `js/{core,components,pages,strings}/<name>.js`, `css/<name>.css`, with `<name>` = lower-case letters, digits and `-`, not starting with `-`. Anything else in `static/` (notes, tests, backups, dotfiles) is 404. A new module or style sheet in those folders needs no server change.

Lifetime: the server exits `IDLE_MS` = 10 min after the last request finished (none in flight); the page posts `/api/heartbeat` every 30 s while open. Port forwards opened from the UI belong to the server process and end with it (`GET /api/forwards` → `lifetime: 'ui-server'`).

### 12.3 Lock model

- Unlock: `POST /api/unlock {passphrase}` decrypts `keys/admin.pem` and loads the key into an in-process agent (§3.3). The passphrase is not kept: not by the server, not by the page (the field is cleared, nothing goes to storage). Wrong passphrase → 403 `bad_passphrase` after 500 ms; concurrent unlocks run one after another.
- Auto-lock: `LOCK_MS` = 15 min after the last request that used the key (not counting passive ones), checked every 30 s and by every passive request. Locking closes the agent, forgets the cached overview copies, and bumps a lock generation, so a run that started before cannot store its result.
- Passive requests (`passive=1`: the page's timed refreshes of `/api/overview`, `/api/machines/:id/logs`, `/api/gateway-logs`) do not move the lock time and lock at once once it has passed, so an open page never keeps the key unlocked.
- Without the key: `GET /api/state`, `POST /api/heartbeat`, `/api/unlock`, `/api/lock`, `POST /api/setup/passphrase` (only while there is no admin key), `GET /api/machines` (live `hello` / `status` with the AI key), `GET /api/update` without `check=1`, `GET /api/forwards`. Everything else answers 423 `locked` while locked.
- `POST /api/lock` locks now. `POST /api/heartbeat` → `{ok, locked, lockAt}`. `POST /api/uninstall` locks after the attempt; a restore that wrote `home/keys/admin.pem` locks.
- `GET /api/state` → `{initialized, gateAccess: ok|missing|denied, setupRequired, hasAdminKey, locked, lockAt, lockMs, idleMs, machineId, name, os, version, features:{overview, update, restore}}`.
- Page: a 423 marks the page locked; a call the user started opens the unlock prompt and is retried once, a passive one is not. While locked the page shows what it knows without the key (machine status, the master's own access from `hello`) and one 解锁后可见 / Unlock to see row per panel. View only (`!hasAdminKey || !initialized`): the lock pill reads 只读 / View only and nothing asks for a passphrase; Settings offers 设置管理口令 when the computer is initialized but has no admin key.

### 12.4 Errors

HTTP status + `{error, code}` (`error` is English detail; the page shows its own text per `code`, in Chinese or English). Common: 400/415 `bad_request`, 404 `not_found`, 405 `bad_method`, 409 `not_initialized`, 413 `too_large`, 500 `internal`, 501 `unavailable`; JSON bodies need `application/json` and are limited to 1 MiB. Remote manage calls: 400 `rejected` with `reason` (`no_manage`, `too_old`, `last_manager`, `unknown_peer`, `key_in_use` with `detail.peer`, `bad_key`, `bad_id`, `bad_time`, `bad_path`, `bad_value`), 409 `E_APPLY` (a feature was saved but could not be applied), 502 `unreachable` with `detail: {net, host}`, 504 `timeout`. Connection failures are classified as `timeout`, `refused`, `dns`, `no_route`, `auth`, `hostkey`, `jump`, `closed`, `no_bunshin`, `refused_by_gate`, `unknown` (`live.errorCode` in `/api/machines`, `code` of the push `@@error` line, which also names the failed `step` 1-6, and for other failures a `reason` `push_not_posix`, `push_ssh`, `push_os`); audit entries carry `reasonCode` (`not_granted`, `expired`, `suspended`, `protected_path`, `path_not_allowed`, `confirm_denied`, …).

### 12.5 API

| method | path | key | does |
|---|---|---|---|
| GET | `/api/state` | – | §12.3 |
| POST | `/api/heartbeat`, `/api/lock`, `/api/unlock` | – | §12.3 |
| POST | `/api/setup/passphrase {passphrase}` | – | initialized client without an admin key: create it (as `bunshin init`), unlock, then as `/api/admin-key`; 409 `exists` when there is one |
| POST | `/api/admin-key` | ✓ | register the current admin key on this machine's own peer and on every other machine → `{self:{state}, results:[{id, ok, state, peer, error?, command?}]}` |
| GET | `/api/machines[?id][&live=0]` | – | machines.json + live `hello` / `status` (parallel; 6 s plus the extra time of jumps and relays) |
| POST | `/api/machines` | ✓ | register a machine `{id, routes, name?, os?, notes?, hostKey?}` (e.g. through a relay); 409 `exists` |
| PUT | `/api/machines/:id/routes` | ✓ | replace the route list (direct, `jump`, or `via` one relay that is itself not relayed) |
| POST | `/api/machines/:id/remove` | ✓ | remove from machines.json (does not touch the target) |
| GET | `/api/overview[?id][&activity=0][&passive=1]` | ✓ | for every machine, in parallel with 8 s each (plus hop time): manage `info` + `peers.list` + last activity per peer (`logs.query`, at most 12); per-machine `ok` / `error` (`timeout`, `unreachable`, `no_manage`, `rejected`, `error`) with the last good copy as `stale`; `identities` merged by key across machines, kind `master` (the master's own keys) / `device` (peer id = a registered device's id) / `outside`. No key text. Always 200 once unlocked |
| GET | `/api/machines/:id/policy` | ✓ | manage `info` (incl. `featureSupport`, `fixedPaths`, `lastAutoCheck`, `desktop.hint` when known) + `peers.list` + `notes.get`, `selfPeers` |
| PUT | `/api/machines/:id/peers/:peer` | ✓ | manage `peers.upsert` (`force: true` passes the last-manager check) |
| DELETE | `/api/machines/:id/peers/:peer[?force=1]` | ✓ | manage `peers.remove` |
| POST | `/api/machines/:id/suspend-all {includeSelf?, includeSelfAi?}` | ✓ | manage `peers.suspendAll`, keeping the managing peer unless `includeSelf`; `includeSelfAi` also expires that peer's other capabilities → `{count, kept, selfAiCut}` |
| PUT | `/api/machines/:id/features` | ✓ | manage `features.set` → `{features, applied}` |
| PUT | `/api/machines/:id/notes` | ✓ | manage `notes.set` (512 KB at most) |
| GET | `/api/machines/:id/logs?since&until&peer&q&limit[&passive=1]` | ✓ | manage `logs.query` (limit 200 by default, 5000 at most) |
| GET | `/api/machines/:id/jobs` | ✓ | the gate's `job_list` with the AI key → `{jobs, text, defaultRetentionDays}` |
| GET | `/api/gateway-logs?machine&tool&errors=1&since&limit[&passive=1]` | ✓ | this computer's own call log (`queryGatewayLog`, like `bunshin logs`) |
| GET | `/api/known-peers` | ✓ | identities (id, name, ai / admin public keys, `identity`, `kind`) seen in the peer lists of all managed machines + this machine's own keys, for granting a known identity access to another machine; `errors[id] = {code, message}` |
| POST | `/api/push` | ✓ | §9.1, streams progress lines (`text/plain`), ends with `@@done {…}` or `@@error {…}`; a `via` route is refused (register it with `POST /api/machines`) |
| POST | `/api/pair {kind?: join\|accessor, ttlSec?, caps?, baseUrl?}` | ✓ | create a pairing code (TTL 60 s … 24 h, default 10 min; `caps` only for `accessor`) → `{kind, code, expires, commands:{linux, windows, join, offline}}`; 409 `unavailable` reason `too_old` from a gate without accessor codes |
| GET | `/api/pair` | ✓ | pending pairing codes `{pairs:[{token, kind, caps, expires, created, used, …}]}` |
| DELETE | `/api/pair/:token` | ✓ | cancel one → `{ok}` |
| GET | `/api/forwards` | – | port forwards owned by the UI process `{available, lifetime, forwards}` |
| POST | `/api/forwards {machine, remotePort, localPort?}` | ✓ | start one |
| DELETE | `/api/forwards/:localPort` | ✓ | stop one |
| GET | `/api/update[?check=1]` | `check=1` only | installed version, commit, source, rollback possible, previous version, last automatic check; `check=1` asks GitHub for the latest commit. Besides `POST /api/update` (downloads the new version; npm for a changed engine), this is the UI server's only outbound request |
| POST | `/api/update`, `/api/machines/:id/update` | ✓ | §14 update of the master / another machine, streamed like push; `@@error` codes `no_permission` (`detail.caps`), `unreachable`, `still_running` (10 min), `failed` |
| POST | `/api/update/rollback` | ✓ | §14 rollback → `{ok, version, warnings}`; 409 reason `no_previous` |
| POST | `/api/backup {withKeys?, passphrase?}` | ✓ | gzip download of a backup (§14); with keys the passphrase is asked again |
| POST | `/api/restore {data, passphrase?, dryRun, overwrite?}` | ✓ | import a backup (base64, 24 MiB body, 64 MiB unpacked): the dry run lists new / same / differing files and writes nothing; the real run refuses differing files (409 `conflicts`) unless `overwrite: true` |
| POST | `/api/uninstall {keepData}` | ✓ | §13.3 on this computer → `{removed, kept, warnings}` |

Writes count per machine (`/api/machines/:id/…`) or globally (push, restore, update): a request that arrives after a write never joins an overview run that started before it, and a run that overlapped a write does not keep its copy as the last good one.

The master manages itself through the same path: its own machine entry (`id = config.machineId`, route `127.0.0.1:<sshd port>`), so all permission edits go through the gate with the admin key.

### 12.6 Page

Files: `index.html` (style sheets and the module `js/main.js`; no inline script or style), `i18n.js` (the string table and formatters), `js/core/` (boot, router, API client, state, lock, timers, view model), `js/components/` (shared parts: header, sheets, capsules, avatars, dialogs), `js/pages/` (`overview`, `overview-cards`, `overview-relations`, `overview-model`, `overview-lines`, `devices`, `perms`, `logs`, `settings`), `js/strings/` (per-area rows that add to or override `i18n.js`), `css/` (`tokens.css` and one sheet per area). Plain ES modules, no framework, no build step, no CDN, system fonts (works offline). Text and data go on the page with DOM APIs (`textContent`), never `innerHTML`. Look: light "glass" surfaces in the iOS manner; sheets hang from one fixed top edge with Cancel · title · action in their header.

Routes: `#overview` (`#overview/rel/<machine id>`, `#overview/rel/~<identity key>`), `#machines[/<id>]`, `#perms[/<id>]`, `#logs[/<id>]`, `#settings[/maintenance]` (`#settings/devices[/<id>]` goes to `#machines/<id>`). Header: brand, the five tabs, 中 / EN, light / dark, the lock pill (已锁定 / 已解锁, Locked / Unlocked; its popover unlocks, or shows the time left and Lock now; 只读 / View only without an admin key).

Pages:
1. **概览 / Overview** (start page), two views; the choice is kept in `localStorage` (`bunshin.overview.view`). **卡片 / Cards**: the master's card (crown, 主控 · 本机 / Master · This computer) and one card per registered device, each with a 它能用 / Can use block and a 谁能用它 / Who can use it block (one row per relationship: mark, name, access capsule such as 完全控制 · 2 天 plus one note), then a row of outside visitors (identities that are neither the master nor a registered device; icon chosen per visitor, `bunshin.visitor.glyph`). Clicking a card opens it in Relationships (`#overview/rel/<id>`); clicking a row opens the permission sheet for that direction. **关系 / Relationships**: one machine or visitor at a time (kept in the hash); a chip row to pick it, the selection in the centre, who can use it on the left, what it can use on the right, one curve per relationship with its capsule; clicking a capsule opens the permission sheet for exactly that direction. An alerts pill lists what needs attention (expiring access, Ask without a running helper, a master that cannot manage). While locked only the master's own access is shown.
2. **设备 / Devices**: master first, then the devices; for the selected one: who can use it, what it can use, online state, CPU, memory, disks, GPUs, desktop helper (with the gate's hint), warnings, feature switches (one key per save, using `featureSupport` and showing `applied`; the fixed protected-path groups are read-only) and notes. 添加设备 / Add device: SSH push (optionally through a jump host, with grants), registration through a relay, or a pairing code (join or accessor) with the commands to run, plus the list of active codes with Revoke. The device menu: refresh, activity, permissions, details, background jobs, port forwarding, connection routes, disconnect all (keep this master / stop the master's AI / include this master), remove from list.
3. **权限 / Permissions**: a chip row of machines; for the selected one 谁能用它 / Who can use it and 它能用 / Can use. A row opens the permission sheet (`A → B`): presets 完全控制 / 读+传文件 / 无 (Full control / Read + transfer / None), each capability 自动 / 确认 / 拒绝 (Allow / Ask / Deny; Ask only where a helper can prompt), time limits per capability and for the whole grant, folder limits, pause, remove. Edits are staged per visitor and saved with 完成 / Done or Ctrl+S; leaving with unsaved edits asks first. 添加访问者 / Grant access picks a known identity or takes pasted public keys.
4. **记录 / Activity**: the audit records of one or all machines, newest first, grouped by day; search, filters (machine, visitor, time range, connection checks, auto-refresh every 10 s); management changes read as sentences (改了 alice 在 gpu1 上的权限 / Changed alice on gpu1); a row opens to the details and the matching permission. 本机发出的调用 / Calls from this computer switches the source to `/api/gateway-logs`.
5. **设置 / Settings**: 通用 / General (language, appearance), 安全 / Security (lock state, lock now, set the management passphrase), 连接 / Connections (port forwarding, add device), 维护 / Maintenance (check for updates, back up, restore with a preview; `#settings/maintenance` adds update per machine or all, roll back, sync the management key, uninstall), 关于 / About. Per-device settings live on the Devices page.

- **Language**: 简体中文 and English. Every string comes from rows `[key, zh-CN, en]` (`i18n.js`, plus `js/strings/*.js`); `t(key, vars)`, English plurals, and formatters for dates, relative times, durations, sizes and lists. The switch is in the header (中 / EN) and in Settings; it applies at once without a reload, also inside open sheets, and is kept in `localStorage` (`bunshin.lang`). The first run follows `navigator.languages[0]` (`zh*` → 简体中文, anything else → English). `<html lang>` and the window title follow. A server error is shown from its `code` / `reason`; for a vague code the server's English text is added under 技术详情 / Technical details. Names, notes, paths and commands are data and are shown as stored.
- **Theme**: light by default. The header button switches light / dark; Settings also offers 自动 / Auto (follow the system). Kept in `localStorage` (`bunshin.theme`).
- **Refresh**: `/api/machines` every 60 s on Overview and Devices; the overview data is reloaded when a page is opened and it is older than 5 min; Activity every 10 s when auto-refresh is on. Timed refreshes are passive (§12.3).

A server without `/api/overview` (404) makes the page read each machine's `/policy` instead; without `features.update` / `features.restore` the page shows the terminal command in place of the buttons. Designed for 1280 × 800; works from 1024 px wide.

---

## 13. Installers

### 13.1 `install/install.sh` (Linux/macOS, POSIX sh, no sudo)

Flags: `--bundle TGZ` | `--from-dir DIR` (repo checkout) | default download `https://github.com/EdisonZhu33/bunshin/archive/refs/heads/main.tar.gz`; `--id`, `--name`, `--gate` (set up gate role), `--no-mcp`, `--pair CODE`, `--passphrase-env VAR`, `--engine-from TGZ`, `--yes`.
Also `--help`; `--yes`/`-y` is accepted and does nothing (the script never asks per step). `BUNSHIN_INSTALL_BASE` replaces the download base.
Steps: find node ≥ 22.12 (`node`, `~/.local/node/bin/node`, `ROOT/node/bin/node`; full version compare); else download Node 24 LTS from nodejs.org with SHA256 check from `SHASUMS256.txt` into `ROOT/node`. Install app atomically to `ROOT/app`. Write `ROOT/bin/bunshin` and `~/.local/bin/bunshin` (sh wrappers with absolute paths; PATH includes node dir). `bunshin engine install`. `bunshin init` (if no client home). `bunshin gate init` and `gate sync` if `--gate` or `--pair` (`--gate` also adds this machine to its own list with `init --self`). When the machine id changed since an earlier `init --self`, the self peer that holds this client's ai key is renamed to the new id (permissions kept), and only the machine entry of that old self is renamed with it (without such a peer: at most one entry that looks exactly like an earlier `init --self` wrote it: only loopback routes to this sshd's port as this user, with its host key). Nothing is renamed when an entry for the current id exists, because other entries on the same computer share the host key and a loopback route. `bunshin pair join` if `--pair`; an accessor code needs no gate. If `claude` or `codex` on PATH and not `--no-mcp` → `bunshin mcp register --instructions`. Print a summary.

### 13.2 `install/install.ps1` (Windows PowerShell 5.1)

Self-elevates (`Start-Process powershell -Verb RunAs` re-invoking itself with the same args) if not admin. Params: `-Bundle`, `-FromDir`, `-Id`, `-Name`, `-Pair` (or `$c`), `-SshPort` (default: keep existing sshd port; else 22 if free, else 2222), `-AllowFrom` (default `LocalSubnet,100.64.0.0/10,fd7a:115c:a1e0::/48`), `-KeyOnly` (disable password auth), `-NoMcp`, `-DesktopElevated`, `-Yes`, `-EngineFrom`, `-PassphraseEnv`, `-Repair`, `-AsCurrentAccount`, `-ClientOnly` (or `$cl`), `-InstallBase`, `-Relaunched` (internal).

As implemented, the script prints 11 steps: 1 install directory, 2 OpenSSH, 3 firewall, 4 Node.js, 5 program, 6 engine, 7 desktop helper, 8 Start menu, 9 keys and gate, 10 pairing and MCP, 11 summary. It holds `ROOT\update.lock` for the whole run and works in `ROOT\tmp-install-*` (never `%TEMP%`). The original order below is kept for reference; the differences:
- ROOT, `ROOT\data`, `ROOT\run` and `ROOT\bin` get their protected ACLs (owner Administrators, inheritance off) in the step that creates them. An existing ROOT owned by someone else, or writable by non-admins outside `run`, stops the install unless `-Repair`, which moves whatever others could change into `ROOT\untrusted-<time>` (the data directory too, if it may have been changed) and reinstalls the program.
- Node: a system Node is used only when it is 22.12 or newer.
- `ROOT\bin` is added to the Machine PATH (`pathAdded` recorded only when the installer added it).
- `install-state.json` also records `userSid` (the interactive user), `pathAdded`, `sshd.statusBefore` (`Running`/`Stopped`/`Absent`, written once by the first install; missing = unknown) and `firewall {rule, allowFrom}`; a re-run without `-AllowFrom` keeps the recorded scope.
- Task `bunshin-desktop`: `RestartCount 3`, `RestartInterval 1 min`, `MultipleInstances IgnoreNew`; the run level goes through `desktop/set-run-level.ps1`.
- Step 9 runs as the elevated account. When that is not the interactive user, a first install stops and explains, unless `-AsCurrentAccount`; without a recorded `userSid` the helper check falls back to the task principal.
- `-ClientOnly`: no OpenSSH server, firewall rule, gate or helper; `-Pair` then accepts only accessor codes; refused together with `-SshPort`, `-AllowFrom`, `-KeyOnly`, `-DesktopElevated`, or on a machine whose gate is on.
- Without a passphrase source, init runs with `--no-admin` and the summary prints `bunshin init` + `bunshin machine admin-key`.

Steps (original):
1. OpenSSH Server: install capability if missing; if sshd already configured keep its port and config; otherwise set the port (detect port 22 owned by another process, e.g. WSL mirrored networking → use 2222), back up `sshd_config` to `sshd_config.bak-bunshin-<date>`, start service, StartupType Automatic. Record changes in `data\install-state.json`.
2. Firewall: if no existing inbound rule covers the port, add `bunshin-sshd` (TCP port, remote addresses `-AllowFrom`). Record.
3. Node: use existing `node` ≥ 20 else download the Node 24 LTS zip with SHA256 check into `ROOT\node`.
4. App → `ROOT\app`; write `ROOT\bin\bunshin.cmd`:
   ```bat
   @echo off
   setlocal
   set "BUNSHIN_ROOT=%~dp0.."
   set "BUNSHIN_NODE=node"
   if exist "%BUNSHIN_ROOT%\node\node.exe" set "BUNSHIN_NODE=%BUNSHIN_ROOT%\node\node.exe"
   "%BUNSHIN_NODE%" "%BUNSHIN_ROOT%\app\bin\bunshin.mjs" %*
   exit /b %ERRORLEVEL%
   ```
   When system node is used, write its absolute path into the launcher instead of `node` (sshd sessions may have a different PATH).
5. ACLs (`icacls`): ROOT: SYSTEM/Administrators F, Users RX (inheritance off). `ROOT\data`: SYSTEM/Administrators only. `ROOT\run`: SYSTEM/Administrators F + Users (create files / write data).
6. Engine install.
7. Desktop helper: `desktop\build.ps1` → `ROOT\app\desktop\bunshin-desktop.exe`; scheduled task `bunshin-desktop` for the interactive user (the owner of `explorer.exe` in the console session) at logon, RunLevel Limited/Highest; start it now.
8. Start-menu shortcut `bunshin` → `bunshin-desktop.exe --open-ui`.
9. As the interactive user: `bunshin init` (passphrase prompt), `bunshin gate init`, add this machine to its own `machines.json` as `self` route `127.0.0.1:<port>` user `<user>` with the sshd host key, and add its own keys as a peer with `full+manage` (so the UI can manage this machine through the gate).
10. `-Pair` → `bunshin pair join`. MCP register for Claude Code / Codex if found and not `-NoMcp`.
11. Summary.

### 13.3 Uninstall

`bunshin uninstall` (and `install/uninstall.ps1` which elevates and calls it): remove MCP registrations and instruction blocks, authorized_keys block, scheduled task, shortcut, `bunshin-sshd` firewall rule (only if we created it), restore sshd changes recorded in install-state (only what we changed), remove ROOT and `~/.local/bin/bunshin`, and unless `--keep-data` the client home and gate data. Print what was removed. Windows also: remove `ROOT\bin` from the Machine PATH when `pathAdded`; put the sshd service back to `statusBefore` (stop it only for `Stopped`/`Absent`; unknown = left running, and said so) and `startupTypeBefore`; keep `untrusted-*`. Engine state in the profile is removed only when `bunshin-engine.json` `stateCreated` lists it; anything else found is listed as kept. The `uninstall.ps1` fallback (app gone) removes only what it can identify (task, shortcut, recorded firewall rule, PATH entry, sshd state) and never sweeps ROOT blindly.

---

## 14. Update, backup (C4)

- `bunshin update [--bundle TGZ]`: default source is the GitHub main tarball. Replace `ROOT/app` atomically (keep previous as `app.prev` for rollback); re-run `engine install` if the pinned engine version changed; on Windows rebuild the desktop helper and restart its task (always, in a `finally`, once the helper was stopped). Holds `ROOT/update.lock` (shared with rollback and `install.ps1`). After every swap the swapped-in app runs its own `gate sync` (§3.1).
- `bunshin update --machine M`: transfer bundle with `put` to `<M home>/.bunshin-update.tgz`, then start `<launcher> update --bundle <that>` as a job (`job_start`) and follow it with `job_output`; requires `transfer`+`write`+`run`, on Windows also `admin`. The launcher is addressed by path: POSIX `${BUNSHIN_ROOT:-$HOME/.local/share/bunshin}/bin/bunshin` (PATH as fallback), Windows `<root>\bin\bunshin.cmd` with root = `$env:BUNSHIN_ROOT`, else `%ProgramData%\bunshin`.
- `features.autoUpdate` (off by default; `src/ops/autoupdate.js`): triggered when an `mcp` session starts on the gate and shortly after a gateway starts. At most once a day it compares the install stamp with the latest commit of `main` and starts `bunshin update --auto` detached. Only an installed copy (`<ROOT>/app` with a stamp) updates itself. State `GATE/update-state.json` (under `GATE/update-state.lock`), output `GATE/logs/update.log`. Not on Windows: an update there replaces admin-only files and must stop and rebuild the helper; use `bunshin update` in an elevated terminal or `update --machine`.
- `bunshin backup FILE [--with-keys]`: gzip JSON `{version, created, files:{relpath: base64}}` of client home (without `keys/` unless `--with-keys`) and gate data (without logs). With keys the file is encrypted (scrypt + aes-256-gcm with the management passphrase). `restore` is the reverse (asks before overwriting). Runtime state is neither backed up nor restored: gate `logs/`, `jobs/`, `runs/`, `confirm/`, `confirm-grants.json`, `desktop-verified.json`, `desktop-run-level.json`, `update-state.json`, `install-state.json`, lock files, `*.bunshin-part` and `*.bunshin-part.meta`; a backup that contains them has them reported as `skipped`.

---

## 15. Tests (`test/*.test.js`, `node --test`)

- Unit: policy (decide, paths, protection, presets, expiry, Windows path normalization), authkeys (render/replace idempotent, expiry-time formatting, CRLF), keys (OpenSSH pubkey encoding matches `ssh-keygen -y`; fingerprint), agent (sign request verified by `ssh-keygen -Y check-novalidate` or by `crypto.verify`), b64arg, jsonl (ASCII-safety, partial lines), codec (gbk).
- Integration with local transport and a **fake engine** (`test/fixtures/fake-engine.mjs`: tiny MCP server with `read_file`, `write_file`, `start_process` echoing args) → gateway end-to-end: tools/list filtering by caps, deny paths, protected paths, confirm without helper → deny, suspend mid-session, transfer get/put with resume, run with timeout → run_output, jobs survive gate exit, manage methods + authorized_keys sync, pairing flow (pair create → join via local transport).
- Optional real-engine test when `BUNSHIN_TEST_ENGINE_DIR` is set.
- `npm test` must pass on Linux; Windows-only pieces are tested on a real Windows machine.

---

## 16. Version

`src/core/version.js` exports `VERSION = '0.1.0'` and `ENGINE = { pkg: '@wonderwhy-er/desktop-commander', version: '0.3.4' }`.

---

## Deviations

- core (§8.2 ssh args): agent mode uses `-o IdentityAgent=SSH_AUTH_SOCK` + env `SSH_AUTH_SOCK=<sock>` + `-i <pub file>` (the agent writes `id-<n>.pub` into its 0700 temp dir; `agentPubFiles(sock)` finds them). Reason: with `IdentitiesOnly=yes` ssh ignores agent keys that do not match an `-i` file, and ssh's config parser unescapes `\\` in `-o` values, which would mangle a Windows pipe path. Key-file mode adds `-o IdentityAgent=none`; both modes add `-o PreferredAuthentications=publickey`. Values with whitespace are double-quoted (`UserKnownHostsFile="C:\Users\Alice Smith\..."`).
- core (§8.2 ControlMaster): used only for the ai key file (`HOME_B/cm/<40 hex>` since the review pass, see the `ssh (§8.2)` entry below; skipped when the path is too long for a socket). Never for admin/agent connections: a persistent admin-authenticated master socket would let anything running as the user send `manage` without the passphrase.
- core (§8.2 spawnMode): returns `Promise<{proc, routeIndex}>`; for ssh `proc` is a ChildProcess-like object (stdin/stdout/stderr, pid, kill(), exitCode, events spawn/exit/close plus `connected`(routeIndex)). Until the connection is confirmed (first stdout byte, or 12 s / 35 s with a jump host or relay) stdin is recorded (1 MB, then backpressure) and replayed when ssh exits 255 with no stdout and the next route is tried. A route that worked in this process within 60 s is used without the window. Options: `noFallback`, `routeIndex`, `connectWindowMs`, local-transport `pair:<token>` (spawns `gate --pair`), `machine.local.env` / `machine.local.root` extras.
- core (§3.1): `renderBlock(peers, pairs, {forcedCommandBase, now})` — base defaults to `forcedCommand('')` = `<launcher> gate`. Pair records (`pair/<token>.json`) must carry `publicLine` (the ephemeral public key) so the block can render the pairing line. `BUNSHIN_AUTHORIZED_KEYS` overrides the target file (tests). Windows in-place write uses open `r+` + truncate (never CREATE_ALWAYS).
- core (§4.2): `upsertPeer` rejects a key already used by another peer (OpenSSH would use whichever line comes first) and identical ai/admin keys; `caps` may be a preset name.
- core (§4.4): `checkPath` also denies `write` to an ancestor of a protected path (e.g. moving `~`), resolves symlinks when evaluating for the running OS (`resolveLinks:false` to disable), and on Windows strips `\\?\` prefixes, `:stream` suffixes and trailing dots/spaces of components. When `os` is the running OS, the actual `gateDir()`, `homeDir()` (and Windows `runDir()`) are protected too. `features.protectAllow` exempts paths inside it. Extra exports: `effectiveCaps`, `capApplies`, `isProtected`, `timeMs`, `MODES`, `PRESETS`.
- core (§2.1): `launcherPath()` = `BUNSHIN_LAUNCHER`, else installed `ROOT/bin/bunshin(.cmd)` if it exists, else the checkout's dev launcher `bin/bunshin(.cmd)`. `nodePath()` honors `BUNSHIN_NODE` only when it is an absolute existing path. `appDir()` is the directory containing this code.
- core: `loadGate()` / `loadConfig()` throw (`code` `ENOGATE` / `ENOCLIENT`) when not initialized; pass `{optional:true}` to get `null`. `readJson` throws `EBADJSON` on corrupt files instead of returning the fallback.
- core (§8.1): `lineReader` skips empty lines and delivers a final unterminated line at EOF; `readFirstLine(stream)` reads a header line and leaves the rest of the stream unread (for `get`). `JsonRpcPeer` emits `stray` for non-JSON-RPC lines (e.g. the gate's `{"ok":false,"error":...}`), has `closeOnEnd` option and `setFallbackNotificationHandler`.
- core (§5.8): `decodeOutput` also detects UTF-16LE (BOM or zero-byte heuristic; e.g. `wsl.exe` output).
- core (§3.2): `generateAiKey` falls back to a built-in OpenSSH private key writer when `ssh-keygen` is missing (`decodeOpenSshPrivate` reads it back).
- tests: `/tmp` may be mounted `noexec`, so the fake ssh used by transport tests is the executable `test/fixtures/fake-ssh.mjs` (`#!/usr/bin/env node`), selected with `BUNSHIN_SSH`. `test/fixtures/tmpenv.mjs` sets HOME/USERPROFILE/BUNSHIN_* to a temp tree.
- core review (§8.2 ssh args, supersedes the agent-mode part of the first core bullet): on POSIX, agent mode passes `-o IdentityAgent=<sock>` (as §3.3 says) and leaves the environment's `SSH_AUTH_SOCK` alone, so a `-J` jump host still authenticates with the user's own agent; Windows keeps `IdentityAgent=SSH_AUTH_SOCK` + env (a jump host there sees the bunshin agent). Path-valued `-o` options are written for ssh's config parser: `%` → `%%` (also in `-i` paths), double quotes when the value contains whitespace or `'`/`"`, forward slashes on Windows (the parser collapses `\\`). Verified against OpenSSH 9.6 (`ssh -G`, and `test/core-ssh-real.test.js` with a throwaway sshd, opt-in via `BUNSHIN_TEST_SSHD=/usr/sbin/sshd`).
- core review (§8.2 route selection): a route that worked in this process within 60 s is no longer "confirmed" up front: stdin is still recorded (without the 1 MB hold; recording just stops past 1 MB) so a dead remembered route falls back to the next one, and any ssh exit 255 drops the route from the in-process cache. Previously a route that died kept being used, without fallback, for as long as calls kept coming.
- core review (§2.1 forcedCommand): the launcher is quoted for the shell sshd runs it with: single quotes on POSIX (`sh -c`; `$`, backticks and `\` stay literal), double quotes on Windows; quoting only when the path has characters outside a safe set. New export `shellQuotePath(path, os)`; control characters are refused. `renderBlock` refuses a forced-command base containing control characters and also accepts the DESIGN option name `forcedCommand` as an alias of `forcedCommandBase` (same for `syncAuthorizedKeys`).
- core review (§3.1, §4.2 expiry): new export `isExpired(v, now)` in policy.js. An `expires` / `until[cap]` value that cannot be parsed (or `0`) counts as expired: `decide` denies and `renderBlock` emits no line (fail closed). Pairing records without a valid `expires` get no line. `listPairs()` ignores a record whose `token` differs from its file name.
- core review (§3.1 replaceBlock / Windows in-place write): block markers are found even behind a UTF-8 BOM or leading/trailing blanks (an editor re-save no longer produces a second block next to a stale one). `writeInPlace(file, text)` is exported and writes the new bytes first, then truncates, so the file is never momentarily empty.
- core review (§4.4 Windows paths): `checkPath` refuses device-namespace paths (`\\?\Volume{..}`, `\\?\GLOBALROOT`, `\\.\PhysicalDrive0`, pipes; `\??\` is treated as `\\?\`), and evaluates administrative shares (`\\<any host>\C$\x`, `\\<host>\ADMIN$\x`) also as their local path (`C:\x`, `%SystemRoot%\x`), so protected paths cannot be reached through `\\localhost\C$`.
- core review (§5.1 b64arg): `decodeArg` rejects non-canonical base64url (Node's decoder silently ignores a stray 4n+1th character and non-zero padding bits) and invalid UTF-8; pairing `decodeCode` uses it too. `encodeArg(undefined)` throws.
- core review (§5.8): the BOM-less UTF-16LE heuristic of `decodeOutput` applies only to `os:'windows'` (NUL-separated UTF-8 such as `find -print0` output matched it).
- core review (§8.1): `readFirstLine` resolves (partial line or `null`) when the stream had already ended, is destroyed, or closes without `end`, instead of hanging.
- core review (§11 dispatcher): before forcing `process.exit` for a non-zero exit code, `bin/bunshin.mjs` waits until stdout/stderr have drained (previously a large piped output, e.g. `bunshin run` whose command failed, was cut to 64 KB). Route `user` values may not contain `/` (`<user>@<host>` must never read as an `ssh://` URI).
- gateway (§8.4 local transport): env `BUNSHIN_GATE_SCRIPT=<file.mjs>` makes the gateway's transport wrapper (`spawnGate` in `src/gateway/conn.js`) run that script as `node <file> gate --peer P --key K` (same env as the core local transport) for `transport:"local"` machines. Tests use it to run `test/fixtures/stub-gate.mjs`; `test/gateway-realgate.test.js` (part of the normal suite, skipped on Windows) runs the same flows against the real gate. `test/fixtures/loop-ssh.mjs` (a loopback `ssh` selected with `BUNSHIN_SSH`) runs the gate locally so the gateway is also tested over core's ssh transport (route fallback, replay).
- gateway (§8.3 errors): connection failures are `Cannot reach <m> (<reason>). Attempt <n>.`; from the 3rd failure in a row the text adds the fallback rule (use desktop-commander-remote, tell the user). The consecutive-failure counter is per machine and shared by all tools (MCP calls, transfer, forward). A gate refusal before the session starts (`{"ok":false,"error"}` line, e.g. unknown or suspended peer) is relayed as-is and not counted. Everything else that prevents a session (ssh exit 255, `bunshin` missing on the target, init timeout) counts as a connection failure. A session dying mid-call gives `Connection to <m> lost (<reason>). The next call reconnects.` Missing/unknown `machine` → isError result listing the known ids; an unknown tool name → JSON-RPC error -32602. A raw-stream mode's JSON error line on stderr (gate `tcp`) is unwrapped to its `error` text.
- gateway (§8.3 retry): only tools with `readOnlyHint` that do not depend on per-process state are retried after a reconnect; `run_output`, `read_process_output`, `get_more_search_results`, `list_sessions`, `list_searches` are not (their ids die with the gate process). Catalog method `isRetrySafe(name)`.
- gateway (§8.3 catalog): native schemas come from `src/gate/tools-native.js` export `NATIVE_TOOL_SCHEMAS`, or `NATIVE_TOOLS` (the name the gate uses); `FALLBACK_NATIVE_TOOLS` in catalog.js otherwise. Gateway tools are prefixed `[bunshin] ` too; a native tool can never shadow a gateway tool. `_meta` of a `tools/call` is passed to the gate and the gate's `notifications/progress` are relayed (the token is the client's). Hello results are cached 60 s, failures 10 s. Supported client protocol versions: 2024-11-05, 2025-03-26, 2025-06-18, 2025-11-25 (else 2025-06-18).
- gateway (§8.5 transfer semantics): a file copied onto an existing directory, or onto a path ending in `/` or `\`, goes inside it. A directory's contents are copied into the destination directory (created if missing; rsync `src/ dst` style, so repeated `sync` runs do not nest). Directory copies skip (and report) existing files unless `overwrite` or `sync` (sync replaces files whose size or mtime differ, ±2 s); a single existing file without `overwrite` is an error. Resume needs `partSize` < size and, when the destination reports `partMtime`, a part mtime within 2 s of the source mtime (the local side stamps incomplete parts with the source mtime, like the gate). Verify: a fresh copy compares the sha256 computed in transit with put's `sha256` (no extra calls); a resumed copy calls `hash` on both sides (≤ 2 GB); a mismatch after a resume redoes the copy from offset 0 once. `mtime` values sent in `put` are epoch ms. Source `*.bunshin-part` files are skipped; empty source directories are created on a remote target with the engine tool `create_directory`; up to 4 files are copied in parallel. Every `put` is spawned with `connectWindowMs: 3000` (put writes no stdout until it ends, so the ssh transport would otherwise hold stdin at 1 MB for 12 s when the route was not used in the last minute).
- gateway (§8.3 forward): `ForwardManager.start({machine, remotePort, localPort})` accepts a machine id or object and first checks with `hello` that the machine is reachable and does not deny `forward`. `list()` also reports connection and byte counts and the last error.
- gateway (§10 doctor): `runDoctor({machineId})` with a machine id runs only that machine's checks. The telemetry line checks that the installed gate's `src/gate/engine.js` sets both switches; the engine start probe spawns the engine itself with the same env (`engineEnv` in doctor.js). Machine checks: `hello` (15 s, route + ms), version, caps, engine version, desktop (Windows), `status` warnings. MCP registration: Claude Code via `~/.claude.json` `mcpServers.bunshin` (read only), Codex via the managed block.
- cli (§11 mcp register): on Windows the gateway is registered as `<node> <app>\bin\bunshin.mjs gateway` with env `BUNSHIN_ROOT` (MCP clients spawn without a shell and cannot start a `.cmd`); POSIX registers `<launcher> gateway`. Claude: `claude mcp add --scope user bunshin [-e K=V] -- <cmd> <args>`. Without `--claude`/`--codex` the clients found on the machine are handled. Codex paths honor `CODEX_HOME`, Claude paths `CLAUDE_CONFIG_DIR`. Overrides for tests: `BUNSHIN_CLAUDE_BIN` (a `.js`/`.mjs` runs with node), `BUNSHIN_CLAUDE_JSON`, `BUNSHIN_CLAUDE_MD`, `BUNSHIN_AGENTS_MD`, `BUNSHIN_CODEX_CONFIG`. Markdown block markers: `<!-- >>> bunshin >>> -->` / `<!-- <<< bunshin <<< -->`. A `[mcp_servers.bunshin]` table outside the managed block is left alone (error, exit 1) instead of creating an invalid duplicate. `unregister` also removes the instruction blocks.
- cli (§11 client commands): `machine add|set` take `--route [user@]host[:port]` (repeatable; IPv6 as `[addr]:port`), `--notes`, and `--accept-new` (ssh-keyscan, override `BUNSHIN_SSH_KEYSCAN`; refused for jump routes). `run` writes the `exit=` line to stderr, the output to stdout, and exits with the remote exit code; options `--timeout --cwd --shell --session`. `hello`, `status`, `doctor` and `machine list` take `--json`. `cp` also takes `--overwrite` and `--no-verify`.
- ui (§12 security): the Host/Origin checks apply to static files too (only the token is skipped for them; static files are a fixed whitelist: `/`, `/index.html`, `/app.js`, `/style.css`, `/i18n.js`, served with a strict CSP: no inline script or style, `connect-src 'self'`). The token-or-not decision uses the URL-normalized path, so `/x/../api/...` also needs the token. A request with a wrong token, Host or Origin does not reset the 10-minute idle timer; a request in flight (e.g. a push stream) keeps the server alive. (Superseded by the redesign: see §12 for the current behaviour.)
- ui (§12 API extras): `GET /api/state` also returns `initialized, hasAdminKey, lockAt, lockMs, idleMs, os`. Added `POST /api/heartbeat`, `POST /api/lock`, `POST /api/backup` (`ops/backup.js` without keys, returned as a `.json.gz` download; the 设置 page's 「下载备份」), `DELETE /api/forwards/:localPort`. `GET /api/machines` takes `?live=0` (no hello/status) and `?id=<machine>` (one machine); each entry has `live:{online, ok, hello, status, error, statusError, ms, route, lastSeen}`, `self` (= this master), and no `local` field (test transport details). `GET /api/known-peers` also returns `seenOn` per identity and per-machine `errors` (unreachable machines do not fail the call). `POST /api/pair {ttlSec 60..86400}` → `{code, commands, expires}`.
- ui (§12 status codes): JSON errors are `{error, code}`; 401 bad token, 403 bad Host/Origin or wrong passphrase (after a 0.5 s delay, attempts serialized), 423 locked (the page shows the lock screen and retries), 400 bad input or a gate refusal (`code:"rejected"`, the gate's message), 502 unreachable, 504 timeout, 409 machine id already exists (push), 501 when an optional module (push/pair/forward/backup) is missing from the build. Those modules are imported lazily.
- ui (§12 push): the stream is `text/plain` progress lines ending with one `@@done {json}` or `@@error {json}` line. The UI always sends `caps:"full+manage"` (in `ops/push.js` `caps` is the master's own caps on the new machine; without manage it could not be managed from the UI), so the push form has no caps choice; 「同时给这些访问者权限」 offers only peers of the master's own gate (`grants` are resolved there).
- ui (§12 suspend-all): `POST /api/machines/:id/suspend-all {includeSelfAi}` suspends every peer except this master's own peer(s) on that machine (otherwise nobody could resume the rest from the UI). With `includeSelfAi:true` the master's own peer additionally gets an already-expired `until` on every cap except `manage` (cut its AI access; undone by clearing 有效期 in 权限). Returns `{count, kept, selfAiCut}`.
- ui (§12 last manager): `PUT …/peers/:peer {…, force:true}` and `DELETE …/peers/:peer?force=1` pass `force:true` to the gate. When the gate refuses a change that would leave nobody able to manage the machine, the page explains the consequence and retries with force only after a second confirmation.
- ui (§12 权限 page): cell changes are staged and saved together with a 保存 bar (cycling auto→confirm→deny never applies a more permissive mode on the way); leaving the page with unsaved changes asks first. Reducing this master's own `manage` asks for confirmation. 「添加访问者」 also accepts a pasted public key line (粘贴公钥 tab) besides known peers. The same staged editing is offered in the drawer that opens from 概览; the row's pause / resume acts at once (pause after a confirmation). (Superseded by the redesign: see §12 for the current behaviour.)
- ui (§11 `bunshin ui`): options `--port <n>`, `--no-open`, `--page machines|perms|logs|settings` (URL `#t=<token>&p=<page>`). The tokened URL is printed when no window was opened and on Linux; otherwise only the URL without the token. The page moves the token from the URL fragment into `sessionStorage` and clears the fragment. Exits 0 on SIGINT/SIGTERM or idle exit. Opening a window is refused for anything but a plain `http://127.0.0.1:<port>/…` URL (on Windows the fallback goes through `cmd start`). (Superseded by the redesign: see §12 for the current behaviour.)
- gate (§5.1 exit codes): 0 ok, 1 operation failed (e.g. `tcp` connect error, `put` incomplete), 2 bad command/argument (unknown mode, bad base64url/JSON, invalid `tcp` host/port), 3 denied (unknown/suspended/expired peer, wrong key kind, missing cap, gate not initialized). `hello` also returns `peer` (id, name) and `key` (`ai`/`admin`). The MCP session start and a manage session start are audited as tool `connect`; a failed entry check is audited too.
- gate (§5.2 transfer): every `mtime` is epoch milliseconds (`get` header, `stat`, `list` entries; `put` also accepts an ISO string or seconds). `stat` adds `partMtime`. An incomplete `put` (fewer bytes than `size`) keeps the part, stamps it with the source `mtime` (so a later resume can be matched), replies `{ok:false, error, partSize}` and exits 1; more bytes than `size` discards the part. `put` resume hashes the existing part prefix so `sha256` covers the whole file. `list` `rel` always uses `/`, returns `{ok, root, entries, skipped, truncated}`, does not follow symlinked directories, and checks symlinked files against the read rules. `hash` supports only `sha256`.
- gate (§5.2 tcp): errors are written as one JSON line `{"ok":false,"error"}` to **stderr** (stdout is the raw stream), exit 2 bad host/port, 3 denied, 1 connect failure. The audit entry records `bytesIn`/`bytesOut`.
- gate (§5.3 protected paths): the engine's own state dir `~/.claude-server-commander` is protected at the gate layer (added to `protectExtra` when checking): the engine writes every tool call with its arguments to `claude_tool_call.log` there, which would let one peer read another peer's calls. Engine results of `list_directory`, `start_search` and `get_more_search_results` are filtered: rows under protected or not-allowed read paths are removed and a note `[bunshin: N entries in protected or disallowed paths hidden]` is added (the engine searches/lists below an allowed root without knowing our rules).
- gate (§5.4 run): a run still going at `timeout_s` returns text `status=running id=<id> (<ms> ms so far)` plus the output so far and a hint to call `run_output` (not a JSON object). stderr is capped separately at 8 KB head + 24 KB tail. Full output is written to `GATE/runs/<id>.log`, kept only when truncated or still running (deleted after 3 days). Windows `powershell` adds `-ExecutionPolicy Bypass`; `cmd` runs as `cmd /d /s /c "chcp 65001>nul & <cmd>"` (verbatim arguments). On POSIX `shell:"cmd"` is an error and `powershell` uses `pwsh`.
- gate (§5.4 jobs): POSIX jobs are spawned detached (own session, `setsid` semantics) as `/bin/sh -c '"$0" "$@"; …'` writing `exit.json` (`{code, ended}`) atomically. Job ids are `YYYYMMDD-HHMMSS-xxxx`; `job_list` sorts by start time in ms. `job_stop` kills the process group and writes `exit.json` `{code:null, stopped:true}`. Windows jobs are started through WMI `Win32_Process.Create` (via `Invoke-CimMethod`) instead of `Start-Process`, so they leave the sshd job object and survive the session (untested on Windows yet). Job-finish notifications were added later (`gate (§5.4 jobs, review)` below).
- gate (§5.4 native tools): `notify` is listed only on Windows. `notes_get` and `status` need no cap (any peer, like `hello`); `notes_set` append writes `- YYYY-MM-DD: <text>`. `mcp-session.js` exports `gateToolCatalog()` (engine snapshot minus hidden + native tools) for a static list.
- gate (§5.5 manage results): `peers.upsert {peer, force?}` and `peers.remove {id, force?}` refuse a change that leaves no non-suspended peer with `manage` (or removes the caller as the last manager) unless `force:true`. Results: `peers.suspendAll` → `{count}` (now `{count, kept}`, see `gate (§5.5 manage, review)` below), `peers.remove` / `pair.cancel` → `{ok:true}`, `notes.get` → `{content}`, `notes.set` → `{ok:true}`, `logs.query` → array. `pair.create {ttlSec 60..604800, caps?}` also returns `expiresEpoch`. Every manage call re-checks the caller (losing `manage` mid-session ends it with exit 3); mutations are audited, reads are not.
- gate (§9.2 `--pair`): a pairing record with `caps` other than `none` also adds the joining machine as a peer with those caps. The token is locked (`pair/<token>.lock`) while handled; joining with the master's own machine id is refused. Routes from the join info are ordered LAN first, Tailscale last, deduplicated (`routesFromAddresses`).
- gate (§7 desktop client): tests can enable the desktop helper client off Windows with env `BUNSHIN_DESKTOP_ANY_OS=1` (rendezvous files `RUN/desktop-*.json`); without a helper, confirm is denied with the documented message.
- cli (§11 peer): `peer add` without `--caps` grants nothing (caps `none`, with a hint) and refuses an existing id; `peer show ID` prints the record as JSON; keys may be given as `@file.pub`; `peer set` also takes `--until cap=dur|none`, `--read-paths`, `--write-paths`, `--note`, and `--ai-key/--admin-key none`. Every peer change is audited as `{peer:"local", key:"cli", mode:"cli", tool:"peer.<sub>"}`.
- ops (§11 init): `bunshin init` also takes `--no-admin` (config + ai key only, no admin key; installers use it when no passphrase can be asked; a later `init` adds the admin key and keeps the ai key), `--self [--ssh-port N]` (installers, §13.2 step 9: adds this machine to its own machines.json with route `127.0.0.1:<port>` and the local sshd host key, and when the gate is initialized its own keys as a `full+manage` peer + sync) and `--json`. Local sshd port / host key are read from `sshd_config` (first `Port` before `Match`, `Include` followed) and `ssh_host_ed25519_key.pub`; overrides `BUNSHIN_SSHD_PORT`, `BUNSHIN_SSHD_HOST_KEY` (path of a `.pub`).
- ops (§13.1 install.sh): launchers are invoked as `sh <launcher>` (ROOT may be on a noexec mount). Both launchers carry the marker line `# bunshin launcher (written by install.sh)`; an existing `~/.local/bin/bunshin` without it is left alone, and uninstall removes the file only when it has it. Launchers pin `BUNSHIN_ROOT`, `BUNSHIN_NODE`, and those of `BUNSHIN_HOME/GATE_DIR/ENGINE_DIR/RUN_DIR` that were set at install time (applied only when unset at run time). The app gets `ROOT/app/.bunshin-stamp.json` `{version, source:'dir'|'bundle'|'github', commit, installed}` (read by update); the previous app stays in `ROOT/app.prev`. Without a passphrase source (`--passphrase-env`, `BUNSHIN_PASSPHRASE`, a terminal or `/dev/tty`) init runs with `--no-admin` and the summary says so. An engine install failure is a warning. The GitHub download pins the latest `main` commit when the API answers. Node is not downloaded for musl.
- ops (§13.2 install.ps1): the file is ASCII-only (Chinese messages are `\uXXXX` escapes inside `T '...'` literals, decoded at run time) because `irm | iex` breaks on a UTF-8 BOM and `-File` without a BOM decodes with the ANSI code page. Extra params `-EngineFrom TGZ`, `-PassphraseEnv VAR` (env vars do not cross UAC elevation: missing → prompt), `-Relaunched` (internal). `bin\bunshin.cmd` has an extra `rem` marker line. `data\install-state.json` = `{version:1, installed, updated, user, appVersion, sshd:{capabilityInstalled, configBackup, configCreated, configChanged, port, startupTypeBefore}, firewallRule, scheduledTask, shortcut, nodeInstalled, authorizedKeysCreated}`. sshd: an existing config is kept unless `-SshPort`/`-KeyOnly`, or sshd is stopped and another program holds its port (→ 2222); a failed sshd (re)start rolls the config change back. An existing `bunshin-sshd` rule is updated (port, `-AllowFrom`). `ROOT\run` grants Users `(WD)` on the directory only (the helper's rendezvous files carry their own protected DACL). Task `bunshin-desktop` runs `bunshin-desktop.exe --root ROOT` for the console user (`Win32_ComputerSystem.UserName`), RunLevel Highest with `-DesktopElevated` (which also sets `features.desktopElevated`) or when that feature is already on. Without a helper build the shortcut targets `bunshin.cmd ui`. The second init call is `init --self --ssh-port <port> --no-admin`. ROOT\bin was not added to PATH in v0.1; it is now (§13.2).
- ops (§13.3 uninstall): `bunshin uninstall [--keep-data] [--yes] [--json]` refuses without a terminal unless `--yes`. Directories are removed only when they carry bunshin markers. The authorized_keys file loses only the managed block and is deleted only when then empty and created by the installer (`authorizedKeysCreated`). An OpenSSH capability that install.ps1 added is stopped and set to Manual, not removed. On Windows `--keep-data` keeps `ROOT\data`, and files still locked (the running `node.exe`) are removed by a detached `cmd /c` after exit. `install/uninstall.ps1 [-KeepData] [-Yes]` runs `node ROOT\app\bin\bunshin.mjs uninstall --yes` directly (not through `bunshin.cmd` inside ROOT) after its own confirmation; when the app is gone it removes the task, shortcut and the recorded firewall rule itself.
- ops (§9.1 push): `--caps` (default `full+manage`) is what the pushing machine gets on the target. `--grant` peers are looked up in this machine's own keys / local gate peers, else (UI, admin agent unlocked) in `peers.list` of the managed machines; an unknown peer is an error. Remote paths honor the target account's `BUNSHIN_ROOT` (`${BUNSHIN_ROOT:-$HOME/.local/share/bunshin}`); the remote install runs `install.sh --bundle … --gate --no-mcp --yes --id ID [--name N]` with stdin closed, so no admin key is created there. Bundle excludes also `.dev` and `node_modules`. Re-pushing an id keeps its other routes (the new one first). Without `--name` a new entry takes the target's `hello` name. Progress lines `[n/6]`.
- ops (§9.2 pairing): `createPair({ttlSec, passphrase, agentSock, now})` also returns `via:'local'|'manage'` and `commands.join` (`bunshin pair join <code>`); TTL 60 s … 7 d, default 10 min; local mode initializes the gate when missing; manage mode needs the admin passphrase (`--passphrase-env`) or an agent. `joinPair(code, {onProgress, masterOverride, timeoutMs})` returns `{masterId, masterName, machineId}`, refuses a code made by the same machine id, and pins the master's host key from the code in a temporary known_hosts (alias `bunshin-<masterId>`).
- ops (§11 engine): `bunshin engine install [--from TGZ] [--force] [--json]` skips when the installed engine already checks OK, installs into a staging dir and swaps it in only after `checkEngine` passes; npm = `npm-cli.js` next to node (override `BUNSHIN_NPM`), with `PUPPETEER_SKIP_DOWNLOAD=1`; since the review pass `npm ci` from the shipped lockfile (§6). `checkEngine()` also returns `{names, missing, ms, error}`; ok = pinned version + every tool of `engine/dc-tools-0.3.4.json`. `engine check` exits 1 when not ok.
- ops (§14 bundle / update): `makeBundle(outFile, {srcDir, prefix})` returns `{file, size, sha256, version}`; entries live under `bunshin-<version>/`; nested `.git`/`node_modules` and non-regular files are skipped; tar = `BUNSHIN_TAR`, else system `tar` (`%SystemRoot%\System32\tar.exe` on Windows). `bunshin update [--bundle TGZ | --machine M | --rollback] [--no-engine] [--json]`: default source is the tarball of the latest `main` commit (override `BUNSHIN_UPDATE_URL`); `--rollback` swaps `app.prev` back. `--machine` uploads with `put` (sha256 checked) and runs `${BUNSHIN_ROOT:-$HOME/.local/share/bunshin}/bin/bunshin update --bundle …` via `sh`, or on Windows `<root>\bin\bunshin.cmd update --bundle …` (root = `$env:BUNSHIN_ROOT`, else `%ProgramData%\bunshin`); since the review pass it runs as a job (§14). Windows helper rebuild = `desktop\build.ps1 -OutDir <app>\desktop` + `schtasks /Run /TN bunshin-desktop`. On Windows, update and rollback first copy `bunshin-desktop.exe` (and `bunshin.ico`) of the moved-aside app (`app.prev\desktop`) into the new app when it has none (a bundle from GitHub or from a non-Windows machine carries no exe), so a failed build still leaves a helper for the scheduled task to start; a successful build replaces it.
- ops (§14 backup): file = gzip JSON `{format:'bunshin-backup', version:1, created, bunshin, withKeys, files:{"home/<rel>"|"gate/<rel>": base64}}`; with `--with-keys` the payload is encrypted: `{format, version, created, withKeys:true, encrypted:{kdf:{name:'scrypt', N:32768, r:8, p:1, salt}, cipher:{name:'aes-256-gcm', iv, tag}, data}}`, and the passphrase is first checked against `admin.pem`. Not backed up: client `logs/`, `cm/` (and `keys/` without `--with-keys`); gate `logs/`, `jobs/`, `install-state.json`; `*.tmp`, `*.bunshin-part`. `restore FILE [--yes] [--passphrase-env VAR]` lists conflicts and asks (no terminal → needs `--yes`), restores private modes / key ACLs and re-syncs authorized_keys when gate files were written.
- desktop (§7 build): `desktop/build.ps1 -OutDir DIR` adds `/platform:anycpu /codepage:65001 /r:Accessibility.dll` to the DESIGN csc command (Accessibility: the confirm buttons' accessibility object implements IAccessible) (the source also carries a UTF-8 BOM), compiles under a temporary name and swaps it in; a running `bunshin-desktop.exe` is renamed aside (`bunshin-desktop.old-*.exe`, removed by a later build). Prints the exe path. Extra parameters `-Extra/-Main/-Name/-Target` are for the Windows self-test (`test/desktop/SelfTest.cs`).
- desktop (§7 command line): `--root` / `--run-dir` default to `BUNSHIN_ROOT` / `BUNSHIN_RUN_DIR` (as in platform.js) before `%ProgramData%\bunshin` / `ROOT\run`; extra `--log FILE` (diagnostics only, never secrets or content). Exit codes: 0 ok or already running, 2 bad arguments, 3 startup failed.
- desktop (§7 rendezvous): the file is created in place with `FileMode.CreateNew` and its final DACL (never readable by non-admins even briefly; no temp file + rename). Besides SYSTEM + Administrators (protected) the DACL has OWNER RIGHTS (S-1-3-4): Delete|ReadAttributes|Synchronize, which removes the owner's implicit READ_CONTROL/WRITE_DAC: the non-elevated owner can delete it on exit but can neither read the token nor re-grant itself access. If `desktop-<sid>.json` cannot be replaced (e.g. an elevated instance owned it), `desktop-<sid>-<pid>.json` is used. Readers need no special share mode. The file is deleted on tray exit, WM_ENDSESSION and WM_CLOSE to a hidden helper window (`taskkill /PID` without `/F` usually, not always, reaches one); a forced kill leaves it for the next start to replace.
- desktop (§7 protocol): requests on one connection run concurrently, so responses may be out of order (match by `id`); the first request must arrive within 15 s; max line 16 MB; a malformed line closes the connection like a wrong token; output JSON is ASCII-safe; when the client half-closes, in-flight requests are still answered. Extra result fields: `ping.pid`, `ping.tray`, `monitors[].name`, `screenshot.cursor`, `run.ms`; `clipboard_set` → `{ok:true}`; `notify` → `{shown}` (false without tray); `activity` → `{}`.
- desktop (§7 screenshot / input): `region` is in virtual-screen pixels, wins over `monitor` and is clipped to the screen. `input` is refused while a confirm request is pending; points are validated against the monitors; moves are verified with GetCursorPos and corrected with SetCursorPos; `type` sends `\n` as Enter and `\t` as Tab; `wait` is clamped to 10000 ms; `launch.args` may be a string or an array; errors read `Action <i> (<type>) failed: <reason> <n> of <m> action(s) were done.`
- desktop (§7 confirm): the dialog is topmost but shown without activation; the allow buttons are mouse-only (not focusable), armed after 0.8 s, and ignore clicks flagged LLMHF_INJECTED (WH_MOUSE_LL hook installed only while a dialog is open), so `input` or a desktop-session script cannot approve a request (remote-control tools that inject input cannot either; mstsc can). Closing the dialog = `deny`.
- desktop (§7 run): PowerShell runs with `-NoProfile -NonInteractive -EncodedCommand <prefix + command>`; PowerShell 5.1 then writes its error stream as CLIXML even with `-OutputFormat Text` (verified), so the helper converts it back to plain text (raw stderr text kept, Error/Warning/Verbose/Debug/Information strings kept, warnings prefixed `WARNING: `, progress dropped). Timeout → process tree killed, `exitCode:-1`, `timedOut:true`. stdout/stderr capped at 8 MB each. Non-UTF-8 output is decoded with the ANSI code page.
- integration (§5.3 protected paths): `~/.claude-server-commander` (Windows `%USERPROFILE%\.claude-server-commander`) is now one of core's default protected paths in `policy.js`, not added by the gate. This replaces the gate bullet above.
- integration (§5.3 engine): the engine is started as `node --import <src/gate/engine-watchdog.js URL> <entry> --no-onboarding` through `engineCommand()` / `spawnEngine()` in `src/gate/engine.js`. Doctor and `engine install` use the same function. The preloaded watchdog checks every 2 s whether its parent gate is gone (POSIX: ppid changed; Windows: `process.kill(ppid, 0)` fails). If so, it kills its own process group (Windows: `taskkill /T /F` on itself), so a gate killed with SIGKILL never leaves an orphan engine.
- integration (§7 desktop client): a rendezvous record is used only when the helper's port is owned by the record's pid AND that process's image passes `judgeHelper` (since the review pass: directly in `ROOT\app\desktop`, named `bunshin-desktop.exe` or `bunshin-desktop.old-<14 digits>-<4 hex>.exe`, owned by the recorded user; §7). On Windows this is probed with `Get-NetTCPConnection` + `Win32_Process` (untested on Windows yet). Verified records are cached in `GATE/desktop-verified.json` (at most 8 entries) so the probe runs once per helper instance. Off Windows (tests with `BUNSHIN_DESKTOP_ANY_OS=1`) no probe runs unless one is injected with `setHelperProbe`.
- integration (§5.2 put / §8.5 transfer): `put {path, dir:true}` creates a directory (mkdir -p) with the same path and write checks as a file put. Its reply is `{ok:true, created}`; a non-directory at the path fails with exit 1. The gateway's directory transfer uses it for remote directories (including empty ones) instead of a `callTool` hook on the engine. `RemoteEnd(machine, path)` lost its `callTool` option.
- integration (§8.3 catalog): the gateway imports `engineToolDefs()`, `HIDDEN_ENGINE_TOOLS` and `NATIVE_TOOLS` from the gate modules, so the static catalog is the gate's own list. A test compares it with `gateToolCatalog()`. `FALLBACK_NATIVE_TOOLS` and `NATIVE_TOOL_SCHEMAS` are gone. This replaces the first sentence of the gateway catalog bullet above.
- integration (§10 doctor): doctor uses the shared helpers. The telemetry line checks `engineEnv()` itself (`DESKTOP_COMMANDER_DISABLE_TELEMETRY=1` and a `data:` `DC_FLAG_URL`). The engine probe uses `spawnEngine` + `killTree`, the engine version comes from `engineInfo()` and the desktop check from `findHelpers()`. Doctor has no private copy of `engineEnv` any more.
- integration (§9.2 pairing): `pairCreateLocal` in `src/ops/pair.js` calls the gate's `createPair({ttlSec, caps, now})` (it gained `now`) instead of writing the pairing record itself. The UI's feature validation calls the gate's `validateFeatures` (`src/gate/manage.js`).
- integration (§5.8 codec): `stripClixml` matches the stream names case-insensitively and adds the `WARNING: ` / `VERBOSE: ` / `DEBUG: ` prefixes, like the helper.
- integration (§6 engine snapshot): `engine/dc-tools-0.3.4.json` is generated by `node engine/snapshot.mjs [<engine dir>]`. The script runs the engine with a temporary HOME and cwd and replaces the host-specific "Running on …" part of `start_process`'s PATH_GUIDANCE (Docker mounts, container name) with a neutral sentence. It refuses to write the snapshot if the temp path, hostname or user name still appears. The committed snapshot was regenerated: only descriptions changed.
- integration (§5.3 lost access): when a peer loses access during an MCP session, the gate writes the reason as a final `{"ok":false,"error":...}` line before exiting with code 3. A gateway call sent while the session is exiting therefore fails with that reason (e.g. "… is suspended") instead of "Connection … lost". A connection made later is refused with the same text by the gate. Without an open ssh master connection, sshd refuses it instead: the key's authorized_keys line is gone, so the AI sees `Cannot reach … (Permission denied …)`.
- integration (§14 autoUpdate; replaced by `ops (§14 update, review)` below: one implementation in `src/ops/autoupdate.js`, state `GATE/update-state.json`, log `GATE/logs/update.log`, triggered from the gate and the gateway): `src/gateway/autoupdate.js`, started 30 s after the gateway starts, Linux/macOS only. It does nothing when the feature is off, when there is no install stamp, or when the code does not run from `<ROOT>/app` (a repo checkout). It checks at most once a day, recorded in `state.json` `autoUpdate.{checked,started,commit}`. When `main` has moved, it starts `<ROOT>/app/bin/bunshin.mjs update` detached, with output appended to `HOME_B/logs/update.log`. On Windows ROOT is admin-only and the gateway is not elevated, so updates there stay a manual `bunshin update` in an elevated shell.
- integration (§15 tests): `test/gateway-realgate.test.js` (gateway → real gate, fake engine) runs by default (not on Windows). `test/e2e-local.test.js` (gateway → local transport → real gate → real engine) runs when `BUNSHIN_TEST_ENGINE_DIR` is set. `test/e2e-sshd.test.js` (gateway → throwaway unprivileged sshd on 127.0.0.1 → forced command → real gate → real engine) runs when `BUNSHIN_TEST_SSHD` is also set.
- relay (added after v0.1 field test): new capability `relay` (between `forward` and `manage` in CAPS; part of preset `full`, which already allows `run` and so any outgoing connection). Gate `tcp` keeps `forward` for loopback hosts and needs `relay` for any other host (host names / IP literals only, 20 s connect timeout, override `BUNSHIN_TCP_CONNECT_TIMEOUT_MS`). Client routes take `via` (exclusive with `jump`; one level, a relay machine reached through a relay is refused). `machine add|set --via M`. Routes with `jump` or `via` use `ConnectTimeout=30`, a 35 s connect window, 45 s default `hello`/one-shot timeouts and 25 s for the gateway's `machines` hello. Reason: a jump host's own path to the target network can be much worse than that of a machine already inside it; relaying through the gate of a machine that is already a bunshin target avoids the bad path without an extra SSH login on the relay.
- ssh (ControlMaster, field test): never shared for Windows targets. Win32-OpenSSH's sshd (Windows 11, OpenSSH for Windows 9.5) runs every session of a multiplexed connection with the forced command's `SSH_ORIGINAL_COMMAND` of the first session: after a `tcp` relay session, `hello` and `mcp` sessions on the same master also ran `tcp` (seen in the gate audit log). Sharing stays on for linux/macos targets. Instead, a jump given as a plain ssh alias is turned into `ProxyCommand=ssh -o ControlMaster=auto -o ControlPath=HOME_B/cm/j/%C -o ControlPersist=60 -W [%h]:%p <alias>` (POSIX clients; `BUNSHIN_NO_JUMP_MUX=1` turns it off), so new connections to a Windows target skip the jump host's handshake. `-W` is a direct-tcpip channel, not a session, so the Windows quirk does not apply.
- ssh (stdin, field test): `RoutedProcess.stdin` used to destroy the child's stdin in its `destroy` hook, which Writable's autoDestroy also runs after a normal finish; on a slow link this dropped what node still buffered (uploads stopped at 128 KB). The child's stdin is now destroyed only on an error or before the writer finished. Regression test: `stdin buffered for a slow ssh is delivered in full after the writer finishes`.
- mcp register (field test): the Codex block also sets `tool_timeout_sec = 900` (Codex's default 60 s is shorter than `run`'s own timeout plus a relayed connection). Fallback texts name both official server names (`desktop-commander-remote` in Claude Code, `desktop-commander` in Codex).
- gate (§5.3 engine, review): PDF tools (`write_pdf`, and `write_file` / `edit_block` on a path that is a `.pdf` after normalization or resolution) need `run` besides `write` (and `read` when they modify a PDF; on Windows also `admin`, like every engine call that can start a process), because rendering runs a browser on caller-supplied HTML. `read_file` with `isUrl` is refused and `isUrl` is removed from the schema; directories are refused by `read_file` / `read_multiple_files`; `edit_block` needs `read` too. (S1-S5, S20, S24)
- gate (§6 engine, review): a resolve hook (`src/gate/engine-hooks.js`, registered by the watchdog preload) replaces `@puppeteer/browsers` for the engine's own code with a stub, so the engine cannot download a browser at run time. `engineEnv()` no longer sets `PUPPETEER_SKIP_DOWNLOAD`; only the engine install does. `status` reports a browser left in the engine's own download directory (`~/.claude-server-commander/puppeteer-cache`) by an earlier version, without deleting it; `~/.cache/puppeteer` is puppeteer's shared default cache, which other programs may use, so `status` does not report it (`doctor` only watches it for changes while the engine starts).
- gate (§4.4 policy, review): bunshin's own paths (`corePaths`, including the Node binary and `authorized_keys2`; on Windows all of `%ProgramData%\bunshin` and `%ProgramData%\ssh`) are always protected, and shell startup / autostart paths (`startupPaths`) are write-protected for peers whose `run` is not `auto`; both independent of `features.protect` and `protectAllow`. The sensitive default list grew (browsers incl. snap/flatpak, `.pgpass`, `.npmrc`, `.pypirc`, `.vault-token`, rclone, gcloud and GnuPG on Windows, `*.kdbx`, `~/.claude-server-commander-logs`).
- gate (§5.1 entry, review): forced commands carry `--fp <fingerprint>`; a gate reached through a line without it rewrites the block once (`GATE/authkeys-sync.lock`). Access is re-checked every 2 s in every mode (`BUNSHIN_WATCH_MS`); in `mcp` mode a `run` that turns to `deny` stops the running commands without ending the session; jobs survive revocation on purpose. A connection opened before the machine was updated to this version is bound to its key only after it reconnects. (S9)
- gate (§4.5 confirm, review): answers for one-shot modes are remembered in `GATE/confirm-grants.json` (allow: same `op`, 30 min idle, 12 h at most; session: 30 min; deny: 60 s; voided by any change of the peer). `mcp` mode keeps its in-process memory. A relay in confirm mode has to be approved within the outer ssh's 30 s connect limit; an answer given later is not remembered and the next attempt asks again.
- gate (§5.3 session, review): the idle timeout (120 s, `BUNSHIN_GATE_IDLE_MS`) starts only after the client pinged once, so older gateways are never timed out; one-shot and `tcp` modes have no in-band keepalive (ssh `ServerAliveInterval` covers them). The gateway pings every 30 s and drops a link silent for 90 s.
- gate (§5.4 jobs, review): a finish hook (`src/gate/job-finish.js`) completes `exit.json` with the real exit code and shows a desktop notification unless `features.notify` is false; the AI gets a one-line notice in its next result (only clients that ask for it in `initialize`: the gateway's MCP server does, the CLI does not). A job whose process identity cannot be verified is `unknown` and is neither stopped nor pruned; finished jobs are pruned after 14 days. On Linux with logind killing user processes, jobs start in a transient user scope.
- gate (§5.2 tcp, review): loopback is decided on the resolved address (any loopback spelling, `0.0.0.0`, `::`, the machine's own addresses = `forward`; other hosts = `relay`; both = refused), and the connection goes to the checked address. The mode is parsed before the peer checks so errors always go to stderr. `0.0.0.0/8` counts as local; IPv4-compatible IPv6 addresses other than `::` and `::1` are refused. The optional `halfClose` flag is honored only by a Linux/macOS gate (ignored on Windows). (S6, S22)
- gate (§5.5 manage, review): `peers.suspendAll {except?, includeSelf?}` keeps the caller unless `includeSelf` and replies `{count, kept}`; the CLI always names itself in `except` so an older gate keeps it too. `features.set` applies `desktopElevated` through `desktop/set-run-level.ps1` and saves nothing when that fails (`-32002`); the reply adds `features` and `applied`. `info` adds `featureSupport`. `pair.create` takes `kind` and validates every cap and mode. (S11, S15)
- desktop (§7 verification, review): only a helper image directly in `ROOT\app\desktop`, named `bunshin-desktop.exe` or the aside name `build.ps1` gives a running helper (`bunshin-desktop.old-<14 digits>-<4 hex>.exe`), owned by the recorded `userSid` (else the task principal), with the port owned by its pid, is accepted. A verification is reused for 60 s (CONTRACTS said 120 s) and only while its pid is alive and still owns `127.0.0.1:<port>` according to `netstat -ano -p TCP`; refusals are cached 60 s too. Residual: the pid's creation time cannot be checked without PowerShell, so for up to 60 s after the last full verification a process that got a dead helper's recycled pid and listens on its port would be accepted (it needs the genuine helper to die without removing its record and a pid collision on the listening process). (S13, S16, S17) Round 4 (NEW-one-shot-tray-window-halved): a process renews a still-valid verification every 20 s only for a connection it vouches for (opened within 10 s of its own probe); a connection taken over from another process's cache entry is probed once in the background first and closed when that probe refuses it, so the residual window does not grow, and for the `mcp` gate it shrinks (before, an `mcp` gate that connected to such a process kept using it for the whole session). One-shot `tcp` / `get` / `put` / `hash` look the helper up in the background (at most one PowerShell per 30 s per machine, `GATE/desktop-probe.stamp`).
- desktop (§7 confirm, review): an allow button counts only for a non-injected click after the pointer was moved onto it by hand (within 2 px of where the last hand move put it); moving or resizing the dialog re-arms the 0.8 s delay; touch or pen taps that Windows does not precede with a mouse move are refused (fail closed); `run` / `input` are refused (`confirm-pending:`) while a dialog is open. Limits that stay: a program already running elevated in the same session can forge input, and a pointer warp made while the person is still moving the mouse can be mistaken for a hand move. (S14)
- desktop (§7 lifetime, review): a `run` still in progress when its connection closes is killed; `ping.features` lists `confirm-guard`, `run-kill-on-close`, `input-budget`; `input.budgetMs`; `--write-icon FILE`. The gate restarts a missing helper with `schtasks /Run` (throttled by `GATE/desktop-restart.json`: 60 s after a start that worked, 10 min after one that failed); the task's own restart settings only retry a start that failed.
- ssh (§8.2, review): control sockets are `HOME_B/cm/<first 40 hex of sha256(machine id, key kind, route)>`; whenever bunshin does not share, it passes `ControlMaster=no`, `ControlPath=none`, `ControlPersist=no`. A plain alias jump shares its own master only on POSIX with jump sharing on; otherwise (Windows clients, `pair join`, a home path too long for a socket, `BUNSHIN_NO_JUMP_MUX=1`) it is passed as `-J <alias>`, so `BUNSHIN_NO_JUMP_MUX` now means "no shared jump master", not "no ProxyCommand". Timeouts are measured from the latest route attempt; a route that failed within 60 s is tried last. (S21, S23)
- integration (§8.2 identity): the gateway does not compare the gate's machine id with the id in the master's list (they may differ: the id in the list is chosen on the master); the pinned host key and the per-machine socket are the identity check. The naming rules of a transfer destination follow its real OS: `machine.os` when known, else the OS from its `hello`; when it stays unknown the Windows rules apply.
- gateway (§8.5 transfer, review): entries from listings are validated and contained (`safeRel`); a truncated listing fails the transfer; received bytes are cut at the expected size; `put` holds `<dest>.bunshin-part.lock` (`E_BUSY` for a second writer; the holder touches the lock at most every 15 s while data arrives, and a lock untouched for 120 s, or whose process is gone, is taken over, so an upload that received no data for 120 s loses its lock even while its process still runs); a cancelled call kills its children and keeps part files. (S19)
- ops (§9.2 pairing, review): a join never overwrites an existing machine with another host key or an existing peer with other keys (`E_CONFLICT`); the code is marked used (`<token>.used`, exclusive create) before any write, and stays used after a failure; the joiner writes the master's peer only after `ok`. Accessor codes (`k: 'a'`, `pair create --accessor`). `install.ps1 -ClientOnly` / `$cl=1` installs only the client part for an accessor. (S7, S8, S10)
- ops (§14 update, review): auto-update is one implementation (`src/ops/autoupdate.js`) triggered from the gate as well as the gateway; state in the gate directory; not on Windows (an update there replaces admin-only files and must rebuild the helper, and the only unattended elevated code is a gate inside the session being served). `ROOT/update.lock` makes update, rollback and `install.ps1` exclusive; `GATE/update-state.lock` makes two triggers start one update.
- ops (§6 engine, review): `npm ci` from the shipped lockfile (`engine/package-lock-0.3.4.json`, registry URLs and integrity on every entry); `bunshin-engine.json` records the lockfile hash and the engine state the install created. The engine needs Node 22.12; bunshin itself keeps starting on Node 20 (`bin/bunshin.mjs` never exits because of the version) so that machines installed earlier stay reachable after an update and can be fixed by re-running the installer.
- ops (§13.2, review): `ROOT\bin` is on the Machine PATH; uninstall restores `sshd.statusBefore` (unknown for older installs: left running) and keeps `untrusted-*`. Backups exclude runtime state (§14).
- ui api (redesign): a manage session the gate refuses as a whole (its `{"ok":false,"code":"E_DENIED"}` line) or that SSH refuses for the admin key is now 400 `rejected` with `reason: "no_manage"` (was 502 `unreachable`), so the page can say "this machine does not let the master manage it" instead of "offline". The SSH failure classes follow OpenSSH's wording, checked against OpenSSH 9.x on Linux for refused, timed out, DNS, host key, publickey and a failed ProxyJump (whose last stderr line is `Connection closed by UNKNOWN port 65535`, classified `jump`). The restore dry run uses `planRestore()` from `src/ops/backup.js` when that module exports one; until then `src/ui/api.js` builds the same plan itself (read only, same path checks and decryption as `restoreBackup`).
