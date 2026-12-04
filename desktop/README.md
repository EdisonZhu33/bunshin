# bunshin 桌面助手 / desktop helper

`bunshin-desktop.exe` 运行在已登录用户的桌面会话里，替守门程序（gate）做只有桌面会话才能做的事：截屏、窗口列表、键盘鼠标、剪贴板、确认弹窗、通知、托盘图标，以及在桌面会话里（非管理员）执行命令。接口约定见 `docs/DESIGN.md` 第 7 节。

`bunshin-desktop.exe` lives in the logged-in user's desktop session and does for the gate what only that session can do: screenshots, window list, keyboard/mouse, clipboard, confirm dialogs, notifications, the tray icon and (non-elevated) desktop-session commands. The contract is `docs/DESIGN.md` §7.

---

## 中文

### 文件

| 文件 | 作用 |
|---|---|
| `BunshinDesktop.cs` | 全部源码，单文件 WinForms 程序。**只能用 C# 5**（.NET Framework 4.x 自带的 csc.exe）。文件带 UTF-8 BOM。 |
| `app.manifest` | 每显示器 DPI 感知（PerMonitorV2）、`asInvoker`、通用控件 v6。 |
| `build.ps1` | 用 csc 编译到 `-OutDir`。兼容 Windows PowerShell 5.1，不需要别的工具。 |
| `set-run-level.ps1` | 把计划任务 `bunshin-desktop` 的运行级别改成「最高」或「受限」并重启助手（安装程序和守门程序的 `desktopElevated` 开关都用它）。 |

### 编译

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File desktop\build.ps1 -OutDir C:\ProgramData\bunshin\app\desktop
```

实际执行的命令（DESIGN 里的命令再加 `/platform:anycpu /codepage:65001` 和 `/r:Accessibility.dll`）：

```
%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe /nologo /target:winexe /optimize+ /platform:anycpu /codepage:65001
  /out:<OutDir>\bunshin-desktop.build-xxxxxxxx.exe /win32manifest:desktop\app.manifest
  /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:System.Web.Extensions.dll /r:Accessibility.dll
  desktop\BunshinDesktop.cs
