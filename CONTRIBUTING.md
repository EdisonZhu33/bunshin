# 参与贡献 / Contributing

## 中文

欢迎参与 bunshin：报告问题、改进文档、修 bug、加功能都可以。

**提交前请知悉：** 你提交的任何贡献（Pull Request、补丁、代码、文档、图片等），都表示你同意以下两点：

1. 这些内容是你自己写的，或者你有权提交它们；
2. 维护者可以按本项目当前的许可证（PolyForm Noncommercial 1.0.0）发布它们，**也可以在将来以其他条款重新授权，包括商业许可**。

如果你不同意，请不要提交贡献；在 Issue 里描述你的想法同样很有帮助。

几点约定：

- bunshin 不使用任何 npm 依赖，只用 Node.js 内置模块（`node:` 开头）。开发和新安装需要 Node.js 22.12 及以上（引擎需要）；但 bunshin 自己的代码必须仍能在 Node.js 20 上启动，因为以前装好的机器可能还在用 20，`bin/bunshin.mjs` 不能因为版本退出。
- 实现以 `docs/DESIGN.md` 为准；代码和设计不一致时，在同一个改动里改正其中之一。
- 提交前运行 `npm test`（即 `node --test test/`）并确保通过。测试不能读写真实的用户目录，请用 `test/fixtures/tmpenv.mjs` 提供的临时目录。
- 代码、注释、给 AI 看的提示用英文；给用户看的界面、对话框和说明文档用中文。
- 文档、测试和示例里不要出现真实的 IP、主机名、用户名或密钥，请用 `192.0.2.x`、`alice`、`example` 之类的示例值。
- 安全问题请不要公开提 Issue，见 [docs/SECURITY.md](docs/SECURITY.md)。

### 测试

- 测试按模块分文件：`core-*`、`gate-*`、`gateway-*`、`cli-*`、`ops-*`、`install-*`、`desktop-*`、`engine-*`、`ui-*`、`e2e-*`、`docs-*`。只跑一个文件：`node --test test/<文件名>`。
- `test/fixtures/` 里是假的 ssh、引擎、npm、claude、桌面助手、守门程序等替身。其中一部分要带可执行权限（`git ls-files -s test/fixtures` 里是 `100755`），提交时请保留；改动替身只能向后兼容，别的测试也在用它们。
- 真实引擎的测试默认跳过：设 `BUNSHIN_TEST_ENGINE_DIR=<装好引擎的目录>`，或把引擎装进本仓库的 `.dev/engine`。经真实 sshd 的测试还需要 `BUNSHIN_TEST_SSHD=/usr/sbin/sshd`。
- 测试可以用环境变量缩短计时，例如 `BUNSHIN_WATCH_MS`、`BUNSHIN_KEEPALIVE_MS`、`BUNSHIN_KEEPALIVE_DEAD_MS`、`BUNSHIN_GATE_IDLE_MS`、`BUNSHIN_GRANT_IDLE_MS` / `BUNSHIN_GRANT_MAX_MS` / `BUNSHIN_GRANT_SESSION_MS`、`BUNSHIN_JOB_KEEP_DAYS`、`BUNSHIN_SET_RUN_LEVEL_CMD`、`BUNSHIN_NODE_DIST`（完整列表见 `docs/DESIGN.md` 和各测试文件）。
- `test/docs-commands.test.js` 检查 README、使用手册（docs/GUIDE.md）、SKILL.md、验收清单里写到的 `bunshin` 命令和参数是否真的存在，以及中英文 README 和使用手册的标题和代码块是否一一对应。改了命令行参数时，请同时改文档。

### 引擎锁文件

引擎版本固定在 `src/core/version.js` 里。升级引擎时：

1. 改 `src/core/version.js` 里 `ENGINE` 的版本，把 `engine/package-<旧版本>.json` 另存为 `engine/package-<新版本>.json` 并改里面的版本（这三个文件都按版本号找）；
2. 在一个空目录里把它复制成 `package.json`，运行 `npm install --ignore-scripts --package-lock-only --registry=https://registry.npmjs.org/`，把生成的 `package-lock.json` 复制回来，命名为 `engine/package-lock-<版本>.json`；
3. 每个条目的 `resolved` 必须是 `https://registry.npmjs.org/...`，必须有 `integrity`（`test/ops-engine.test.js` 会检查）；
4. 用 `node engine/snapshot.mjs <装好新引擎的目录>` 重新生成 `engine/dc-tools-<版本>.json`。

### Windows

Windows 代码目前没有 CI，在 Linux 上只做了静态检查。发布前请在 Windows 10 和 Windows 11 真机上运行 `test/desktop/SelfTest.cs`（用 `desktop/build.ps1` 编译）和 `test/desktop/smoke.ps1`，并走一遍 [docs/ACCEPTANCE.md](docs/ACCEPTANCE.md) 的「Windows 真机检查」。桌面助手只能用 C# 5 语法（.NET Framework 自带的 `csc.exe`）；`install.ps1` / `uninstall.ps1` 只能是 ASCII，并且要能在 Windows PowerShell 5.1 上运行。

### 第一次公开发布之前

