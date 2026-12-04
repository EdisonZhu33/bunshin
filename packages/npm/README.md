# bunshin-mcp

**One sentence, and your AI works on all your computers at once.**

This package installs [bunshin](https://github.com/EdisonZhu33/bunshin), an MCP server that lets Claude Code, Codex or any MCP client operate your other machines over plain OpenSSH: run commands in parallel, read and edit files, copy directories between machines (resumable, hash-verified), and on Windows take screenshots and drive keyboard and mouse. Each machine decides what the AI may do there. Free, self-hosted, no account.

![bunshin demo](https://raw.githubusercontent.com/EdisonZhu33/bunshin/main/docs/media/demo-en.gif)

## Install

```sh
npx bunshin-mcp install            # Linux / macOS
npx bunshin-mcp install --gate     # also let other machines' AI use this one
```

On Windows run it in an administrator terminal (options are install.ps1's, e.g. `-Pair <code>`).

It downloads the official installer of the latest [release](https://github.com/EdisonZhu33/bunshin/releases/latest), checks its SHA-256 against the release manifest, and runs it. Then start a new Claude Code or Codex conversation. `bunshin --help` lists the commands; see the [user guide](https://github.com/EdisonZhu33/bunshin/blob/main/docs/GUIDE.en.md).

## ❤ Support

bunshin is free and built by one person. If it saves you time, you can buy the author a coffee on [Afdian](https://ifdian.net/a/edisonz) ⭐

License: [PolyForm Noncommercial 1.0.0](https://github.com/EdisonZhu33/bunshin/blob/main/LICENSE).