```

先编译成临时文件名再换上去；旧的 exe 正在运行时会被改名挪开（运行中的 exe 可以改名、不能覆盖），下次编译时删掉。成功时输出 exe 的完整路径，退出码 0。

C# 5 的限制：不能用 `$"..."`、`?.`、`nameof`、`=>`（lambda 和表达式体成员都不行，匿名函数一律写 `delegate { }`）、自动属性初始化、索引初始化、异常筛选 `when`、`using static`、`out var`、模式匹配。`test/desktop-helper.test.js` 会在 Linux 上做静态检查，但最终以 Windows 上真实编译为准。

### 命令行

```
bunshin-desktop.exe [--root DIR] [--run-dir DIR] [--open-ui] [--no-tray] [--log FILE]
bunshin-desktop.exe --write-icon FILE
```

| 参数 | 说明 |
|---|---|
| `--root DIR` | 安装根目录，默认 `BUNSHIN_ROOT` 环境变量，否则 `%ProgramData%\bunshin`。 |
| `--run-dir DIR` | 会合目录，默认 `BUNSHIN_RUN_DIR`，否则 `ROOT\run`。 |
| `--open-ui` | 用 `ROOT\bin\bunshin.cmd ui` 打开管理界面；如果本会话里已经有一个助手在运行，打开后就退出（开始菜单快捷方式用它）。 |
| `--no-tray` | 不显示托盘图标（测试用；此时 `notify` 返回 `shown:false`，`activity` 不做任何事，也不弹任何消息框）。 |
| `--log FILE` | 写诊断日志（只记方法名、耗时和错误，不记令牌、输入的文字、剪贴板或命令内容）。默认不写。 |
| `--write-icon FILE` | 把 bunshin 图标写成 `.ico` 文件（16、32、48、256 像素）后退出。安装程序用它给开始菜单快捷方式配图标。 |

退出码：0 正常（或本会话已有实例），2 参数错误，3 启动失败（例如会合目录不可写）。

同一会话只运行一个实例（命名互斥量 `Local\bunshin-desktop`）。

### 工作方式

1. 在 `127.0.0.1` 的随机端口监听，生成 32 字节随机令牌（64 位十六进制）。
2. 写会合文件 `RUN\desktop-<会话号>.json`：`{port, token, pid, sessionId, user, elevated, version, started}`。
   - 文件在原地用 `FileMode.CreateNew` 创建，**创建的那一刻**就带着最终的受保护 ACL（不是先写临时文件再改名），任何时刻非管理员进程都读不到令牌。
   - ACL：SYSTEM、Administrators 完全控制；OWNER RIGHTS 只有“删除”。OWNER RIGHTS 这一条取代了文件所有者默认拥有的“读权限/改权限”，所以普通权限的所有者自己也读不到、改不了 ACL，只能在退出时把文件删掉。
   - 如果旧的 `desktop-<会话号>.json` 删不掉（比如是提权实例留下的），改用 `desktop-<会话号>-<pid>.json`。守门程序取 pid 仍然存活的最新文件。
3. 协议：一条连接上收发以换行分隔的 JSON。请求 `{"id":1,"token":"...","method":"...","params":{...}}`，响应 `{"id":1,"result":...}` 或 `{"id":1,"error":"..."}`。
   - 令牌错误或者某一行不是 JSON 对象：直接断开连接，不回任何内容。连上后 15 秒内必须发出第一条请求。单行最长 16 MB。
   - 同一连接上的多个请求**并发**处理（确认弹窗等人的时候，截图和 activity 不用排队），所以响应可能乱序，请按 `id` 对应。
   - 输出的 JSON 只含 ASCII（大于 0x7e 的字符都写成 `\uXXXX`），和 `src/core/jsonl.js` 一致。
4. 方法：`ping`、`monitors`、`screenshot`、`windows`、`input`、`clipboard_get`、`clipboard_set`、`run`、`confirm`、`notify`、`activity`，参数和返回值见 DESIGN §7。补充说明：
   - 坐标都是物理像素、虚拟屏幕坐标。`screenshot` 的 `region` 也是虚拟屏幕坐标，优先于 `monitor`，会被裁到屏幕范围内。返回值多一个 `cursor`（当前鼠标位置）。
   - `ping` 还返回 `features`：`["confirm-guard","run-kill-on-close","input-budget"]`，守门程序据此判断助手支持哪些新行为。
   - `screenshot` 可选 `maxHeight`（守门程序默认把截图缩到宽、高都不超过 1600）。
   - 确认弹窗等待回答期间，`input` 和 `run` 一律失败，错误信息以 `confirm-pending:` 开头；守门程序把它转成「A confirmation dialog is open on <机器>; try again after it was answered.」。
   - `input` 可选 `budgetMs`：时间用完后不再开始新的动作，返回 `timeout: <n> of <m> actions done`（守门程序传自己的时限减 1 秒，这样不会在守门程序放弃之后还在打字）。绝对移动用 `MOUSEEVENTF_ABSOLUTE|MOUSEEVENTF_VIRTUALDESK`，之后用 `GetCursorPos` 核对，不对就用 `SetCursorPos` 校正。`type` 里的换行按回车键、制表符按 Tab 键发送。出错信息形如 `Action 2 (focus) failed: ... 2 of 5 action(s) were done.`
   - `run`：PowerShell 用 `-EncodedCommand`（不存在引号转义问题）。PowerShell 5.1 在这种方式下会把错误流写成 CLIXML，助手会把它还原成纯文本（错误、警告保留，进度丢弃）。cmd 前面加 `chcp 65001>nul &`。超时后结束整个进程树，`exitCode` 为 -1、`timedOut` 为 true。stdout/stderr 各最多保留 8 MB。请求它的连接断开时（守门程序结束、访问被收回），还在运行的命令连同子进程一起被结束；已经返回的 `run` 留下的程序（比如打开的记事本）不受影响。
5. 守门程序只信任通过验证的助手：可执行文件直接位于 `ROOT\app\desktop`，文件名是 `bunshin-desktop.exe` 或更新时 `build.ps1` 给运行中的旧助手改的名字（`bunshin-desktop.old-<14 位时间>-<4 位十六进制>.exe`，所以改这个命名规则时必须同时改守门程序）；进程属于安装时记录的桌面用户（`install-state.json` 的 `userSid`，没有时用计划任务的用户）；监听端口确实属于这个进程。验证结果复用 60 秒（期间仍用 `netstat` 核对端口归属），被拒绝的记录也记 60 秒。
6. 助手被结束后不会自己回来（计划任务的 `RestartCount` / `RestartInterval` 只重试启动失败的情况）：守门程序需要它时会运行 `schtasks /Run /TN bunshin-desktop` 并最多等 4 秒，成功后 60 秒内、失败后 10 分钟内不再重试；或者下次登录时启动。
7. 托盘菜单第一行显示助手当前的运行级别（「运行级别：管理员权限」或「普通权限」）。
8. 退出时删除会合文件：托盘「退出」、注销/关机（WM_ENDSESSION）、发给助手隐藏窗口的 WM_CLOSE（`taskkill /PID <pid>` 不带 `/F` 通常就是这样）都会正常清理。被强制结束时文件会留下，但下次启动会替换它，守门程序也会因为 pid 已不存在而忽略它。

### 确认弹窗

置顶，但**不抢焦点**（用户正在别的窗口打字时，回车或空格不会误点到它）。按钮：`允许一次`、`本次连接都允许`、`拒绝`，有倒计时，Esc 等于拒绝，直接关掉窗口也算拒绝。两个“允许”按钮：

- 只响应鼠标（不能获得焦点，键盘按不到）；
- 弹出后 0.8 秒内不可点，防止原本要点别处的一下点到它；
- 弹窗打开期间装一个低级鼠标钩子，**由程序模拟的点击（SendInput 等，带 LLMHF_INJECTED 标志）会被忽略**。这样 AI 不能用 bunshin 自己的 `input` 工具、也不能用桌面会话里的脚本替用户点“允许”。代价是：通过 TeamViewer 一类靠模拟输入的远程控制软件操作时，也点不了“允许”（远程桌面 mstsc 不受影响）。这种情况请把对应能力改成 auto 或 deny。
- 点击还必须落在**最后一次真实的鼠标移动**把指针放到的位置（误差 2 像素以内）。程序先把指针挪到按钮上（`SetCursorPos` 或模拟的移动）、再等人点下去，这一下会被忽略并提示「鼠标指针不是你亲手移到按钮上的」；弹窗正好出现在静止的指针下面时，也要先稍微动一下鼠标。移动或改变窗口大小会重新等待 0.8 秒。Windows 不先产生鼠标移动的触摸、手写笔点按会被拒绝（宁可拒绝；真机上还没验证）。
- 对按钮调用 UI Automation 的「调用」、发 `BM_CLICK` 都不会放行。
- 仍然防不住：已经以管理员身份运行在同一个桌面会话里的程序可以伪造输入；人还在移动鼠标时被程序挪动的指针，接着又有真实的移动，之后的点击会被算作手动。

### 诚实的限制

- 令牌只防“别的用户”和“低权限进程”。和助手同一用户、同一完整性级别的进程可以直接读助手进程的内存，也可以自己调用 SendInput；助手并不能挡住它们。
- `RUN` 目录允许普通用户创建文件，所以同一用户的程序可以伪造一个 `desktop-*.json` 指向自己的端口。它拿不到真令牌，冒充不了守门程序；守门程序（`src/gate/desktop-client.js`）连接前会核实可执行文件的位置和名字、进程的用户、端口的归属（见上面「工作方式」第 5 条）。剩下的缺口：验证结果复用 60 秒，期间不核对进程的创建时间，所以 pid 在这 60 秒内被一个新进程复用、并且它恰好监听同一个端口时会被误认；要做到这一步，程序已经得在这台机器上运行。
- 截图看到的是当前会话的桌面；会话锁定、切换到别的用户或远程会话断开时，`ping` 报 `locked:true`，截图和输入返回 `Screen is locked`。
- 提权窗口（UIPI）收不到非提权助手发出的键鼠输入，Windows 也不会报错。需要时把 `desktopElevated` 打开，让助手以最高权限运行。

### 测试

- Linux（`npm test` 的一部分）：`node --test test/desktop-helper.test.js`，静态检查 C# 5 语法、DESIGN 常量、中文界面文字、build.ps1/清单。
- Windows 自测（不显示任何窗口、不发任何输入、不碰剪贴板）：

  ```powershell
  powershell -NoProfile -ExecutionPolicy Bypass -File desktop\build.ps1 -OutDir $env:TEMP\bunshin-selftest `
    -Name selftest.exe -Target exe -Main Bunshin.Desktop.Tests.SelfTest -Extra test\desktop\SelfTest.cs
  & $env:TEMP\bunshin-selftest\selftest.exe
  ```

  请用普通权限运行一次（检查非管理员读不到会合文件、改不了它的 ACL），可以再用管理员权限运行一次（检查 ACL 的具体内容）。退出码等于失败个数。
