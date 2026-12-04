// `bunshin help [COMMAND]`, `bunshin --help`: the command reference. One section per command,
// listing every option the command accepts (test/core-cli.test.js compares each section with
// the command's option table, so a new flag cannot be added without showing up here).
// No imports: bin/bunshin.mjs loads this file for the usage text of every wrong invocation.

const HEADER = `bunshin（影分身）— 让 AI 操作你的其他机器

用法: bunshin <命令> [参数]        bunshin help <命令> 只看一条命令
`;

/** Help text per command (keys are the names in bin/bunshin.mjs COMMANDS). */
export const SECTIONS = {
  version: `  version [--json]              版本（bunshin、引擎、Node）`,

  init: `  init [--id ID] [--name NAME] [--no-admin] [--passphrase-env VAR] [--self [--ssh-port P]] [--json]
                                初始化本机：AI 密钥、管理密码（管理密钥）。可以重复运行
      --no-admin                没有终端可以输入管理密码时跳过管理密钥，之后再运行 init 补上
      --passphrase-env VAR      从环境变量读管理密码
      --self                    把本机加进自己的机器列表（安装程序用），--ssh-port 指定本机 sshd 端口`,

  gate: `  gate init [--id ID] [--name NAME]          初始化守门程序数据（权限表、说明书）
  gate sync                                  按权限表重写 authorized_keys 里的 bunshin 段
  gate features [键=值 ...] [--json]         查看 / 修改本机的功能开关（例：protect=false）
  gate notes [--set 文本 | --file 路径 | --append 文本]
                                             查看 / 修改本机的说明书（给 AI 看的备注）`,

  peer: `  peer list [--json] | show ID               本机的访问者和权限
  peer add ID --ai-key K [--admin-key K] [--caps 预设|k=v,...] [--expires 2h|时间] [--name N] [--note T]
  peer set ID [--caps ...] [--until 能力=2h|none ...] [--expires 2h|时间|none]
              [--read-paths a,b] [--write-paths a,b] [--name N] [--note T]
              [--ai-key K|none] [--admin-key K|none] [--json]
  peer remove ID | suspend ID | resume ID
      时长必须带单位（30m、2h、7d）；只写日期表示当天本地 0 点；过去的时间会被拒绝`,

  machine: `  machine list [--json]                      本机能访问的机器
  machine add ID --host H [--port P] [--user U] [--jump J | --via M] [--route [user@]host[:port] ...]
                 [--hostkey KEY | --accept-new] [--os windows|linux|macos] [--name N] [--notes T] [--json]
  machine set ID [同上的选项]                给了 --host / --route 就替换全部路线；只给
                                             --port / --user / --jump / --via 则改现有的每条路线
  machine remove ID
  machine admin-key [ID ...] [--all] [--passphrase-env VAR] [--json]
                                             把本机的管理密钥登记到这些机器（管理密码是后来才设的时候用）
  machine -h, --help`,

  hello: `  hello MACHINE [--timeout 秒] [--json]      连接测试：对方看到的你、你的权限、说明书`,

  status: `  status [MACHINE] [--json]                  系统状态（不写机器就是全部）`,

  doctor: `  doctor [--machine M | --local] [--passphrase-env VAR] [--json]
                                             自检：本机和每台机器；--machine 只查一台，--local 只查本机（不连任何机器）
      --passphrase-env VAR      从环境变量读管理密码，顺便检查每台机器是否认本机的管理密钥`,

  logs: `  logs [--machine ID] [--since 1d|时间] [--tool 工具名] [--errors] [-n, --count 条数] [--json]
                                             本机的调用记录（AI 让其他机器做过什么），默认最近 50 条`,

  run: `  run MACHINE [--timeout 秒] [--cwd 目录] [--shell 名称] [--session 会话] -- COMMAND...
                                             在目标机器上跑命令并等它结束；退出码就是命令的退出码
      --timeout 秒              最多等多久（默认 60）；到时间还没结束：命令被停止，退出码 124
      --cwd 目录                在这个目录里运行
      --shell 名称              用哪个 shell：powershell、cmd、bash、sh（默认 Windows 用 powershell，其他用 bash）
      --session 会话            只对 Windows：service（提升权限的后台会话）、desktop（登录用户的桌面会话）、auto（默认）`,

  cp: `  cp SRC DST [--sync] [--no-resume] [--overwrite] [--no-verify] [-q, --quiet]
                                             传文件或目录；SRC / DST 写成 machine:path 或 local:path
      --sync                    目录：只传有变化的文件
      --no-resume               不续传，从头传
      --overwrite               目标已存在时覆盖
      --no-verify               传完不校验哈希
      -q, --quiet               不显示进度`,

  forward: `  forward MACHINE REMOTE_PORT [LOCAL_PORT]   端口转发（前台运行，Ctrl+C 结束）`,

  push: `  push ID --ssh USER@HOST [--port 22] [--jump J] [--name N] [--caps full+manage] [--grant PEER:预设 ...] [--json]
                                             用你自己的 SSH 登录把 bunshin 装到一台 Linux / macOS 机器上
                                             （--ssh 可以写 ssh 配置里的别名：主机、端口、用户按配置解析）`,

  pair: `  pair create [--ttl 10m] [--accessor [--caps 预设|k=v,...]] [--base-url URL] [--passphrase-env VAR] [--json]
                                             生成配对码和给新机器用的一行安装命令
      --accessor                对方只当访问者（它的 AI 来操作本机），不被本机管理；--caps 是给它的权限（不写时为 full；只写部分 k=v 时其余为 none）
      --base-url URL            安装脚本从哪里下载（默认公开仓库；也可设环境变量 BUNSHIN_INSTALL_BASE）
  pair join CODE [--replace] [--json]        在新机器上用配对码加入
      --replace                 本机已有同名访问者但密钥不同时，换成配对码里的`,

  manage: `  manage MACHINE <子命令> [--passphrase-env VAR] [--json]     用管理密钥管理目标机器
      info | peers
      peer-set PEER [--ai-key K] [--admin-key K] [--caps 预设|k=v,...] [--until 能力=2h|never ...]
                    [--expires 2h|时间|never] [--read-paths a,b] [--write-paths a,b] [--name N] [--note T]
                    [--suspend | --resume]
      peer-remove PEER [--force]
      suspend-all [--except a,b] [--include-self]             暂停所有访问者（默认保留本机自己）
      features [键=值 ...]
      notes [--set 文本 | --file 路径 | --append 文本]
      logs [--since 1d|时间] [--until 时间] [--peer P] [--q 文本] [--limit 200]
      pair-create [--ttl 10m] [--base-url URL]`,

  mcp: `  mcp register [--claude] [--codex] [--instructions]          注册到 Claude Code / Codex
  mcp register --print [--json]              只显示其他 MCP 客户端需要的命令和环境变量，不改文件
  mcp unregister [--claude] [--codex]        取消注册并移除使用规则
  mcp -h, --help`,

  gateway: `  gateway                                    MCP 服务（由 AI 客户端启动，不用手动运行）`,

  ui: `  ui [--port P] [--no-open] [--page machines|perms|logs|settings]     管理界面`,

  engine: `  engine pack --out FILE                                    打包当前平台离线引擎
  engine install [--from TGZ] [--force] [--json]             安装工具引擎（按随附的锁文件）
  engine check [--json]                                      检查引擎能否启动、是不是按锁文件装的`,

  update: `  update [--bundle TGZ] [--no-engine] [--json]               更新本机
  update --machine M [--bundle TGZ] [--json]                 更新另一台机器（在那台机器上作为后台任务运行）
  update --rollback [--no-engine] [--json]                   回到上一个版本
  update --auto                                              自动更新用：不提问，结果只写一行`,

  backup: `  backup FILE [--with-keys] [--passphrase-env VAR] [--json]  备份配置（--with-keys 连密钥一起，用管理密码加密）`,

  restore: `  restore FILE [-y, --yes] [--passphrase-env VAR] [--json]   从备份恢复`,

  uninstall: `  uninstall [--keep-data] [-y, --yes] [--json]               卸载（--keep-data 保留密钥、机器列表和权限表）`,

  help: `  help [命令]                                这份说明`,
};

/** Internal commands: dispatched, not shown in the reference. */
const INTERNAL = new Set(['relay-pipe']);

/**
 * The reference text of one command, or of all of them.
 * @param {string} [cmd]
 * @returns {string}
 */
export function helpText(cmd) {
  if (cmd && Object.hasOwn(SECTIONS, cmd) && !INTERNAL.has(cmd)) return `用法: bunshin <命令> [参数]\n\n${SECTIONS[cmd]}\n`;
  return `${HEADER}\n${Object.values(SECTIONS).join('\n\n')}\n`;
}

/** The whole reference. */
export const HELP = helpText();

/**
 * @param {string[]} args
 */
export async function main(args = []) {
  const cmd = args.find((a) => !a.startsWith('-'));
  if (cmd && !Object.hasOwn(SECTIONS, cmd)) {
    process.stderr.write(`bunshin: 没有 "${cmd}" 这条命令\n\n`);
    process.stdout.write(HELP);
    return 1;
  }
  process.stdout.write(helpText(cmd));
  return 0;
}
