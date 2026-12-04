# bunshin 安全说明

这份文档说明 bunshin 防什么、不防什么，出了问题怎么撤销访问，以及怎么报告安全问题。English summary at the end.

## 一、bunshin 要防的是什么

bunshin 让一个 AI 代理能操作你的其它机器。加密和认证全部交给 OpenSSH，bunshin 不自己实现任何加密或认证协议。所以 bunshin 主要防的不是「有人破解加密」，而是这三类事情：

1. **AI 做了你没打算让它做的事**：误操作，或者被网页、文件、命令输出里藏着的指令诱导（提示注入）。
2. **一台机器出事后，顺着 bunshin 扩散到其它机器。**
3. **网络上的其他人连进来。**

## 二、各部分是怎么保护的

| 部分 | 做法 |
|---|---|
| 连接 | 全部走 OpenSSH。bunshin 用自己的 `known_hosts`，每台机器的主机公钥在添加时固定，之后只要不匹配就拒绝连接（`StrictHostKeyChecking=yes`）。不转发 agent、不转发端口。 |
| 授权 | bunshin 的公钥写进 `authorized_keys` 时总是带 `restrict`（禁止终端、端口转发、agent 和 X11 转发）和强制命令，只能启动守门程序。强制命令里带着这把公钥的指纹（`--fp`），守门程序会核对它：换过的旧密钥即使还连着，也会被拒绝。设了整体有效期的访问者，会同时写入 `expiry-time`，由 sshd 自己执行。暂停或过期的访问者没有这一行。bunshin 只改它自己标记好的区块，不动其它行。 |
| 权限检查 | 权限清单存放在被访问的机器上，由那里的守门程序在**每一次调用**时检查：能力、有效期、目录限制、受保护路径、是否需要确认。清单一改，下一次调用就按新的执行；连着的会话、传输和端口转发每 2 秒重新检查一次，失去权限后几秒内结束。 |
| bunshin 自己的文件 | 程序和引擎目录、守门程序数据、`~/.bunshin`、启动器、运行守门程序的 Node.js、`authorized_keys`（Windows 上是整个 `C:\ProgramData\bunshin` 和 `C:\ProgramData\ssh`）任何时候都不能通过文件工具和传文件读写，和受保护路径的开关无关。shell 启动文件、自动启动目录等「之后会自动运行」的位置，只有「跑命令」是自动的访问者才能写。 |
| 引擎 | Desktop Commander 作为守门程序的子进程运行，只有守门程序放行的调用才会转给它。它的进程工具和配置工具都归入「跑命令」。版本固定为 0.3.4，依赖按随附的锁文件安装（每个包的校验值固定），遥测关闭。运行时不允许它下载浏览器；`read_file` 不读网址；生成 PDF 会启动浏览器，所以需要「跑命令」。 |
| 两把密钥 | 「AI 密钥」给 AI 用；「管理密钥」用来改权限，用管理密码加密存放，只在内存里解密，通过 bunshin 内置的 ssh-agent 交给 ssh，从不以明文落盘。目标机器上，AI 密钥不能调用管理功能，管理密钥只能调用管理功能。 |
| 方向性 | 新加入的机器对主控没有任何权限。A 能操作 B，不代表 B 能操作 A。 |
| 本地文件权限 | Linux / macOS：`~/.bunshin` 及守门程序数据目录为 0700，私钥 0600。Windows：安装目录 `C:\ProgramData\bunshin` 在创建时就设好权限（属主是管理员组，只有 SYSTEM 和管理员能改），守门程序数据目录只有 SYSTEM 和管理员可访问；目录已经存在但不可信时安装会停下，加 `-Repair` 才会把可疑内容挪开后重装。AI 私钥只有当前用户可读。 |
| Windows 桌面助手 | 只监听 `127.0.0.1` 的随机端口，每个请求都要带随机令牌；令牌文件创建时就只有 SYSTEM 和管理员能读，非提权的程序拿不到。守门程序只信任安装目录 `app\desktop` 里的 `bunshin-desktop.exe`（更新时被挪开的旧版本也算），而且进程属于安装时记录的桌面用户、端口确实归这个进程所有；验证结果最多复用 60 秒。确认弹窗只认真人的点击：程序模拟的点击、被程序挪到按钮上的鼠标指针都不算；弹窗打开期间，桌面会话的命令和键鼠操作一律拒绝。 |
| 管理界面 | 只监听 `127.0.0.1`；每个接口请求都要带随机令牌，并校验 `Host` 和 `Origin`（防止网页借你的浏览器调用它）；10 分钟没有请求自动退出；解锁后 15 分钟不操作自动上锁。 |
| 审计 | 每次决定都记在被访问的机器上：谁、什么工具、什么能力、允许还是拒绝、命令文字或路径（截断到 300 字），从不记录文件内容，也不记录 `input` 打的字（只记长度）。 |
| Windows 防火墙 | 安装时新建的规则 `bunshin-sshd` 默认只允许本地子网和 Tailscale 网段访问 sshd。 |

