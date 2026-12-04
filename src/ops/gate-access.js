// Can this process use the local gate data? On Windows the gate directory (ROOT\data) is
// readable by SYSTEM and Administrators only, so in a normal terminal the gate looks as if it
// did not exist: `existsSync(gate.json)` is false and Node's `access(dir, W_OK)` passes for any
// directory. The commands that work on local gate data use these helpers to tell "no gate" from
// "there is a gate, but this terminal may not read it", and to test write access for real.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isWindows } from '../core/platform.js';
import { gateAccess, gatePaths } from '../core/gatestore.js';

/**
 * State of the local gate data for this process.
 * @returns {'ok'|'missing'|'denied'} 'missing': no gate.json; 'denied': it exists (or its
 *   directory does) but this process cannot read or write it.
 */
export function gateAccessState() {
  return gateAccess();
}

/**
 * Real write test: create and remove a file in `dir` (created when missing). Never throws.
 * @param {string} dir
 * @returns {boolean}
 */
export function canWriteDir(dir) {
  const probe = path.join(dir, `.probe-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  try {
    fs.mkdirSync(dir, { recursive: true, ...(isWindows ? {} : { mode: 0o700 }) });
    fs.closeSync(fs.openSync(probe, 'wx', 0o600));
    fs.unlinkSync(probe);
    return true;
  } catch {
    try {
      fs.unlinkSync(probe);
    } catch { /* never created */ }
    return false;
  }
}

/** How to get access, for messages (the fix differs by OS). */
export function elevationHint({ zh = false } = {}) {
  if (isWindows) {
    return zh
      ? '请在「以管理员身份运行」的终端（PowerShell 或命令提示符）里再运行这条命令'
      : 'run this command again in a terminal opened with "Run as administrator"';
  }
  return zh
    ? `请用安装 bunshin 的那个账号运行，或检查 ${gatePaths().dir} 的权限`
    : `run it as the account that installed bunshin, or check the permissions of ${gatePaths().dir}`;
}

/** Chinese sentence for "the gate exists but this terminal may not read it". */
export function gateDeniedTextZh() {
  return `本机有守门数据（${gatePaths().dir}），但这个终端没有权限读写它：${elevationHint({ zh: true })}。`;
}

/** English sentence for the same. */
export function gateDeniedText() {
  return `This machine has gate data (${gatePaths().dir}), but this terminal may not read or write it: ${elevationHint()}.`;
}
