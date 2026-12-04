---
name: bunshin
description: Deploy bunshin on a machine and operate the user's other machines through it. Use when the user wants to install bunshin, add a machine (pairing code or push), register it with Claude Code / Codex, or fix its setup; and whenever a task needs another of the user's machines (run commands, read/write/edit files, transfer files between machines, check GPU/disk status, forward a port, take screenshots or drive keyboard/mouse on Windows) and the `bunshin` MCP tools or the `bunshin` CLI are available.
---

# bunshin

bunshin (影分身, "shadow clone") lets you, the AI on the user's **master** machine, operate the user's other machines over plain OpenSSH. The AI sees one MCP server named `bunshin`; every machine tool takes a required `machine` argument. Each target machine decides what you may do there with its own permission list, enforced by its gate. Capabilities: `read`, `write`, `run`, `admin` (Windows), `screen` (Windows), `input` (Windows), `transfer`, `forward` (ports of that machine itself), `relay` (that machine opens connections to other hosts for you; used by routes through it), `manage`. Each is `auto`, `confirm` (a person at that machine must click allow) or `deny`.

User-facing docs: README.md (English), README.zh-CN.md (Chinese), full manual docs/GUIDE.md (Chinese) and docs/GUIDE.en.md. Talk to the user in their language.

## Part 1: operating machines

### Always start with `machines`

Call `machines` before the first use of any machine in a session (and with `refresh: true` when something changed). It returns, per machine: id, name, OS, online state, your effective capabilities, desktop-helper availability, the route used, and the machine's **notes** (its manual for AIs). Read the notes and follow them; for example Windows targets run Windows PowerShell 5.1 (separate commands with `;`, never `&&`; use `npm.cmd` / `npx.cmd`). Even without a `machines` call, a machine's notes are attached to the first result you get from it (and again after they change); read them when they appear. `machines` waits up to 8 s per machine (25 s behind a jump host or relay).

Always pass `machine` (the id from `machines`).

### Running commands

- Use `run` for commands; one call returns the output:
  `run {"machine":"gpu1","command":"nvidia-smi","timeout_s":60}`
  Result starts with `exit=<code> (<ms> ms)`, then stdout, then a `[stderr]` section if any. Output over 100 KB is truncated (head and tail kept).
- `timeout_s` defaults to 60, max 600. In the service session (always on Linux/macOS), a command still running at the timeout keeps running: the result says `status=running id=<id>` (plain text, with the output so far); poll with `run_output {"machine":"gpu1","id":"<id>","wait_s":60}` and stop it with `run_kill`. `run_output` with `offset` (and `length`) re-reads any part of the full output, also after the command ended. Such commands die when the connection ends or when your `run` permission is revoked. In the Windows **desktop** session a command still running at `timeout_s` is stopped (no id), so choose `timeout_s` up to 600 there.
- For anything long (training, builds, downloads) use a job, which survives disconnects:
  `job_start {"machine":"gpu1","command":"python train.py","cwd":"/home/alice/proj","name":"train"}`
  then `job_list`, `job_output {"machine":"gpu1","id":"<id>","tail_lines":200}`, `job_stop`. When a job you started ends, a line `[bunshin] Job <id> "<name>" finished ... exit=<code>` is appended to your next result from that machine; read its output with `job_output`. A job shown as `unknown` could not be verified and is not stopped. Finished jobs are removed after 14 days.
- Optional `shell`: `powershell` | `cmd` | `bash` | `sh`. Linux/macOS default is `bash -lc` (or `sh -c`); Windows default is PowerShell with UTF-8 output already set up.
- Windows `session`: `service` = elevated, no GUI, needs `admin`; `desktop` = the logged-in user's desktop session via the desktop helper, not elevated (only `powershell` and `cmd`; when the helper was set up to run elevated, this also needs `admin`); `auto` (default) = service if you have `admin`, else desktop. GUI programs started in the service session are invisible to the user; to open something on screen use `session:"desktop"` or `input` with a `launch` action.
- Same command on several machines: `run_many {"machines":["gpu1","gpu2"],"command":"df -h"}`.
- Machine health: `status {"machine":"gpu1"}` (CPU, memory, disks, GPUs, warnings such as an almost full disk).

