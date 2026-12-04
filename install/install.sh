#!/bin/sh
# bunshin（影分身）installer for Linux / macOS. POSIX sh, no sudo. DESIGN §13.1.
#
#   curl -fsSL https://github.com/EdisonZhu33/bunshin/releases/latest/download/install.sh | sh
#   curl -fsSL .../install.sh | sh -s -- --pair <配对码>
#   sh install/install.sh --from-dir . --gate
#
# The options are listed by `--help` (usage() below, kept next to the parser so the two cannot
# drift). Re-running is safe: the app is replaced (previous kept as app.prev), keys and data stay.
#
# Environment (all optional):
#   BUNSHIN_ROOT          install root (default ~/.local/share/bunshin)
#   BUNSHIN_INSTALL_BASE  where the installers are served from. A raw.githubusercontent.com
#                         URL (.../<owner>/<repo>/<ref>/install) selects that repository and
#                         ref; any other URL must also hold the app bundle as bunshin.tgz.
#   BUNSHIN_NODE_DIST     directory URL of a Node.js release (SHASUMS256.txt + archives)

set -eu

REPO=""
REF=""
NODE_DIST=${BUNSHIN_NODE_DIST:-"https://nodejs.org/dist/latest-v24.x"}
# The tool engine declares engines.node >= 22.12.0. A system Node is used only from that
# version on; anything older (or none) gets a private Node under ROOT/node.
NODE_NEED="22.12.0"
# The gate, the gateway and the CLI themselves still start on Node 20: when no newer Node can
# be downloaded (offline machine), an existing Node from this version on is kept with a warning.
NODE_FLOOR="20.0.0"

say() { printf '%s\n' "$*"; }
warn() { printf 'bunshin: %s\n' "$*" >&2; }
die() { warn "$*"; exit 1; }

BUNDLE=""
FROM_DIR=""
ID=""
NAME=""
GATE=0
NO_MCP=0
PAIR=""
PASS_ENV=""
ENGINE_FROM=""
NODE_FROM=""

usage() {
  cat <<'USAGE'
bunshin（影分身）安装脚本（Linux / macOS，不需要 sudo）

用法：
  sh install.sh [选项]
  curl -fsSL <安装地址>/install.sh | sh -s -- [选项]

选项：
  --bundle TGZ          从程序包安装（bunshin push 用这个；离线安装也用它）
  --from-dir DIR        从代码目录安装
  （都不给）            从 GitHub 下载（或 BUNSHIN_INSTALL_BASE 指向的地址）
  --id ID               本机 ID（默认取自主机名）
  --name NAME           显示名称
  --gate                启用守门程序（本机可以被授权的机器访问）
  --pair CODE           用配对码加入主控（同时启用 --gate）
  --no-mcp              不注册到 Claude Code / Codex，也不写说明块
  --passphrase-env VAR  从环境变量 VAR 读取管理密码
  --node-from FILE      无合适系统 Node 时从本机压缩包安装 Node.js（离线）
  --engine-from TGZ     从准备好的引擎包安装引擎（离线）
  --yes, -y             为了和 install.ps1 写法一致而接受，没有作用：本脚本不逐项询问；
                        有终端时仍会询问管理密码（用 --passphrase-env 可以免询问）
  --help, -h            显示本说明

重复运行是安全的：程序会被替换（旧版本保留为 app.prev），密钥和数据不动。
USAGE
}