## 三、具体场景：防得住什么，防不住什么

| 场景 | 结果 |
|---|---|
| AI 想做没授权的事（比如没有「写文件」却要写文件） | **防得住。** 目标机器上直接拒绝，并记入审计日志。 |
| AI 想读 `~/.ssh`、云服务凭据、浏览器资料等受保护路径 | **用文件工具和传文件时防得住。** 用「跑命令」时防不住，见下一条。 |
| AI 有某台机器的「跑命令」 | **在那台机器上什么都防不住。** 「跑命令」等于这个账户能做的一切，包括读受保护路径、改 bunshin 自己的文件和权限清单、删审计日志。目录限制和受保护路径都管不住它。 |
| AI 只有「写文件」，没有自动的「跑命令」 | **部分防得住。** 它改不了 bunshin 自己、权限清单、ssh 登录文件和会自动运行的启动文件；但能改这个账户能写的其它任何文件，包括你以后会运行的程序和脚本，等你运行时就等于跑了它写的命令。真正的边界是写目录限制（`--write-paths`）。 |
| AI 想生成 PDF 或让引擎读网址 | 生成 PDF（`write_pdf`、写 `.pdf` 文件）会在那台机器上启动浏览器打开 AI 给的内容，所以需要「跑命令」（Windows 上还要「管理员」）。`read_file` 读网址的功能关掉了。 |
| AI 想通过 bunshin 给自己加权限 | **通过 bunshin 的工具做不到。** AI 能用的 MCP 工具里没有管理功能；管理功能只认管理密钥，管理密钥要管理密码才能解开。但如果 AI 有某台机器的「跑命令」，它可以在那台机器上直接改 bunshin 的文件（上一条）。 |
| AI 读到的内容里藏着恶意指令（提示注入） | **部分防得住。** 权限决定了它最多能做什么。把高风险能力设成「确认」或「拒绝」，或者只给有效期，可以限制损失；审计日志可以事后查。若「跑命令」是自动允许，被诱导的 AI 能做那个账户能做的一切。 |
| Windows 上的文件工具 | 守门程序以管理员账户运行，**文件工具也是提权的**，能读写其他用户的目录和系统文件（受保护路径除外）。请用目录限制约束它们。 |
| 网络上的其他人 | 由 OpenSSH 认证。Windows 防火墙默认只放行本地子网和 Tailscale。如果你不需要密码登录，安装时加 `-KeyOnly` 关闭 sshd 的密码登录。 |
| 中间人冒充目标机器 | **防得住。** 主机公钥已固定，不匹配就拒绝连接。配对时，主控的主机公钥包含在配对码里；新机器的主机公钥通过已认证的连接报给主控。 |
| 一台目标机器被攻破 | 它默认对主控和其它机器**没有任何权限**，不能顺着 bunshin 反向访问。但它返回给 AI 的内容（命令输出、文件内容）会进入 AI 的上下文，可能成为提示注入，进而影响 AI 对其它机器的操作；从它传过来的文件也可能有问题。 |
| 主控上有恶意程序（以同一个系统用户运行） | **防不住。** AI 密钥不加密，恶意程序可以直接用它；也可以记录你输入的管理密码。管理密码是防 AI 顺手给自己加权限的护栏，**不是保险箱**。 |
| 拿到管理密钥文件（`keys/admin.pem`）的人 | 可以离线猜管理密码。请使用足够长、不在别处用过的管理密码。 |
| 主控电脑丢失或被盗 | AI 密钥不加密，拿到电脑的人可以按主控现有的权限访问各台机器。请立刻在所有目标机器上撤销主控的访问（见第四节）。建议主控开启全盘加密。 |
| 配对码泄露 | 配对码默认 10 分钟内有效，只能用一次。拿到它的人可以把一台他控制的机器登记进你主控的机器列表（但得不到主控上的任何权限）；风险是之后你或 AI 把文件、命令发到那台冒充的机器上。只用可信的渠道传配对码，用完后用 `bunshin machine list` 核对一下。 |
| 别人给你一个配对码让你运行 | **非常危险。** 配对码里带着「主控」的公钥，运行它就等于把这台机器的完全控制权（含管理）交给生成配对码的人。只运行你自己生成的配对码。 |
| 端口转发 | 「端口转发」会把目标机器上只监听本机的服务暴露到主控的 `127.0.0.1` 端口；转发期间，主控上的其它程序和其它本地用户也能连这个端口。 |
| 中转 | 有「中转」（`relay`）权限的访问者，可以让这台机器替它连任意主机和端口，也就是进到这台机器所在的网络。「完全控制」预设包含它（能跑命令本来就能连出去）；只给读文件等有限权限的访问者，不要再单独开它。「端口转发」只覆盖这台机器自己：按解析出来的地址判断（任何写法的本机回环地址、`0.0.0.0`、这台机器自己的网卡地址），解析到别处的都算中转，两种都有的名字直接拒绝。 |
| 传文件的 `local:` 一侧 | 主控本机一侧不套用受保护路径（那是你自己的机器，AI 客户端通常本来就能读写它）。所以 AI 可以把主控上你的用户能读的任何文件传到有写权限的目标机器上。 |
| Linux / macOS 主控的连接复用 | 用 AI 密钥连 Linux / macOS 目标的 ssh 连接会在 `~/.bunshin/cm/`（0700）里保留 60 秒的复用通道，每台机器、每条线路、每把密钥各用一个。路径过长时改用 `/tmp` 下按用户和客户端目录区分的短路径，只接受当前用户拥有、权限为 0700 的真实目录。这期间同一用户下的程序可以借用复用通道，效果等同于拿到 AI 密钥。管理密钥的连接和连 Windows 目标的连接从不复用；不复用时 bunshin 明确关掉复用，你自己 `~/.ssh/config` 里的复用设置也接不进来。 |
| 管理界面的令牌 | 打开窗口时只把一次性启动码交给浏览器（30 秒内有效、只能用一次），会话令牌不出现在任何命令行里。启动码在被用掉之前，能看到进程列表或读到私有临时文件的同一用户程序可以抢先用它换到令牌；界面解锁期间，拿着令牌就能不输密码改权限。用完管理界面请关掉窗口或把它上锁。 |
| 「确认」弹窗 | 坐在那台机器前的人点「允许」就会放行，bunshin 信任在场的人。没人确认时超时拒绝，不会放行。一次传输或一条端口转发只问一次，答案按操作记住一段时间（「允许一次」闲置 30 分钟、最长 12 小时；「本次连接都允许」30 分钟）；这个访问者的权限有任何改动，记住的答案全部作废。**防不住：** 已经以管理员身份运行在同一个桌面会话里的程序可以伪造点击；人还在移动鼠标时被程序挪动的指针，有可能被当成手动移动。 |
| 审计日志 | 能记录，不能防篡改。有「跑命令」的访问者可以修改或删除它。如果你把密码写在命令行里，它会进入审计日志的摘要（`input` 打的字不会）。 |
| 引擎本身 | Desktop Commander 是第三方代码，以守门程序的身份运行（Windows 上是管理员）。bunshin 在把调用交给它之前检查权限和路径，但信任引擎本身没有恶意。版本和全部依赖都按锁文件固定。 |

