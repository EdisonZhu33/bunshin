<div align="center">

# bunshin

**English** | [简体中文](README.zh-CN.md)

**One sentence, and your AI works on all your computers at once.**

Free · No usage limits · No cloud in between · Each machine decides what the AI may do

[![Release](https://img.shields.io/github/v/release/EdisonZhu33/bunshin?include_prereleases&label=release&color=5E5CE6)](https://github.com/EdisonZhu33/bunshin/releases/latest)
[![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20Linux-34C759)](https://github.com/EdisonZhu33/bunshin/releases/latest)
[![MCP](https://img.shields.io/badge/MCP-Claude%20Code%20%7C%20Codex-0A84FF)](docs/GUIDE.en.md)
[![Support](https://img.shields.io/badge/%E2%9D%A4%20support-Afdian-946CE6)](https://ifdian.net/a/edisonz)

**[⬇ Download](https://github.com/EdisonZhu33/bunshin/releases/latest)** · [📖 User guide](docs/GUIDE.en.md) · [❤ Support the author](#-support-the-author)

![bunshin demo: one sentence makes the AI check 3 GPU servers at once and copy the newest results from the most idle one to the laptop](https://raw.githubusercontent.com/EdisonZhu33/bunshin/main/docs/media/demo-en.gif)

<sub>One sentence: the AI checks 3 GPU servers at once, picks the most idle one, and copies its results to the laptop with checksums.</sub>

</div>

> 🚧 **Currently in closed beta.** Work in progress: Herdr terminal support and security alignment. This repository holds only the documentation and the installers; the code will be opened later.

## ✨ What it does

- 🖥️ **One conversation for all your machines**: run commands and read or write files on any of them; on Windows also screenshots, keyboard and mouse.
- ⚡ **In parallel**: one instruction runs on several machines at once.
- 📦 **Copy between machines**: whole directories, resumable, hash-verified.
- 🔐 **The accessed machine sets the rules**: "A may use B" does not mean "B may use A"; every capability can be auto / confirm / deny.
- 🆓 **Fully self-hosted**: machines talk over OpenSSH (LAN, Tailscale or a jump host). No account, no quota.

## 🚀 Get started in three steps

1. **Install**: download an installer from [Releases](https://github.com/EdisonZhu33/bunshin/releases/latest). On Windows run `bunshin-setup-*.exe`; on Linux unpack it and run:

   ```sh
   sh install.sh --gate
   ```

2. **Add machines**: in the management UI open Devices → Add device → Pairing code, and enter the code when installing on the other machine.
3. **Use it**: start a new Claude Code or Codex conversation and say what you want done.

Run `bunshin --help` for the command line; permissions, tools and troubleshooting are in the [user guide](docs/GUIDE.en.md).

## ❤ Support the author

<table>
<tr>
<td width="170" align="center"><a href="https://ifdian.net/a/edisonz"><img src="https://raw.githubusercontent.com/EdisonZhu33/bunshin/main/docs/media/afdian-qr.png" alt="Afdian tip QR code" width="150"></a></td>
<td>

bunshin is built and maintained by one person, and it is **free with no usage limits**.

If it saves you time, you can buy the author a coffee on **[Afdian](https://ifdian.net/a/edisonz)** (WeChat Pay and Alipay), or scan the code on the left. Your support brings the Mac and mobile versions sooner 🙏

A ⭐ **star** or sharing it with a friend helps a lot too.

</td>
</tr>
</table>

## 🆚 Compared with other remote-control products

| | Other products (typically) | bunshin |
|---|---|---|
| Connection | Through the vendor's cloud | Directly between your machines, no third party |
| Cost | Paid plans with call quotas | Free, no limits |
| Account | Sign-up required | None |

## 📌 Status

0.1.0 beta for Windows and Linux; Mac and mobile are in development. Please report problems in [Issues](https://github.com/EdisonZhu33/bunshin/issues). Also listed on [Glama](https://glama.ai/mcp/servers/EdisonZhu33/bunshin), where you can browse its tools.

The source code is not public yet and will be opened later. Licensed under [PolyForm Noncommercial 1.0.0](LICENSE): free for personal and non-commercial use; contact the author for commercial use. The engine is [Desktop Commander](https://github.com/wonderwhy-er/DesktopCommanderMCP) (MIT), see [NOTICE.md](NOTICE.md).
