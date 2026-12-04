# NOTICE

bunshin（影分身）
Copyright (c) 2026 EdisonZhu33 (https://github.com/EdisonZhu33)

bunshin is licensed under the PolyForm Noncommercial License 1.0.0 (see [LICENSE](LICENSE)).
The licenses of the third-party software described below are not changed by that license.

中文摘要：bunshin 本身采用 PolyForm Noncommercial 1.0.0。它运行的引擎 Desktop Commander 是另行安装的 MIT 软件，bunshin 与 Desktop Commander 的作者没有任何关联，也未获得其认可或背书。

---

## Desktop Commander (engine)

- Project: https://github.com/wonderwhy-er/DesktopCommanderMCP
- npm package: `@wonderwhy-er/desktop-commander`, pinned version `0.3.4`
- License: MIT (full text below)

bunshin uses Desktop Commander as its **engine** for file, search and process tools on the machines it controls. The engine is **not included in this repository**. It is installed separately from the npm registry into bunshin's engine directory (`bunshin engine install`, also run by the installers) and is always run as a separate child process; bunshin never imports or modifies its code. Desktop Commander and the packages npm installs with it remain under their own licenses.

The tool descriptions bunshin shows to an AI for the engine tools are copied from Desktop Commander's tool list (a snapshot is stored in `engine/dc-tools-0.3.4.json`) and prefixed with `[bunshin] `.

**bunshin is an independent project. It is not affiliated with, sponsored by or endorsed by Desktop Commander or its authors.** "Desktop Commander" is used only to name the software bunshin runs.

### Desktop Commander license

```
MIT License

Copyright (c) 2024-2025 Eduard Ruzga and Desktop Commander Contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## Runtime requirements

bunshin has no npm dependencies of its own. It needs these programs, which are installed and licensed separately:

- **Node.js** 20 or newer (https://nodejs.org). If no suitable Node.js is found, the installers download the official Node.js 24 LTS build from nodejs.org (checked against its published SHA-256 list) into bunshin's own directory. Node.js is distributed under its own license (MIT, with bundled third-party components under their licenses).
- **OpenSSH** (https://www.openssh.com): the `ssh` client on machines that access others, and an SSH server on machines being accessed. On Windows the installer enables the OpenSSH Server that ships with Windows (Win32-OpenSSH). OpenSSH is distributed under its own BSD-style licenses. bunshin does not implement any encryption or authentication protocol itself; all connections are made by OpenSSH.
- **Windows only, at install time:** the C# compiler (`csc.exe`) of the .NET Framework 4.x that ships with Windows, used to build the desktop helper from `desktop/BunshinDesktop.cs`.

## Names and trademarks

Names such as Desktop Commander, Node.js, OpenSSH, Windows, PowerShell, Tailscale, Claude Code and Codex belong to their respective owners and are used only to describe what bunshin works with. The name "bunshin / 影分身" refers to the shadow clone technique from the manga *Naruto*; bunshin is not affiliated with that work or its publishers.