need() {
  [ "$#" -ge 2 ] || die "选项 $1 需要一个值"
  case "$2" in --*) die "选项 $1 需要一个值" ;; esac
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --bundle) need "$@"; BUNDLE=$2; shift 2 ;;
    --bundle=*) BUNDLE=${1#*=}; shift ;;
    --from-dir) need "$@"; FROM_DIR=$2; shift 2 ;;
    --from-dir=*) FROM_DIR=${1#*=}; shift ;;
    --id) need "$@"; ID=$2; shift 2 ;;
    --id=*) ID=${1#*=}; shift ;;
    --name) need "$@"; NAME=$2; shift 2 ;;
    --name=*) NAME=${1#*=}; shift ;;
    --gate) GATE=1; shift ;;
    --no-mcp) NO_MCP=1; shift ;;
    --pair) need "$@"; PAIR=$2; GATE=1; shift 2 ;;
    --pair=*) PAIR=${1#*=}; GATE=1; shift ;;
    --passphrase-env) need "$@"; PASS_ENV=$2; shift 2 ;;
    --passphrase-env=*) PASS_ENV=${1#*=}; shift ;;
    --node-from) need "$@"; NODE_FROM=$2; shift 2 ;;
    --node-from=*) NODE_FROM=${1#*=}; shift ;;
    --engine-from) need "$@"; ENGINE_FROM=$2; shift 2 ;;
    --engine-from=*) ENGINE_FROM=${1#*=}; shift ;;
    --yes|-y) shift ;;
    --help|-h) usage; exit 0 ;;
    *) die "未知选项：$1（见 --help）" ;;
  esac
done

# Where the app comes from when neither --bundle nor --from-dir is given (CONTRACTS P.4).
APP_URL="https://github.com/EdisonZhu33/bunshin/releases/latest/download/bunshin.tgz"
if [ -n "${BUNSHIN_INSTALL_BASE:-}" ]; then
  BASE=${BUNSHIN_INSTALL_BASE%/}
  case "$BASE" in
    https://raw.githubusercontent.com/*/*/*/install)
      APP_URL=""
      rest=${BASE#https://raw.githubusercontent.com/}
      rest=${rest%/install}
      owner=${rest%%/*}
      rest=${rest#*/}
      REPO="$owner/${rest%%/*}"
      REF=${rest#*/}
      ;;
    *) APP_URL="$BASE/bunshin.tgz" ;;
  esac
fi

[ -n "${HOME:-}" ] || die "HOME 未设置"
if [ "$(id -u 2>/dev/null || echo 1)" = "0" ] && [ -z "${BUNSHIN_ALLOW_ROOT:-}" ]; then
  warn "正在以 root 运行：bunshin 会装到 root 的家目录。通常应以普通用户运行（不需要 sudo）。"
fi

ROOT=${BUNSHIN_ROOT:-"$HOME/.local/share/bunshin"}
BIN_DIR="$HOME/.local/bin"
case "$ROOT" in /*) ;; *) ROOT="$(pwd)/$ROOT" ;; esac

abspath() {
  case "$1" in
    /*) printf '%s' "$1" ;;
    *) printf '%s/%s' "$(pwd)" "$1" ;;
  esac
}
[ -z "$BUNDLE" ] || BUNDLE=$(abspath "$BUNDLE")
[ -z "$NODE_FROM" ] || NODE_FROM=$(abspath "$NODE_FROM")
[ -z "$ENGINE_FROM" ] || ENGINE_FROM=$(abspath "$ENGINE_FROM")
[ -z "$FROM_DIR" ] || FROM_DIR=$(CDPATH='' cd -- "$FROM_DIR" 2>/dev/null && pwd) || die "目录不存在：$FROM_DIR"

TMP=$(mktemp -d "${TMPDIR:-/tmp}/bunshin-install.XXXXXX") || die "无法创建临时目录"
cleanup() { rm -rf "$TMP"; }
trap cleanup EXIT
trap 'exit 130' INT TERM

# --- helpers -----------------------------------------------------------------

# Single-quote a string for sh.
shq() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

# Download URL to OUT. Returns non-zero on failure (the caller decides what that means).
fetch() { # URL OUT
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 2 -o "$2" "$1"
  elif command -v wget >/dev/null 2>&1; then
    wget -q -O "$2" "$1"
  else
    warn "需要 curl 或 wget 来下载 $1"
    return 1
  fi
}

fetch_text() { # URL [ACCEPT] -> stdout (best effort)
  if command -v curl >/dev/null 2>&1; then
    if [ -n "${2:-}" ]; then curl -fsSL --max-time 10 -H "Accept: $2" "$1" 2>/dev/null || true
    else curl -fsSL --max-time 10 "$1" 2>/dev/null || true; fi
  elif command -v wget >/dev/null 2>&1; then
    if [ -n "${2:-}" ]; then wget -q -T 10 -O - --header="Accept: $2" "$1" 2>/dev/null || true
    else wget -q -T 10 -O - "$1" 2>/dev/null || true; fi
  fi
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d ' ' -f 1
  elif command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | cut -d ' ' -f 1
  elif command -v openssl >/dev/null 2>&1; then openssl dgst -sha256 "$1" | sed 's/^.*= *//'
  else die "找不到 sha256sum / shasum / openssl，无法校验下载"
  fi
}

