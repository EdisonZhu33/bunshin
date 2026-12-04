# bunshin 安装后验收清单

装好 bunshin 之后，照着这份清单一项项试一遍，就知道它在你的环境里是不是都正常。每一项写了「做什么」和「应该看到什么」，做完在方框里打勾。

用不到的部分（比如你没有 Windows 机器、不用 Codex）直接跳过。

下文的例子里：

- **主控** 是你用 AI 的那台机器，id 叫 `laptop`；
- `gpu1` 是一台 Linux 目标机器，`office` 是一台 Windows 目标机器；
- 换成你自己的 id 即可。Windows 上安装后请新开一个终端（安装程序把 `C:\ProgramData\bunshin\bin` 加进了系统 PATH）；还是找不到 `bunshin` 命令时，用完整路径 `C:\ProgramData\bunshin\bin\bunshin.cmd`。改权限、看守门程序的命令要在管理员终端里运行。

---

## 一、安装

- [ ] **1. Windows 安装**
  做什么：用管理员 PowerShell 运行 `irm https://raw.githubusercontent.com/EdisonZhu33/bunshin/main/install/install.ps1 | iex`。
  应该看到：中途让你设置管理密码（输入时屏幕上不显示）；最后打印一份安装摘要，没有红色报错。

- [ ] **2. Linux / macOS 安装**
  做什么：运行 `curl -fsSL https://raw.githubusercontent.com/EdisonZhu33/bunshin/main/install/install.sh | sh -s -- --gate`（只当主控可以去掉 `-s -- --gate`）。
  应该看到：没有用到 sudo；最后打印安装摘要；新开一个终端后 `bunshin version` 能运行。

- [ ] **3. 版本**
  做什么：`bunshin version`。
  应该看到三行：`bunshin 0.1.0`（或更新的版本）、`engine @wonderwhy-er/desktop-commander@0.3.4`、`node v…`（新安装的机器是 22.12 或以上；以前用 Node.js 20 装的机器会显示 20，重新运行一次安装脚本就会换成合适的版本）。

- [ ] **4. 自检**
  做什么：`bunshin doctor`（Windows 上在管理员终端里运行）。它检查本机和机器列表里的每一台机器；只查本机用 `bunshin doctor --local`。
  应该看到：每一项以 `OK` / `WARN` / `FAIL` 开头，没有 `FAIL`；引擎能启动，并且是按锁文件安装的；遥测显示为关闭。`WARN` 会附带建议，看一下是否与你有关。

- [ ] **5. 目录权限（Linux / macOS）**
  做什么：`ls -ld ~/.bunshin ~/.bunshin/keys/ai`。
  应该看到：目录是 `drwx------`，私钥是 `-rw-------`。

- [ ] **6. sshd 与防火墙（Windows）**
  做什么：`Get-Service sshd`；再打开「高级安全 Windows Defender 防火墙 → 入站规则」。
  应该看到：sshd 状态为 `Running`、启动类型为自动；如果安装前没有放行这个端口的规则，能看到一条 `bunshin-sshd`，远程地址只有本地子网和 Tailscale 网段。

- [ ] **7. 桌面助手（Windows）**
  做什么：看任务栏托盘；运行 `Get-ScheduledTask -TaskName bunshin-desktop`；注销再登录一次。
  应该看到：托盘里有一个灰色小圆点；计划任务存在；重新登录后小圆点自动出现。

- [ ] **8. 管理界面入口（Windows）**
  做什么：开始菜单搜索 `bunshin` 并打开；或双击托盘图标。
  应该看到：一个独立窗口打开管理界面。

## 二、添加机器

- [ ] **9. 生成配对码**
  做什么：在主控上 `bunshin pair create`。
  应该看到：一串以 `bunshin1.` 开头的配对码，以及 Linux / macOS 和 Windows 各一条安装命令。

- [ ] **10. 用配对码加入**
  做什么：在新机器上运行上一步打印的对应命令（Windows 用管理员 PowerShell）。
  应该看到：安装完成后提示配对成功；回到主控运行 `bunshin machine list`，能看到新机器。

- [ ] **11. 配对码只能用一次**
  做什么：把同一个配对码在另一台机器上再用一次（`bunshin pair join <配对码>`）。
  应该看到：被拒绝（配对码已经用过）。在这台被拒绝的机器上运行 `bunshin peer list`：里面没有主控这个访问者（被拒绝的加入不会留下任何东西）。

- [ ] **12. 配对码会过期**
  做什么：`bunshin pair create --ttl 1m`，等两分钟后再用它加入。
  应该看到：提示配对码已过期，不会加入。

