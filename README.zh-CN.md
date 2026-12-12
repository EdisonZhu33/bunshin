<div align="center">

# bunshin 影分身

[English](README.md) | **简体中文**

**一句话，让 AI 同时操作你所有的电脑。**

免费 · 不限次数 · 不经过任何云端 · 每台机器自己决定给 AI 什么权限

[![最新版本](https://img.shields.io/github/v/release/EdisonZhu33/bunshin?include_prereleases&label=%E6%9C%80%E6%96%B0%E7%89%88%E6%9C%AC&color=5E5CE6)](https://github.com/EdisonZhu33/bunshin/releases/latest)
[![平台](https://img.shields.io/badge/%E5%B9%B3%E5%8F%B0-Windows%20%7C%20Linux-34C759)](https://github.com/EdisonZhu33/bunshin/releases/latest)
[![MCP](https://img.shields.io/badge/MCP-Claude%20Code%20%7C%20Codex-0A84FF)](docs/GUIDE.md)
[![打赏](https://img.shields.io/badge/%E2%9D%A4%20%E6%89%93%E8%B5%8F-%E7%88%B1%E5%8F%91%E7%94%B5-946CE6)](https://ifdian.net/a/edisonz)

**[⬇ 下载安装包](https://github.com/EdisonZhu33/bunshin/releases/latest)** · [📖 使用手册](docs/GUIDE.md) · [❤ 打赏支持](#-打赏支持)

![bunshin 演示：一句话让 AI 同时查看 3 台 GPU 服务器，并把最空闲那台的训练结果拷回笔记本](https://raw.githubusercontent.com/EdisonZhu33/bunshin/main/docs/media/demo-en.gif)

<sub>一句话，AI 同时查看 3 台 GPU 服务器，找出最空闲的一台，把结果拷回笔记本并校验。</sub>

</div>

> 🚧 **目前是内测版本**，正在做 Herdr 终端适配和安全对齐。本仓库只放说明文档和安装包，代码后续开放。

## ✨ 能做什么

- 🖥️ **一个对话管所有机器**：在任意一台上跑命令、读写文件；Windows 上还能截屏、操作键鼠。
- ⚡ **多台并行**：一条指令同时在多台机器上执行。
- 📦 **机器之间直接传文件**：支持整个目录、断点续传、哈希校验。
- 🔐 **权限由被访问的机器决定**：「A 能用 B」不等于「B 能用 A」，每项能力可设为 自动 / 确认 / 拒绝。
- 🆓 **完全自托管**：机器之间用 OpenSSH 直连（局域网、Tailscale 或跳板机），不用注册账号，没有调用额度。

## 🚀 三步上手

1. **安装**：到 [Releases](https://github.com/EdisonZhu33/bunshin/releases/latest) 下载安装包。Windows 双击 `bunshin-setup-*.exe`；Linux 解压后运行：

   ```sh
   sh install.sh --gate
   ```

2. **添加机器**：在管理界面「设备 → 添加设备 → 配对码」生成配对码，在另一台机器安装时填入。
3. **开始用**：新开一个 Claude Code 或 Codex 对话，直接说要做什么。

命令行用法运行 `bunshin --help` 查看；权限、工具和排错等详细说明见 [使用手册](docs/GUIDE.md)。

## ❤ 打赏支持

<table>
<tr>
<td width="170" align="center"><a href="https://ifdian.net/a/edisonz"><img src="https://raw.githubusercontent.com/EdisonZhu33/bunshin/main/docs/media/afdian-qr.png" alt="爱发电打赏二维码" width="150"></a></td>
<td>

bunshin 由个人开发和维护，**免费、不限次数**。

如果它帮你省下了时间，欢迎在 **[爱发电](https://ifdian.net/a/edisonz)** 请作者喝杯咖啡（支持微信、支付宝），手机扫左边的二维码也可以。你的支持会让 Mac 和手机端更快到来 🙏

点个 ⭐ **Star**、把它分享给朋友，也是很大的支持。

</td>
</tr>
</table>

## 🆚 和其他远程操作产品比

| | 其他产品（通常） | bunshin |
|---|---|---|
| 连接 | 经厂商云服务中转 | 机器之间直连，不经过第三方 |
| 费用 | 按套餐计费，有调用额度 | 免费，不限次数 |
| 账号 | 需要注册登录 | 不需要 |

## 📌 现状

0.1.0 Beta 内测版，支持 Windows 和 Linux，Mac 和移动端正在开发中。遇到问题欢迎到 [Issues](https://github.com/EdisonZhu33/bunshin/issues) 反馈。也可以在 [Glama](https://glama.ai/mcp/servers/EdisonZhu33/bunshin) 查看它的工具列表。

源码暂未公开，后续开放。采用 [PolyForm Noncommercial 1.0.0](LICENSE)：个人和非商业使用免费，商业使用请联系作者。引擎来自 [Desktop Commander](https://github.com/wonderwhy-er/DesktopCommanderMCP)（MIT），见 [NOTICE.md](NOTICE.md)。