- 检查提交历史里有没有个人信息（真实的地址、主机名、用户名、环境描述）。工作区里的文字已经是中性的，但更早的提交可能还有，需要改写历史后再推送。
- 检查作者身份：`git log --all --format='%an <%ae> / %cn <%ce>' | sort -u` 只能出现你打算公开的身份（例如托管服务提供的 no-reply 地址）；不对的话先改 `git config user.email`，再改写作者信息。

## English

Contributions are welcome: bug reports, documentation, fixes and features.

**Before you contribute:** by submitting any contribution (pull request, patch, code, documentation, images, etc.) you agree that:

1. you wrote it yourself, or you have the right to submit it; and
2. the maintainer may distribute it under this project's current license (PolyForm Noncommercial 1.0.0) **and may relicense it under other terms in the future, including commercial terms**.

If you do not agree, please do not submit a contribution; describing your idea in an issue is just as helpful.

Ground rules:

- No npm dependencies. Only Node.js built-ins (`node:` modules). Development and new installs need Node.js 22.12 or newer (the engine needs it), but bunshin's own code must still start on Node.js 20: machines installed earlier may still run it, so `bin/bunshin.mjs` must never exit because of the version.
- `docs/DESIGN.md` is the implementation contract. If code and design disagree, fix one of them in the same change.
- Run `npm test` (`node --test test/`) before submitting. Tests must never read or write the real home directory; use the temp tree from `test/fixtures/tmpenv.mjs`.
- Code, comments and AI-facing messages are English; end-user UI, dialogs and user docs are Chinese.
- No real IPs, hostnames, usernames or keys in docs, tests or examples. Use `192.0.2.x`, `alice`, `example`.
- Please report security issues privately, not in a public issue. See [docs/SECURITY.md](docs/SECURITY.md).

### Tests

- Test files are grouped by area: `core-*`, `gate-*`, `gateway-*`, `cli-*`, `ops-*`, `install-*`, `desktop-*`, `engine-*`, `ui-*`, `e2e-*`, `docs-*`. Run one file with `node --test test/<file>`.
- `test/fixtures/` holds stand-ins for ssh, the engine, npm, claude, the desktop helper, the gate and so on. Some must keep their executable bit (`100755` in `git ls-files -s test/fixtures`); keep it when committing. Change a fixture only in backward-compatible ways: other tests use it too.
- Real-engine tests are skipped unless `BUNSHIN_TEST_ENGINE_DIR` names an installed engine or `.dev/engine` exists in the checkout. Tests through a real sshd also need `BUNSHIN_TEST_SSHD=/usr/sbin/sshd`.
- Tests shorten timers with environment variables such as `BUNSHIN_WATCH_MS`, `BUNSHIN_KEEPALIVE_MS`, `BUNSHIN_KEEPALIVE_DEAD_MS`, `BUNSHIN_GATE_IDLE_MS`, `BUNSHIN_GRANT_IDLE_MS` / `BUNSHIN_GRANT_MAX_MS` / `BUNSHIN_GRANT_SESSION_MS`, `BUNSHIN_JOB_KEEP_DAYS`, `BUNSHIN_SET_RUN_LEVEL_CMD`, `BUNSHIN_NODE_DIST` (see `docs/DESIGN.md` and the test files for the rest).
- `test/docs-commands.test.js` checks that every `bunshin` command and option named in the READMEs, the user guides (docs/GUIDE*.md), SKILL.md and the acceptance checklist exists, and that the Chinese and English READMEs and user guides have the same headings and code blocks. When you change a command-line option, change the docs in the same commit.

### Engine lockfile

The engine version is pinned in `src/core/version.js`. To move to another engine version:

1. Change `ENGINE` in `src/core/version.js`, and save `engine/package-<old>.json` as `engine/package-<new>.json` with the new version inside (all three engine files are looked up by version).
2. In an empty directory, copy it to `package.json`, run `npm install --ignore-scripts --package-lock-only --registry=https://registry.npmjs.org/`, and copy the resulting `package-lock.json` back as `engine/package-lock-<version>.json`.
3. Every entry's `resolved` must start with `https://registry.npmjs.org/` and every entry must have `integrity` (`test/ops-engine.test.js` checks both).
4. Regenerate `engine/dc-tools-<version>.json` with `node engine/snapshot.mjs <dir with the new engine installed>`.

### Windows

The Windows code has no CI yet; on Linux it only gets static checks. Before a release, run `test/desktop/SelfTest.cs` (built with `desktop/build.ps1`) and `test/desktop/smoke.ps1` on real Windows 10 and Windows 11 machines, and walk the Windows section of [docs/ACCEPTANCE.md](docs/ACCEPTANCE.md). The desktop helper must stay C# 5 (the `csc.exe` that ships with .NET Framework); `install.ps1` / `uninstall.ps1` must stay ASCII-only and run on Windows PowerShell 5.1.

### Before the first public push

- Check the history for personal data (real addresses, host names, user names, descriptions of someone's setup). The working tree is neutral, but older commits may not be; rewrite them before pushing.
- Check the author identity: `git log --all --format='%an <%ae> / %cn <%ce>' | sort -u` must show only the identity you mean to publish (for example the hosting service's no-reply address); if not, fix `git config user.email` and rewrite the authorship.