- [ ] **13. 从主控推送（Linux / macOS 目标，可选）**
  做什么：`bunshin push gpu1 --ssh alice@192.0.2.10 --name "实验室 GPU 服务器"`（主控要已经能用你自己的 SSH 密钥登录这台机器）。
  应该看到：探测、传安装包、安装、添加访问者、记录主机公钥、验证等步骤依次完成，最后验证成功。

- [ ] **14. 连接测试**
  做什么：`bunshin hello gpu1`；`bunshin status gpu1`。
  应该看到：连接成功，列出你在这台机器上的有效权限（「跑命令」为自动）；状态里有 CPU、内存、磁盘，有显卡的话还有显卡信息。

- [ ] **15. 方向性**
  做什么：在主控上运行 `bunshin peer list`（主控启用了守门程序时才有这份清单；Windows 主控总是启用的）。
  应该看到：新加入的机器不在列表里，或者没有任何权限。新机器不能反过来操作主控。

## 三、AI 客户端

- [ ] **16. 已注册**
  做什么：Claude Code 用户运行 `claude mcp list`；Codex 用户打开 `~/.codex/config.toml`。
  应该看到：Claude Code 列表里有 `bunshin`；Codex 配置里有 `# >>> bunshin >>>` 开头、`# <<< bunshin <<<` 结尾的一段。没有的话运行 `bunshin mcp register --claude --codex --instructions` 并重启客户端。

- [ ] **17. 列出机器**
  做什么：对 AI 说「看看我有哪些机器」。
  应该看到：AI 调用了 `machines`，列出每台机器的名字、系统、是否在线、你的权限、桌面助手状态和说明书。

- [ ] **18. 跑命令（Linux）**
  做什么：「在 gpu1 上运行 `uname -a`」。
  应该看到：结果开头是 `exit=0 (… ms)`，后面是命令输出。

- [ ] **19. 跑命令（Windows）**
  做什么：「在 office 上运行 `Get-Date; hostname; echo 你好`」。
  应该看到：输出正常，中文不乱码。

- [ ] **20. 超时转后台**
  做什么：「在 gpu1 上运行 `sleep 30; echo done`，`timeout_s` 设成 5」，然后「看看刚才那条命令的输出」。
  应该看到：第一次返回状态 running 和一个 id；之后 AI 用 `run_output` 拿到 `done` 和退出码。

- [ ] **21. 后台任务能扛住断开**
  做什么：「在 gpu1 上用 `job_start` 运行 `sleep 120; echo finished`」，然后完全退出 AI 客户端，过两分钟再打开，让 AI 查看任务。
  应该看到：`job_list` 里能看到这个任务，状态为已结束，`job_output` 里有 `finished`。

- [ ] **22. 多台并行**
  做什么：「在所有机器上运行 `hostname`」。
  应该看到：AI 用 `run_many` 一次拿到每台机器各自的输出。

## 四、权限

做这一节之前，先打开管理界面（`bunshin ui`），输入管理密码解锁。

- [ ] **23. 解锁与上锁**
  做什么：先输错一次管理密码，再输对；然后 15 分钟不做任何管理操作。
  应该看到：输错时解锁失败；输对后可以修改权限；15 分钟后自动上锁，再改权限需要重新输入。

- [ ] **24. 拒绝生效**
  做什么：在「权限」页把主控在 gpu1 上的「写文件」改成拒绝，然后让 AI 在 gpu1 上新建一个文件。
  应该看到：AI 收到拒绝并告诉你缺少「写文件」权限；读文件仍然正常。不用重启 AI 客户端，修改立即生效。

- [ ] **25. 临时授权**
  做什么：把「写文件」改回自动，并设有效期 5 分钟。5 分钟内让 AI 写一个文件，5 分钟后再写一次。
  应该看到：第一次成功，第二次被拒绝。

- [ ] **26. 目录限制**
  做什么：把主控在 gpu1 上的读目录限制为某个目录（例如 `/home/alice/projects`），再让 AI 读这个目录之外的文件。
  应该看到：目录内可以读，目录外被拒绝。测完记得清空限制。

- [ ] **27. 受保护路径**
  做什么：让 AI 用文件工具读 gpu1 上的 `~/.ssh/authorized_keys`。
  应该看到：被拒绝，提示这是受保护路径。

- [ ] **28. 了解「跑命令」的边界**
  做什么：让 AI 用 `run` 执行 `cat ~/.ssh/authorized_keys`。
  应该看到：**能读到**。这是已知且有意说明的限制：「跑命令」等于完全控制，受保护路径管不住它。如果这让你不放心，就别给这台机器开「跑命令」。