# Version of a node binary as "a.b.c" (from `node -v`; empty when it cannot run).
node_version() {
  v=$("$1" -v 2>/dev/null | head -n 1 | tr -d '\r' || true)
  v=${v#v}
  v=${v%%[-+]*}
  case "$v" in
    *[!0-9.]*|'') return 0 ;;
    *.*.*) printf '%s' "$v" ;;
  esac
}

# version_ge A B: true when a.b.c version A >= B (numeric compare of each part).
version_ge() {
  a=$1
  b=$2
  for n in 1 2 3; do
    : "$n"
    x=${a%%.*}
    y=${b%%.*}
    case "$x" in ''|*[!0-9]*) return 1 ;; esac
    case "$y" in ''|*[!0-9]*) return 1 ;; esac
    if [ "$x" -gt "$y" ]; then return 0; fi
    if [ "$x" -lt "$y" ]; then return 1; fi
    case "$a" in *.*) a=${a#*.} ;; *) a=0 ;; esac
    case "$b" in *.*) b=${b#*.} ;; *) b=0 ;; esac
  done
  return 0
}

NODE=""
# An existing Node that is too old for the engine but can still run bunshin itself; used only
# when no newer one can be downloaded.
OLD_NODE=""
OLD_NODE_VERSION=""
find_node() {
  for c in "$(command -v node 2>/dev/null || true)" "$HOME/.local/node/bin/node" "$ROOT/node/bin/node"; do
    [ -n "$c" ] && [ -x "$c" ] || continue
    nv=$(node_version "$c")
    [ -n "$nv" ] || continue
    if version_ge "$nv" "$NODE_NEED"; then
      NODE=$(abspath "$c")
      return 0
    fi
    if [ -z "$OLD_NODE" ] && version_ge "$nv" "$NODE_FLOOR"; then
      OLD_NODE=$(abspath "$c")
      OLD_NODE_VERSION=$nv
    fi
  done
  return 1
}

# Set by install_node when no Node.js download exists for this system at all (musl, an OS or
# CPU without official builds): re-running the script online cannot help then, only a Node.js
# from the package manager can.
NODE_NO_BUILD=""

