# bunshin（影分身）

[English](README.en.md) | 简体中文

> 在一台电脑上和 AI 对话，让它同时操作你所有的电脑。免费、不限次数、不经过任何云端。

**[⬇ 下载安装包](https://github.com/EdisonZhu33/bunshin/releases/latest)** · [安装后验收清单](docs/ACCEPTANCE.md) · [安全说明](docs/SECURITY.md) · [第三方声明](NOTICE.md) · [参与贡献](CONTRIBUTING.md) · [❤ 打赏支持](https://ifdian.net/a/edisonz)

<p align="center"><img src="docs/media/demo-en.gif" alt="bunshin 演示：一句话让 AI 同时查看 3 台 GPU 服务器，并把最空闲那台的训练结果拷回笔记本" width="860"></p>

<p align="center"><sub>一句话，AI 同时查看 3 台 GPU 服务器，找出最空闲的一台，把结果拷回笔记本并校验。（真实录屏，英文界面，等待时间已剪掉）</sub></p>

---

## 这是什么

《火影忍者》里有个忍术叫「影分身」：本体只有一个，分身却能同时出现在很多地方，各干各的活。

bunshin 做的就是这件事。你在一台电脑上用 Claude Code、Codex 或任何支持 MCP 的 AI 客户端，这台叫 **主控**。装上 bunshin 之后，这个 AI 就能在你的其它电脑（**目标机器**，也就是它的分身）上：

- 跑命令、看输出；长任务放到后台跑，AI 断开了也不会停；
- 读、写、搜索、编辑文件；
- 在任意两台机器之间传文件和整个目录，支持断点续传、增量同步和校验；
- 在 Windows 上截屏、操控键盘鼠标、读写剪贴板、弹通知；
- 查看 CPU、内存、磁盘、显卡的状态；
- 把目标机器上只监听本机的端口转发回来（比如 Jupyter）。

比如你可以直接说：「把实验室服务器上训练好的模型拷到办公室那台 Windows 上，然后截个屏看看程序跑起来没有」，AI 会自己调用 bunshin 一步步做完。

**每台机器允许 AI 做什么，由那台机器自己决定。** 权限清单存放在被访问的机器上，也在那里检查。

## 为什么要做 bunshin

和其他远程操作产品相比：

| | 其他产品 | bunshin |
|---|---|---|
| 连接路径 | 通常经厂商的云服务中转 | 你的机器之间直接用 OpenSSH 连（局域网、Tailscale 或跳板机），不经过任何第三方服务器 |
| 费用和次数 | 按套餐计费，通常有调用额度 | 免费，不限次数 |
| 账号 | 通常需要注册登录 | 不需要任何账号 |

（各产品情况不同，以其官方说明为准。）

除此之外，bunshin 还专门做了这些事：

- **有方向的权限。** 「A 能操作 B」不等于「B 能操作 A」。新加入的机器对主控没有任何权限。每项能力可以单独设成 自动 / 确认 / 拒绝，可以设有效期、限定目录。
- **机器之间传文件。** 一条命令就能在任意两台机器之间传文件或整个目录（数据由主控边收边转，不在主控落盘），支持断点续传、目录同步、哈希校验。
- **一个入口管所有机器。** AI 只看到一个名叫 `bunshin` 的 MCP 服务，每个工具多一个 `machine` 参数，还能一条命令在多台机器上并行执行。
- **每次操作都有记录。** 审计日志写在被访问的那台机器上。
- **不重新发明安全。** 加密和认证全部交给 OpenSSH，bunshin 不自己实现任何加密或认证协议。

bunshin 也可以和其他产品一起用：两个都装的话，bunshin 连续连不上某台机器时，AI 会改用其他产品并告诉你（见「在 AI 客户端里使用」）。

## 它是怎么工作的

```
你 ──对话──▶ AI 客户端（Claude Code / Codex …）
               │  MCP
               ▼
           bunshin（主控）
               │  SSH：局域网 / Tailscale / 中转
               ├──▶ 机器 A：守门程序按权限放行 ✔
               ├──▶ 机器 B：守门程序按权限放行 ✔
               └──▶ 机器 C：没给的权限一律拒绝 ✘
```

- 每台机器装的是同一个程序。连接和加密全部交给 OpenSSH，不经过任何云端。
- 权限存在被访问的机器上，也在那里检查。AI 用的密钥只能干活、不能改权限；改权限要用你的管理密码。

想了解细节，请看 [设计文档](docs/DESIGN.md) 和 [安全说明](docs/SECURITY.md)。

## 安装

> [!TIP]
> **推荐：下载安装包安装。** 安装包自带 Node.js 和引擎，安装时不用联网下载，双击（Windows）或一条命令（Linux）就能装好。

### ⭐ 方式一：安装包（推荐）

到 **[Releases](https://github.com/EdisonZhu33/bunshin/releases/latest)** 下载对应系统的文件：

| 系统 | 文件 |
|---|---|
| Windows 10 / 11（64 位） | `bunshin-setup-<版本>.exe` |
| Linux（x86_64） | `bunshin-<版本>-linux-x64.tar.gz` |

**Windows：** 双击 exe，按安装向导操作：

1. 第一次运行时可能弹出「Windows 已保护你的电脑」：内测版还没有代码签名，点 **更多信息 → 仍要运行**。
2. 选这台电脑的用途：让 AI 操作它，还是只用来访问别的机器。
3. 有配对码就填上（加入一台主控时用，见「添加机器」）。
4. 第一次安装时设置 **管理密码**（无法找回，请记好）。

安装需要管理员权限，做的事和下面一行命令安装的 Windows 部分相同。卸载在「设置 → 应用」里。

**Linux：**

```sh
tar -xzf bunshin-<版本>-linux-x64.tar.gz
cd bunshin-<版本>-linux-x64
sh install.sh                    # 只当主控
sh install.sh --gate             # 这台机器也要被访问
sh install.sh --pair <配对码>    # 用配对码加入主控
```

不需要 root。其余参数见 `sh install.sh --help`，和下面 Linux 一行命令的参数相同。

### 方式二：一行命令安装

**需要：**

- Windows 10 / 11（自带的 Windows PowerShell 5.1 即可），或 Linux / macOS；
- Node.js 22.12 以上。系统里的 Node.js 是 22.12 或更新时直接用它；否则安装脚本从 nodejs.org 下载 Node.js 24 LTS（校验 SHA-256）放进 bunshin 自己的目录，不影响系统。Alpine 等 musl 系统没有官方下载，请先用包管理器装 `nodejs`（22.12 以上）。以前用 Node.js 20 装好的机器更新后照常能连（bunshin 本身在 20 上也能启动），但文件、搜索、进程这些引擎工具需要 22.12：在那台机器上重新运行一次安装脚本即可，`bunshin doctor` 会指出是哪几台；
- OpenSSH。Windows 上由安装脚本负责开启 OpenSSH Server；Linux / macOS 上，要被访问的机器需要已经开着 sshd（macOS 在「系统设置 → 通用 → 共享 → 远程登录」里打开）。

引擎按 bunshin 随附的锁文件安装（`npm ci`），每个依赖包的版本和校验值都是固定的。

安装时会设置一个 **管理密码**。以后在管理界面里改权限、用 `bunshin manage` 都要输入它。bunshin 不保存它的明文，**忘了无法找回**。

没有终端可以输入密码时（比如用脚本安装），安装会先跳过管理密钥，最后打印补上的两条命令：在这台机器上运行 `bunshin init` 设置管理密码，再运行 `bunshin machine admin-key <机器>`（或 `--all`）把新的管理密钥登记到已经添加的机器上。后一条命令用 AI 密钥在那台机器上运行一条 `bunshin peer set`，所以需要那里允许本机「跑命令」（自动，或设成确认时有人点允许；Windows 目标还要「管理员」）；做不到时它会打印要在那台机器上手动运行的命令。

一行安装命令从 GitHub Releases 下载。机器上不了 GitHub 时，有两种办法：把环境变量 `BUNSHIN_INSTALL_BASE` 设成你自己的镜像地址（那里要放 `install.sh`、`install.ps1`、`uninstall.ps1` 和程序包 `bunshin.tgz`，即 Releases 里的同名文件）；或者把 bunshin 文件夹拷到机器上，用 `--from-dir` / `-FromDir` 离线安装。

#### Windows

用 **管理员身份** 打开 PowerShell，运行：

```powershell
irm https://github.com/EdisonZhu33/bunshin/releases/latest/download/install.ps1 | iex
```

（不是管理员时脚本会自己请求提权。）安装脚本会依次做下面这些事；它对系统设置（sshd、防火墙、PATH）的改动都会记下来，卸载时只还原它改过的部分：

1. 建好并锁上安装目录 `C:\ProgramData\bunshin`：只有 SYSTEM 和管理员能改，数据目录只有它们能读。这个目录已经存在但不可信（别的账户建的，或普通用户能改）时会停下，加 `-Repair` 才继续。下载和解压都在这个目录里进行，不经过 `%TEMP%`。
2. 没有 OpenSSH Server 就安装并启动它，设为开机自启。已经配置过 sshd 的，保留原来的端口和配置；否则用 22 端口，22 被别的程序占用（比如 WSL 的镜像网络）时改用 2222。改配置前会备份 `sshd_config`。
3. 如果没有防火墙规则放行这个端口，就新建一条 `bunshin-sshd`，默认只允许本地子网和 Tailscale 网段访问。重新运行时不给 `-AllowFrom` 就保留原来的范围。
4. 系统里没有 22.12 以上的 Node.js 时，下载一个放进 `C:\ProgramData\bunshin\node`。
5. 安装程序，并把 `C:\ProgramData\bunshin\bin` 加进系统 PATH（新打开的终端里就能直接用 `bunshin`）。
6. 安装 Desktop Commander 引擎。
7. 编译并启动 **桌面助手**（托盘里的灰色小圆点），设成桌面登录用户登录时自动启动。
8. 在开始菜单里加一个 `bunshin` 快捷方式，打开管理界面。
9. 让你设置管理密码，初始化本机，并把本机加进自己的机器列表（这样管理界面也能通过同一套权限管理这台机器）。
10. 给了配对码就用它加入；找到 Claude Code 或 Codex 的话，把 bunshin 注册进去。
11. 打印安装摘要。

bunshin 的密钥和机器列表属于运行安装程序的账户。如果提权窗口用的是另一个管理员账户（不是坐在桌面前登录的那个用户），第一次安装会停下来说明情况；确实要这样装时加 `-AsCurrentAccount`。安装进行期间，`bunshin update` 和回滚会拒绝运行，反过来也一样。

想带参数安装时，先下载脚本再运行：

```powershell
irm https://github.com/EdisonZhu33/bunshin/releases/latest/download/install.ps1 -OutFile install.ps1
powershell -ExecutionPolicy Bypass -File .\install.ps1 -SshPort 2222 -NoMcp
```

| 参数 | 作用 |
|---|---|
| `-Id` / `-Name` | 这台机器的 id（小写字母、数字、`-`，最长 32 位）和显示名 |
| `-Pair <配对码>` | 装完后用配对码加入主控（也可以事先设置变量 `$c`） |
| `-SshPort <端口>` | 指定 sshd 端口（默认：沿用已有端口；否则 22 空闲用 22，不空闲用 2222） |
| `-AllowFrom <范围>` | 防火墙放行的来源，默认 `LocalSubnet,100.64.0.0/10,fd7a:115c:a1e0::/48`（本地子网 + Tailscale） |
| `-KeyOnly` | 关闭 sshd 的密码登录，只允许密钥 |
| `-NoMcp` | 不注册到 Claude Code / Codex |
| `-DesktopElevated` | 桌面助手以管理员身份运行（之后桌面会话里的命令和键鼠操作需要「管理员」权限） |
| `-ClientOnly` | 只装访问别的机器用的部分：不装 OpenSSH 服务器、不加防火墙规则、不启用守门程序和桌面助手，别的机器不能通过 bunshin 访问它。这时 `-Pair` 只接受访问者配对码（见「添加机器」）；一行命令里写成 `$cl=1`。不能和 `-SshPort`、`-AllowFrom`、`-KeyOnly`、`-DesktopElevated` 一起用，已经启用守门程序的机器也不行 |
| `-Bundle <tgz>` / `-FromDir <目录>` | 从本地安装包或源码目录安装（离线用） |
| `-EngineFrom <tgz>` | 从离线包安装引擎 |
| `-InstallBase <地址>` | 和环境变量 `BUNSHIN_INSTALL_BASE` 一样：从哪里下载程序 |
| `-PassphraseEnv <变量名>` | 从环境变量读管理密码。环境变量不会跟着提权传过去，所以要在 **提权后的** PowerShell 里设置它；没有这个变量时照常询问 |
| `-Repair` | 接管一个已经存在但不可信的安装目录：别的账户还能改的东西整体挪到 `C:\ProgramData\bunshin\untrusted-<时间>`（只有管理员能打开，请检查后手工删除），程序文件重新安装。数据目录也可能被别人改过时，整个数据目录都会挪走，这台机器需要重新配对、重新设置访问者 |
| `-AsCurrentAccount` | 第一次安装时，接受运行安装程序的账户不是桌面登录用户（见上） |
| `-Yes` | 不询问是否继续 |

#### Linux / macOS

（macOS 支持还在开发中，未经完整验证。）不需要 sudo，也不会改系统的 sshd 设置。

```sh
# 只当主控：在这台机器上用 AI 操作别的机器
curl -fsSL https://github.com/EdisonZhu33/bunshin/releases/latest/download/install.sh | sh

# 这台机器也要被访问（或要用配对码接收别的机器）
curl -fsSL https://github.com/EdisonZhu33/bunshin/releases/latest/download/install.sh | sh -s -- --gate
```

程序装在 `~/.local/share/bunshin`，命令在 `~/.local/bin/bunshin`（请确认 `~/.local/bin` 在 `PATH` 里；安装脚本会提示要改哪个文件，macOS 上是 `~/.zprofile`）。

| 参数 | 作用 |
|---|---|
| `--gate` | 启用守门程序，让这台机器可以被访问（同时把本机加进自己的机器列表） |
| `--pair <配对码>` | 用配对码加入主控（同时启用守门程序） |
| `--id` / `--name` | 这台机器的 id 和显示名 |
| `--no-mcp` | 不注册到 Claude Code / Codex，也不写使用规则 |
| `--passphrase-env <变量名>` | 从环境变量读管理密码（没有终端时用） |
| `--engine-from <tgz>` | 从离线包安装引擎 |
| `--bundle <tgz>` / `--from-dir <目录>` | 从本地安装包或源码目录安装 |
| `--yes` | 没有作用，只是为了和 `install.ps1` 的写法一致而接受：这个脚本本来就不逐项询问（有终端时仍会询问管理密码） |
| `--help` | 显示所有参数 |

装完运行 `bunshin doctor` 自检，再对照 [安装后验收清单](docs/ACCEPTANCE.md) 逐项确认。

Windows 上，已经打开的终端看不到新加的 PATH：请新开一个终端，或者用完整路径 `C:\ProgramData\bunshin\bin\bunshin.cmd`（例如 `C:\ProgramData\bunshin\bin\bunshin.cmd doctor`）。改权限、看守门程序状态的命令（`bunshin peer`、`bunshin gate`、`bunshin pair create` 等）要在管理员终端里运行，因为守门程序的数据只有管理员能读写。

## 添加机器

添加之后，**主控对新机器拥有全部权限（含管理）**，新机器对主控 **没有任何权限**。之后随时可以调整。

### 方式一：配对码（推荐；Windows 目标请用这种）

1. 在主控上生成配对码（或在管理界面「设备 → 添加设备 → 配对码」里生成）：

   ```sh
   bunshin pair create            # 默认 10 分钟内有效，可用 --ttl 30m 调整
   ```

   它会输出一串以 `bunshin1.` 开头的配对码，以及两条现成的安装命令。

2. 在新机器上运行对应的那条命令：

   ```powershell
   # Windows（管理员 PowerShell）
   $c='bunshin1.配对码'; irm https://github.com/EdisonZhu33/bunshin/releases/latest/download/install.ps1 | iex
   ```

   ```sh
   # Linux / macOS
   curl -fsSL https://github.com/EdisonZhu33/bunshin/releases/latest/download/install.sh | sh -s -- --pair bunshin1.配对码
   ```

   新机器上已经装过 bunshin 的话，直接 `bunshin pair join bunshin1.配对码`。

   `pair create` 还会打印不联网的做法（把 bunshin 文件夹拷过去，用 `--from-dir . --pair <配对码>` 或 `-FromDir . -Pair <配对码>` 安装）。公开仓库用不了时，`bunshin pair create --base-url <镜像地址>` 让打印的命令从你的镜像下载（也可以设 `BUNSHIN_INSTALL_BASE`）。

3. 完成后，主控上 `bunshin machine list` 就能看到它。

配对码只能用一次（第一次被接受就算用掉，之后加入失败也一样），过期自动失效。**请把它当密码看待**，只通过可信的渠道发给自己。配对不会改动已经存在的机器或访问者：主控上已有同一个 id、但主机公钥不同的机器时会拒绝，请先 `bunshin machine remove` 或换一个 id；同一台机器（主机公钥相同）重新配对，只会把新的地址加到它原有的线路前面。

配对时是新机器主动连主控的 sshd，所以：主控需要开着 sshd 并启用守门程序（Windows 安装时已自动完成；Linux / macOS 主控请用 `--gate` 安装），新机器要能连到主控；之后主控也要能连到新机器。

Windows 主控上，`bunshin pair create` 要在管理员终端里运行。在普通终端里运行时，它改走本机自己的管理通道，需要输入管理密码；两条路都走不通时，它会说明该怎么做。

### 方式二：从主控推过去（Linux / macOS 目标）

如果主控已经能用你自己的 SSH 密钥登录目标机器：

```sh
bunshin push gpu1 --ssh alice@192.0.2.10 --name "实验室 GPU 服务器"
```

bunshin 会探测对方系统、把安装包传过去装好、把主控加为访问者、记下对方的主机公钥，最后用 bunshin 自己的密钥验证一次。`--ssh` 也可以写你 `~/.ssh/config` 里的别名（主机、端口、用户按那里的配置解析）。可选参数：`--port 22`、`--jump <跳板机>`、`--grant <访问者id>:<预设>`（顺便给其它已知身份授权，可重复）。

### 方式三：手动

两边都已经装好时，也可以手动登记。在目标机器上把主控的公钥加为访问者（公钥在主控的 `~/.bunshin/keys/ai.pub` 和 `admin.pub`）：

```sh
bunshin peer add laptop --ai-key "ssh-ed25519 AAAA... bunshin:laptop:ai" --admin-key "ssh-ed25519 AAAA... bunshin:laptop:admin" --caps full+manage
```

在主控上登记这台机器：

```sh
bunshin machine add gpu1 --host 192.0.2.10 --user alice --name "实验室 GPU 服务器" --accept-new
```

`--accept-new` 表示第一次连接时记下对方的主机公钥；更稳妥的做法是用 `--hostkey "ssh-ed25519 AAAA..."` 直接指定。

公钥只写密钥本身（`ssh-ed25519 AAAA... 注释`）。从 `authorized_keys` 复制来的、前面带选项的行，或从 `known_hosts` 复制来的、前面带主机名的行，会被拒绝。

### 方式四：这台机器只用来访问别人

运行 AI 的机器不需要被别人访问时（比如一台只用来跑 AI 的笔记本，要访问一台已经装好 bunshin 的服务器），在 **要被访问的那台机器** 上生成一个访问者配对码：

```sh
bunshin pair create --accessor               # 默认给对方 full（除管理外全部自动）；可以用 --caps readonly 等改小
```

（Windows 上在管理员终端里运行。）然后在运行 AI 的机器上加入：

```sh
bunshin pair join bunshin1.配对码
```

那台机器上还没装 bunshin 时，用 `pair create --accessor` 打印的一行命令：Linux / macOS 上不加 `--gate` 安装后加入；Windows 上用 `-ClientOnly`（一行命令里是 `$cl=1`），不装 OpenSSH 服务器、不加防火墙规则、不启用守门程序和桌面助手。

加入后，运行 AI 的机器按配对码给的权限访问那台机器（访问者配对码从不给「管理」）；那台机器对运行 AI 的机器没有任何权限，运行 AI 的机器上也不需要开 sshd。

也可以手动做：在运行 AI 的机器上运行 `bunshin init --no-admin`，把 `~/.bunshin/keys/ai.pub` 的内容带到要被访问的机器上，运行 `bunshin peer add laptop --ai-key "ssh-ed25519 AAAA... bunshin:laptop:ai" --caps full`；再回到运行 AI 的机器上 `bunshin machine add gpu1 --host 192.0.2.10 --user alice --accept-new`。

### 检查

```sh
bunshin hello gpu1      # 连接测试，显示你在这台机器上的有效权限
bunshin status gpu1     # CPU、内存、磁盘、显卡
```

## 权限

### 有方向，存在被访问的那台

每台机器上都有一份「访问者清单」（权限清单），写着「谁、用哪把密钥、能做什么」。它存放在被访问的机器上，也由那台机器上的守门程序执行。主控说了不算，目标机器说了才算。

### 能力

| 能力 | 代号 | 允许做什么 | 适用 |
|---|---|---|---|
| 读文件 | `read` | 读文件、列目录、搜索、查看文件信息、从这台机器往外传文件 | 全部 |
| 写文件 | `write` | 写入、编辑、移动、建目录、往这台机器传文件 | 全部 |
| 跑命令 | `run` | 运行任意命令、后台任务、引擎的进程工具和引擎设置 | 全部 |
| 管理员 | `admin` | 在服务会话里以管理员身份运行（引擎进程工具、`run` 的 service 会话、后台任务）。没有它时，`run` 改由桌面助手以登录用户身份、非管理员运行 | 仅 Windows |
| 截屏 | `screen` | 截屏、查看窗口列表 | 仅 Windows |
| 操控键鼠 | `input` | 键盘、鼠标、剪贴板、在桌面上启动程序 | 仅 Windows |
| 传文件 | `transfer` | 原始字节流传输（断点续传、目录同步、校验）。仍要同时有读文件（传出）或写文件（传入），并受路径规则约束 | 全部 |
| 端口转发 | `forward` | 连接这台机器自己的端口（127.0.0.1、localhost 等本机地址，也包括这台机器自己的局域网地址） | 全部 |
| 中转 | `relay` | 把这台机器当跳板，连它能访问到、而你连不到的机器（比如只有它能进的内网服务器）。看的是目标解析出来的地址：解析到这台机器自己的算端口转发，其它都算中转，两种都有的名字直接拒绝 | 全部 |
| 管理 | `manage` | 修改这台机器的访问者清单、功能开关、说明书，查看审计日志。**只能用管理密钥** | 全部 |

每项能力有三种设置：

| 设置 | 含义 |
|---|---|
| 自动（`auto`） | 直接允许 |
| 确认（`confirm`） | 在那台机器上弹窗询问：「允许一次」「本次连接都允许」「拒绝」。超时（默认 60 秒）算拒绝。只在装了桌面助手、有人登录的 Windows 上可用；其它系统上、或没人能确认时直接拒绝 |
| 拒绝（`deny`） | 不允许。没设置的能力都算拒绝 |

预设：`full`（除管理外全部自动）、`full+manage`（全部自动，主控对自己添加的机器默认是这个）、`readonly`（只有读文件和传文件）、`none`（全部拒绝）。

AI 每次调用前，守门程序会重新读取清单，所以改了权限立刻生效，不用重连。

「确认」具体怎么问：

- AI 通过 MCP 调用工具时，每次调用问一次；点「本次连接都允许」后，这个连接里同一项能力不再问。
- 一次传文件（整个目录也算一次）或一条端口转发只问一次，不是每个文件、每个连接问一次；「拒绝」会停下整个操作。「允许一次」覆盖这次传输或这条转发，闲置 30 分钟后失效（最长 12 小时）；「本次连接都允许」在 30 分钟内覆盖这个访问者的同类请求。
- 这个访问者的权限有任何改动，之前给过的允许都作废。弹窗期间权限被收回或缩小的话，即使点了允许，这次调用也不会执行。
- 经过另一台机器中转时，如果中转机器上的「中转」设成确认，要在大约 30 秒内点允许（外层 SSH 的连接时限）；晚了这次连接失败，下次重试会再问。允许之后，同一个 AI 客户端进程后面的连接不再问。

### 临时授权、整体有效期、目录限制

- **临时授权：** 某项能力只开一段时间，到点自动变回拒绝。比如允许写文件 2 小时：
  `bunshin peer set laptop --caps write=auto --until write=2h`
  管理界面里每个格子都可以设「有效期」。
- **整体有效期：** 整个访问者到期失效，同时写进 `authorized_keys` 的 `expiry-time`，由 sshd 本身执行：
  `bunshin peer set laptop --expires 7d`
- **目录限制：** 读、写各自只允许某些目录（留空表示不限）：
  `bunshin peer set laptop --read-paths /data,/home/alice/projects --write-paths /data/out`
- **暂停 / 恢复 / 移除：** `bunshin peer suspend laptop`、`bunshin peer resume laptop`、`bunshin peer remove laptop`。暂停后 `authorized_keys` 里那一行立刻去掉。

暂停、移除、整体到期或换了密钥之后，这个访问者已经连着的会话、正在跑的命令、端口转发和传输在几秒内（约 2 秒）结束。只收回某一项能力时，用到它的操作同样会停下；比如把「跑命令」关掉，正在跑的命令被结束，会话本身保留。用 `job_start` 启动的后台任务 **不会** 停：需要时用 `job_list` / `job_stop` 结束它们（或在那台机器上自己结束）。刚从旧版本更新的机器有一个例外：更新前就已经建立的连接还不知道自己用的是哪把密钥，换密钥时不会被结束（暂停和移除仍然会）；它重连一次之后就正常了。

时间必须带单位：`30m`、`2h`、`7d`、`1w`；也可以写具体时间如 `2026-12-31T18:00`，只写日期表示当天本地 0 点。过去的时间会被拒绝。

### 受保护路径

文件工具和传文件受三层保护：

1. **bunshin 自己的东西，永远碰不到。** 程序和引擎目录、守门程序数据（权限清单、密钥、审计日志）、`~/.bunshin`、启动器、运行守门程序的那个 Node.js、`authorized_keys`；Windows 上是整个 `C:\ProgramData\bunshin` 和 `C:\ProgramData\ssh`。写不了，数据也读不了。这一层不能关闭，也不能用例外放开。
2. **会自动运行的文件，只有「跑命令」设成自动的访问者才能写。** 包括 shell 启动文件（`~/.bashrc`、`~/.profile`、`~/.zshrc` 等）、`~/.ssh/rc`、`~/.ssh/config`、`~/.config/autostart`、systemd 用户单元、macOS 的 `~/Library/LaunchAgents`、Windows 的「启动」文件夹和 PowerShell 配置文件目录（包括挪到 OneDrive 里的「文档」）。原因：sshd 通过登录 shell 启动守门程序，写进这些文件的内容会在下一次连接时运行，等于不经确认就能跑命令。这份清单不可能列全，写文件真正的边界是写目录限制（`--write-paths`）。
3. **默认的私密位置（读、写都不行）**：`~/.ssh`、`~/.gnupg`、`~/.aws`、`~/.azure`、`~/.config/gcloud`、`~/.kube`、`~/.git-credentials`、`~/.pgpass`、`~/.npmrc`、`~/.pypirc`、`~/.vault-token`、`~/.config/rclone`、各浏览器（Chrome、Chromium、Edge、Brave、Vivaldi、Opera、Firefox，含 snap / flatpak 版）的配置目录、钥匙串、任何位置的 `*.kdbx` 密码库、引擎记录调用参数的 `~/.claude-server-commander` 和 `~/.claude-server-commander-logs`；Windows 上还有凭据管理器目录、GnuPG（`.gnupg`、`%APPDATA%\gnupg`）、gcloud、rclone、`C:\Windows\System32\config` 等。这一层可以在管理界面「设备」→ 选中机器 → 功能开关里，或用 `bunshin gate features` 增减，或整体关闭。

### 在哪里改权限

- **管理界面（推荐）：** `bunshin ui` →「权限」（或「概览」里点一条关系），选目标机器，点一个访问者打开它的权限，每项选 自动 / 确认 / 拒绝，点「完成」保存。需要先输入管理密码解锁。
- **在目标机器上：** `bunshin peer list / add / set / remove / suspend / resume`，直接改本机的清单（Windows 上要在管理员 PowerShell 里运行）。
- **从主控远程改：** `bunshin manage <机器> ...`，用管理密钥，需要管理密码。
- **在这台机器上改它自己的开关和说明书：** `bunshin gate features [键=值 ...]`、`bunshin gate notes`（Windows 上同样要管理员终端）。

管理界面里的「断开所有访问」会一次暂停这台机器上的所有访问者，只留下你正在用来管理它的那一个，免得把自己也关在门外。命令行是 `bunshin manage <机器> suspend-all`；连自己也要暂停时加 `--include-self`。

### 权限的真实边界（请务必读）

- **跑命令 = 完全控制。** 有了 `run`，AI 就能做这个账户能做的一切，包括读写受保护路径、修改 bunshin 自己的文件和权限清单。路径限制和受保护路径都管不住 `run`。不想给完全控制，就别开 `run`。
- **只有「写文件」也不是无害的。** 没有「跑命令」（或它不是自动）时，「写文件」改不了 bunshin 自己、权限清单、ssh 登录文件和会自动运行的启动文件；但它仍然能改这个账户能写的其它任何文件，包括你以后会运行的程序和脚本。真正的边界是写目录限制（`--write-paths`）。
- **生成 PDF 需要「跑命令」。** `write_pdf`（以及用 `write_file` / `edit_block` 写 `.pdf`）会在那台机器上启动浏览器，所以除了「写文件」还需要「跑命令」（Windows 上还要「管理员」）。`read_file` 不读网址。
- **Windows 上文件工具是以管理员身份运行的。** 守门程序以管理员账户运行，所以读写文件也是提权的。请用目录限制和受保护路径约束它们。
- **管理密码是防 AI 顺手给自己加权限的护栏，不是保险箱。** 它挡得住 AI 通过 bunshin 改权限，挡不住以同一个系统用户身份运行、存心作恶的程序（比如它可以直接用不加密的 AI 密钥，或记录你输入的密码）。
- **「确认」需要有人在机器前。** 没人确认时直接拒绝，不会放行。

更完整的威胁模型见 [docs/SECURITY.md](docs/SECURITY.md)。

## 连接与网络

每台机器可以有多条线路，按顺序尝试，记住最后能用的那条：

1. **直连**：局域网地址；
2. **Tailscale**：`100.64.0.0/10` 段的地址；
3. **跳板机**：先登录一台你能 SSH 上去的机器，再从它连过去（`--jump`，可以是你 `~/.ssh/config` 里的别名）。
4. **经另一台 bunshin 机器中转**：有的机器只有某一台机器能连到，比如局域网里的一台服务器，只有同一局域网里的电脑 `office` 能连，主控连不到。这时让 `office` 当中转：
   ```
   bunshin machine add gpu1 --host 192.0.2.20 --user alice --via office --hostkey "ssh-ed25519 AAAA..."
   ```
   中转机器（这里是 `office`）上要给本机开「中转」（`relay`）权限。只能中转一层（中转机器本身不能再经中转连接）。SSH 照样端到端加密，中转机器只转发看不懂的字节。已有的机器可以用 `bunshin machine set gpu1 --via office` 给它的线路加上中转，`--via none` 去掉。

经跳板机或中转的线路连接时等得更久（每次尝试最多 30 秒）。某条线路失败后，一分钟内它会排到最后再试（只在同一个进程里记得，比如 AI 客户端启动的网关）。

配对时，新机器会把它的局域网地址和 Tailscale 地址都报给主控，局域网优先。手动添加时可以用 `--route host:port` 多加线路。

- 主控和目标在同一个局域网：直接用。
- 不在同一个网络、又都在 NAT 后面：请在两边装上 [Tailscale](https://tailscale.com)，或者准备一台两边都能到的跳板机，或者经一台两边都能到的 bunshin 机器中转。
- 自建的公网中转服务（不依赖 Tailscale）还没有。

bunshin 用自己的 `known_hosts`（`~/.bunshin/known_hosts`），每台机器的主机公钥在添加时就固定下来；主机公钥变了（比如重装系统）会拒绝连接，防止中间人。

## 在 AI 客户端里使用

### 注册

安装脚本发现 Claude Code（`claude`）或 Codex（`codex`）时会自动注册。手动注册：

```sh
bunshin mcp register --claude --codex --instructions
```

- `--claude`：在 Claude Code 里以用户范围添加名为 `bunshin` 的 MCP 服务；
- `--codex`：在 `~/.codex/config.toml` 里加一段由 bunshin 管理的配置；
- `--instructions`：在 `~/.claude/CLAUDE.md` 和 `~/.codex/AGENTS.md` 里加一段使用规则（优先用 bunshin、连不上时的退路）。

不加 `--claude` / `--codex` 时，处理这台机器上找到的客户端（Claude Code 的配置目录存在就算找到）。找不到 `claude` 命令时，仍会写使用规则（加了 `--instructions` 时），并打印需要你手动运行的 `claude mcp add ...` 命令。取消注册：`bunshin mcp unregister`（不加参数时两个客户端都清理）。注册后请重启 AI 客户端。

其它 MCP 客户端：运行 `bunshin mcp register --print`，它打印在这台机器上启动 bunshin MCP 服务需要的命令、参数和环境变量（走 stdio），不改任何文件。客户端的工具超时请设到 900 秒左右（`run` 一次最多等 600 秒）。Linux / macOS 上就是启动器加参数 `gateway`（写绝对路径）：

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

Windows 上不能用 `bunshin.cmd`：多数客户端不经过 shell 启动程序，起不了 `.cmd`。要用 `node.exe` 运行 `app\bin\bunshin.mjs gateway`，并设置环境变量 `BUNSHIN_ROOT`。具体路径以 `--print` 的输出为准，例如：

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

仓库里的 [skills/bunshin/SKILL.md](skills/bunshin/SKILL.md) 是写给 AI 看的使用和部署说明（英文）。Claude Code 用户可以把 `skills/bunshin` 整个目录复制到 `~/.claude/skills/` 下；其它客户端可以让 AI 直接读这个文件，或把它的内容放进项目说明里。

### 怎么用

像平常一样说话就行：

- 「看看我有哪些机器，哪台在线」
- 「在 gpu1 上看下显卡占用，再看看 /data 还剩多少空间」
- 「在 gpu1 后台跑 `python train.py`，跑完告诉我」
- 「把 gpu1 上的 /data/out/model.pt 拷到 office 的 D:\models」
- 「截一下 office 的屏幕，帮我点一下那个『确定』按钮」
- 「在所有 Linux 机器上跑一下 `df -h`」

AI 会先调用 `machines` 查看机器、在线状态、自己有哪些权限和每台机器的说明书，然后再动手。即使它没先调用 `machines`，每台机器的说明书也会随那台机器返回的第一个结果一起交给它（说明书改过后会再给一次）。被拒绝的操作会如实告诉你缺哪项权限，由你决定要不要放开。

用 `job_start` 启动的后台任务结束后，AI 会在这台机器返回的下一个结果里看到一行通知（任务名、退出码、多久前结束）；那台机器有人登录桌面时，还会弹出一条系统通知。这两样和 `notify` 工具都由那台机器「设置」里的「通知」开关控制。

**退路规则：** 如果 bunshin 的工具连续 3 次连不上某台机器（是连接错误，不是权限被拒、也不是命令本身失败），而你还装了其他远程操作产品（例如 Claude Code 里的 `desktop-commander-remote`、Codex 里的 `desktop-commander`），AI 会改用它，并告诉你。

## 工具一览

所有工具都在同一个 `bunshin` MCP 服务里。除了 bunshin 自己的工具外，每个工具都要带 `machine` 参数指定机器。AI 看到的是全部工具；实际能不能用，由目标机器上的权限决定。

**bunshin 总控工具**

| 工具 | 作用 |
|---|---|
| `machines` | 列出所有机器：在线状态、有效权限、桌面助手、说明书、使用的线路（建议先调用）。每台机器最多等 8 秒，经跳板机或中转的等 25 秒 |
| `run_many` | 在多台机器上并行运行同一条命令 |
| `transfer` | 在机器之间传文件或目录：`from` / `to` 写成 `机器:路径`，`local:路径` 表示主控本机；支持断点续传、`sync` 同步、`verify` 校验、`overwrite` 覆盖 |
| `forward` | 端口转发：把目标机器本机的端口映射到主控的 `127.0.0.1`（`start` / `stop` / `list`） |
| `doctor` | 自检 |

**守门程序自带的工具**

| 工具 | 能力 | 作用 |
|---|---|---|
| `run` | 跑命令 | 运行命令并等待结果（默认 60 秒，最长 600 秒）。到时还没结束：在服务会话里（Linux / macOS 都是）命令继续跑并返回 id，用 `run_output` 接着看，连接断开时它会被结束，要长期运行请用 `job_start`；在 Windows 的桌面会话里，命令到时就被结束。Windows 可选 `session`：`service`（管理员、无界面，需要「管理员」）或 `desktop`（登录用户的桌面，只有 powershell 和 cmd）。桌面助手以管理员身份运行时，桌面会话也需要「管理员」 |
| `run_output` / `run_kill` | 跑命令 | 取后台命令的新输出（可以用 `offset` / `length` 分页重读）/ 结束它 |
| `job_start` / `job_list` / `job_output` / `job_stop` | 跑命令 | 长期后台任务：断开连接也继续跑，输出写进日志，结束后会通知 AI；状态无法确认时显示 `unknown`，结束 14 天后自动清理。Windows 上没有「管理员」的访问者只能看到和停止自己启动的任务 |
| `status` | 任意 | 系统状态：CPU、内存、磁盘、显卡、告警 |
| `notes_get` / `notes_set` | 任意 / 跑命令 | 读 / 写这台机器的说明书 |
| `screenshot` | 截屏 | 截屏（可选显示器、区域、尺寸，默认缩到宽 1600、高 1600 以内），同时给出图片坐标到屏幕坐标的换算 |
| `desktop_windows` | 截屏 | 列出桌面上的窗口 |
| `input` | 操控键鼠 | 移动、点击、滚轮、打字、按键组合、切换窗口、启动程序，可按截图坐标操作。`screenshot_after` 还需要「截屏」。桌面上有 bunshin 的确认弹窗时拒绝操作 |
| `clipboard` | 操控键鼠 | 读写剪贴板 |
| `notify` | 跑命令 | 在那台机器上弹通知（「通知」开关关闭时拒绝） |

**引擎工具**

| 类别 | 工具 | 能力 |
|---|---|---|
| 文件 | `read_file`、`read_multiple_files`、`list_directory`、`get_file_info` | 读文件 |
| 文件 | `write_file`、`edit_block`、`create_directory`、`move_file`、`write_pdf`（实验性） | 写文件 |
| 搜索 | `start_search`、`get_more_search_results`、`stop_search`、`list_searches` | 读文件 |
| 进程 | `start_process`、`read_process_output`、`interact_with_process`、`force_terminate`、`list_sessions`、`list_processes`、`kill_process` | 跑命令（Windows 还要管理员） |
| 引擎 | `get_config`、`set_config_value`、`get_usage_stats`、`get_recent_tool_calls` | 跑命令（Windows 还要管理员） |

几个例外：`edit_block` 同时需要读文件和写文件；`read_file` 不读网址，`read_file` / `read_multiple_files` 不接受目录；`write_pdf` 和写 `.pdf` 文件还需要跑命令（Windows 上还要管理员），并且那台机器上要装有 Chrome、Chromium 或 Edge。那台机器的 Node.js 低于 22.12 时，引擎工具都会回一条说明，`run`、后台任务、传文件和端口转发照常可用。

## 管理界面

管理界面是主控上的一个本地网页。用它查看各台机器、修改权限、查看记录、更新和备份。

### 打开管理界面

- **Windows：** 在开始菜单里点 `bunshin`，或在托盘图标的菜单里点「打开管理界面」（「最近记录」直接打开「记录」页）。界面在 Edge 的独立窗口里打开；没有 Edge 时用默认浏览器。
- **Linux / macOS：** 在终端运行（Windows 上也可以这样打开）：

```sh
bunshin ui
```

macOS 上用 Chrome 的独立窗口打开，没有 Chrome 时用默认浏览器。Linux 上有桌面时用默认浏览器打开。

窗口用一个一次性的打开链接进入管理界面：30 秒内有效，只能用一次。没法确定窗口已经打开时（例如在 Linux 上），终端会打印这个链接。链接过期了、或者窗口关掉了，在终端按回车就能拿到新链接。

**没有桌面时**（例如 SSH 登录的服务器），不会打开窗口，只打印链接。可以从你自己的电脑开一条 SSH 隧道，两端用同一个端口：`ssh -L 8765:127.0.0.1:8765 alice@192.0.2.10`，在这条连接里运行 `bunshin ui --port 8765`，再在自己电脑的浏览器里打开打印出来的链接。

`--page` 直接打开某一页（`machines`、`perms`、`logs`、`settings`）；`--no-open` 不开窗口，只打印链接。窗口关掉约 10 分钟后，`bunshin ui` 自动退出；按 Ctrl+C 立即退出。

### 页面

顶部有五个标签页：

- **概览**：所有机器，以及谁能用谁。有需要留意的事（例如权限快到期，或者设了「确认」但桌面助手没运行）时，页面右上角会出现「N 项提醒」，点开能看到是哪些。有两种视图，在页面右上角切换：
  - **卡片**：最上面是主控的卡片（带皇冠），下面每台注册设备一张卡片。每张卡片有两块：「它能用」是这台机器能用的机器，「谁能用它」是能用这台机器的访问者。最下面一行是外部访问者，也就是不在你设备列表里的访问者，例如别人的电脑或一台 AI 服务器。点一张卡片，会在「关系」视图里打开这台机器；点卡片里的一行，直接打开这条权限。
  - **关系**：一次看一台机器。上面一排是所有机器和外部访问者，点哪个，哪个就放到中间。左边是谁能用它，右边是它能用什么，每条连线上有一个权限标签（完全控制、只读、部分……）。点标签就能改这条权限。
- **设备**：主控和每台注册设备。选中一台，可以看到谁能用它、它能用什么，在线状态、CPU、内存、磁盘、显卡、桌面助手，以及这台机器的功能开关（受保护路径、是否记录及保留天数、通知、托盘活动提示、确认等待秒数、自动更新、桌面助手是否提权）和说明书。「添加设备」可以从主控用 SSH 推过去，也可以生成配对码；还有效的配对码会列出来，可以撤销。每台设备的菜单里还有连接路线、后台任务、端口转发、断开所有访问、从列表移除。
- **权限**：在上面一排选一台机器，看「谁能用它」和「它能用」两个列表。点一行打开这条权限：可以一键设成完全控制、读+传文件或无，也可以把每项能力设成 自动 / 确认 / 拒绝，还能设有效期、限定目录、暂停或移除。点「完成」保存。「添加访问者」可以从已知的访问者里选，也可以粘贴新访问者的公钥。
- **记录**：各台机器的访问记录。可以搜索，按机器、访问者、时间范围筛选，打开时自动刷新。权限和设置的改动写成一句话，例如「改了 alice 在 gpu1 上的权限」。筛选里还可以改看「本机发出的调用」。
- **设置**：语言和外观；管理密码（上锁、解锁，这台电脑还没有管理密钥时在这里设置）；端口转发和添加设备；更新本机和其他机器、退回上一个版本、下载备份、从备份恢复（恢复前先列出会改动什么）、卸载本机的 bunshin。

### 解锁

没解锁时，能看到各台机器的状态，以及主控自己能用哪些机器。要查看和修改其他权限、查看记录、改设备设置、更新或备份，先点右上角的锁，输入管理密码（安装时设置的那个，界面里叫「管理口令」）。

解锁后 15 分钟没有用到管理密钥的操作（查看或修改权限、查看记录等），会自动上锁。页面自己的定时刷新不算。也可以点锁，选「立即锁定」。

这台电脑没有管理密钥时，界面只能查看，右上角显示「只读」。已经初始化过的电脑可以在「设置」里设置管理密码。

### 安全

- 只监听 `127.0.0.1`，别的电脑连不上。
- 访问令牌不出现在任何命令行里。窗口用一次性的打开链接换到令牌，令牌只保存在这个窗口里（会话存储），每次请求放在请求头里发送。
- 每个请求都检查 `Host` 和 `Origin`，别的网页不能借你的浏览器调用它。
- 页面有严格的内容安全策略（CSP），不加载任何外部脚本、样式或字体，离线也能用。
- 管理密码不会被保存。解锁时只用它在内存里解开管理密钥；上锁或退出时，解开的密钥也丢掉。
- 只有检查更新和更新本机时，管理界面才会访问外网：从 GitHub 查看和下载新版本（引擎版本变了时，还会从 npm 下载引擎）。

### 语言和外观

界面有简体中文和 English 两种语言。右上角的「中 / EN」随时切换，立即生效，下次打开也记得；第一次打开时跟随系统语言。

默认浅色。右上角的按钮在浅色和深色之间切换；「设置」里还可以选「自动」，跟随系统。

Windows 托盘图标平时是灰色，有人通过 bunshin 操作这台机器时变蓝，提示「bunshin：<访问者> 正在使用（…）」。

## 命令行速查

完整说明见 `bunshin help`，或 `bunshin help <命令>` 只看一条。

```
bunshin version [--json]                                          版本（bunshin、引擎、Node）
bunshin init [--id ID] [--name NAME] [--no-admin] [--passphrase-env VAR] [--self]
                                                                  初始化本机（AI 密钥、管理密码），可以重复运行
bunshin gate init [--id ID] [--name NAME]                         启用守门程序
bunshin gate sync                                                 重写 authorized_keys 里 bunshin 的区块
bunshin gate features [键=值 ...]                                 查看 / 修改本机的功能开关
bunshin gate notes [--set 文本 | --file 路径 | --append 文本]     查看 / 修改本机的说明书
bunshin peer list | show | add | set | remove | suspend | resume  本机的访问者清单
bunshin machine list | add | set | remove                         本机能访问的机器（add / set 可用 --via 经另一台机器中转）
bunshin machine admin-key [ID ...] [--all]                        把后来设的管理密钥登记到这些机器
bunshin hello MACHINE [--timeout 秒]                              连接测试
bunshin status [MACHINE]                                          系统状态
bunshin doctor [--machine M | --local] [--passphrase-env VAR]     自检（默认本机和每台机器）
bunshin logs [--machine ID] [--since 1d] [--tool 名称] [--errors] [-n 条数]
                                                                  本机的调用记录（AI 让其他机器做过什么）
bunshin run MACHINE [--timeout 秒] [--cwd 目录] [--shell 名称] [--session 会话] -- COMMAND...
                                                                  在目标机器上跑命令
bunshin cp SRC DST [--sync] [--no-resume] [--overwrite] [--no-verify] [-q]
                                                                  传文件，SRC/DST 写成 机器:路径 或 local:路径
bunshin forward MACHINE REMOTE_PORT [LOCAL_PORT]                  端口转发（前台运行）
bunshin push ID --ssh USER@HOST [...]                             从主控推送安装
bunshin pair create [--ttl 10m] [--accessor [--caps P]] [--base-url URL]
bunshin pair join CODE [--replace]                                配对码
bunshin manage MACHINE <info|peers|peer-set|peer-remove|suspend-all|features|notes|logs|pair-create>
                                                                  用管理密钥改目标机器的权限（见下）
bunshin mcp register [--claude] [--codex] [--instructions] | register --print | unregister
bunshin gateway                                                   MCP 服务（由 AI 客户端启动）
bunshin ui [--port P] [--no-open] [--page PAGE]                   管理界面
bunshin engine install [--from TGZ] [--force] | engine check      引擎
bunshin update [--bundle TGZ] [--no-engine] | --machine M | --rollback
                                                                  更新本机、更新某台机器、回到上一版
bunshin backup FILE [--with-keys] | restore FILE [-y]             备份 / 恢复配置
bunshin uninstall [--keep-data] [-y]                              卸载
bunshin help [命令]                                               命令说明
```

大多数命令都可以加 `--json` 输出 JSON。`bunshin run` 的退出码就是命令的退出码；`--timeout`（默认 60 秒）到了命令还没结束，命令会被停止，退出码 124；命令被信号 n 结束时退出码是 128+n。

`bunshin manage` 的子命令（都需要管理密码；无终端时用 `--passphrase-env VAR`，加 `--json` 输出 JSON）：

```
info                                         机器信息和设置
peers                                        访问者清单
peer-set PEER [--ai-key K] [--admin-key K] [--caps P|k=v,...] [--until cap=2h|never ...]
              [--expires 2h|ISO|never] [--read-paths a,b] [--write-paths a,b] [--name N] [--note T]
              [--suspend | --resume]         新增或修改访问者
peer-remove PEER [--force]                   删除访问者
suspend-all [--except a,b] [--include-self]  暂停所有访问者（默认保留本机自己）
features [key=value ...]                     查看或修改设置，例如 auditRetentionDays=30
notes [--set TEXT | --file F | --append TEXT]  说明书
logs [--since 1d] [--until ISO] [--peer P] [--q TEXT] [--limit 200]  审计日志
pair-create [--ttl 10m] [--base-url URL]     在那台机器上生成配对码
```

几个例子：

```sh
bunshin run gpu1 -- nvidia-smi
bunshin cp local:/home/alice/dataset.tar gpu1:/data/dataset.tar
bunshin cp gpu1:/data/out office:D:/models --sync
bunshin forward gpu1 8888 18888        # 然后在主控上打开 http://127.0.0.1:18888
```

## 文件都放在哪

| | Windows | Linux / macOS |
|---|---|---|
| 程序 | `C:\ProgramData\bunshin\app` | `~/.local/share/bunshin/app` |
| 启动器 | `C:\ProgramData\bunshin\bin\bunshin.cmd` | `~/.local/bin/bunshin` |
| 引擎 | `C:\ProgramData\bunshin\engine` | `~/.local/share/bunshin/engine` |
| 守门程序数据（访问者清单、说明书、审计日志） | `C:\ProgramData\bunshin\data`（仅 SYSTEM 和管理员可读） | `~/.bunshin/gate` |
| 本机身份（密钥、机器列表、主控侧日志） | `%USERPROFILE%\.bunshin` | `~/.bunshin` |

## 排错

先跑自检：

```sh
bunshin doctor                  # 本机和每台机器
bunshin doctor --local          # 只查本机，不连任何机器
bunshin doctor --machine gpu1   # 只查某台机器
```

每一项输出 `OK` / `WARN` / `FAIL`，并附带修复建议；有 `FAIL` 时退出码为 1。AI 也可以调用 `doctor` 工具。Windows 上请在管理员终端里运行，否则守门程序、引擎和桌面助手这几项查不了。

| 看到的提示 | 原因和办法 |
|---|---|
| `Cannot reach <机器> (...)` | 网络不通、sshd 没运行、防火墙或端口不对。确认两边在同一局域网或 Tailscale 已连上；Windows 上检查 `sshd` 服务和防火墙规则 `bunshin-sshd` 允许的来源 |
| 主机公钥不匹配，拒绝连接 | 对方重装过系统或 sshd 换了密钥，也可能是中间人。确认无误后在主控上 `bunshin machine remove <机器>`，再重新配对或推送 |
| `Engine not installed on <机器>` | 在那台机器上运行 `bunshin engine install`，或先 `bunshin doctor` 看看 |
| `The desktop helper is not running on <机器> (is a user logged in?)` | 截屏、键鼠、桌面会话的命令需要有人登录 Windows。登录后桌面助手会自动启动 |
| `Screen is locked` | 屏幕锁着，解锁后再截屏 |
| `... needs confirmation at <机器> but nobody is there to confirm ...` | 这项能力设成了「确认」，但那台机器前没人能点。改成「自动」，或者有人在场时再试 |
| Windows 上命令报 `&&` 语法错误 | Windows PowerShell 5.1 不支持 `&&`，命令之间用 `;`。说明书里已经写了这一条 |
| AI 客户端里看不到 bunshin | 运行 `bunshin mcp register --claude`（或 `--codex`），然后重启客户端 |
| 忘了管理密码 | 无法找回，bunshin 不保存明文 |
| Linux 上 `job_start` 启动的任务在连接断开后被结束 | systemd-logind 设置了 `KillUserProcesses=yes`（或 `KillOnlyUsers` 里有这个用户）时，该用户最后一个会话结束会结束他的所有进程。这时 bunshin 把任务放进用户级的 scope，但还需要在那台机器上运行 `loginctl enable-linger <用户名>`；`bunshin status` 会对这种情况给出提醒。默认设置下任务不受影响 |
| `Node ... is older than 22.12` / 引擎工具回一条 Node 版本说明 | 引擎需要 Node.js 22.12 或更新的版本。在那台机器上重新运行安装命令就会装上合适的 Node；`bunshin doctor` 会显示是哪台机器 |

日志：主控上的 AI 调用记录在 `~/.bunshin/logs/gateway-YYYY-MM.jsonl`（默认保留 90 天），用 `bunshin logs` 查看最近的记录；目标机器上的审计日志在守门程序数据目录的 `logs/` 下，管理界面「记录」页可以直接查看。`input` 打的字不写进审计日志，只记长度。

## 更新与备份

```sh
bunshin update                      # 更新本机（保留上一版用于回滚）
bunshin update --machine gpu1       # 更新某台机器（需要它的 传文件 + 写文件 + 跑命令 权限，Windows 还要管理员）
bunshin update --rollback           # 回到上一个版本
bunshin backup bunshin-backup.gz    # 备份配置（不含密钥）
bunshin backup bunshin-backup.gz --with-keys   # 连密钥一起备份，用管理密码加密
bunshin restore bunshin-backup.gz   # 恢复（覆盖前会询问）
```

`bunshin update --machine` 把新版本传过去，在那台机器上作为后台任务运行更新，所以连接中途断开也不影响。同一台机器上同时只能有一次更新或安装在进行（`update.lock`）。

备份不包含运行时状态：正在运行的命令和任务、确认记录、桌面助手的验证缓存、自动更新状态、安装记录、锁文件、日志和没传完的文件。恢复时也不会写这些文件，它们列在 `skipped` 里。

「设置」里可以打开自动更新（默认关闭）。开启后，当 AI 连到这台机器（守门程序）或本机的 AI 客户端启动 bunshin 网关时，每天最多检查一次 GitHub 上的新版本，有新版本就在后台运行 `bunshin update --auto`。状态记在守门程序数据目录的 `update-state.json`，输出记在 `~/.bunshin/gate/logs/update.log`。只有用安装程序装好的那份 bunshin 会自己更新（从源码目录运行的不会）。目前只在 Linux / macOS 上生效：Windows 的安装目录只有管理员能写，更新时还要停掉并重建桌面助手，请在管理员终端里运行 `bunshin update`，或从主控运行 `bunshin update --machine <机器>`。

## 卸载

```sh
bunshin uninstall               # Linux / macOS
```

Windows 上用管理员 PowerShell 运行：

```powershell
powershell -ExecutionPolicy Bypass -File C:\ProgramData\bunshin\app\install\uninstall.ps1 [-KeepData] [-Yes]
```

卸载会移除：Claude Code / Codex 里的注册和使用规则、`authorized_keys` 里 bunshin 的区块（其它行不动）、桌面助手的计划任务和开始菜单快捷方式、bunshin 自己建的防火墙规则、bunshin 对 sshd 做过的修改（只还原它改过的部分）、程序目录，以及（除非加 `--keep-data` / `-KeepData`）本机身份和守门程序数据。最后会列出删掉了什么。加 `--yes` / `-Yes` 不再询问。

Windows 上还会把 `C:\ProgramData\bunshin\bin` 从系统 PATH 里去掉，并把 sshd 服务恢复成安装前的状态（安装前没运行、没设自动启动的，就停掉并改回去）。旧版本装的机器没有记下安装前的状态，sshd 会保持运行。引擎的状态目录只有在安装引擎时由 bunshin 新建的情况下才会删掉，之前就有的会保留并列出来。`-Repair` 挪出来的 `untrusted-<时间>` 目录也会保留，请自己检查后删除。

卸载一台目标机器后，别忘了在主控上 `bunshin machine remove <机器>`。

## 隐私

- bunshin 运行时不连接任何云服务。所有操作都通过 SSH 在你自己的机器之间进行。
- 引擎的遥测在 bunshin 里是关闭的，也不会去拉取远程配置。安装引擎时跳过了它的安装脚本（其中包括安装统计）。
- 只有这些时候会联网下载：安装和更新时从 GitHub（或你指定的镜像）下载 bunshin、按随附的锁文件从 npm 下载引擎、需要时从 nodejs.org 下载 Node.js；你打开自动更新后每天一次的版本检查；以及管理界面查看是否有新版本。引擎不会下载浏览器，`write_pdf` 用的是那台机器上已经装好的 Chrome、Chromium 或 Edge。
- 审计日志不记录 `input` 打的字，只记长度。

## 现状

这是 0.1.0 内测版：

- 截屏、键鼠、剪贴板、确认弹窗只支持 Windows（桌面助手）；
- 「从主控推过去」只支持 Linux / macOS 目标，Windows 请用配对码；
- 可以经另一台 bunshin 机器中转，但自建的公网中转服务还没有，跨网络请用 Tailscale、跳板机或中转；
- `write_pdf` 需要那台机器上装有 Chrome、Chromium 或 Edge，并且需要跑命令的权限；
- Windows 部分（安装、卸载、桌面助手、确认弹窗）没有在每种 Windows 版本上完整验证过，需要在真机上检查的项目列在 [docs/ACCEPTANCE.md](docs/ACCEPTANCE.md) 里；
- Windows 上没有自动更新。

### 后续工作

- 对 Mac 设备和移动端设备的支持还在开发中。
- 欢迎推广和打赏：如果 bunshin 对你有帮助，欢迎分享给朋友、点个 ⭐ Star，也欢迎打赏支持作者。

### 打赏支持

bunshin 免费、不限次数。如果它帮你省了时间，可以在 [爱发电](https://ifdian.net/a/edisonz) 请作者喝杯咖啡（支持微信、支付宝），手机扫码也可以：

<p><a href="https://ifdian.net/a/edisonz"><img src="docs/media/afdian-qr.png" alt="爱发电打赏二维码" width="160"></a></p>

## 许可证

bunshin 的源代码公开，采用 [PolyForm Noncommercial License 1.0.0](LICENSE)。这是一种「源码可见」的非商业许可证，不是 OSI 意义上的开源许可证。简单说：

- 个人使用、学习、研究、实验、爱好项目：免费；
- 慈善机构、教育机构、公共研究机构、政府机构等非商业组织使用：免费；
- 商业用途（例如公司在业务中使用、集成进商业产品或服务）需要另行取得商业许可，请通过 GitHub 联系作者：<https://github.com/EdisonZhu33>。

以上只是摘要，以 [LICENSE](LICENSE) 原文为准。引擎 Desktop Commander 是另行安装的 MIT 软件，不受此许可证影响，见 [NOTICE.md](NOTICE.md)。参与贡献前请看 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 致谢

- [Desktop Commander](https://github.com/wonderwhy-er/DesktopCommanderMCP)（MIT）：bunshin 的文件、搜索、进程工具都来自这个出色的项目。bunshin 是独立项目，与 Desktop Commander 及其作者没有关联，也未获得其认可或背书。
- [OpenSSH](https://www.openssh.com)：所有连接、加密和认证都由它完成。
- [Node.js](https://nodejs.org)：bunshin 只用它的内置模块，没有任何 npm 依赖。
- [Tailscale](https://tailscale.com)：让不在同一网络的机器也能直接连上（可选）。
- 名字来自《火影忍者》的「影分身之术」。