### Files

The file, search and process tools come from Desktop Commander (descriptions start with `[bunshin] `) and work as usual plus `machine`: `read_file`, `read_multiple_files`, `write_file`, `edit_block`, `list_directory`, `get_file_info`, `create_directory`, `move_file`, `start_search` / `get_more_search_results` / `stop_search` / `list_searches`, and the process tools (`start_process`, `interact_with_process`, `read_process_output`, ...; these need `run`, and on Windows also `admin`). Use absolute paths on the target. Differences from plain Desktop Commander: `read_file` does not read URLs (fetch them with `run` and curl, or on the master) and refuses directories (use `list_directory`); `edit_block` needs `read` as well as `write`; `write_pdf`, and `write_file` / `edit_block` on a `.pdf`, also need `run` (on Windows also `admin`) because they start a browser, and work only where Chrome, Chromium or Edge is installed. If the machine's Node.js is older than 22.12, engine tools answer with a note saying so; `run`, jobs, transfer and forward still work.

### Transfer between machines

Use the gateway tool `transfer`; `from` / `to` are `<machine>:<path>`, and `local:<path>` is the master itself:

```
transfer {"from":"gpu1:/data/out/model.pt","to":"office:D:/models/model.pt"}
transfer {"from":"local:/home/alice/dataset","to":"gpu1:/data/dataset","sync":true}
```

Options: `overwrite` (default false: an existing destination is refused), `resume` (default true: continues a partial transfer), `sync` (directories: skip files with the same size and mtime), `verify` (default true: SHA-256 compare up to 2 GB). Needs `transfer` plus `read` on the source and `write` on the destination. Do not move large files by reading and writing them through file tools.

### Screenshots, keyboard and mouse (Windows targets)

1. `screenshot {"machine":"office"}` (options: `monitor` index or `"all"`, `region`, `max_width` default 1600, `format` jpeg/png). It returns the image and a text line mapping image coordinates to screen coordinates.
2. Act with `input`, using the image coordinates you saw:

```
input {"machine":"office","coords":"image","screenshot_after":true,
       "actions":[{"type":"click","x":420,"y":310},
                  {"type":"type","text":"hello"},
                  {"type":"key","keys":"ctrl+s"}]}
```

Action types: `move`, `click` (`button`, `count`), `down` / `up`, `scroll` (`dy` in notches, + = up), `type`, `key` (e.g. `ctrl+shift+esc`, `win`, `enter`, `f5`), `wait` (`ms`, max 10000), `focus` (`hwnd` or `title`), `launch` (`path`, `args`). Use `screenshot_after` to check the result instead of guessing (it needs `screen` too).
3. Other desktop tools: `desktop_windows` (window list), `clipboard` (`get` / `set`), `notify` (a toast for the user).

Errors you may see: `Screen is locked` (ask the user to unlock), `The desktop helper is not running on <machine> (is a user logged in?)` (needs a logged-in user), `A confirmation dialog is open on <machine>; try again after it was answered.` (desktop-session `run` and `input` are refused while a bunshin confirmation dialog is open; wait until the person there answers it, you cannot click it for them).

### Notes (machine manual)

`notes_get` reads a machine's notes. When you learn a durable fact that will help the next AI on that machine (where a toolchain lives, a quirk of its shell, which disk holds data), add it with `notes_set {"machine":"gpu1","append":"CUDA 12 toolkit is in /usr/local/cuda"}` (needs `run`). Never put secrets in notes.

### Permission denials: do not work around them