## 四、安装与更新（供应链）

- 一行安装命令（`irm ... | iex`、`curl ... | sh`）会从 GitHub 的 main 分支下载并运行脚本。v0.1 的安装包**没有签名，也没有固定到某个版本**，你信任的是这个仓库。更谨慎的做法：先下载脚本看一遍；或者用你审阅过的源码目录安装（Windows `-FromDir`，Linux / macOS `--from-dir`），或用离线安装包（`-Bundle` / `--bundle`）。
- 需要下载 Node.js 时，会按 nodejs.org 公布的 `SHASUMS256.txt` 校验 SHA-256。这能发现下载损坏，但校验文件来自同一个网站。
- 引擎按 bunshin 随附的锁文件从 npm 安装（`npm ci`）：`@wonderwhy-er/desktop-commander@0.3.4` 和它的每个依赖的版本、下载地址（只允许 registry.npmjs.org）和校验值都是固定的，并跳过所有安装脚本。安装和运行时都不会下载浏览器。`bunshin doctor` 会提示不是按锁文件装的引擎。
- 用 `BUNSHIN_INSTALL_BASE` 或 `pair create --base-url` 指定镜像时，你信任的就是那个镜像。
- 自动更新默认关闭。打开后，AI 连到这台机器或本机启动网关时，每天最多检查一次，有新版本就从 GitHub 的 main 分支更新本机（同样没有签名）。只在 Linux / macOS 上、只对用安装程序装好的那份生效；Windows 上没有自动更新。

