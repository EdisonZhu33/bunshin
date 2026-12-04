// `bunshin run MACHINE [--timeout S] [--cwd DIR] [--shell SH] [--session S] -- COMMAND...`

import { Conn } from '../gateway/conn.js';
import { parseRunStatus, runExitCode } from '../ops/remote.js';
import { requireMachine } from './hello.js';
import { fail, parseArgs } from './util.js';

/** Option table (also read by the help test). */
export const OPTIONS = {
  timeout: { type: 'string' },
  cwd: { type: 'string' },
  shell: { type: 'string' },
  session: { type: 'string' },
};

/** The gate's `run` tool waits at most this long in one call (BUNSHIN_RUN_CALL_MAX_S: tests). */
const RUN_CALL_MAX_S = Number(process.env.BUNSHIN_RUN_CALL_MAX_S) > 0 ? Number(process.env.BUNSHIN_RUN_CALL_MAX_S) : 600;
/** ... and `run_output` this long. */
const OUTPUT_CALL_MAX_S = 300;
const DEFAULT_TIMEOUT_S = 60;

function resultText(result) {
  return (result?.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
}

function writeBody(body) {
  if (body) process.stdout.write(body.endsWith('\n') ? body : body + '\n');
}

/**
 * Run a command through the machine's gate `run` tool and wait for it: stdout gets the output,
 * stderr the final `exit=` line, and the process exits with the remote exit code. A command
 * that outlives the first call is followed with `run_output` until it ends or `--timeout`
 * (default 60 s) has passed. Exit codes without a remote one: 124 = not finished in time (the
 * command is stopped, because a `run` command lives only as long as its connection), 128 + n =
 * ended by signal n.
 * @param {string[]} args
 */
export async function main(args = []) {
  const dd = args.indexOf('--');
  const head = dd >= 0 ? args.slice(0, dd) : args;
  const { values, positionals } = parseArgs(head, OPTIONS);
  const m = requireMachine(positionals[0]);
  const words = dd >= 0 ? args.slice(dd + 1) : positionals.slice(1);
  const command = words.join(' ').trim();
  if (!command) fail('缺少要执行的命令：bunshin run MACHINE -- COMMAND', 2);
  let limitS = DEFAULT_TIMEOUT_S;
  if (values.timeout !== undefined) {
    limitS = Number(values.timeout);
    if (!Number.isFinite(limitS) || limitS <= 0) fail(`无效的 --timeout "${values.timeout}"`, 2);
    if (limitS > 600) {
      process.stderr.write(`bunshin: run 工具一次最多等 600 秒；--timeout ${values.timeout} 会通过继续轮询来等待。\n`);
    }
  }
  const runArgs = { command, timeout_s: Math.max(1, Math.min(Math.ceil(limitS), RUN_CALL_MAX_S)) };
  if (values.cwd) runArgs.cwd = values.cwd;
  if (values.shell) runArgs.shell = values.shell;
  if (values.session) runArgs.session = values.session;

  const deadline = Date.now() + limitS * 1000;
  const conn = new Conn(m);
  try {
    let result = await conn.call('run', runArgs);
    let text = resultText(result);
    if (result?.isError) fail(text || 'run failed');
    let st = parseRunStatus(text);
    while (st.kind === 'running') {
      writeBody(st.body);
      const leftS = (deadline - Date.now()) / 1000;
      if (leftS <= 0) {
        // The gate ends every `run` command when its connection closes, so the command cannot
        // be left running: stop it now and say so, instead of reporting a state that is gone
        // the moment this process exits.
        const killed = await conn.call('run_kill', { id: st.id }, { timeoutMs: 20000 });
        const rest = parseRunStatus(resultText(killed).replace(/^Killed [^\n]*\n/, ''));
        if (!killed?.isError && rest.kind === 'exit') {
          // It ended by itself between the last poll and the kill.
          process.stderr.write(rest.line + '\n');
          writeBody(rest.body);
          return runExitCode(rest);
        }
        if (!killed?.isError) writeBody(rest.body);
        process.stderr.write(
          `bunshin: ${m.id} 上的命令在 ${limitS} 秒内没有结束（运行号 ${st.id}），已停止：run 的命令随连接结束。`
          + '需要更久请加大 --timeout；必须在断开后继续跑的任务让 AI 用 job_start。\n',
        );
        return 124;
      }
      result = await conn.call('run_output', { id: st.id, wait_s: Math.max(1, Math.min(Math.ceil(leftS), OUTPUT_CALL_MAX_S)) });
      text = resultText(result);
      if (result?.isError) fail(text || 'run_output failed');
      st = parseRunStatus(text);
    }
    if (st.kind === 'none') {
      // Not a run result at all (an older or foreign gate): show it, but never as a success.
      writeBody(st.body);
      process.stderr.write(`bunshin: ${m.id} 的回复里没有退出码。\n`);
      return 1;
    }
    process.stderr.write(st.line + '\n');
    writeBody(st.body);
    return runExitCode(st);
  } finally {
    await conn.close();
  }
}