# Download a private Node into ROOT/node. Returns 1 (after a message) when the download or its
# verification fails; the Node already in ROOT/node is replaced only by one that was verified
# and that starts.
install_node() {
  os=$(uname -s)
  arch=$(uname -m)
  case "$os" in
    Linux) nos=linux ;;
    Darwin) nos=darwin ;;
    *) NODE_NO_BUILD=1; warn "不支持的系统：$os（请先手动安装 Node.js >= $NODE_NEED）"; return 1 ;;
  esac
  case "$arch" in
    x86_64|amd64) narch=x64 ;;
    aarch64|arm64) narch=arm64 ;;
    armv7l) narch=armv7l ;;
    ppc64le) narch=ppc64le ;;
    s390x) narch=s390x ;;
    *) NODE_NO_BUILD=1; warn "不支持的 CPU：$arch（请先手动安装 Node.js >= $NODE_NEED）"; return 1 ;;
  esac
  if [ "$nos" = linux ] && { ldd --version 2>&1 || true; } | grep -qi musl; then
    NODE_NO_BUILD=1
    warn "这是 musl 系统（如 Alpine）：Node.js 官方没有 musl 版本可下载，请先用包管理器安装 nodejs（>= $NODE_NEED）再运行"
    return 1
  fi
  if [ -n "$NODE_FROM" ]; then
    archive=$NODE_FROM
    [ -f "$archive" ] || die "找不到 Node.js 包：$archive"
  else
    say "下载 Node.js（$nos-$narch）…"
    fetch "$NODE_DIST/SHASUMS256.txt" "$TMP/SHASUMS256.txt" || { warn "下载失败：$NODE_DIST/SHASUMS256.txt"; return 1; }
    line=$(grep -E "^[0-9a-f]{64}  node-v[0-9]+\.[0-9]+\.[0-9]+-$nos-$narch\.tar\.gz\$" "$TMP/SHASUMS256.txt" | head -n 1 || true)
    if [ -z "$line" ]; then
      # A real release listing without this platform: no build exists. Anything else (a captive
      # portal page, a broken mirror) is a download problem that a later re-run can get past.
      if grep -qE "^[0-9a-f]{64}  node-v[0-9]+\.[0-9]+\.[0-9]+-" "$TMP/SHASUMS256.txt"; then NODE_NO_BUILD=1; fi
      warn "$NODE_DIST 上没有 $nos-$narch 的 Node.js"
      return 1
    fi
    sum=${line%% *}
    file=${line##* }
    dlv=${file#node-v}
    dlv=${dlv%%-*}
    if ! version_ge "$dlv" "$NODE_NEED"; then warn "$NODE_DIST 提供的 Node.js $dlv 低于 $NODE_NEED"; return 1; fi
    fetch "$NODE_DIST/$file" "$TMP/$file" || { warn "下载失败：$NODE_DIST/$file"; return 1; }
    actual=$(sha256_of "$TMP/$file")
    if [ "$actual" != "$sum" ]; then warn "Node.js 下载校验失败（SHA256 不匹配）"; return 1; fi
    archive="$TMP/$file"
  fi
  rm -rf "$TMP/node"
  mkdir -p "$TMP/node" "$ROOT"
  tar -xf "$archive" -C "$TMP/node" --strip-components=1 || { warn "无法解压 $archive"; return 1; }
  rm -rf "$ROOT/node.new" "$ROOT/node.old"
  mv "$TMP/node" "$ROOT/node.new"
  # Never swap in a Node that cannot start (wrong libc, truncated archive, ROOT mounted noexec).
  # Checked in its final file system: the temporary directory may not allow running programs.
  if ! "$ROOT/node.new/bin/node" -v >/dev/null 2>&1; then
    rm -rf "$ROOT/node.new"
    warn "下载的 Node.js 无法在本机运行"
    return 1
  fi
  if [ -n "$NODE_FROM" ]; then
    candidate="$ROOT/node.new/bin/node"
    platform=$("$candidate" -p 'process.platform + "-" + process.arch') || return 1
    if [ "$platform" != "$nos-$narch" ] || ! version_ge "$(node_version "$candidate")" "$NODE_NEED"; then
      rm -rf "$ROOT/node.new"
      die "Node.js 包需要匹配 $nos-$narch，版本 >= $NODE_NEED"
    fi
  fi
  if [ -d "$ROOT/node" ]; then mv "$ROOT/node" "$ROOT/node.old"; fi
  mv "$ROOT/node.new" "$ROOT/node"
  rm -rf "$ROOT/node.old"
  NODE="$ROOT/node/bin/node"
  say "Node.js 已安装到 $ROOT/node（$("$NODE" -v)）"
}

# Copy an app tree into $2, leaving out .git .dev test node_modules.
copy_app() {
  mkdir -p "$2"
  for f in "$1"/* "$1"/.[!.]* "$1"/..?*; do
    [ -e "$f" ] || [ -h "$f" ] || continue
    case "${f##*/}" in .git|.dev|dist|scripts|test|node_modules) continue ;; esac
    cp -RP "$f" "$2/"
  done
}

LAUNCHER_MARKER="# bunshin launcher (written by install.sh)"