- `selftest.exe --ui`：额外打开一个确认弹窗几秒钟，检查除了真人点击之外的方式都放行不了（不要去点它）。
- Windows 冒烟测试：在桌面会话里启动 `bunshin-desktop.exe --run-dir <临时目录>\run --no-tray`，然后在**管理员** PowerShell 里运行 `test\desktop\smoke.ps1 -RunDir <临时目录>\run`。它检查 ping 和 `features`、并发请求、显示器、截图（保存为 `shot.jpg` 并解码核对尺寸）、窗口列表、input 的各种出错路径和时间上限、连接断开时还在运行的命令被结束、错误令牌和坏行会被断开。加 `-Move` 时只发一个动作：把鼠标移到它**当前所在的位置**。默认不会弹窗、打字、点击或改剪贴板。
  - `-Dialog`：打开一个确认弹窗约 12 秒，尝试用 UI Automation、`BM_CLICK`、投递的鼠标消息放行，弹窗必须超时。不要去点它。
  - `-Peer <访问者id> [-Launcher <bunshin.cmd 路径>]`：像 sshd 那样为这个访问者启动一次守门程序，经守门程序截一张 PNG（保存为 `gate-shot.png`）；这个访问者需要「截屏」权限。
  - `-Install`：先检查安装目录（`-RunDir` 的上一级）里 `node\node.exe`、`app\bin\bunshin.mjs`、`bin\bunshin.cmd` 的所有者和写权限，以及没有留下 `tmp-install-*`。