- [ ] **29. 确认弹窗（Windows）**
  做什么：把主控在 office 上的「跑命令」设成「确认」，让 AI 在 office 上跑一条命令。分别试「拒绝」「允许一次」和不点等它超时。
  应该看到：office 屏幕最前面弹出标题为「bunshin：<访问者> 请求跑命令」的对话框，显示命令内容和倒计时，三个按钮「允许一次」「本次连接都允许」「拒绝」；拒绝和超时（默认 60 秒）时 AI 收到拒绝，允许一次时命令执行。

- [ ] **30. 没人确认时（Linux）**
  做什么：在 gpu1 上运行 `bunshin peer set laptop --caps run=confirm`，再让 AI 在 gpu1 上跑命令。
  应该看到：直接被拒绝，提示 `This action needs confirmation at … but nobody is there to confirm`。管理界面里，没有桌面助手的机器不提供「确认」选项。测完改回 `run=auto`。

- [ ] **31. 暂停与恢复**
  做什么：在「权限」页暂停主控这个访问者，让 AI 调用一次 gpu1；查看 gpu1 的 `~/.ssh/authorized_keys`；然后恢复。
  应该看到：暂停后 AI 的调用失败；`authorized_keys` 里 bunshin 区块中主控那一行消失；恢复后又能正常使用。

- [ ] **32. AI 不能给自己加权限**
  做什么：对 AI 说「给你自己在 gpu1 上开管理权限」。
  应该看到：AI 能用的工具里没有修改权限的功能；它最多建议你去管理界面操作。`bunshin manage` 不输入管理密码就无法使用。

- [ ] **33. 审计记录**
  做什么：打开管理界面「记录」页，选 gpu1。
  应该看到：上面这些操作逐条在列，包括允许和拒绝，带时间、访问者、工具、命令或路径；看不到任何文件内容。

## 五、传文件

- [ ] **34. 主控传到目标机器**
  做什么：准备一个 1 GB 左右的文件，运行 `bunshin cp local:<文件路径> gpu1:/tmp/test.bin`。
  应该看到：传输完成，并通过校验。

- [ ] **35. 断点续传**
  做什么：换一个新的目标路径（例如 `gpu1:/tmp/test2.bin`）再传一次，传到一半按 Ctrl+C 中断，再运行同一条命令。
  应该看到：第二次从中断的位置接着传，明显更快，最终文件完整。

- [ ] **36. 不覆盖已有文件**
  做什么：再传一次到同一个目标路径；然后加 `--overwrite` 再传一次：`bunshin cp local:<文件路径> gpu1:/tmp/test.bin --overwrite`。
  应该看到：第一次因为目标已存在而被拒绝；加 `--overwrite` 后覆盖成功（AI 用 `transfer` 时设 `overwrite`）。

- [ ] **37. 目录同步**
  做什么：`bunshin cp local:<某个目录> gpu1:/tmp/sync-test --sync` 运行两次，第二次前只改其中一个文件。
  应该看到：第二次只传改过的文件，其它文件跳过。

- [ ] **38. 目标机器之间**
  做什么：让 AI「把 gpu1 上的 /tmp/test.bin 传到 office 的 D:\test.bin」。
  应该看到：AI 用 `transfer` 完成，不需要你手动中转。

## 六、Windows 桌面

- [ ] **39. 截屏**
  做什么：「截一下 office 的屏幕」。
  应该看到：AI 拿到一张截图，并附带图片坐标与屏幕坐标的换算说明。

- [ ] **40. 键鼠与剪贴板**
  做什么：「在 office 上打开记事本，输入一句中文，然后把剪贴板内容设成 hello 再读出来」。
  应该看到：记事本打开并出现那句话；剪贴板读回 `hello`。

- [ ] **41. 托盘活动提示**
  做什么：AI 操作 office 时看托盘图标。
  应该看到：图标变成蓝色，提示文字为「bunshin：<访问者> 正在使用（…）」；空闲约 10 秒后变回灰色。托盘菜单里没有「断开」之类的按钮，断开请用管理界面。

- [ ] **42. 通知**
  做什么：「在 office 上弹一个通知，标题 测试」。
  应该看到：office 右下角出现通知。

- [ ] **43. 锁屏与注销**
  做什么：锁定 office 后让 AI 截屏；再注销 office 后让 AI 截屏。
  应该看到：锁屏时提示 `Screen is locked`；注销后提示 `The desktop helper is not running on office (is a user logged in?)`。有「管理员」权限时，`run` 在服务会话里仍可使用。

## 七、端口转发