write_launcher() { # FILE
  nodedir=$(dirname "$NODE")
  {
    printf '#!/bin/sh\n'
    printf '%s\n' "$LAUNCHER_MARKER"
    printf 'BUNSHIN_ROOT=%s\nexport BUNSHIN_ROOT\n' "$(shq "$ROOT")"
    printf 'BUNSHIN_NODE=%s\nexport BUNSHIN_NODE\n' "$(shq "$NODE")"
    for v in BUNSHIN_HOME BUNSHIN_GATE_DIR BUNSHIN_ENGINE_DIR BUNSHIN_RUN_DIR; do
      eval "val=\${$v:-}"
      if [ -n "$val" ]; then
        printf 'if [ -z "${%s:-}" ]; then %s=%s; export %s; fi\n' "$v" "$v" "$(shq "$val")" "$v"
      fi
    done
    printf 'PATH=%s:"$PATH"\nexport PATH\n' "$(shq "$nodedir")"
    printf 'exec %s %s "$@"\n' "$(shq "$NODE")" "$(shq "$ROOT/app/bin/bunshin.mjs")"
  } > "$1.tmp"
  chmod 755 "$1.tmp"
  mv -f "$1.tmp" "$1"
}

tty_ok() {
  ( exec </dev/tty ) 2>/dev/null
}

# --- 1. Node -------------------------------------------------------------------

NODE_OLD_NOTE=""
NODE_OLD_HINT=""
if find_node; then
  say "使用 Node.js：$NODE（$("$NODE" -v)）"
elif install_node; then
  :
elif [ -n "$NODE_FROM" ]; then
  die "无法安装离线 Node.js：$NODE_FROM"
elif [ -n "$NODE_NO_BUILD" ] && [ ! -d "$ROOT/app" ]; then
  # No download exists for this system and there is no install to keep working: a fresh install
  # on the old Node would end with an engine that can never be installed.
  die "没有可用的 Node.js（需要 >= $NODE_NEED），本机也没有可下载的版本：请先用包管理器安装 nodejs（>= $NODE_NEED），再重新运行本脚本。"
elif [ -n "$OLD_NODE" ]; then
  # Offline, blocked or impossible download: keep an existing machine working on the Node it
  # has. Everything except the tool engine runs on it.
  NODE=$OLD_NODE
  NODE_OLD_NOTE=1
  if [ -n "$NODE_NO_BUILD" ]; then
    NODE_OLD_HINT="请用包管理器安装 nodejs（>= $NODE_NEED）后重新运行本脚本"
  else
    NODE_OLD_HINT="联网后重新运行本脚本即可"
  fi
  warn "没能下载新的 Node.js，暂时使用 $NODE（$OLD_NODE_VERSION）：引擎（文件类工具）需要 Node.js >= $NODE_NEED，$NODE_OLD_HINT。"
else
  die "没有可用的 Node.js（需要 >= $NODE_NEED），也没能下载。"
fi

# --- 2. App --------------------------------------------------------------------

SOURCE=""
COMMIT=""
if [ -n "$FROM_DIR" ]; then
  [ -f "$FROM_DIR/bin/bunshin.mjs" ] || die "$FROM_DIR 不是 bunshin 代码目录"
  APP_SRC=$FROM_DIR
  SOURCE=dir
else
  if [ -n "$BUNDLE" ]; then
    [ -f "$BUNDLE" ] || die "找不到安装包：$BUNDLE"
    TGZ=$BUNDLE
    SOURCE=bundle
  else
    if [ -n "$APP_URL" ]; then
      URL=$APP_URL
    else
      COMMIT=$(fetch_text "https://api.github.com/repos/$REPO/commits/${REF:-main}" "application/vnd.github.sha" | tr -d '\r\n')
      case "$COMMIT" in
        *[!0-9a-f]*|'')
          COMMIT=""
          if [ -n "$REF" ]; then URL="https://github.com/$REPO/archive/$REF.tar.gz"
          else URL="https://github.com/$REPO/archive/refs/heads/main.tar.gz"; fi
          ;;
        *) URL="https://github.com/$REPO/archive/$COMMIT.tar.gz" ;;
      esac
    fi
    say "下载 bunshin（$URL）…"
    TGZ="$TMP/bunshin.tgz"
    fetch "$URL" "$TGZ" || die "下载失败：$URL（也可以把程序包拷过来，用 --bundle <文件> 安装）"
    if [ -n "$APP_URL" ]; then SOURCE=bundle; else SOURCE=github; fi
  fi
  mkdir -p "$TMP/src"
  tar -xzf "$TGZ" -C "$TMP/src" || die "无法解压 $TGZ"
  APP_SRC=""
  for d in "$TMP/src" "$TMP/src"/* "$TMP/src"/*/*; do
    if [ -f "$d/bin/bunshin.mjs" ]; then APP_SRC=$d; break; fi
  done
  [ -n "$APP_SRC" ] || die "$TGZ 不是 bunshin 安装包"