## 五、怎么撤销访问

### 立刻断开

按从方便到彻底的顺序：

1. **管理界面：** `bunshin ui` →「权限」→ 选中目标机器，点开某个访问者，选「暂停」或「移除」；或在「设备」页点「断开所有访问」（会保留你正在用来管理的那个访问者）。
2. **在目标机器上直接操作**（Windows 请用管理员 PowerShell）：

   ```sh
   bunshin peer list
   bunshin peer suspend <访问者id>     # 暂停，之后可以 bunshin peer resume 恢复
   bunshin peer remove <访问者id>      # 彻底移除
   ```

3. **从主控远程操作**（需要管理密码）：`bunshin manage <机器> suspend-all`（默认保留主控自己；连自己也断开加 `--include-self`）。
4. **兜底：** 在目标机器上删掉 `authorized_keys` 里从 `# >>> bunshin managed block` 到 `# <<< bunshin managed block <<<` 的内容，或者停掉 sshd，或者运行 `bunshin uninstall`。`authorized_keys` 的位置：Linux / macOS 是 `~/.ssh/authorized_keys`；Windows 上管理员账户是 `C:\ProgramData\ssh\administrators_authorized_keys`，普通账户是 `%USERPROFILE%\.ssh\authorized_keys`。注意：只删这几行而不改权限清单的话，下一次 `bunshin gate sync` 或任何权限修改都会把它们写回来。

暂停或移除后，`authorized_keys` 里对应的行立即去掉，新连接进不来；已经连着的会话、正在跑的命令、端口转发和传输在几秒内（约 2 秒）结束。整体到期、换了密钥、或只收回某一项能力时也一样（只收回「跑命令」时，正在跑的命令被结束，会话保留）。之前「确认」时给过的允许全部作废。**已经启动的后台任务（`job_start`）不会自动停止**：用 `job_list` / `job_stop` 结束，或在那台机器上自己检查（任务记录在守门程序数据目录的 `jobs/` 下，`meta.json` 里有进程号）。

例外：一台刚从旧版本更新的机器上，更新之前就已经建立的连接还没有和密钥绑定，换密钥不会结束它（暂停和移除仍然会）；它重连一次之后就正常了。

### 主控丢了或被攻破

1. 在每一台目标机器上移除主控这个访问者（上面的方法 1、2 或 4。主控已不可信，不要用它做方法 3）。
2. 在新的主控上重新安装或 `bunshin init`，生成新的密钥，再用配对码或推送重新添加各台机器。
3. 查看各台机器的审计日志（管理界面「记录」页，或在目标机器的守门程序数据目录 `logs/` 下），检查 `authorized_keys` 里有没有不认识的行。

### 平时就可以做的