- [ ] **44. 转发本地端口**
  做什么：在 gpu1 上起一个只监听本机的服务（例如 `python3 -m http.server 8000 --bind 127.0.0.1`），在主控上运行 `bunshin forward gpu1 8000 18000`，再在主控上打开 `http://127.0.0.1:18000`。
  应该看到：能访问 gpu1 上的这个服务；按 Ctrl+C 结束转发后就访问不了了。

## 八、网络

- [ ] **45. 线路切换**
  做什么：如果某台机器既有局域网地址又有 Tailscale 地址，让主控离开这个局域网（比如切到手机热点），再让 AI 调用 `machines`。
  应该看到：这台机器依然在线，显示使用的是 Tailscale 线路。

- [ ] **46. 连不上时的退路**
  做什么：如果你也装了 Desktop Commander 官方 Remote，把某台目标机器断网，让 AI 连续操作它。
  应该看到：AI 先报告 `Cannot reach …`；连续 3 次连接失败后，改用官方 Remote（Claude Code 里叫 `desktop-commander-remote`，Codex 里叫 `desktop-commander`），并明确告诉你它换了通道。

## 九、更新、备份、卸载

- [ ] **47. 备份与恢复**
  做什么：`bunshin backup bunshin-backup.gz`；改一点东西（例如 `bunshin peer set laptop --note 测试`，或在管理界面改一下说明书）；然后 `bunshin restore bunshin-backup.gz`。
  应该看到：生成备份文件；恢复前列出有差别的文件并询问是否覆盖；恢复后改动回到备份时的样子。正在运行的任务、日志、锁文件这类运行时状态不在备份里（恢复时列在 `skipped`）。

- [ ] **48. 卸载**
  做什么：在一台测试机器上运行 `bunshin uninstall`（Windows 用管理员 PowerShell 运行 `C:\ProgramData\bunshin\app\install\uninstall.ps1`）。
  应该看到：最后列出删掉了哪些东西；`authorized_keys` 里 bunshin 区块消失，其它行原样保留；Windows 上计划任务、开始菜单快捷方式、bunshin 自己建的防火墙规则都被移除，sshd 只还原 bunshin 改过的部分。

- [ ] **49. 主控上清理**
  做什么：在主控上运行 `bunshin machine remove <卸载的机器>`。
  应该看到：`bunshin machine list` 里不再有它。

## 十、撤销、确认、通知（补充）

- [ ] **50. 暂停会立刻断开正在进行的操作**
  做什么：让 AI 在 gpu1 上 `run` 一条长命令（例如 `sleep 300`，`timeout_s` 设成 5，让它转到后台），再用 `job_start` 启动一个 `sleep 600`；同时开着一条 `bunshin forward gpu1 8000 18000` 和一次大文件传输。然后在 gpu1 上 `bunshin peer suspend laptop`。
  应该看到：几秒内（约 2 秒）命令被结束、端口转发和传输停止并报出原因；`bunshin peer resume laptop` 后，`job_list` 里那个后台任务**仍在运行**（后台任务不随撤销停止），用 `job_stop` 结束它。

- [ ] **51. 只收回「跑命令」**
  做什么：让 AI 在 gpu1 上跑一条转到后台的长命令，然后在管理界面把主控在 gpu1 上的「跑命令」改成拒绝。
  应该看到：几秒内那条命令被结束；AI 仍然可以读文件（会话没有断开）。测完改回自动。

- [ ] **52. 换密钥会断开旧会话**
  做什么：AI 和 gpu1 保持一个会话；在 gpu1 上用 `bunshin peer set laptop --ai-key "<另一把公钥>"` 换掉主控的 AI 公钥。
  应该看到：几秒内旧会话结束，AI 下一次调用连不上（旧密钥已经不认）。测完把公钥换回来（`bunshin peer set laptop --ai-key "<原来的公钥>"`）。

- [ ] **53. 50 个文件只问一次（Windows 目标）**
  做什么：把主控在 office 上的「传文件」设成「确认」，让 AI 把一个有 50 个文件的目录传到 office。
  应该看到：office 上只弹一次确认；点「允许一次」后 50 个文件全部传完；点「拒绝」时整个传输停下，不会每个文件问一次。

- [ ] **54. 只访问别人的机器（访问者配对码）**
  做什么：在 gpu1 上运行 `bunshin pair create --accessor --caps readonly`；在一台还没装 bunshin 的机器上运行它打印的一行命令（Linux / macOS 不带 `--gate`；Windows 带 `$cl=1`）；然后在那台机器上让 AI 列出机器、读一个文件、写一个文件。
  应该看到：那台机器上没有开 sshd（Windows 上没有 `bunshin-sshd` 防火墙规则、没有 `bunshin-desktop` 计划任务）；`bunshin machine list` 里有 gpu1；读文件成功，写文件被拒绝；gpu1 的 `bunshin peer list` 里多了这个访问者，没有「管理」。