- `set-run-level.ps1`：`powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File desktop\set-run-level.ps1 -Elevated <0|1> [-TaskName bunshin-desktop]`，需要管理员权限。只输出一行 JSON：`{"ok":true,"runLevel":"Highest"}`（或 `"Limited"`），退出码 0；失败时 `{"ok":false,"error":"..."}`，退出码 1。没人登录时也返回 ok，助手在下次登录时以新级别启动。

---

## English

### Files

| File | Purpose |
|---|---|
| `BunshinDesktop.cs` | The whole program, a single-file WinForms app. **C# 5 only** (the csc.exe that ships with .NET Framework 4.x). Saved as UTF-8 with BOM. |
| `app.manifest` | Per-monitor (v2) DPI awareness, `asInvoker`, common controls v6. |
| `build.ps1` | Compiles with csc into `-OutDir`. Windows PowerShell 5.1, no other tools. |
| `set-run-level.ps1` | Sets the run level of the `bunshin-desktop` scheduled task (Highest or Limited) and restarts the helper; used by the installer and by the gate's `desktopElevated` switch. |

### Build

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File desktop\build.ps1 -OutDir C:\ProgramData\bunshin\app\desktop
```

The compile command is DESIGN's plus `/platform:anycpu` (64-bit on 64-bit Windows), `/codepage:65001` (Chinese strings survive any system code page; the BOM alone would also do) and `/r:Accessibility.dll` (the confirm buttons' accessibility object implements IAccessible). The exe is built under a temporary name and swapped in; a running old exe is renamed aside and removed by a later build. Prints the exe path; exit code 0 on success, 1 on failure. Extra parameters (`-Extra`, `-Main`, `-Name`, `-Target exe`) exist for the self-test.

C# 5 means: no `$"..."`, `?.`, `nameof`, `=>` (neither lambdas nor expression-bodied members; write anonymous methods as `delegate { }`), auto-property initializers, index initializers, exception filters, `using static`, `out var`, pattern matching. `test/desktop-helper.test.js` checks this statically on Linux; the real compile on Windows is authoritative.

### Command line

`bunshin-desktop.exe [--root DIR] [--run-dir DIR] [--open-ui] [--no-tray] [--log FILE]` or `bunshin-desktop.exe --write-icon FILE`

- `--root`: default `BUNSHIN_ROOT`, else `%ProgramData%\bunshin`. `--run-dir`: default `BUNSHIN_RUN_DIR`, else `ROOT\run` (same overrides as `src/core/platform.js`).
- `--open-ui`: start `ROOT\bin\bunshin.cmd ui`; exit afterwards if another instance already runs in this session.
- `--no-tray`: no tray icon, no message boxes (tests). `notify` returns `shown:false`, `activity` is a no-op.
- `--log FILE`: diagnostic log (method names, timings, errors; never tokens, typed text, clipboard or command text). Off by default.
- `--write-icon FILE`: write the bunshin icon as an `.ico` (16, 32, 48 and 256 px) and exit; the installer uses it for the Start menu shortcut.
- Exit codes: 0 ok / already running, 2 bad arguments, 3 startup failed (e.g. run dir not writable). One instance per session (`Local\bunshin-desktop`).

### How it works

- Listens on `127.0.0.1:0` (exclusive address use) with a random 32-byte hex token, then writes `RUN\desktop-<sessionId>.json` `{port, token, pid, sessionId, user, elevated, version, started}`.
- The rendezvous file is **created in place with `FileMode.CreateNew` and its final protected DACL** (no temp file + rename), so the token is never readable by non-admins, not even briefly: SYSTEM + Administrators full control, plus an OWNER RIGHTS (S-1-3-4) entry granting only delete. OWNER RIGHTS replaces the owner's implicit READ_CONTROL/WRITE_DAC, so the non-elevated owner can delete the file on exit but cannot read it or re-grant itself access. If an old `desktop-<sid>.json` cannot be replaced (e.g. left by an elevated instance), `desktop-<sid>-<pid>.json` is used.
- Protocol: newline-delimited JSON on a persistent connection. Wrong token or a malformed line closes the connection without a response; the first request must arrive within 15 s; lines up to 16 MB. Requests on one connection run **concurrently** (a pending confirm must not hold up activity or screenshots), so responses may come out of order: match them by `id`. Output JSON is ASCII-safe (`\uXXXX` above 0x7e), like `src/core/jsonl.js`.
- Extras beyond DESIGN §7: `ping` also returns `pid` and `tray`; `monitors[].name`; `screenshot.cursor`; `run.ms`. `region` is in virtual-screen pixels and wins over `monitor`.
- `ping.features` = `["confirm-guard","run-kill-on-close","input-budget"]`; the gate reads it to know which behaviors the helper has. `screenshot` takes an optional `maxHeight` (the gate scales to at most 1600 x 1600 by default).
- While a confirm dialog is pending, `input` and `run` fail with an error that starts with `confirm-pending:`; the gate turns it into `A confirmation dialog is open on <machine>; try again after it was answered.`
- `input` takes an optional `budgetMs`: no new action is started once it is used up, and the call fails with `timeout: <n> of <m> actions done` (the gate sends its own limit minus 1 s, so nothing is typed after the gate gave up). Absolute moves use `MOUSEEVENTF_ABSOLUTE|MOUSEEVENTF_VIRTUALDESK`, are checked with `GetCursorPos` and corrected with `SetCursorPos` if needed. `type` sends `\n` as Enter and `\t` as Tab.
- `run` (desktop session, non-elevated): PowerShell via `-EncodedCommand` (no quoting issues); PowerShell 5.1 then writes its error stream as CLIXML, which the helper converts back to plain text (errors/warnings kept, progress dropped). cmd gets `chcp 65001>nul &`. On timeout the process tree is killed, `exitCode` is -1. stdout/stderr are capped at 8 MB each. A `run` still in progress when the connection that requested it closes (the gate ended, access was revoked) is killed with its children; what a `run` that already returned left running (a Notepad it opened) stays.
- The gate trusts a helper only after verifying it: the image lies directly in `ROOT\app\desktop` and is named `bunshin-desktop.exe` or the aside name `build.ps1` gives a running helper during an update (`bunshin-desktop.old-<14 digits>-<4 hex>.exe`; change that pattern only together with the gate); the process belongs to the recorded desktop user (`install-state.json` `userSid`, else the scheduled task's user); the listening port belongs to that process. A verification is reused for 60 s (with a `netstat` port-owner check); refusals are remembered for 60 s too.
- A helper that was ended does not come back by itself (the task's `RestartCount` / `RestartInterval` only retry a start that failed). The gate runs `schtasks /Run /TN bunshin-desktop` when it needs one and waits up to 4 s; it does not try again for 60 s after a start that worked or 10 min after one that failed. Otherwise the helper starts at the next logon.
- The first line of the tray menu shows the run level (运行级别：管理员权限 / 普通权限).
- The rendezvous file is deleted on tray 退出, logoff/shutdown (WM_ENDSESSION), and WM_CLOSE to one of the helper's hidden windows (what `taskkill /PID` without `/F` usually sends; not guaranteed). After a forced kill it stays behind; the next start replaces it and clients ignore it because its pid is dead.

### Confirm dialog

Topmost but shown **without activation** (keystrokes meant for another window cannot answer it). Buttons 允许一次 / 本次连接都允许 / 拒绝, a countdown, Esc and closing = deny. The two allow buttons are mouse-only (never focusable), armed after 0.8 s, and **ignore software-injected clicks** (a WH_MOUSE_LL hook, installed only while a dialog is open, checks `LLMHF_INJECTED`), so neither bunshin's own `input` tool nor a script in the desktop session can approve a request. Side effect: remote-control tools that inject input (TeamViewer and the like) cannot approve either; Remote Desktop (mstsc) is not affected.

A click also counts only where the last **non-injected** mouse move left the pointer (within 2 px). A program that warps the pointer onto an allow button (`SetCursorPos` or an injected move) just before the person clicks is ignored with 「鼠标指针不是你亲手移到按钮上的…」; a dialog that opens under a resting pointer needs a small hand move first. Moving or resizing the window re-arms the 0.8 s delay. Touch and pen taps that Windows does not precede with a mouse move are refused (fail closed; not yet checked on real hardware). UI Automation invoke and `BM_CLICK` on the buttons do nothing.

Limits that stay: a program already running elevated in the same session can forge input; a warp made while the person is still moving the mouse is followed by a real move from the new place, and a click after that counts.

### Honest limits

- The token protects against other users and lower-integrity processes only. A process running as the same user at the same integrity level can read the helper's memory and can call SendInput itself.
- Users may create files in `RUN`, so a same-user program could plant a fake `desktop-*.json` pointing at its own port. It cannot learn the real token, so it cannot impersonate the gate, and the gate (`src/gate/desktop-client.js`) verifies image location and name, process owner and port owner before trusting a file (see "How it works" above). What is left: a verification is reused for 60 s without checking the process creation time, so a pid reused within that time by a new process that also listens on the same port would be taken for the helper; that requires a program already running on the machine.
- Locked, switched-away or disconnected sessions report `locked:true`; screenshots and input fail with `Screen is locked`.
- UIPI: a non-elevated helper cannot send input to elevated windows, and Windows reports no error. Use `features.desktopElevated` when needed.

### Tests

- Linux, part of `npm test`: `node --test test/desktop-helper.test.js` (static checks: C# 5 syntax, DESIGN constants, Chinese UI strings, build script, manifest).
- Windows self-test (`test/desktop/SelfTest.cs`, compiled together with the helper; shows no window, sends no input, leaves the clipboard alone): build with the command in the Chinese section, run once non-elevated (rendezvous ACL: the owner can neither read the file nor rewrite its DACL) and optionally once elevated (exact DACL). Exit code = failures.
- `selftest.exe --ui` also opens one confirm dialog for a few seconds and checks that nothing but a real click approves it (do not click it).
- Windows smoke test (`test/desktop/smoke.ps1`): start `bunshin-desktop.exe --run-dir <tmp>\run --no-tray` in the desktop session, then run the script **elevated** with `-RunDir <tmp>\run`. Checks ping and its `features`, pipelining, monitors, screenshots (saved as `shot.jpg` and decoded), windows, input error paths and the time budget, that a command still running ends when its connection closes, and that a wrong token or malformed line closes the connection. `-Move` sends one action only: a move to the cursor's current position. By default no dialogs, typing, clicks or clipboard changes.
  - `-Dialog`: opens one confirm dialog for about 12 s and tries to approve it without a real click (UI Automation invoke, `BM_CLICK`, posted mouse messages); it must time out. Do not click it.
  - `-Peer <accessor id> [-Launcher <path of bunshin.cmd>]`: starts a gate session the way sshd would for that accessor and takes a PNG screenshot through the gate (`gate-shot.png`); the accessor needs `screen`.
  - `-Install`: first checks owner and write access of `node\node.exe`, `app\bin\bunshin.mjs` and `bin\bunshin.cmd` in the install directory (the parent of `-RunDir`) and that no `tmp-install-*` is left.
- `set-run-level.ps1`: `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File desktop\set-run-level.ps1 -Elevated <0|1> [-TaskName bunshin-desktop]`, elevated. Prints exactly one JSON line: `{"ok":true,"runLevel":"Highest"}` (or `"Limited"`), exit 0; on failure `{"ok":false,"error":"..."}`, exit 1. With nobody logged on it still answers ok, and the helper starts with the new level at the next logon.