fi

mkdir -p "$ROOT" "$ROOT/bin"
chmod 700 "$ROOT" 2>/dev/null || true
rm -rf "$ROOT/app.new"
copy_app "$APP_SRC" "$ROOT/app.new"
[ -f "$ROOT/app.new/bin/bunshin.mjs" ] || die "复制程序文件失败"
VERSION=$("$NODE" -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).version || ""))' "$ROOT/app.new/package.json" 2>/dev/null || true)
"$NODE" -e '
  const fs = require("fs");
  const [file, version, source, commit] = process.argv.slice(1);
  fs.writeFileSync(file, JSON.stringify({ version, source, commit: commit || null, installed: new Date().toISOString() }, null, 2) + "\n");
' "$ROOT/app.new/.bunshin-stamp.json" "$VERSION" "$SOURCE" "$COMMIT" || true
rm -rf "$ROOT/app.prev"
if [ -d "$ROOT/app" ]; then mv "$ROOT/app" "$ROOT/app.prev"; fi
mv "$ROOT/app.new" "$ROOT/app"
say "bunshin $VERSION 已安装到 $ROOT/app"

# --- 3. Launchers ------------------------------------------------------------------

L="$ROOT/bin/bunshin"
write_launcher "$L"
# Run the launcher through sh: works even when ROOT sits on a noexec mount.
b() { sh "$L" "$@"; }
mkdir -p "$BIN_DIR"
LINK="$BIN_DIR/bunshin"
if [ -e "$LINK" ] || [ -h "$LINK" ]; then
  if head -n 3 "$LINK" 2>/dev/null | grep -qF "$LAUNCHER_MARKER"; then
    write_launcher "$LINK"
  else
    warn "$LINK 已存在且不是 bunshin 安装的，未覆盖；请直接用 $L"
  fi
else
  write_launcher "$LINK"
fi

# --- 4. Engine ---------------------------------------------------------------------

ENGINE_OK=1
if [ -n "$ENGINE_FROM" ]; then
  b engine install --from "$ENGINE_FROM" </dev/null || ENGINE_OK=0
else
  b engine install </dev/null || ENGINE_OK=0
fi
[ "$ENGINE_OK" = 1 ] || warn "引擎安装失败：文件类工具暂不可用（run 等原生工具不受影响）。之后可运行：bunshin engine install"

# --- 5. Client home (keys, management passphrase) ---------------------------------

ADMIN_NOTE=""
run_init() {
  set -- init
  if [ -n "$ID" ]; then set -- "$@" --id "$ID"; fi
  if [ -n "$NAME" ]; then set -- "$@" --name "$NAME"; fi
  if [ -n "$PASS_ENV" ]; then
    b "$@" --passphrase-env "$PASS_ENV" </dev/null
  elif [ -n "${BUNSHIN_PASSPHRASE:-}" ]; then
    b "$@" </dev/null
  elif [ -t 0 ]; then
    b "$@"
  elif tty_ok; then
    b "$@" </dev/tty
  else
    b "$@" --no-admin </dev/null
  fi
}
run_init
if [ ! -f "${BUNSHIN_HOME:-$HOME/.bunshin}/keys/admin.pem" ]; then ADMIN_NOTE=1; fi

# --- 6. Gate role --------------------------------------------------------------------