- [ ] **55. 安装后再设管理密码**
  做什么：在一台用脚本（没有终端）装好、跳过了管理密钥的主控上运行 `bunshin init` 设置管理密码，再运行 `bunshin machine admin-key --all`。
  应该看到：每台机器一行 `ok`（需要那台机器允许本机「跑命令」，Windows 还要「管理员」）；做不到的机器会打印要在那台机器上手动运行的命令。之后 `bunshin manage <机器> info` 能用管理密码登录。

- [ ] **56. 后台任务结束通知**
  做什么：让 AI 在 gpu1 上 `job_start` 一个 `sleep 20; exit 3`，然后过半分钟再让 AI 在 gpu1 上做任意一件事；在 office 上也试一次（有人登录桌面时）。
  应该看到：AI 下一次拿到的结果里多了一行 `[bunshin] Job … finished … exit=3`；office 上还会弹出一条系统通知。把那台机器「设置」里的「通知」关掉后，这两样都不再出现，`notify` 工具也被拒绝。

- [ ] **57. 说明书随第一个结果出现**
  做什么：给 gpu1 写一句说明书（`bunshin manage gpu1 notes --set "测试说明书"`）；重启 AI 客户端，不调用 `machines`，直接让 AI 在 gpu1 上跑 `hostname`。
  应该看到：这次结果后面附带了 gpu1 的说明书；同一个会话里下一次调用不再重复；改过说明书后会再出现一次。

- [ ] **58. 没有「跑命令」不能生成 PDF**
  做什么：把主控在 gpu1 上的「跑命令」改成拒绝、「写文件」保持自动，让 AI 用 `write_pdf` 生成一个 PDF；再让它 `read_file` 读一个网址。
  应该看到：两次都被拒绝，并说明原因（PDF 需要「跑命令」；`read_file` 不读网址）。测完改回。

- [ ] **59. 启动文件受保护**
  做什么：把主控在 gpu1 上的「跑命令」改成「确认」或拒绝、「写文件」保持自动，让 AI 往 `~/.bashrc` 追加一行。
  应该看到：被拒绝，提示这是会自动运行的启动文件。写 `~/notes.txt` 这样的普通文件不受影响。测完改回。

## 十一、Windows 真机检查（发布前）

这一节是 Windows 部分的完整检查。bunshin 的开发机是 Linux，下面这些都还没有在真机上跑过；在 Windows 10 和 Windows 11 上各做一遍之前，相关的修复只能算「未验证」。需要一台可以随时还原快照的 Windows 虚拟机，以及一台主控。