- 只给需要的能力；「跑命令」尤其慎重。
- 临时需要的权限用有效期（`--until`），一次性的访问者用整体有效期（`--expires`）。
- 有人在场的 Windows 机器，把高风险能力设成「确认」。
- 用目录限制把文件读写约束在工作目录里。
- 安装时没有设管理密码的机器，之后运行 `bunshin init` 设置，再用 `bunshin machine admin-key <机器>` 把管理密钥登记过去。这条命令通过 AI 密钥在那台机器上运行 `bunshin peer set`，所以只对允许本机「跑命令」（自动，或确认时有人点允许；Windows 还要「管理员」）的机器有效；也就是说，在那些机器上 AI 本来就能做同样的事。

## 六、报告安全问题

- **请不要在公开的 Issue 里写漏洞细节。**
- 首选 GitHub 的私密漏洞报告：仓库的 Security 页面 →「Report a vulnerability」（<https://github.com/EdisonZhu33/bunshin/security/advisories/new>）。
- 如果这个入口不可用：开一个 Issue，只写「需要私下报告一个安全问题」，不写任何细节；或通过作者的 GitHub 主页 <https://github.com/EdisonZhu33> 联系。
- 报告里请附上：`bunshin version` 的输出、操作系统、复现步骤、你认为的影响。
- 支持范围：最新版本（main 分支，当前 0.1.x）。

---

## English summary

**Threat model.** bunshin relies on OpenSSH for all crypto, authentication and host identity (pinned host keys, `StrictHostKeyChecking=yes`). Its keys sit in `authorized_keys` with `restrict` and a forced command that can only start the gate. The gate on the accessed machine checks every call against that machine's own permission list (capability, expiry, path allow-lists, protected paths, confirmation) and writes an audit log. The goal is to limit what an AI agent (mistaken or prompt-injected) can do, to keep one compromised machine from spreading through bunshin, and to keep network strangers out.

**Not protected:** anything a peer with `run` does on that machine (`run` is full control of the account, including bunshin's own files and logs); malware running as the same OS user on the master (the ai key is unencrypted; the management passphrase is a guard, not a vault); a stolen master without disk encryption. On Windows, file tools run elevated. Never run a pairing code someone else gave you: it grants them full control of the machine.

**Write without run.** bunshin's own files (program, gate data, keys, `authorized_keys`, the Node binary) can never be read or written through file tools or transfers. Startup and autostart files can be written only by a peer whose `run` is auto. Beyond that, `write` can change any file the account may write, including programs and scripts the user runs later; the hard limit for a writer is `--write-paths`. PDF tools start a browser and need `run`; `read_file` does not read URLs.

**Relay and forward.** `forward` covers this machine's own ports, decided on the resolved address (loopback in any spelling, `0.0.0.0`, the machine's own addresses). `relay` lets a peer open TCP connections from this machine to any host it can reach; routes with `--via M` use it. SSH stays end to end through a relay.

**Known limits.** The management UI currently passes its session token on the browser's command line, where programs that can list processes may read it; while the UI is unlocked that token can change permissions. A program already running elevated in the user's desktop session can forge a click on the confirm dialog.

**Revoke access:** in the UI (permissions page: suspend / remove, or "disconnect all access", which keeps the peer you manage with), locally on the target with `bunshin peer suspend <id>` / `bunshin peer remove <id>`, remotely with `bunshin manage <machine> suspend-all` (add `--include-self` to suspend yourself too), or as a last resort by deleting the bunshin managed block from `authorized_keys`, stopping sshd, or `bunshin uninstall`. Open sessions, running commands, forwards and transfers of that peer end within about 2 seconds, also after an expiry, a key change or the loss of a single capability; earlier confirm approvals are forgotten. Jobs that were already started keep running; stop them with `job_stop` or on the machine. Exception: on a machine just updated from an older version, a connection opened before the update is not bound to its key and survives a key change (not a suspend or removal) until it reconnects.

**Report a vulnerability** privately via GitHub's "Report a vulnerability" on the repository's Security tab (<https://github.com/EdisonZhu33/bunshin/security/advisories/new>). Do not put details in a public issue. If private reporting is unavailable, open an issue saying only that you need to report a security problem privately.