- A denial is the user's decision on that machine. Do not retry it, and do not try to get the same effect another way (for example using `run` to read a protected path, or to edit bunshin's own files such as the permission list, `authorized_keys` or the gate data directory).
- Tell the user which capability on which machine is needed and why, and that they can grant it in the bunshin UI (`bunshin ui`, 权限 page), optionally only for a limited time. Then continue with what you are allowed to do.
- `This action needs confirmation at <machine> but nobody is there to confirm` means the capability is set to `confirm` and nobody is at that machine. Tell the user; do not loop.
- Never change bunshin permissions yourself. Do not run `bunshin peer ...` or `bunshin manage ...` to grant anything unless the user explicitly asks you to in this conversation, and then let the user type the management passphrase themselves. Never ask for the passphrase in chat, and never store or log it.

### Connection failures and the fallback rule

- `Cannot reach <machine> (<reason>). Attempt <n>.` or `Connection to <machine> lost` are connection errors. The next call reconnects; trying again once is fine. `doctor {"machine":"gpu1"}` shows what is wrong.
- **If a bunshin tool fails to connect 3 times in a row (connection errors, not permission denials or a command's own non-zero exit), fall back to the official Desktop Commander MCP if it is available (`desktop-commander-remote` in Claude Code, `desktop-commander` in Codex), and tell the user you switched.**
- A machine reached through a relay whose `relay` permission is set to `confirm` needs the person at the relay machine to approve within about 30 seconds; if that fails, tell the user instead of retrying in a loop.
- `Engine not installed on <machine>; run \`bunshin doctor\` there.` means file/search/process tools are unavailable on that machine; `run` and the other native tools still work. Tell the user; with their OK, run `bunshin engine install` on that machine (needs `run`).

### Without the MCP tools

If the `bunshin` MCP server is not loaded in this session but the CLI is on PATH, the same operations exist as commands:

```
bunshin machine list
bunshin hello gpu1
bunshin status gpu1
bunshin run gpu1 --timeout 120 -- nvidia-smi                      # exit code = the command's; 124 = timed out (stopped)
bunshin cp gpu1:/data/out/model.pt local:/home/alice/model.pt      # --sync, --no-resume, --overwrite
bunshin forward gpu1 8888 18888                                     # foreground; Ctrl+C stops
bunshin doctor --machine gpu1
bunshin logs --machine gpu1 --errors                               # what was done on other machines from here
```

`bunshin help <command>` lists every option.

On Windows the launcher is `C:\ProgramData\bunshin\bin\bunshin.cmd` if `bunshin` is not on PATH.

## Part 2: deploying bunshin

Ask the user which machine is the master (where the AI client runs) and which machines should be operated, and their OSes. Every machine installs the same package.

### Prerequisites

- Node.js 22.12+ (installers download Node 24 LTS into bunshin's own directory when the system has none or an older one; on musl systems such as Alpine install `nodejs` 22.12+ with the package manager first). A machine installed earlier on Node 20 stays reachable, but its engine tools need the installer to be run again there; `bunshin doctor` names such machines.
- Targets need an SSH server reachable from the master: on Windows the installer sets up OpenSSH Server and a firewall rule; on Linux/macOS sshd must already be running (macOS: Remote Login).
- Network: master and target on the same LAN, or both on Tailscale, or a jump host the master can SSH to (`--jump`), or another bunshin machine that can reach the target and grants the master `relay`: `bunshin machine add gpu1 --host 192.0.2.20 --user alice --via office --hostkey "ssh-ed25519 AAAA..."` (one level only; SSH stays end to end; `bunshin machine set gpu1 --via office` / `--via none` for an existing machine). A self-hosted public relay service does not exist.

### The management passphrase

Installers ask the user to set a management passphrase (needed later to change permissions). It cannot be recovered. **Let the user type it in their own terminal.** Do not invent one, do not ask for it in chat, do not write it to files, scripts or logs. If an install must run without a terminal, ask the user to set an environment variable themselves and pass `--passphrase-env <VAR>` (Linux/macOS) or `-PassphraseEnv <VAR>` (Windows: environment variables do not cross the UAC elevation, so the user must set it **in the elevated PowerShell** that runs the installer), or set `BUNSHIN_PASSPHRASE` in their own shell. Without any passphrase source the installer skips the management key and prints how to add it later: the user runs `bunshin init` (sets the passphrase), then `bunshin machine admin-key <id>` or `--all` (registers the new key on machines already added; it needs `run` allowed there (auto, or confirm with someone at the machine), and `admin` on Windows, otherwise it prints the command to run on that machine).

### Install

Windows (PowerShell as Administrator; it self-elevates otherwise, which needs the user to accept the UAC prompt):

```powershell
irm https://github.com/EdisonZhu33/bunshin/releases/latest/download/install.ps1 | iex
```

Parameters (download the script first to pass them: `irm <url> -OutFile install.ps1; powershell -ExecutionPolicy Bypass -File .\install.ps1 <params>`): `-Id`, `-Name`, `-Pair <code>`, `-SshPort`, `-AllowFrom`, `-KeyOnly`, `-NoMcp`, `-DesktopElevated`, `-ClientOnly` (only the part that accesses others: no sshd, firewall rule, gate or helper; `-Pair` then takes only accessor codes), `-Bundle`, `-FromDir`, `-EngineFrom`, `-InstallBase <url>`, `-PassphraseEnv <VAR>`, `-Repair` (take over an untrusted existing install directory), `-AsCurrentAccount`, `-Yes`. The installer adds `C:\ProgramData\bunshin\bin` to the system PATH (new terminals only). Commands that touch the gate (`bunshin peer`, `bunshin gate`, `bunshin pair create`) need an elevated terminal on Windows.

Linux / macOS (no sudo):

```sh
curl -fsSL https://github.com/EdisonZhu33/bunshin/releases/latest/download/install.sh | sh                 # master only
curl -fsSL https://github.com/EdisonZhu33/bunshin/releases/latest/download/install.sh | sh -s -- --gate      # can be accessed / receive pairings
```

Flags: `--gate`, `--pair CODE`, `--id`, `--name`, `--no-mcp`, `--passphrase-env VAR`, `--engine-from TGZ`, `--bundle TGZ`, `--from-dir DIR`, `--yes` (accepted, no effect), `--help`. The command is installed at `~/.local/bin/bunshin`. When the public repository cannot be reached, set `BUNSHIN_INSTALL_BASE` to a mirror (serving `install.sh`, `install.ps1`, `uninstall.ps1`, `bunshin.tgz`) or install offline from a copied folder with `--from-dir` / `-FromDir`.

A master that should receive pairings needs the gate role and a reachable sshd (Windows installs have it unless `-ClientOnly`; on Linux/macOS install with `--gate`, or later run `bunshin gate init` and `bunshin init --self` to add the machine to its own list).

### Add machines

Pairing code (works for every OS; required for Windows targets):

1. On the master: `bunshin pair create` (default validity 10 minutes; `--ttl 30m` to change). It prints a code starting with `bunshin1.` and two install one-liners.
2. The user runs the matching one-liner on the new machine:
   - Windows (admin PowerShell): `$c='<code>'; irm https://github.com/EdisonZhu33/bunshin/releases/latest/download/install.ps1 | iex`
   - Linux/macOS: `curl -fsSL https://github.com/EdisonZhu33/bunshin/releases/latest/download/install.sh | sh -s -- --pair <code>`
   - Already installed: `bunshin pair join <code>`
   - Offline: `pair create` also prints how to install from a copied folder (`--from-dir . --pair <code>` / `-FromDir . -Pair <code>`); `--base-url <mirror>` makes the one-liners use a mirror.
   - On a Windows master, run `bunshin pair create` in an elevated terminal (in a normal one it asks for the management passphrase instead).
3. The code is single-use (used up at the first accepted attempt, even if that join then fails) and is a secret: it lets its holder register a machine with the master. Never run a pairing code you did not create for this user; running it gives whoever created it full control of the machine.

Pairing never overwrites: a machine id that already exists on the master with another host key, or a peer with other keys, is refused (`bunshin machine remove <id>` first, or pick another id; `pair join --replace` replaces a peer of the master with other keys on the joining side).

Accessor only (the AI machine accesses a machine but must not be accessed itself, and needs no sshd):

1. On the machine to be accessed (Windows: elevated terminal): `bunshin pair create --accessor` (default caps `full`; narrow with `--caps readonly` or `--caps read=auto,run=confirm`; `manage` is never granted).
2. On the AI machine: `bunshin pair join <code>`, or the printed one-liner when bunshin is not installed (Linux/macOS: `install.sh` without `--gate`, then `~/.local/bin/bunshin pair join <code>`; Windows: `$c='<code>'; $cl=1; irm <base>/install.ps1 | iex`, a client-only install).
3. Manual equivalent: on the AI machine `bunshin init --no-admin`; on the target `bunshin peer add laptop --ai-key "<contents of ~/.bunshin/keys/ai.pub>" --caps full`; on the AI machine `bunshin machine add gpu1 --host 192.0.2.10 --user alice --accept-new`.

Push (Linux/macOS targets the master can already reach with the user's own SSH keys):

```sh
bunshin push gpu1 --ssh alice@192.0.2.10 --name "Lab GPU server"     # optional: --port 22, --jump <host>, --grant <peerId>:<preset>
```

After adding, the master has `full+manage` on the new machine and the new machine has no rights on the master. Machine ids: lowercase letters, digits and `-`, up to 32 characters, starting with a letter or digit.

### Register with the AI client

Installers register automatically when `claude` or `codex` is on PATH (unless `-NoMcp` / `--no-mcp`). Otherwise:

```sh
bunshin mcp register --claude --codex --instructions
```

`--instructions` adds the usage and fallback rules to `~/.claude/CLAUDE.md` and `~/.codex/AGENTS.md`. The user must restart the AI client afterwards. Other MCP clients: `bunshin mcp register --print` shows the exact command, arguments and environment (stdio; on Linux/macOS the launcher with `gateway`; on Windows `node.exe` with `app\bin\bunshin.mjs gateway` and `BUNSHIN_ROOT`, because clients cannot start `bunshin.cmd` without a shell); set the client's tool timeout to about 900 s. Remove with `bunshin mcp unregister`.

### Verify

```sh
bunshin doctor                 # this machine and every machine; OK / WARN / FAIL lines with fix hints; exit 1 on FAIL
bunshin doctor --local         # this machine only, no connections
bunshin hello gpu1             # must succeed and show run = auto for the master
bunshin doctor --machine gpu1
```

On Windows run `bunshin doctor` in an elevated terminal, otherwise the gate, engine and helper checks are skipped.

Then, in a new AI session, call `machines`. The full checklist is `docs/ACCEPTANCE.md`.

### Changing permissions (the user does this)

Recommend the UI: `bunshin ui` → 权限 (unlock with the management passphrase). CLI equivalents on the target machine itself (Windows: admin PowerShell): `bunshin peer list`, `bunshin peer set <id> --caps <preset|cap=mode,...>`, `--until cap=2h`, `--expires 7d`, `--read-paths a,b`, `--write-paths a,b`, `bunshin peer suspend|resume|remove <id>`. Presets: `full`, `full+manage`, `readonly`, `none`. Suspending, removing, expiring or re-keying a peer ends its open sessions, running commands, forwards and transfers within about 2 seconds; jobs keep running and must be stopped with `job_stop`. `bunshin manage <machine> suspend-all` keeps the caller unless `--include-self`. Remind the user of the honest limits: `run` is full control of that account; `write` without `run` auto cannot touch bunshin's own files or startup files but can change any other file the account may write; `relay` lets a peer reach any host from that machine; on Windows file tools run elevated; the passphrase is a guard against an AI granting itself rights, not a vault.

### Uninstall

`bunshin uninstall [--keep-data] [--yes]`; on Windows `C:\ProgramData\bunshin\app\install\uninstall.ps1 [-KeepData] [-Yes]` as Administrator (it also removes the PATH entry and puts sshd back the way it was before the install, when that was recorded). Afterwards remove the machine on the master: `bunshin machine remove <id>`.