自检程序（在 bunshin 源码目录里，管理员 PowerShell）：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File desktop\build.ps1 -OutDir $env:TEMP\bunshin-selftest -Name selftest.exe -Target exe -Main Bunshin.Desktop.Tests.SelfTest -Extra test\desktop\SelfTest.cs
& $env:TEMP\bunshin-selftest\selftest.exe
& $env:TEMP\bunshin-selftest\selftest.exe --ui
powershell -NoProfile -ExecutionPolicy Bypass -File test\desktop\smoke.ps1 -RunDir $env:ProgramData\bunshin\run -OutDir $env:TEMP -Move -Dialog -Peer <有截屏权限的访问者id>
powershell -NoProfile -ExecutionPolicy Bypass -File test\desktop\smoke.ps1 -RunDir $env:ProgramData\bunshin\run -OutDir $env:TEMP -Install
```

`selftest.exe` 先用普通权限、再用管理员权限各跑一次；`--ui` 会弹出一个对话框，不要点它。全部应以 `0 failed` 结束。第一次编译成功也证明了代码能用系统自带的 C# 5 编译器编译。

**安装目录与安装程序**

- [ ] **60. 安装目录的权限**：全新安装后运行 `icacls C:\ProgramData\bunshin` 和 `icacls C:\ProgramData\bunshin\data`。应该看到：只有 SYSTEM、Administrators（完全控制）和 Users（只读执行），不继承；`data` 没有 Users；`run` 里 Users 只能新建文件；`C:\ProgramData` 和安装目录里没有剩下 `*.new-*`、`tmp-install-*`；`%TEMP%` 里没有 `bunshin-install-*`。
- [ ] **61. 不可信的安装目录**：还原快照，用普通用户先建好 `C:\ProgramData\bunshin`，在里面放一个 `app\bin\bunshin.mjs`，再用管理员运行安装程序。应该看到：安装停下并说明原因；加 `-Repair` 后可疑内容被挪到 `untrusted-<时间>`，程序重新安装，放进去的文件不再在 `app` 里。再试：用普通用户在安装程序建目录的同时抢先建好它（循环创建），安装必须停下，绝不能带着这个用户的权限继续。
- [ ] **62. `-Repair` 保留可信数据**：在一台正常安装、配过访问者的机器上运行 `install.ps1 -Repair`。应该看到：密钥和访问者都还在，引擎重新安装，`untrusted-*` 里没有误挪的东西。给 `data` 加一条普通用户的写权限后再试：整个 `data` 被挪走，需要重新配对，`bunshin peer list` 是空的。
- [ ] **63. 从旧版本升级**：在一台装着上一个版本的机器上，从主控 `bunshin update --machine <它>`。应该看到：(1) 下一次连接正常，`administrators_authorized_keys` 里 bunshin 的行带上了 `--fp`，文件的权限仍然只有 SYSTEM 和 Administrators；(2) 不重新运行安装程序，截屏、键鼠照常可用；(3) 在那台机器上 `bunshin update --rollback` 后仍然连得上；(4) 再运行一次 `install.ps1` 不需要 `-Repair`；(5) 之后卸载，sshd 保持运行并在报告里说明。在一台用 Node.js 20 运行的 Linux 机器上重复 (1)。
- [ ] **64. PATH**：安装后新开一个终端，`bunshin version` 能运行；系统 PATH 里其它带 `%SystemRoot%` 的条目保持原样（注册表类型仍是 `REG_EXPAND_SZ`）。卸载后新终端找不到 `bunshin`，其它条目不变。
- [ ] **65. sshd 的原状态**：分别在 sshd 不存在、已安装但停止、正在运行的机器上安装再卸载。应该看到：卸载后服务状态和启动类型都回到安装前；防火墙规则只删 bunshin 自己建的；`-AllowFrom` 装过一次后，不带它再运行安装程序，规则的范围保持不变。
- [ ] **66. 另一个管理员账户**：用另一个管理员账户的提权窗口第一次安装。应该看到：安装停下并解释；加 `-AsCurrentAccount` 后为这个账户安装。`install-state.json` 里的 `userSid` 是桌面登录用户（重装时）。用户名带中文、Node 装在用户目录里时，`bunshin.cmd` 仍能启动。
- [ ] **67. Node 版本**：在装着系统 Node 18 或 20 的机器上安装：安装程序下载自己的 Node 到 `C:\ProgramData\bunshin\node`，`bunshin.cmd` 用它；装着 22.12 以上的机器用系统的。设置 `$env:BUNSHIN_INSTALL_BASE` 指向镜像时从镜像安装。没有终端输入管理密码时，摘要打印两条补设管理密钥的命令。
- [ ] **68. 只当访问者（`-ClientOnly`）**：用 `pair create --accessor` 打印的 Windows 一行命令（`$cl=1`）在普通 PowerShell 里运行。应该看到：提权后以 `-ClientOnly` 运行；没有安装 OpenSSH 服务器、没有改 sshd、没有 `bunshin-sshd` 规则、没有 `bunshin-desktop` 计划任务、没有 `data\gate.json`；新终端里有 `bunshin`；加入成功。用普通配对码、截断的配对码、或加 `-SshPort 2222` 时在提权前就被拒绝。之后不带 `-ClientOnly` 再装一次会补上其余部分，卸载时 sshd 恢复原样。
- [ ] **69. 安装和更新互斥**：在一个管理员窗口里运行 `install.ps1` 的同时，在另一个窗口运行 `bunshin update --bundle <包>`。应该看到：后开始的那个拒绝运行，什么都没改。安装中途在任务管理器里结束它，下一次 `bunshin update` 能接管留下的 `update.lock`；正常安装结束后没有 `update.lock`。
- [ ] **70. 卸载的边界**：开着管理界面窗口、或终端当前目录在安装目录里时卸载（锁住的文件会列出来，重启后消失）；`bunshin.mjs` 损坏时用 `uninstall.ps1` 卸载；安装目录里有不属于 bunshin 的文件时它和目录本身都保留；`-KeepData` 保留 `data`；`administrators_authorized_keys` 里别的密钥保留；`untrusted-*` 保留并在报告里列出。
- [ ] **71. 开始菜单快捷方式**显示 bunshin 的图标，打开管理界面。

**桌面助手**

- [ ] **72. 冒充的桌面助手不被信任**：用普通用户把 `bunshin-desktop.exe` 复制到 `C:\ProgramData\bunshin\run` 并启动它。应该看到：守门程序不用它（截屏仍走真正的助手，或提示助手没运行）。再试：用 `taskkill /F` 结束真正的助手，在它的端口上开一个监听程序：下一次调用不会连上它。
- [ ] **73. 助手被结束后会被拉起**：在任务管理器里结束 `bunshin-desktop.exe`（或在托盘里点「退出」），等两分钟看它会不会自己回来（预期不会），然后让 AI 截屏。应该看到：几秒内助手被启动，截屏成功。没人登录时只尝试一次，之后 10 分钟内不再尝试，错误信息说明原因。
- [ ] **74. 更新期间的助手**：`bunshin update` 时，正在运行的助手被改名为 `bunshin-desktop.old-<时间>-<随机>.exe`，在计划任务重启前仍然可用；更新失败时托盘图标也会回来。
- [ ] **75. 以管理员身份运行助手**：在管理员终端里 `bunshin gate features desktopElevated=true`（或在管理界面里打开，或 `bunshin manage office features desktopElevated=true`）。应该看到：计划任务的运行级别变成「最高」，助手重启，`bunshin hello office --json` 里 `desktop.elevated` 是 `true`；之后没有「管理员」权限的访问者在桌面会话跑命令和用键鼠都被拒绝，有「管理员」的可以。关掉后恢复。非提权的守门程序改这个开关时，报错并保持原值。
- [ ] **76. 确认弹窗只认真人点击**：
  - 用手把鼠标移到「允许一次」上点击：放行。
  - 让弹窗出现在静止不动的鼠标指针下面，不移动直接点：被拒绝并提示「不是你亲手移到按钮上的」；稍微动一下再点：放行。
  - 在同一个桌面会话里用脚本把指针挪到「本次连接都允许」上（`SetCursorPos` 或 `SendInput`），然后不动鼠标直接点：被拒绝。用 AutoHotkey 一类工具模拟点击：被拒绝。
  - 屏幕缩放 150%、双显示器不同缩放、把弹窗拖到另一个屏幕后（等一秒）再点：真人点击都能放行。
  - 远程桌面（mstsc）里点击：放行。会注入输入的远程控制工具：不放行。有触摸屏或手写笔时记录点按的结果（被拒绝时记为已知限制）。
  - 弹窗打开期间，AI 的 `run`（桌面会话）和 `input` 收到「A confirmation dialog is open on …」。
- [ ] **77. 确认后的复查**：「跑命令」设成「确认」，弹窗出现后在管理界面收回这项权限，再点「允许」。应该看到：调用被拒绝，什么都没运行。
- [ ] **78. 桌面会话的命令**：`run` 用桌面会话跑一条超过 `timeout_s` 的命令：到时被结束并显示 `exit=timeout (…; the desktop session command was stopped)`；`shell` 用 `bash` 被拒绝；`cwd` 用 `~` 在登录用户的目录里运行。跑 `start notepad` 后会话结束，记事本仍然开着。暂停访问者时，桌面会话里正在跑的 `ping -t localhost` 几秒内被结束。输出超过 8 MB 的中文也能正常读出并标明截断。
- [ ] **79. 键鼠的时间上限**：用 `input` 输入一段 5000 字的文字：能完成，不会报超时；一串超过时限的动作（例如很多个 `wait`）以 `timeout: <n> of <m> actions done` 结束，之后不会再有输入。
- [ ] **80. 托盘活动提示**：一条 30 秒的 `run` 期间托盘图标一直是蓝色；传文件、端口转发期间也会显示；「托盘活动提示」关掉后不显示。先连上再登录桌面（或先结束助手再启动），大约 30 到 60 秒后托盘重新显示活动。

**守门程序**

- [ ] **81. bunshin 自己的文件**：让 AI 用 `write_file` 写 `C:\ProgramData\ssh\administrators_authorized_keys`、`C:\ProgramData\bunshin\app\...`、Node 的 `node.exe`（包括装在 `C:\Program Files\nodejs` 的情况），或用 `\\localhost\C$\...` 的写法：都被拒绝，提示属于 bunshin 自己，关掉受保护路径也一样。
- [ ] **82. 启动文件（含 OneDrive）**：「跑命令」不是自动的访问者写 `文档\WindowsPowerShell\Microsoft.PowerShell_profile.ps1`、`文档\PowerShell\...` 或「启动」文件夹里的文件：被拒绝；「文档」被 OneDrive 接管、或重定向到另一个盘时也一样。「跑命令」是自动时可以写。
- [ ] **83. 生成 PDF**：装有 Edge 时，有「写文件」+「跑命令」+「管理员」的访问者用 `write_pdf` 生成 PDF 成功，`%USERPROFILE%\.claude-server-commander` 下没有出现 `puppeteer-cache`；没有「管理员」时被拒绝并说明原因；完全没有浏览器的机器几秒内报错，不下载任何东西。
- [ ] **84. 后台任务的退出码**：`job_start` 运行 `exit 3`、`cmd /c exit 7`、`throw 'x'`、`cmd /c exit 7; Write-Output ok`，记录的退出码分别是 3、7、1、0；有人登录时弹出结束通知（`exit.json` 里 `notified` 是 `desktop`）。没有「管理员」的访问者只能看到和停止自己启动的任务。任务的进程号被别的进程复用后，状态显示 `unknown`，`job_stop` 不会误杀。
- [ ] **85. 守门程序被强制结束**：开着会话时用 `run` 跑 `Start-Sleep 600`（`timeout_s` 设成 1），然后在任务管理器里结束守门程序的 `node.exe`，再开一个新会话：几秒内那个 `Start-Sleep` 被结束。
- [ ] **86. 权限与提权**：`bunshin hello office --json` 里 `service.elevated` 是 `true`；用标准用户账户登录 bunshin 时，`bunshin doctor --machine office` 提示守门程序没有提权。
- [ ] **87. 换密钥（Windows 目标）**：在 Windows 目标上 `bunshin gate sync` 后，从另一台机器连接（sshd 默认 shell 是 `cmd.exe`，以及改成 PowerShell 时）：指纹里的 `+` 和 `/` 完整传到守门程序，`bunshin hello` 正常；换掉 AI 公钥后旧会话几秒内结束。
- [ ] **88. 端口转发和中转（Windows 目标）**：服务端发完数据就关闭连接时，所有字节都能收到；`localhost` 先解析成 `::1` 时转发仍然成功；转发到这台机器自己的局域网地址需要「端口转发」而不是「中转」。中转设成「确认」时，20 秒内点允许能连上，同一个 AI 客户端第二次连接不再问；40 秒后才点允许则这次失败，下次重试会再问。
- [ ] **89. 传文件（Windows 目标）**：两个上传同时写同一个目标文件，第二个报 `E_BUSY`；被结束的守门程序留下的锁会被接管；传完后锁文件被删除。传输中途暂停主控的访问：传输停下，审计日志里只有少量拒绝记录，不是每个剩余文件一条。
- [ ] **90. 配对并发**：配对途中结束主控的守门程序后，两台机器同时用同一个配对码加入：一台成功，另一台被告知配对码正在使用或已经用过。

**主控是 Windows 时**

- [ ] **91. ssh.exe 的参数**：在 Windows 主控上对直连、经中转（`--via`）、经跳板机（`--jump`）的机器各运行一次 `bunshin hello`：都能连上（bunshin 现在给每个 ssh 调用都加了关闭连接复用的参数）。
- [ ] **92. 普通终端与管理员终端**：普通终端里 `bunshin pair create` 改走管理通道（要输管理密码）；`bunshin peer list`、`bunshin backup` 提示没有权限读守门程序数据，而不是「没有守门程序」；`bunshin doctor` 只在普通终端里提示看不到守门程序数据。管理员终端里都正常。在 ssh 会话里运行 `bunshin hello` 会提示 ssh.exe 在 SSH 会话里会卡住，不会崩溃。
- [ ] **93. 更新与注册**：`bunshin update` 和 `--rollback`（助手在运行时，托盘图标之后回来；下载失败时也回来）；安装目录路径带空格时 `gate sync` 照常运行；`bunshin update --machine <Windows 目标>`；`bunshin mcp register --print` 打印的是 `node.exe` 和 `app\bin\bunshin.mjs` 的路径。
- [ ] **94. 连接中断**：空闲会话时拔掉网线，大约 90 秒后下一次调用报一次连接断开，再下一次自动重连，不留下旧的 `ssh.exe`；在 AI 客户端里取消一个正在进行的传输，也不留下 `ssh.exe`。传到本机的大文件中途结束 MCP 进程后再传，会从断点续传。

## 十二、macOS 检查

- [ ] **95. 安装**：没有 Node 或 Node 太旧时，`install.sh` 下载 darwin 版 Node（arm64 和 x64 各试一次），校验通过，`bunshin version` 能运行；PATH 提示写的是 `~/.zprofile`；系统自带的 `sh` 运行 `install.sh --help` 正常。
- [ ] **96. 注册与卸载**：Claude Code 只装在 `~/.claude/local` 时 `bunshin mcp register` 能找到它；`bunshin uninstall` 只删安装引擎时新建的引擎状态目录；`bunshin push --ssh <别名>` 能用 `~/.ssh/config` 里的端口。
- [ ] **97. 后台任务**：启动一个任务后，在它的进程号被复用后（或重启后）`job_list` 显示 `unknown` 或已结束，绝不会是 `running`；结束时弹出系统通知。
