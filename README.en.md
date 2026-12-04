# bunshin (影分身, "shadow clone")

English | [简体中文](README.md)

> Talk to an AI on one computer and let it operate all your other computers at once. Free, no usage limits, and nothing goes through a cloud service.

**[⬇ Download installers](https://github.com/EdisonZhu33/bunshin/releases/latest)** · [Post-install checklist](docs/ACCEPTANCE.md) · [Security](docs/SECURITY.md) · [Third-party notices](NOTICE.md) · [Contributing](CONTRIBUTING.md) · [❤ Support the author](https://ifdian.net/a/edisonz)

<p align="center"><img src="docs/media/demo-en.gif" alt="bunshin demo: one sentence makes the AI check 3 GPU servers at once and copy the newest results from the most idle one to the laptop" width="860"></p>

<p align="center"><sub>One sentence: the AI checks 3 GPU servers at once, picks the most idle one, and copies its results to the laptop with checksums. (Real recording; waiting time cut.)</sub></p>

---

## What it is

In *Naruto* there is a technique called Shadow Clone (影分身): there is only one real ninja, but the clones can be in many places at once, each doing its own job.

bunshin does the same for your computers. You use Claude Code, Codex or any AI client that supports MCP on one computer, called the **master**. With bunshin installed, that AI can work on your other computers (the **target machines**, its clones):

- run commands and read their output; long tasks can run in the background and keep going after the AI disconnects;
- read, write, search and edit files;
- transfer files and whole directories between any two machines, with resume, incremental sync and checksums;
- on Windows, take screenshots, control the keyboard and mouse, read and write the clipboard, and show notifications;
- check CPU, memory, disk and GPU status;
- forward ports that a target only listens on locally (Jupyter, for example) back to the master.

For example, you can just say: "Copy the trained model from the lab server to the Windows PC at the office, then take a screenshot to check that the program is running." The AI calls bunshin and does it step by step.

**Each machine decides what the AI may do on it.** The permission list is stored on the machine being accessed, and it is checked there.

## Why bunshin

Compared with other remote-control products:

| | Other products | bunshin |
|---|---|---|
| Connection | Usually relayed through the vendor's cloud service | Your machines connect to each other directly over OpenSSH (LAN, Tailscale or a jump host); no third-party server is involved |
| Cost and limits | Depends on the plan; calls usually count against a quota | Free, no limits |
| Account | Usually you have to sign up and log in | No account needed |

(Products differ; their own documentation is authoritative.)

bunshin also does these things:

- **Directional permissions.** "A can operate B" does not mean "B can operate A". A newly added machine has no rights on the master. Each capability can be set to auto, confirm or deny on its own, and can have an expiry and directory limits.
- **File transfer between machines.** One command transfers a file or a whole directory between any two machines (the master passes the data through as it arrives and never writes it to its own disk), with resume, directory sync and hash verification.
- **One entry point for all machines.** The AI sees a single MCP server named `bunshin`. Each tool takes an extra `machine` argument, and one call can run a command on several machines in parallel.
- **Every operation is logged.** The audit log is written on the machine being accessed.
- **No home-made security.** Encryption and authentication are left entirely to OpenSSH. bunshin implements no encryption or authentication protocol of its own.

bunshin also works alongside other products. If you have both, and bunshin keeps failing to connect to a machine, the AI switches to the other product and tells you (see [Using it from an AI client](#using-it-from-an-ai-client)).

## How it works

```
you ──chat──▶ AI client (Claude Code / Codex …)
                 │  MCP
                 ▼
             bunshin (master)
                 │  SSH: LAN / Tailscale / relay
                 ├──▶ machine A: its gate allows what you granted ✔
                 ├──▶ machine B: its gate allows what you granted ✔
                 └──▶ machine C: anything not granted is refused  ✘
```

- Every machine runs the same program. Connections and encryption are left to OpenSSH; no cloud service is involved.
- Permissions are stored and checked on the machine being accessed. The AI's key can do work but cannot change permissions; that takes your management passphrase.

For the details, see the [design document](docs/DESIGN.md) and the [security notes](docs/SECURITY.md).

## Install

> [!TIP]
> **Recommended: install from the installer package.** The packages include Node.js and the engine, so nothing is downloaded during the install: double-click on Windows, one command on Linux.

### ⭐ Option 1: Installer package (recommended)

Download the file for your system from **[Releases](https://github.com/EdisonZhu33/bunshin/releases/latest)**:

| System | File |
|---|---|
| Windows 10 / 11 (64-bit) | `bunshin-setup-<version>.exe` |
| Linux (x86_64) | `bunshin-<version>-linux-x64.tar.gz` |

**Windows:** double-click the exe and follow the wizard:

1. The first run may show "Windows protected your PC": the beta is not code-signed yet, so click **More info → Run anyway**.
2. Choose what this computer is for: AI may operate it, or it only accesses other machines.
3. Enter a pairing code if you have one (to join a master, see "Adding machines").
4. On a first install, set the **management passphrase** (it cannot be recovered, so keep it safe).

The installer needs administrator rights and does the same as the Windows part of the one-line install below. Uninstall it from Settings → Apps.

**Linux:**

```sh
tar -xzf bunshin-<version>-linux-x64.tar.gz
cd bunshin-<version>-linux-x64
sh install.sh                    # master only
sh install.sh --gate             # this machine can be accessed too
sh install.sh --pair <code>      # join a master with a pairing code
```

No root needed. For the other options see `sh install.sh --help`; they are the same as for the Linux one-line install below.

### Option 2: One-line install

**Requirements:**

- Windows 10 / 11 (the built-in Windows PowerShell 5.1 is enough), or Linux / macOS;
- Node.js 22.12 or later. If the system's Node.js is 22.12 or newer, it is used as is; otherwise the install script downloads Node.js 24 LTS from nodejs.org (checking its SHA-256) into bunshin's own directory, and your system's Node.js setup is not touched. Alpine and other musl systems have no official download: install `nodejs` (22.12 or later) with the package manager first. Machines installed earlier with Node.js 20 still connect after an update (bunshin itself also starts on 20), but the engine tools (files, search, processes) need 22.12: run the install script on that machine once more. `bunshin doctor` shows which machines need it;
- OpenSSH. On Windows the install script turns on OpenSSH Server. On Linux / macOS, machines that will be accessed need sshd already running (on macOS, turn on System Settings → General → Sharing → Remote Login).

The engine is installed from the lockfile that ships with bunshin (`npm ci`), so the version and checksum of every dependency are fixed.

During install you set a **management passphrase**. You need it to change permissions in the management UI and to use `bunshin manage`. bunshin does not store it in plain text, **so if you forget it, it cannot be recovered**.

When there is no terminal to type a passphrase into (for example in a scripted install), the install skips the admin key and at the end prints the two commands that add it later: run `bunshin init` on this machine to set the management passphrase, then `bunshin machine admin-key <machine>` (or `--all`) to register the new admin key on machines you have already added. The second command runs a `bunshin peer set` on that machine with the AI key, so it needs `run` allowed there (auto, or confirm with someone there to click allow; on a Windows target also `admin`); when that is not possible, it prints the command to run on that machine by hand.

The one-line install commands download from GitHub Releases. When the machine cannot reach GitHub, there are two ways around it: set the environment variable `BUNSHIN_INSTALL_BASE` to the address of your own mirror (it must serve `install.sh`, `install.ps1`, `uninstall.ps1` and the program package `bunshin.tgz`, the files of the same names in Releases); or copy the bunshin folder to the machine and install offline with `--from-dir` / `-FromDir`.

#### Windows

Open PowerShell **as Administrator** and run:

```powershell
irm https://github.com/EdisonZhu33/bunshin/releases/latest/download/install.ps1 | iex
```

(If it is not running as Administrator, the script asks for elevation itself.) The install script does the following, in order. It records every change it makes to system settings (sshd, firewall, PATH), and uninstall reverts only what it changed:

1. It creates and locks the install directory `C:\ProgramData\bunshin`: only SYSTEM and Administrators can change it, and only they can read the data directory. If the directory already exists but cannot be trusted (another account created it, or ordinary users can change it), the script stops; add `-Repair` to continue. Downloads and unpacking happen inside this directory, not in `%TEMP%`.
2. If OpenSSH Server is missing, it installs and starts it and sets it to start at boot. If sshd is already configured, its port and settings are kept. Otherwise it uses port 22, or 2222 if 22 is taken by another program (for example WSL mirrored networking). `sshd_config` is backed up before any change.
3. If no firewall rule allows that port, it creates a rule named `bunshin-sshd` that by default only allows the local subnet and the Tailscale ranges. When you run it again without `-AllowFrom`, the existing ranges are kept.
4. If the system has no Node.js 22.12 or later, it downloads one into `C:\ProgramData\bunshin\node`.
5. It installs the program and adds `C:\ProgramData\bunshin\bin` to the system PATH (a newly opened terminal can run `bunshin` directly).
6. It installs the Desktop Commander engine.
7. It builds and starts the **desktop helper** (the small grey dot in the tray) and sets it to start when the desktop user logs in.
8. It adds a `bunshin` shortcut to the Start menu that opens the management UI.
9. It asks you to set the management passphrase, initializes this machine, and adds it to its own machine list (so the management UI can manage this machine through the same permissions).
10. If you gave a pairing code, it joins with it; if it finds Claude Code or Codex, it registers bunshin with them.
11. It prints an install summary.

bunshin's keys and machine list belong to the account that runs the installer. If the elevation prompt used a different administrator account (not the user sitting at the desktop), the first install stops and explains this; if you really want it that way, add `-AsCurrentAccount`. While an install is running, `bunshin update` and rollback refuse to run, and the other way round.

To install with options, download the script first and then run it:

```powershell
irm https://github.com/EdisonZhu33/bunshin/releases/latest/download/install.ps1 -OutFile install.ps1
powershell -ExecutionPolicy Bypass -File .\install.ps1 -SshPort 2222 -NoMcp
```

| Option | What it does |
|---|---|
| `-Id` / `-Name` | This machine's id (lowercase letters, digits and `-`, up to 32 characters) and display name |
| `-Pair <code>` | Join a master with a pairing code after installing (you can also set the variable `$c` beforehand) |
| `-SshPort <port>` | sshd port (default: keep the existing port; otherwise 22 if it is free, else 2222) |
| `-AllowFrom <ranges>` | Sources the firewall rule allows. Default `LocalSubnet,100.64.0.0/10,fd7a:115c:a1e0::/48` (local subnet + Tailscale) |
| `-KeyOnly` | Turn off password login in sshd and allow keys only |
| `-NoMcp` | Do not register with Claude Code / Codex |
| `-DesktopElevated` | Run the desktop helper as Administrator (desktop-session commands and keyboard/mouse actions then need the `admin` capability) |
| `-ClientOnly` | Install only the part used to access other machines: no OpenSSH server, no firewall rule, no gate and no desktop helper, so other machines cannot reach this one through bunshin. `-Pair` then accepts only accessor pairing codes (see [Adding machines](#adding-machines)); in a one-line command write `$cl=1`. It cannot be combined with `-SshPort`, `-AllowFrom`, `-KeyOnly` or `-DesktopElevated`, nor used on a machine whose gate is already on |
| `-Bundle <tgz>` / `-FromDir <dir>` | Install from a local package or a source directory (for offline installs) |
| `-EngineFrom <tgz>` | Install the engine from an offline package |
| `-InstallBase <url>` | Same as the environment variable `BUNSHIN_INSTALL_BASE`: where to download the program from |
| `-PassphraseEnv <var>` | Read the management passphrase from an environment variable. Environment variables do not carry over through elevation, so set it in the **elevated** PowerShell; without the variable the script asks as usual |
| `-Repair` | Take over an install directory that exists but cannot be trusted: whatever other accounts could change is moved as a whole to `C:\ProgramData\bunshin\untrusted-<time>` (only Administrators can open it; check it and delete it by hand), and the program files are installed again. If the data directory may have been changed by someone else too, the whole data directory is moved away, and this machine has to be paired and its peers set up again |
| `-AsCurrentAccount` | On the first install, accept that the account running the installer is not the desktop user (see above) |
| `-Yes` | Do not ask whether to continue |

#### Linux / macOS

(macOS support is still in development and not fully verified.) No sudo needed, and the system's sshd settings are not changed.

```sh
# Master only: use the AI on this machine to operate other machines
curl -fsSL https://github.com/EdisonZhu33/bunshin/releases/latest/download/install.sh | sh

# This machine will also be accessed (or other machines will join it with a pairing code)
curl -fsSL https://github.com/EdisonZhu33/bunshin/releases/latest/download/install.sh | sh -s -- --gate
```

The program is installed in `~/.local/share/bunshin` and the command in `~/.local/bin/bunshin` (make sure `~/.local/bin` is on your `PATH`; the install script tells you which file to change, on macOS `~/.zprofile`).

| Option | What it does |
|---|---|
| `--gate` | Turn on the gate so this machine can be accessed (and add this machine to its own machine list) |
| `--pair <code>` | Join a master with a pairing code (also turns on the gate) |
| `--id` / `--name` | This machine's id and display name |
| `--no-mcp` | Do not register with Claude Code / Codex, and do not write usage rules |
| `--passphrase-env <var>` | Read the management passphrase from an environment variable (when there is no terminal) |
| `--engine-from <tgz>` | Install the engine from an offline package |
| `--bundle <tgz>` / `--from-dir <dir>` | Install from a local package or a source directory |
| `--yes` | Has no effect; accepted only so the same spelling works as with `install.ps1`. This script does not ask about each step anyway (with a terminal it still asks for the management passphrase) |
| `--help` | Show all options |

After installing, run `bunshin doctor` to check the setup, then go through the [post-install checklist](docs/ACCEPTANCE.md) item by item.

On Windows, terminals that were already open do not see the new PATH: open a new terminal, or use the full path `C:\ProgramData\bunshin\bin\bunshin.cmd` (for example `C:\ProgramData\bunshin\bin\bunshin.cmd doctor`). Commands that change permissions or look at the gate (`bunshin peer`, `bunshin gate`, `bunshin pair create` and so on) must run in an Administrator terminal, because only Administrators can read and write the gate data.

## Adding machines

Once a machine is added, **the master has every right on it (including manage)**, and the new machine has **no rights at all** on the master. You can change this at any time.

### Option 1: Pairing code (recommended; use this for Windows targets)

1. On the master, create a pairing code (or create one in the management UI under Devices → Add device → Pairing code):

   ```sh
   bunshin pair create            # valid for 10 minutes by default; change it with --ttl 30m
   ```

   It prints a pairing code that starts with `bunshin1.`, plus two ready-made install commands.

2. On the new machine, run the matching command:

   ```powershell
   # Windows (PowerShell as Administrator)
   $c='bunshin1.<code>'; irm https://github.com/EdisonZhu33/bunshin/releases/latest/download/install.ps1 | iex
   ```

   ```sh
   # Linux / macOS
   curl -fsSL https://github.com/EdisonZhu33/bunshin/releases/latest/download/install.sh | sh -s -- --pair bunshin1.<code>
   ```

   If bunshin is already installed on the new machine, just run `bunshin pair join bunshin1.<code>`.

   `pair create` also prints an offline way (copy the bunshin folder over and install with `--from-dir . --pair <code>` or `-FromDir . -Pair <code>`). When the public repository cannot be used, `bunshin pair create --base-url <mirror>` makes the printed commands download from your mirror (you can also set `BUNSHIN_INSTALL_BASE`).

3. When it is done, `bunshin machine list` on the master shows the new machine.

A pairing code works only once (it counts as used as soon as it is first accepted, even if the join then fails) and expires on its own. **Treat it like a password**, and only send it to yourself over a channel you trust. Pairing never changes a machine or peer that already exists: if the master already has a machine with the same id but a different host key, the join is refused; run `bunshin machine remove` first or pick another id. When the same machine (same host key) pairs again, its new addresses are only added in front of its existing routes.

During pairing, the new machine connects to the master's sshd. So the master needs sshd running and the gate turned on (the Windows installer does this for you; on a Linux / macOS master, install with `--gate`), and the new machine must be able to reach the master. After that, the master must also be able to reach the new machine.

On a Windows master, run `bunshin pair create` in an Administrator terminal. In a normal terminal it goes through this machine's own management channel instead and asks for the management passphrase; when neither way works, it explains what to do.

### Option 2: Push from the master (Linux / macOS targets)

If the master can already log in to the target with your own SSH key:

```sh
bunshin push gpu1 --ssh alice@192.0.2.10 --name "Lab GPU server"
```

bunshin detects the target's OS, copies the install package over and installs it, adds the master as a peer, records the target's host key, and finally checks the connection once with bunshin's own key. `--ssh` can also be an alias from your `~/.ssh/config` (host, port and user are taken from there). Optional flags: `--port 22`, `--jump <jump host>`, `--grant <peer id>:<preset>` (also grant access to other known identities; can be repeated).

### Option 3: Manual

If bunshin is already installed on both sides, you can also register them by hand. On the target machine, add the master's public keys as a peer (on the master they are in `~/.bunshin/keys/ai.pub` and `admin.pub`):

```sh
bunshin peer add laptop --ai-key "ssh-ed25519 AAAA... bunshin:laptop:ai" --admin-key "ssh-ed25519 AAAA... bunshin:laptop:admin" --caps full+manage
```

On the master, register the machine:

```sh
bunshin machine add gpu1 --host 192.0.2.10 --user alice --name "Lab GPU server" --accept-new
```

`--accept-new` records the target's host key on the first connection. It is safer to give the key directly with `--hostkey "ssh-ed25519 AAAA..."`.

Give only the key itself (`ssh-ed25519 AAAA... comment`). A line copied from `authorized_keys` with options in front, or from `known_hosts` with a host name in front, is refused.

### Option 4: This machine only accesses others

When the machine that runs the AI does not need to be accessed by anyone (for example a laptop that only runs the AI and should reach a server that already has bunshin), create an accessor pairing code **on the machine to be accessed**:

```sh
bunshin pair create --accessor               # gives full by default (everything auto except manage); narrow it with --caps readonly etc.
```

(On Windows, run it in an Administrator terminal.) Then join on the machine that runs the AI:

```sh
bunshin pair join bunshin1.<code>
```

If bunshin is not installed there yet, use the one-line command that `pair create --accessor` prints: on Linux / macOS it installs without `--gate` and then joins; on Windows it uses `-ClientOnly` (`$cl=1` in the one-line command), which installs no OpenSSH server, no firewall rule, no gate and no desktop helper.

After joining, the machine that runs the AI accesses the other machine with the rights the code gave (an accessor code never grants `manage`); the other machine has no rights at all on the machine that runs the AI, and that machine does not need sshd.

You can also do it by hand: on the machine that runs the AI, run `bunshin init --no-admin` and take the contents of `~/.bunshin/keys/ai.pub` to the machine to be accessed; there, run `bunshin peer add laptop --ai-key "ssh-ed25519 AAAA... bunshin:laptop:ai" --caps full`; then back on the machine that runs the AI, run `bunshin machine add gpu1 --host 192.0.2.10 --user alice --accept-new`.

### Check

```sh
bunshin hello gpu1      # connection test; shows your effective permissions on this machine
bunshin status gpu1     # CPU, memory, disk, GPU
```

## Permissions

### Directional, stored on the machine being accessed

Every machine keeps a list of peers (its permission list) that says who may connect, with which key, and what they may do. The list is stored on the machine being accessed and enforced by the gate on that machine. The target decides, not the master.

### Capabilities

| Capability | Name | What it allows | Platforms |
|---|---|---|---|
| Read files | `read` | Read files, list directories, search, view file info, transfer files out of this machine | All |
| Write files | `write` | Write, edit, move, create directories, transfer files into this machine | All |
| Run commands | `run` | Run any command, background jobs, the engine's process tools and engine settings | All |
| Administrator | `admin` | Run as Administrator in the service session (engine process tools, `run` with the service session, background jobs). Without it, `run` goes through the desktop helper instead and runs as the logged-in user, without elevation | Windows only |
| Screenshots | `screen` | Take screenshots, list windows | Windows only |
| Keyboard & mouse | `input` | Keyboard, mouse, clipboard, start programs on the desktop | Windows only |
| Transfer files | `transfer` | Raw byte-stream transfers (resume, directory sync, verification). Also needs `read` (outgoing) or `write` (incoming), and path rules still apply | All |
| Port forwarding | `forward` | Connect to this machine's own ports (127.0.0.1, localhost and other loopback addresses, and also this machine's own LAN addresses) | All |
| Relay | `relay` | Use this machine as a hop to reach machines it can reach but you cannot (for example an internal server only this machine can get to). What counts is the address the destination resolves to: this machine's own address is port forwarding, anything else is relay, and a name that resolves to both is refused | All |
| Manage | `manage` | Change this machine's peer list, feature settings and notes; view the audit log. **Admin key only** | All |

Each capability has one of three settings:

| Setting | Meaning |
|---|---|
| Auto (`auto`) | Allowed right away |
| Confirm (`confirm`) | A dialog on that machine asks whether to allow once, allow for the rest of this connection, or deny. No answer before the timeout (60 seconds by default) counts as deny. Only works on Windows with the desktop helper and a logged-in user; on other systems, or when nobody can confirm, the call is denied |
| Deny (`deny`) | Not allowed. Any capability that is not set counts as denied |

Presets: `full` (everything auto except manage), `full+manage` (everything auto; the master gets this by default on machines it adds), `readonly` (only read and transfer), `none` (everything denied).

The gate reads the list again before every AI call, so permission changes take effect immediately, without reconnecting.

How confirm asks:

- When the AI calls a tool through MCP, it asks once per call; after "allow for the rest of this connection", the same capability is not asked again on that connection.
- A transfer (a whole directory counts as one) or a port forward asks only once, not once per file or per connection; "deny" stops the whole operation. "Allow once" covers that transfer or that forward and lapses after 30 minutes idle (12 hours at most); "allow for the rest of this connection" covers the same kind of request from this peer for 30 minutes.
- Any change to this peer's permissions voids every approval given before. If the permission is revoked or narrowed while the dialog is open, the call does not run even if someone clicks allow.
- When going through another machine as a relay and `relay` is set to confirm on the relay machine, the approval must come within about 30 seconds (the outer SSH connect timeout); later than that, the connection fails and the next retry asks again. Once approved, later connections from the same AI client process are not asked again.

### Temporary grants, access expiry, directory limits

- **Temporary grants:** turn a capability on for a limited time; when the time is up it goes back to deny. For example, allow writing for 2 hours:
  `bunshin peer set laptop --caps write=auto --until write=2h`
  In the management UI, every cell can have an expiry.
- **Access expiry:** the whole peer expires. The expiry is also written to `expiry-time` in `authorized_keys`, so sshd itself enforces it:
  `bunshin peer set laptop --expires 7d`
- **Directory limits:** reading and writing can each be limited to certain directories (empty means no limit):
  `bunshin peer set laptop --read-paths /data,/home/alice/projects --write-paths /data/out`
- **Suspend / resume / remove:** `bunshin peer suspend laptop`, `bunshin peer resume laptop`, `bunshin peer remove laptop`. Suspending removes the peer's line from `authorized_keys` right away.

After a peer is suspended, removed, expires or gets a new key, its open sessions, running commands, port forwards and transfers end within a few seconds (about 2). Revoking a single capability stops the operations that use it in the same way; for example, turning `run` off ends running commands, and the session itself stays. Background jobs started with `job_start` are **not** stopped: end them with `job_list` / `job_stop` if needed (or on that machine yourself). One exception on a machine just updated from an older version: a connection opened before the update does not know which key it uses, so a key change does not end it (suspend and remove still do); after it reconnects once, it behaves normally.

Durations need a unit: `30m`, `2h`, `7d`, `1w`; you can also give a specific time such as `2026-12-31T18:00`. A date alone means local midnight of that day. Times in the past are refused.

### Protected paths

File tools and file transfers are protected in three layers:

1. **bunshin's own files, never reachable.** The program and engine directories, the gate data (permission list, keys, audit log), `~/.bunshin`, the launcher, the Node.js that runs the gate, and `authorized_keys`; on Windows all of `C:\ProgramData\bunshin` and `C:\ProgramData\ssh`. They cannot be written and their data cannot be read. This layer cannot be turned off or opened with exceptions.
2. **Files that run on their own, writable only by peers whose `run` is auto.** These include shell startup files (`~/.bashrc`, `~/.profile`, `~/.zshrc` and others), `~/.ssh/rc`, `~/.ssh/config`, `~/.config/autostart`, systemd user units, `~/Library/LaunchAgents` on macOS, and on Windows the Startup folders and the PowerShell profile folders (including a Documents folder moved into OneDrive). The reason: sshd starts the gate through a login shell, so whatever is written into these files runs at the next connection, which amounts to running commands without confirmation. This list can never be complete; the real boundary for writing is the write directory limit (`--write-paths`).
3. **Default private locations (neither read nor write):** `~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.azure`, `~/.config/gcloud`, `~/.kube`, `~/.git-credentials`, `~/.pgpass`, `~/.npmrc`, `~/.pypirc`, `~/.vault-token`, `~/.config/rclone`, the profile directories of browsers (Chrome, Chromium, Edge, Brave, Vivaldi, Opera, Firefox, including snap / flatpak builds), keychains, `*.kdbx` password databases anywhere, and `~/.claude-server-commander` and `~/.claude-server-commander-logs` (where the engine logs call arguments); on Windows also the Credential Manager directories, GnuPG (`.gnupg`, `%APPDATA%\gnupg`), gcloud, rclone, `C:\Windows\System32\config` and others. You can add or remove entries in the management UI (Devices → select the machine → its feature switches) or with `bunshin gate features`, or turn this layer off entirely.

### Where to change permissions

- **Management UI (recommended):** `bunshin ui` → Permissions (or click a relationship on the Overview). Pick the target machine, click a visitor to open its permissions, choose Allow / Ask / Deny for each item, and click Done to save. Unlock it with the management passphrase first.
- **On the target machine:** `bunshin peer list / add / set / remove / suspend / resume` edits this machine's list directly (on Windows, run it in PowerShell as Administrator).
- **Remotely from the master:** `bunshin manage <machine> ...` uses the admin key and needs the management passphrase.
- **This machine's own settings and notes, on this machine:** `bunshin gate features [key=value ...]`, `bunshin gate notes` (on Windows also in an Administrator terminal).

**Disconnect all access** in the management UI suspends every peer on that machine at once, except the one you are using to manage it, so you do not lock yourself out. On the command line it is `bunshin manage <machine> suspend-all`; add `--include-self` to suspend yourself too.

### Real limits of permissions (please read)

- **Run commands = full control.** With `run`, the AI can do anything that account can do, including reading and writing protected paths and changing bunshin's own files and permission list. Directory limits and protected paths do not restrict `run`. If you do not want to give full control, do not turn on `run`.
- **Write files alone is not harmless either.** Without `run` (or when it is not auto), `write` cannot change bunshin itself, the permission list, ssh login files or startup files that run on their own; but it can still change any other file the account can write, including programs and scripts you will run later. The real boundary is the write directory limit (`--write-paths`).
- **Creating PDFs needs `run`.** `write_pdf` (and writing a `.pdf` with `write_file` / `edit_block`) starts a browser on that machine, so besides `write` it needs `run` (on Windows also `admin`). `read_file` does not read URLs.
- **On Windows, file tools run as Administrator.** The gate runs under an administrator account, so reading and writing files is elevated too. Use directory limits and protected paths to restrict them.
- **The management passphrase is a guardrail against the AI casually granting itself more rights. It is not a safe.** It stops the AI from changing permissions through bunshin. It does not stop a malicious program running as the same OS user (such a program could use the unencrypted AI key directly, or record the passphrase as you type it).
- **Confirm needs someone at the machine.** If nobody confirms, the call is denied, never allowed.

For the full threat model, see [docs/SECURITY.md](docs/SECURITY.md).

## Connections and networking

Each machine can have several routes. They are tried in order, and the last one that worked is remembered:

1. **Direct**: a LAN address;
2. **Tailscale**: an address in `100.64.0.0/10`;
3. **Jump host**: first log in to a machine you can reach over SSH, then connect from there (`--jump`; this can be an alias from your `~/.ssh/config`).
4. **Relay through another bunshin machine**: some machines can only be reached from one other machine, for example a server on a LAN that only the PC `office` on the same LAN can reach, while the master cannot. Then let `office` relay:
   ```
   bunshin machine add gpu1 --host 192.0.2.20 --user alice --via office --hostkey "ssh-ed25519 AAAA..."
   ```
   The relay machine (`office` here) must give this machine the `relay` capability. Only one level of relay is possible (the relay machine cannot itself be reached through a relay). SSH is still encrypted end to end; the relay machine only passes along bytes it cannot read. For an existing machine, `bunshin machine set gpu1 --via office` adds the relay to its routes and `--via none` removes it.

Routes through a jump host or a relay get more time to connect (up to 30 seconds per attempt). After a route fails, it is tried last for one minute (remembered only within one process, such as the gateway the AI client starts).

When pairing, the new machine reports both its LAN address and its Tailscale address to the master, and the LAN address is tried first. When adding a machine by hand, use `--route host:port` to add more routes.

- Master and target on the same LAN: it just works.
- On different networks, both behind NAT: install [Tailscale](https://tailscale.com) on both, set up a jump host that both can reach, or relay through a bunshin machine that both can reach.
- A self-hosted public relay service (without Tailscale) does not exist yet.

bunshin uses its own `known_hosts` (`~/.bunshin/known_hosts`). Each machine's host key is pinned when the machine is added. If the host key changes (for example after the OS is reinstalled), the connection is refused, to prevent man-in-the-middle attacks.

## Using it from an AI client

### Registering

The install script registers bunshin automatically when it finds Claude Code (`claude`) or Codex (`codex`). To register by hand:

```sh
bunshin mcp register --claude --codex --instructions
```

- `--claude`: adds a user-scope MCP server named `bunshin` to Claude Code;
- `--codex`: adds a bunshin-managed section to `~/.codex/config.toml`;
- `--instructions`: adds usage rules to `~/.claude/CLAUDE.md` and `~/.codex/AGENTS.md` (prefer bunshin, and what to do when it cannot connect).

Without `--claude` / `--codex`, it handles the clients it finds on this machine (Claude Code counts as found when its configuration directory exists). When the `claude` command is missing, it still writes the usage rules (with `--instructions`) and prints the `claude mcp add ...` command for you to run by hand. To unregister: `bunshin mcp unregister` (without options it cleans up both clients). Restart the AI client after registering.

Other MCP clients: run `bunshin mcp register --print`. It prints the command, arguments and environment variables that start the bunshin MCP server on this machine (over stdio), and changes no files. Set the client's tool timeout to about 900 seconds (`run` waits up to 600 seconds per call). On Linux / macOS it is simply the launcher with the argument `gateway` (use an absolute path):

```json
{
  "mcpServers": {
    "bunshin": {
      "command": "/home/alice/.local/bin/bunshin",
      "args": ["gateway"]
    }
  }
}
```

On Windows, `bunshin.cmd` cannot be used: most clients start programs without a shell and cannot start a `.cmd`. Run `app\bin\bunshin.mjs gateway` with `node.exe` and set the environment variable `BUNSHIN_ROOT`. The exact paths are whatever `--print` shows, for example:

```json
{
  "mcpServers": {
    "bunshin": {
      "command": "C:\\ProgramData\\bunshin\\node\\node.exe",
      "args": ["C:\\ProgramData\\bunshin\\app\\bin\\bunshin.mjs", "gateway"],
      "env": { "BUNSHIN_ROOT": "C:\\ProgramData\\bunshin" }
    }
  }
}
```

[skills/bunshin/SKILL.md](skills/bunshin/SKILL.md) in the repository is a usage and deployment guide written for the AI. Claude Code users can copy the whole `skills/bunshin` directory into `~/.claude/skills/`; with other clients, let the AI read the file directly or put its content into the project instructions.

### How to use it

Just talk as you normally would:

- "Show me my machines and which ones are online"
- "Check GPU usage on gpu1, and how much space is left on /data"
- "Run `python train.py` in the background on gpu1 and tell me when it finishes"
- "Copy /data/out/model.pt from gpu1 to D:\models on office"
- "Take a screenshot of office and click that OK button for me"
- "Run `df -h` on all Linux machines"

The AI first calls `machines` to see the machines, whether they are online, what it is allowed to do, and each machine's notes. Then it gets to work. Even if it does not call `machines` first, each machine's notes come with the first result from that machine (and again after the notes change). When an operation is denied, it tells you which capability is missing, and you decide whether to grant it.

When a background job started with `job_start` ends, the AI sees a one-line notice (job name, exit code, how long ago it ended) in the next result from that machine; if someone is logged in to that machine's desktop, a system notification pops up there too. Both, and the `notify` tool, follow the Notifications switch in that machine's Settings.

**Fallback rule:** if bunshin's tools fail to connect to a machine 3 times in a row (connection errors, not permission denials and not a command's own failure), and you also have another remote-control product (for example `desktop-commander-remote` in Claude Code or `desktop-commander` in Codex), the AI switches to it and tells you.

## Tools

All tools are in the same `bunshin` MCP server. Apart from bunshin's own control tools, every tool needs a `machine` argument that names the machine. The AI sees all tools; whether a call is actually allowed depends on the permissions on the target machine.

**bunshin control tools**

| Tool | What it does |
|---|---|
| `machines` | List all machines: online status, effective permissions, desktop helper, notes, route in use (call this first). It waits up to 8 seconds per machine, 25 seconds for one behind a jump host or relay |
| `run_many` | Run the same command on several machines in parallel |
| `transfer` | Transfer files or directories between machines. `from` / `to` are written as `machine:path`, and `local:path` means the master itself. Supports resume, `sync`, `verify` and `overwrite` |
| `forward` | Port forwarding: map a port on the target's own localhost to `127.0.0.1` on the master (`start` / `stop` / `list`) |
| `doctor` | Self-check |

**Built-in gate tools**

| Tool | Capability | What it does |
|---|---|---|
| `run` | `run` | Run a command and wait for the result (60 seconds by default, up to 600). If it is still running when time is up: in the service session (always the case on Linux / macOS) it keeps running and you get an id; use `run_output` to keep reading. It is ended if the connection drops; for long-running work use `job_start`. In the Windows desktop session the command is stopped at the timeout. On Windows, optional `session`: `service` (Administrator, no desktop; needs `admin`) or `desktop` (the logged-in user's desktop; only powershell and cmd). When the desktop helper runs as Administrator, the desktop session needs `admin` too |
| `run_output` / `run_kill` | `run` | Get new output from a background command (`offset` / `length` page through the whole output again) / end it |
| `job_start` / `job_list` / `job_output` / `job_stop` | `run` | Long-running background jobs: they keep running after disconnect, their output goes to a log, and the AI is told when they end; a job whose state cannot be determined shows `unknown`, and finished jobs are removed after 14 days. On Windows a peer without `admin` sees and stops only the jobs it started |
| `status` | any | System status: CPU, memory, disk, GPU, warnings |
| `notes_get` / `notes_set` | any / `run` | Read / write this machine's notes |
| `screenshot` | `screen` | Take a screenshot (optionally pick the display, region and size; by default scaled to fit within 1600 wide and 1600 high); also returns how to convert image coordinates to screen coordinates |
| `desktop_windows` | `screen` | List the windows on the desktop |
| `input` | `input` | Move, click, scroll, type, key combinations, switch windows, start programs; can work with screenshot coordinates. `screenshot_after` also needs `screen`. Refused while a bunshin confirm dialog is on the desktop |
| `clipboard` | `input` | Read and write the clipboard |
| `notify` | `run` | Show a notification on that machine (refused when the Notifications switch is off) |

**Engine tools**

| Category | Tools | Capability |
|---|---|---|
| Files | `read_file`, `read_multiple_files`, `list_directory`, `get_file_info` | `read` |
| Files | `write_file`, `edit_block`, `create_directory`, `move_file`, `write_pdf` (experimental) | `write` |
| Search | `start_search`, `get_more_search_results`, `stop_search`, `list_searches` | `read` |
| Processes | `start_process`, `read_process_output`, `interact_with_process`, `force_terminate`, `list_sessions`, `list_processes`, `kill_process` | `run` (on Windows also `admin`) |
| Engine | `get_config`, `set_config_value`, `get_usage_stats`, `get_recent_tool_calls` | `run` (on Windows also `admin`) |

A few exceptions: `edit_block` needs both `read` and `write`; `read_file` does not read URLs, and `read_file` / `read_multiple_files` do not accept directories; `write_pdf` and writing a `.pdf` file also need `run` (on Windows also `admin`), and that machine must have Chrome, Chromium or Edge installed. When that machine's Node.js is older than 22.12, every engine tool answers with a note saying so; `run`, background jobs, file transfer and port forwarding keep working.

## Management UI

The management UI is a local web page on the master. Use it to see your machines, change permissions, read the activity records, update and back up.

### Opening it

- **Windows:** click `bunshin` in the Start menu, or 打开管理界面 ("Open management UI") in the tray icon's menu (最近记录, "Recent activity", opens the Activity page directly). It opens in its own Edge window, or in the default browser when Edge is missing.
- **Linux / macOS:** run this in a terminal (it works on Windows too):

```sh
bunshin ui
```

On macOS it opens in its own Chrome window, or in the default browser when Chrome is missing. On Linux it opens in the default browser when there is a desktop.

The window gets into the UI with a one-time launch link: it is valid for 30 seconds and works once. When bunshin cannot be sure that the window opened (on Linux, for example), the terminal prints this link. If the link has expired, or you closed the window, press Enter in the terminal for a new one.

**Without a desktop** (a server you reached over SSH, for example) no window opens; only the link is printed. Open an SSH tunnel from your own computer with the same port on both ends: `ssh -L 8765:127.0.0.1:8765 alice@192.0.2.10`, run `bunshin ui --port 8765` in that session, then open the printed link in your own browser.

`--page` opens one page directly (`machines`, `perms`, `logs`, `settings`); `--no-open` opens no window and only prints the link. `bunshin ui` exits about 10 minutes after the window was closed; Ctrl+C stops it at once.

### Pages

There are five tabs at the top:

- **Overview**: all machines, and who can use which. When something needs attention (a permission about to expire, or Ask set while the desktop helper is not running), an **N alerts** button appears at the top right; click it to see the list. There are two views; switch at the top right:
  - **Cards**: the master's card (with a crown) at the top, then one card per registered device. Each card has two blocks: **Can use** lists the machines this one can use, **Who can use it** lists who can use this one. The last row shows outside visitors: visitors that are not in your device list, such as someone else's computer or an AI server. Click a card to open that machine in the Relationships view; click a row in a card to open that permission.
  - **Relationships**: one machine at a time. The row at the top holds every machine and outside visitor; click one to put it in the centre. On the left are those that can use it, on the right the machines it can use, and each line carries a permission label (Full control, Read only, Limited…). Click a label to change that permission.
- **Devices**: the master and every registered device. Select one to see who can use it and what it can use, its online state, CPU, memory, disks, GPUs and desktop helper, and its feature switches (protected paths, audit log and retention days, notifications, tray activity indicator, confirm timeout, auto-update, whether the desktop helper runs elevated) and notes. **Add device** pushes bunshin from the master over SSH, or creates a pairing code; codes that are still valid are listed and can be revoked. Each device's menu also has connection routes, background jobs, port forwarding, Disconnect all access and Remove from list.
- **Permissions**: pick a machine in the row at the top to see two lists, **Who can use it** and **Can use**. Click a row to open that permission: set Full control, Read + transfer or None in one step, or set each capability to Allow / Ask / Deny; you can also set time limits, limit folders, pause or remove. Click **Done** to save. **Grant access** picks a visitor bunshin already knows, or takes a new visitor's public key.
- **Activity**: the access records of each machine. Search, and filter by machine, visitor and time range; it refreshes on its own. Changes to permissions and settings read as one sentence, such as "Changed alice on gpu1". The filter can also switch to **Calls from this computer**.
- **Settings**: language and appearance; the management passphrase (lock, unlock, or set it when this computer has no admin key yet); port forwarding and adding devices; updating this machine and the others, rolling back to the previous version, downloading a backup, restoring from a backup (it first lists what would change), and uninstalling bunshin from this computer.

### Unlocking

While locked you can see each machine's status and which machines the master itself can use. To see or change other permissions, read the activity records, change device settings, update or back up, click the lock at the top right and enter the management passphrase (the one you set during install).

The UI locks again after 15 minutes without anything that uses the admin key (viewing or changing permissions, reading records and so on). The page's own timed refreshes do not count. You can also click the lock and choose **Lock now**.

On a computer without an admin key the UI is view only and shows **View only** at the top right. On a computer that is already set up you can set the management passphrase in Settings.

### Security

- It listens only on `127.0.0.1`; other computers cannot connect to it.
- The access token never appears on a command line. The window trades the one-time launch link for the token, keeps the token only in this window (session storage) and sends it in a request header.
- Every request is checked for `Host` and `Origin`, so other web pages cannot use your browser to call it.
- The page has a strict Content Security Policy (CSP) and loads no outside scripts, styles or fonts; it works offline.
- The management passphrase is never stored. Unlocking uses it once to decrypt the admin key in memory; locking or exiting drops the decrypted key.
- The UI reaches the internet only when you check for updates or update this computer: it looks up and downloads the new version from GitHub (and the engine from npm when its version changed).

### Language and theme

The UI comes in 简体中文 and English. The **中 / EN** button at the top right switches at any time. The change applies at once and is remembered; the first time, the UI follows the system language.

It is light by default. The button next to it switches between light and dark; in Settings you can also choose **Auto** to follow the system.

On Windows the tray icon is normally grey. It turns blue while someone operates this machine through bunshin, and its tooltip reads `bunshin：<peer> 正在使用（…）` ("bunshin: <peer> is using it (…)").

## Command-line reference

For the full reference run `bunshin help`, or `bunshin help <command>` for one command.

```
bunshin version [--json]                                          Versions (bunshin, engine, Node)
bunshin init [--id ID] [--name NAME] [--no-admin] [--passphrase-env VAR] [--self]
                                                                  Initialize this machine (AI key, management passphrase); can be run again
bunshin gate init [--id ID] [--name NAME]                         Turn on the gate
bunshin gate sync                                                 Rewrite bunshin's block in authorized_keys
bunshin gate features [key=value ...]                             View / change this machine's feature switches
bunshin gate notes [--set TEXT | --file PATH | --append TEXT]     View / change this machine's notes
bunshin peer list | show | add | set | remove | suspend | resume  This machine's peer list
bunshin machine list | add | set | remove                         Machines this machine can access (add / set take --via to relay through another machine)
bunshin machine admin-key [ID ...] [--all]                        Register an admin key that was set up later on these machines
bunshin hello MACHINE [--timeout SECONDS]                         Connection test
bunshin status [MACHINE]                                          System status
bunshin doctor [--machine M | --local] [--passphrase-env VAR]     Self-check (by default this machine and every machine)
bunshin logs [--machine ID] [--since 1d] [--tool NAME] [--errors] [-n COUNT]
                                                                  This machine's call log (what the AI did on other machines)
bunshin run MACHINE [--timeout SECONDS] [--cwd DIR] [--shell NAME] [--session SESSION] -- COMMAND...
                                                                  Run a command on a target machine
bunshin cp SRC DST [--sync] [--no-resume] [--overwrite] [--no-verify] [-q]
                                                                  Transfer files; SRC/DST are machine:path or local:path
bunshin forward MACHINE REMOTE_PORT [LOCAL_PORT]                  Port forwarding (runs in the foreground)
bunshin push ID --ssh USER@HOST [...]                             Push-install from the master
bunshin pair create [--ttl 10m] [--accessor [--caps P]] [--base-url URL]
bunshin pair join CODE [--replace]                                Pairing codes
bunshin manage MACHINE <info|peers|peer-set|peer-remove|suspend-all|features|notes|logs|pair-create>
                                                                  Change a target's permissions with the admin key (see below)
bunshin mcp register [--claude] [--codex] [--instructions] | register --print | unregister
bunshin gateway                                                   MCP server (started by the AI client)
bunshin ui [--port P] [--no-open] [--page PAGE]                   Management UI
bunshin engine install [--from TGZ] [--force] | engine check      Engine
bunshin update [--bundle TGZ] [--no-engine] | --machine M | --rollback
                                                                  Update this machine, update another machine, go back one version
bunshin backup FILE [--with-keys] | restore FILE [-y]             Back up / restore the configuration
bunshin uninstall [--keep-data] [-y]                              Uninstall
bunshin help [COMMAND]                                            Command reference
```

Most commands accept `--json` for JSON output. The exit code of `bunshin run` is the command's exit code; when `--timeout` (60 seconds by default) runs out before the command ends, the command is stopped and the exit code is 124; a command ended by signal n gives 128+n.

Subcommands of `bunshin manage` (all of them need the management passphrase; with no terminal use `--passphrase-env VAR`; add `--json` for JSON output):

```
info                                         Machine info and settings
peers                                        Peer list
peer-set PEER [--ai-key K] [--admin-key K] [--caps P|k=v,...] [--until cap=2h|never ...]
              [--expires 2h|ISO|never] [--read-paths a,b] [--write-paths a,b] [--name N] [--note T]
              [--suspend | --resume]         Add or change a peer
peer-remove PEER [--force]                   Remove a peer
suspend-all [--except a,b] [--include-self]  Suspend every peer (keeps this machine itself by default)
features [key=value ...]                     View or change settings, for example auditRetentionDays=30
notes [--set TEXT | --file F | --append TEXT]  Notes
logs [--since 1d] [--until ISO] [--peer P] [--q TEXT] [--limit 200]  Audit log
pair-create [--ttl 10m] [--base-url URL]     Create a pairing code on that machine
```

A few examples:

```sh
bunshin run gpu1 -- nvidia-smi
bunshin cp local:/home/alice/dataset.tar gpu1:/data/dataset.tar
bunshin cp gpu1:/data/out office:D:/models --sync
bunshin forward gpu1 8888 18888        # then open http://127.0.0.1:18888 on the master
```

## Where files are stored

| | Windows | Linux / macOS |
|---|---|---|
| Program | `C:\ProgramData\bunshin\app` | `~/.local/share/bunshin/app` |
| Launcher | `C:\ProgramData\bunshin\bin\bunshin.cmd` | `~/.local/bin/bunshin` |
| Engine | `C:\ProgramData\bunshin\engine` | `~/.local/share/bunshin/engine` |
| Gate data (peer list, notes, audit log) | `C:\ProgramData\bunshin\data` (readable only by SYSTEM and Administrators) | `~/.bunshin/gate` |
| This machine's identity (keys, machine list, master-side logs) | `%USERPROFILE%\.bunshin` | `~/.bunshin` |

## Troubleshooting

Run the self-check first:

```sh
bunshin doctor                  # this machine and every machine
bunshin doctor --local          # only this machine, without connecting to any machine
bunshin doctor --machine gpu1   # only one machine
```

Each item prints `OK` / `WARN` / `FAIL` with a suggested fix. If any item is `FAIL`, the exit code is 1. The AI can also call the `doctor` tool. On Windows, run it in an Administrator terminal; otherwise the gate, engine and desktop helper cannot be checked.

| What you see | Cause and fix |
|---|---|
| `Cannot reach <machine> (...)` | The network is down, sshd is not running, or the firewall or port is wrong. Check that both machines are on the same LAN or that Tailscale is connected. On Windows, check the `sshd` service and the sources allowed by the firewall rule `bunshin-sshd` |
| Host key does not match, connection refused | The target's OS was reinstalled or sshd got a new key, or it could be a man-in-the-middle attack. Once you are sure it is fine, run `bunshin machine remove <machine>` on the master, then pair or push again |
| `Engine not installed on <machine>` | Run `bunshin engine install` on that machine, or run `bunshin doctor` first to see what is wrong |
| `The desktop helper is not running on <machine> (is a user logged in?)` | Screenshots, keyboard and mouse, and desktop-session commands need a user logged in to Windows. The desktop helper starts automatically after login |
| `Screen is locked` | The screen is locked. Unlock it, then take the screenshot again |
| `... needs confirmation at <machine> but nobody is there to confirm ...` | This capability is set to confirm, but nobody at that machine can click the dialog. Set it to auto, or try again when someone is there |
| A `&&` syntax error from a command on Windows | Windows PowerShell 5.1 does not support `&&`; separate commands with `;`. The machine's notes already say this |
| bunshin does not show up in the AI client | Run `bunshin mcp register --claude` (or `--codex`), then restart the client |
| Forgot the management passphrase | It cannot be recovered; bunshin does not store it in plain text |
| On Linux, jobs started with `job_start` are ended when the connection drops | With systemd-logind's `KillUserProcesses=yes` (or this user listed in `KillOnlyUsers`), the end of the user's last session kills all of that user's processes. bunshin then starts jobs in a user-level scope, but you still need to run `loginctl enable-linger <username>` on that machine; `bunshin status` warns about this case. With the default settings jobs are not affected |
| `Node ... is older than 22.12` / engine tools answer with a note about the Node version | The engine needs Node.js 22.12 or later. Run the install command on that machine again and it installs a suitable Node; `bunshin doctor` shows which machine it is |

Logs: on the master, AI calls are logged in `~/.bunshin/logs/gateway-YYYY-MM.jsonl` (kept 90 days by default); `bunshin logs` shows the latest entries. On a target, the audit log is under `logs/` in the gate data directory, and you can view it on the Logs page of the management UI. What `input` types is not written to the audit log, only its length.

## Updates and backups

```sh
bunshin update                      # update this machine (keeps the previous version for rollback)
bunshin update --machine gpu1       # update another machine (needs transfer + write + run on it; on Windows also admin)
bunshin update --rollback           # go back to the previous version
bunshin backup bunshin-backup.gz    # back up the configuration (without keys)
bunshin backup bunshin-backup.gz --with-keys   # include the keys, encrypted with the management passphrase
bunshin restore bunshin-backup.gz   # restore (asks before overwriting)
```

`bunshin update --machine` copies the new version over and runs the update there as a background job, so a dropped connection does not interrupt it. Only one update or install can run on a machine at a time (`update.lock`).

A backup does not contain runtime state: running commands and jobs, confirm records, the desktop helper's verification cache, auto-update state, the install record, lock files, logs and unfinished transfers. A restore never writes these files either; they are listed under `skipped`.

You can turn on auto-update in Settings (it is off by default). When it is on, each time an AI connects to this machine (the gate) or the AI client on this machine starts the bunshin gateway, bunshin checks GitHub for a new version at most once a day; if there is one, it runs `bunshin update --auto` in the background. The state is kept in `update-state.json` in the gate data directory and the output in `~/.bunshin/gate/logs/update.log`. Only a copy installed by the install script updates itself (one run from a source directory does not). For now it only works on Linux / macOS: on Windows only Administrators can write to the install directory, and an update also has to stop and rebuild the desktop helper; run `bunshin update` in an Administrator terminal, or `bunshin update --machine <machine>` from the master.

## Uninstalling

```sh
bunshin uninstall               # Linux / macOS
```

On Windows, run this in PowerShell as Administrator:

```powershell
powershell -ExecutionPolicy Bypass -File C:\ProgramData\bunshin\app\install\uninstall.ps1 [-KeepData] [-Yes]
```

Uninstalling removes: the registration and usage rules in Claude Code / Codex; bunshin's block in `authorized_keys` (other lines are left alone); the desktop helper's scheduled task and Start menu shortcut; the firewall rules bunshin created; the changes bunshin made to sshd (only what it changed is reverted); the program directory; and, unless you pass `--keep-data` / `-KeepData`, this machine's identity and gate data. At the end it lists what it removed. Add `--yes` / `-Yes` to skip the prompts.

On Windows it also removes `C:\ProgramData\bunshin\bin` from the system PATH and puts the sshd service back the way it was before the install (if it was not running and not set to start automatically, it is stopped and set back). Machines installed by an older version did not record that state, so sshd stays running there. The engine's state directories are removed only if bunshin created them when it installed the engine; ones that existed before are kept and listed. `untrusted-<time>` directories moved aside by `-Repair` are also kept; check them and delete them yourself.

After uninstalling a target machine, remember to run `bunshin machine remove <machine>` on the master.

## Privacy

- bunshin does not connect to any cloud service while it runs. Everything goes over SSH between your own machines.
- The engine's telemetry is turned off in bunshin, and the engine does not fetch remote configuration. bunshin skips the engine's install script when installing it (that script includes install statistics).
- bunshin downloads things only at these times: during install and update (bunshin from GitHub or your mirror, the engine from npm according to the lockfile that ships with bunshin, and Node.js from nodejs.org if needed); the once-a-day version check if you turn on auto-update; and the management UI's check for a new version. The engine does not download a browser; `write_pdf` uses a Chrome, Chromium or Edge already installed on that machine.
- The audit log does not record what `input` types, only its length.

## Current status

This is the 0.1.0 beta:

- Screenshots, keyboard and mouse, clipboard and confirm dialogs only work on Windows (through the desktop helper);
- "Push from the master" only supports Linux / macOS targets; for Windows, use a pairing code;
- You can relay through another bunshin machine, but there is no self-hosted public relay service yet; across networks, use Tailscale, a jump host or a relay;
- `write_pdf` needs Chrome, Chromium or Edge installed on that machine, and the `run` capability;
- The Windows parts (install, uninstall, desktop helper, confirm dialogs) have not been fully verified on every Windows version; the checks to do on real machines are listed in [docs/ACCEPTANCE.md](docs/ACCEPTANCE.md);
- There is no auto-update on Windows.

### Next

- Support for Mac and mobile devices is in development.
- Spreading the word and tips are welcome: if bunshin helps you, share it with friends, give it a ⭐ star, or tip the author.

### Support the author

bunshin is free with no usage limits. If it saves you time, you can buy the author a coffee on [Afdian](https://ifdian.net/a/edisonz) (WeChat Pay and Alipay), or scan the code:

<p><a href="https://ifdian.net/a/edisonz"><img src="docs/media/afdian-qr.png" alt="Afdian tip QR code" width="160"></a></p>

## License

bunshin's source code is public under the [PolyForm Noncommercial License 1.0.0](LICENSE). This is a "source-available" noncommercial license, not an open source license in the OSI sense. In short:

- Personal use, learning, research, experiments and hobby projects: free;
- Use by noncommercial organizations such as charities, educational institutions, public research organizations and government bodies: free;
- Commercial use (for example, a company using it in its business, or building it into a commercial product or service) needs a separate commercial license. Contact the author through GitHub: <https://github.com/EdisonZhu33>.

This is only a summary; the text of [LICENSE](LICENSE) is what counts. The engine, Desktop Commander, is MIT-licensed software that is installed separately and is not affected by this license; see [NOTICE.md](NOTICE.md). Before contributing, please read [CONTRIBUTING.md](CONTRIBUTING.md).

## Acknowledgements

- [Desktop Commander](https://github.com/wonderwhy-er/DesktopCommanderMCP) (MIT): bunshin's file, search and process tools all come from this excellent project. bunshin is an independent project. It is not affiliated with Desktop Commander or its authors, and is not approved or endorsed by them.
- [OpenSSH](https://www.openssh.com): handles all connections, encryption and authentication.
- [Node.js](https://nodejs.org): bunshin uses only its built-in modules and has no npm dependencies.
- [Tailscale](https://tailscale.com): lets machines on different networks connect to each other directly (optional).
- The name comes from the Shadow Clone Technique (影分身之术) in *Naruto*.