SELF_DONE=""
if [ "$GATE" = 1 ]; then
  set -- gate init
  if [ -n "$ID" ]; then set -- "$@" --id "$ID"; fi
  if [ -n "$NAME" ]; then set -- "$@" --name "$NAME"; fi
  b "$@" </dev/null
  b gate sync </dev/null >/dev/null || warn "同步 authorized_keys 失败；之后运行：bunshin gate sync"
  # This machine as its own entry, so the management UI can edit who may access it (the Windows
  # installer does the same). It needs the SSH server's host key; without one the machine cannot
  # be reached anyway, so that is a hint, not a failure.
  if b init --self --no-admin </dev/null >/dev/null; then SELF_DONE=1
  else warn "没能把本机加入自己的机器列表（多半是 SSH 服务器还没装好）；装好后运行：bunshin init --self"
  fi
fi

# --- 7. Pairing -------------------------------------------------------------------------

PAIRED=""
if [ -n "$PAIR" ]; then
  b pair join "$PAIR" </dev/null
  PAIRED=1
fi

# --- 8. MCP registration ------------------------------------------------------------------

# Always asked for unless --no-mcp: `mcp register` has its own detection (a Codex that exists
# only as ~/.codex, a client installed later) and changes nothing when it finds no client.
MCP_STATE=""
if [ "$NO_MCP" = 0 ]; then
  if b mcp register --instructions </dev/null; then
    if command -v claude >/dev/null 2>&1 || command -v codex >/dev/null 2>&1 || [ -d "${CODEX_HOME:-$HOME/.codex}" ]; then MCP_STATE=done
    else MCP_STATE=none
    fi
  else
    MCP_STATE=failed
    warn "MCP 注册失败；之后运行：bunshin mcp register --instructions"
  fi
fi

# --- 9. Summary --------------------------------------------------------------------------

say ""
say "== bunshin 安装完成 =="
say "程序：$ROOT/app（$VERSION）"
say "命令：$L"
case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *)
    # zsh, the default shell on macOS, does not read ~/.profile.
    if [ "$(uname -s)" = Darwin ]; then RC=.zprofile; else RC=.profile; fi
    say "提示：把 $BIN_DIR 加入 PATH 后可直接用 bunshin（例如在 ~/$RC 里加：export PATH=\"\$HOME/.local/bin:\$PATH\"）"
    ;;
esac
if [ -n "$NODE_OLD_NOTE" ]; then say "Node.js：$NODE（$OLD_NODE_VERSION，低于 $NODE_NEED；$NODE_OLD_HINT）"; fi
if [ "$ENGINE_OK" = 1 ]; then say "引擎：已就绪"; else say "引擎：未安装（bunshin engine install）"; fi
if [ "$GATE" = 1 ]; then say "守门程序：已启用（本机可被授权的机器访问）"; fi
if [ -n "$SELF_DONE" ]; then say "本机：已加入自己的机器列表（可以在管理界面里改谁能访问本机）"; fi
if [ -n "$PAIRED" ]; then say "配对：已加入主控"; fi
case "$MCP_STATE" in
  done) say "MCP：已注册到 Claude Code / Codex" ;;
  none) say "MCP：没有找到 Claude Code / Codex；装好它们之后运行：bunshin mcp register --instructions" ;;
  failed) say "MCP：注册失败（bunshin mcp register --instructions）" ;;
esac
if [ -n "$ADMIN_NOTE" ]; then
  say "管理密钥：未创建（没有终端可以输入管理密码）。本机暂时不能改其他机器上的权限。需要时在终端依次运行："
  say "  bunshin init                      （设置管理密码，创建管理密钥）"
  say "  bunshin machine admin-key --all   （把管理密钥登记到已有的机器上）"
fi
say "自检：$L doctor"
# sshd starts the gate by executing the launcher itself (the forced command), not through sh:
# on a home directory mounted noexec every connection would fail with "Permission denied".
if ! "$L" version >/dev/null 2>&1; then
  warn "启动器 $L 不能直接执行（它所在的文件系统可能是 noexec 挂载）：其他机器将连不上本机。请把 BUNSHIN_ROOT 设到可以执行文件的目录后重新安装。"
fi
