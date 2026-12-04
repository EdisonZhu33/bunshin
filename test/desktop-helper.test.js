// Static checks of the Windows desktop helper (DESIGN §7). They run on any OS; compiling and
// behaviour are tested on Windows with test/desktop/SelfTest.cs and test/desktop/smoke.ps1
// (see desktop/README.md).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { VERSION } from '../src/core/version.js';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readBuf = (rel) => fs.readFileSync(path.join(repo, rel));
const readText = (rel) => readBuf(rel).toString('utf8').replace(/^﻿/, '');

const CS = 'desktop/BunshinDesktop.cs';
const cs = readText(CS);

/**
 * Blank out comments and the contents of string / char literals so syntax checks see only code.
 * Quotes are kept (`"..."` becomes `""`) so the token structure stays recognisable.
 * @param {string} src C# source
 */
function codeOnly(src) {
  let out = '';
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];
    if (c === '/' && n === '/') {
      while (i < src.length && src[i] !== '\n') i++;
    } else if (c === '/' && n === '*') {
      const end = src.indexOf('*/', i + 2);
      i = end < 0 ? src.length : end + 2;
      out += ' ';
    } else if (c === '@' && n === '"') {
      i += 2;
      while (i < src.length) {
        if (src[i] === '"' && src[i + 1] === '"') i += 2;
        else if (src[i] === '"') break;
        else i++;
      }
      i++;
      out += '@""';
    } else if (c === '"') {
      i++;
      while (i < src.length && src[i] !== '"') i += src[i] === '\\' ? 2 : 1;
      i++;
      out += '""';
    } else if (c === "'") {
      i++;
      while (i < src.length && src[i] !== "'") i += src[i] === '\\' ? 2 : 1;
      i++;
      out += "''";
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

const code = codeOnly(cs);

/** C# 6+ constructs that csc 4.x (C# 5) rejects. */
const BANNED = [
  [/\$\s*@?""|@\$""/, 'string interpolation'],
  [/\?\.(?!\d)|\?\[/, 'null-conditional operator'],
  [/\bnameof\s*\(/, 'nameof'],
  [/=>/, 'lambda / expression-bodied member (use delegate { } instead)'],
  [/\busing\s+static\b/, 'using static'],
  [/\bcatch\s*(\([^)]*\))?\s*when\b/, 'exception filter'],
  [/\?\?=/, 'null-coalescing assignment'],
  [/\{\s*get\s*;\s*(?:(?:private\s+|internal\s+|protected\s+)?set\s*;\s*)?\}\s*=/, 'auto-property initializer'],
  [/\{\s*get\s*;\s*\}/, 'read-only auto-property'],
  [/\bis\s+(?:var|[A-Za-z_][\w.]*(?:<[^>]*>)?)\s+[A-Za-z_]\w*\s*[)&|;]/, 'pattern matching'],
  [/\?\?\s*throw\b|\?\s*throw\b/, 'throw expression'],
  [/new\s+[\w.<>, ]+\s*(\(\s*\))?\s*\{\s*\[/, 'index initializer'],
  [/\bdefault\s*[,);]/, 'default literal'],
  [/\b(?:when|init|record|nint|nuint)\s+[A-Za-z_]/, 'newer keyword'],
];

test('C# source is UTF-8 with BOM (csc reads the Chinese UI strings correctly without /codepage)', () => {
  const b = readBuf(CS);
  assert.deepEqual([...b.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  assert.doesNotThrow(() => new TextDecoder('utf-8', { fatal: true }).decode(b));
});

test('codeOnly strips literals and comments', () => {
  assert.equal(codeOnly('a("x => $\\"y\\"") // z => q\nb(\'"\') /* c?.d */ e(@"p""q")'), 'a("") \nb(\'\')   e(@"")');
});

test('C# source uses no C# 6+ syntax (csc of .NET Framework 4.x is C# 5)', () => {
  for (const [re, what] of BANNED) {
    const m = code.match(re);
    assert.ok(!m, `${what}: ...${m ? code.slice(Math.max(0, m.index - 60), m.index + 40) : ''}...`);
  }
  // `out T name` is fine in parameter lists (declarations, anonymous methods), not as an argument.
  const decl = /^\s*(?:\[[^\]]*\]\s*)*(?:(?:internal|public|private|protected|static|extern|readonly|override|sealed|unsafe|delegate)\s+)+|\bdelegate\s*\(/;
  code.split('\n').forEach((line, i) => {
    if (decl.test(line)) return;
    const m = line.match(/\bout\s+(?:var|[A-Za-z_][\w.]*(?:<[^>]*>)?(?:\[\])?)\s+[A-Za-z_]\w*\s*[,)]/);
    assert.ok(!m, `out variable declaration on line ${i + 1}: ${line.trim()}`);
  });
});

test('the C# 6 detector catches C# 6+ samples', () => {
  const samples = [
    'var s = $"x{y}";', 'var n = a?.b;', 'var n = a?[0];', 'f(nameof(x));', 'Func<int> f = () => 1;',
    'int X => 1;', 'using static System.Math;', 'try { } catch (Exception e) when (e != null) { }',
    'x ??= y;', 'public int P { get; set; } = 1;', 'public int P { get; }', 'if (o is string s) { }',
    'var v = a ?? throw new Exception();', 'var d = new Dictionary<string, int> { ["a"] = 1 };', 'int i = default;',
  ];
  for (const sample of samples) {
    const c = codeOnly(sample);
    assert.ok(BANNED.some(([re]) => re.test(c)), sample);
  }
});

test('helper version matches src/core/version.js', () => {
  assert.match(cs, new RegExp(`internal const string Version = "${VERSION.replace(/\./g, '\\.')}";`));
  const numeric = VERSION.split(/[-+]/)[0];
  assert.match(cs, new RegExp(`AssemblyVersion\\("${numeric.replace(/\./g, '\\.')}\\.0"\\)`));
  assert.match(readText('desktop/app.manifest'), new RegExp(`assemblyIdentity version="${numeric.replace(/\./g, '\\.')}\\.0"`));
});

test('every DESIGN §7 method is dispatched', () => {
  for (const m of ['ping', 'monitors', 'screenshot', 'windows', 'input', 'clipboard_get', 'clipboard_set', 'run', 'confirm', 'notify', 'activity']) {
    assert.match(cs, new RegExp(`case "${m}": return `), m);
  }
  for (const a of ['move', 'click', 'down', 'up', 'scroll', 'type', 'key', 'wait', 'focus', 'launch']) {
    assert.match(cs, new RegExp(`case "${a}":`), a);
  }
});

test('rendezvous file, mutex and protocol constants follow DESIGN §7', () => {
  for (const f of ['port', 'token', 'pid', 'sessionId', 'user', 'elevated', 'version', 'started']) {
    assert.match(cs, new RegExp(`info\\["${f}"\\] = `), f);
  }
  assert.match(cs, /"desktop-" \+ sid \+ "\.json"/);
  assert.match(cs, /MutexName = @"Local\\bunshin-desktop"/);
  assert.match(cs, /new TcpListener\(IPAddress\.Loopback, 0\)/);
  assert.match(cs, /RandomHex\(32\)/);
  assert.match(cs, /SetAccessRuleProtection\(true, false\)/);
  assert.match(cs, /LocalSystemSid/);
  assert.match(cs, /BuiltinAdministratorsSid/);
  assert.match(cs, /MOUSEEVENTF_MOVE \| Native\.MOUSEEVENTF_ABSOLUTE \| Native\.MOUSEEVENTF_VIRTUALDESK/);
  assert.match(cs, /KEYEVENTF_UNICODE/);
  assert.match(cs, /SetProcessDpiAwarenessContext\(new IntPtr\(-4\)\)/);
  assert.match(cs, /SetProcessDPIAware\(\)/);
});

test('desktop run uses the same PowerShell prefix as the gate (DESIGN §5.4) and chcp 65001 for cmd', () => {
  const design = readText('docs/DESIGN.md');
  const m = design.match(/with prefix `([^`]+)`/);
  assert.ok(m, 'prefix found in DESIGN.md');
  assert.ok(cs.includes(`PsPrefix = "${m[1]}";`), 'same prefix');
  assert.ok(cs.includes('chcp 65001>nul & '));
});

/**
 * Source of one member: from the first line that contains `signature` to the closing brace at
 * the indentation of that line.
 * @param {string} signature text of the declaration line
 * @param {string} [src] source to look in (default: the helper)
 */
function member(signature, src = cs) {
  const at = src.indexOf(signature);
  assert.ok(at >= 0, `found: ${signature}`);
  const lineStart = src.lastIndexOf('\n', at) + 1;
  const indent = src.slice(lineStart, at).match(/^\s*/)[0];
  const end = src.indexOf(`\n${indent}}`, at);
  assert.ok(end > at, `end of: ${signature}`);
  return src.slice(lineStart, end + indent.length + 2);
}

test('S14: an allow needs proof of a real mouse click; other ways to "press" the button do nothing', () => {
  // Both allow buttons are mouse-only and reach Finish only through OnAllow.
  assert.ok(cs.includes('readonly Button allowOnce = new MouseOnlyButton();'));
  assert.ok(cs.includes('readonly Button allowSession = new MouseOnlyButton();'));
  assert.ok(cs.includes('allowOnce.Click += delegate(object s, EventArgs e) { OnAllow(allowOnce, "allow"); };'));
  assert.ok(cs.includes('allowSession.Click += delegate(object s, EventArgs e) { OnAllow(allowSession, "allow_session"); };'));
  assert.equal(/Finish\("allow/.test(cs), false, 'no direct Finish("allow...")');
  assert.equal(cs.split('Finish(decision)').length - 1, 1, 'one place approves');

  const onAllow = member('void OnAllow(Button button, string decision)');
  const proof = onAllow.indexOf('!MouseGuard.RealClickOn(button, ClickProofMs)');
  const refuse = onAllow.indexOf('if (problem != null)');
  const approve = onAllow.indexOf('Finish(decision)');
  assert.ok(proof > 0 && refuse > proof && approve > refuse, 'proof is checked, a problem returns, only then Finish');
  assert.match(onAllow.slice(refuse, approve), /\breturn;/);
  assert.ok(cs.includes('const int ClickProofMs = 500;'));

  // The proof: hook installed, press and release of the same button, neither injected, both on
  // the button, recent, and the button is what is under the pointer.
  const real = member('internal static bool RealClickOn(Control c, int maxAgeMs)');
  assert.ok(real.includes('if (hook == IntPtr.Zero'), 'no hook, no approval');
  assert.ok(real.includes('if (downMsg == 0 || !upSeen || !downReal || !upReal) return false;'));
  assert.ok(real.includes('if (clock.ElapsedMilliseconds - upTime > maxAgeMs) return false;'));
  assert.ok(real.includes('if (!Inside(r, downAt) || !Inside(r, upAt)) return false;'));
  assert.ok(real.includes('return Native.WindowFromPoint(p) == c.Handle;'));
  // LLMHF_INJECTED and LLMHF_LOWER_IL_INJECTED both count as injected.
  assert.ok(member('static IntPtr HookProc(int nCode, IntPtr wParam, IntPtr lParam)', cs.slice(cs.indexOf('internal static class MouseGuard'))).includes('(Marshal.ReadInt32(lParam, 12) & 3) != 0'));

  // Round 3: the pointer has to be where the last non-injected move put it (no warp onto the
  // button with SetCursorPos or an injected move just before a click meant for something else).
  assert.ok(real.includes('if (!downByHand || !upByHand) return false;'), 'RealClickOn requires a pointer moved by hand');
  const guard = cs.slice(cs.indexOf('internal static class MouseGuard'));
  const hookProc = member('static IntPtr HookProc(int nCode, IntPtr wParam, IntPtr lParam)', guard);
  assert.ok(hookProc.includes('Record(wParam.ToInt64(), at, isInjected);'), 'every hook event, moves included, goes through Record');
  assert.ok(!/if \(down \|\| up\)/.test(hookProc), 'the hook does not drop moves before Record sees them');
  const record = member('internal static void Record(long msg, Point at, bool isInjected)', guard);
  assert.match(record, /if \(msg == 0x0200\)[^]*if \(isInjected\) softwareMoved = true;[^]*handMoveSeen = true;\s*softwareMoved = false;\s*handAt = at;/);
  assert.ok(record.includes('downByHand = ByHand(at);') && record.includes('upByHand = ByHand(at);'));
  const byHand = member('static bool ByHand(Point at)', guard);
  assert.ok(byHand.includes('handMoveSeen && !softwareMoved'));
  assert.ok(byHand.includes('Math.Abs(at.X - handAt.X) <= HandSlackPx') && byHand.includes('Math.Abs(at.Y - handAt.Y) <= HandSlackPx'));
  assert.ok(cs.includes('const int HandSlackPx = 2;'));
  // A hook (re)installed has not seen the moves before it: the hand has to move the pointer again.
  assert.match(member('static void Install()', guard), /handMoveSeen = false;\s*softwareMoved = false;[^]*SetWindowsHookEx/);
  // The dialog says why such a click was ignored, before the generic message.
  assert.ok(onAllow.indexOf('MouseGuard.ClickRecorded && !MouseGuard.LastClickByHand') > 0 && onAllow.indexOf('MouseGuard.ClickRecorded && !MouseGuard.LastClickByHand') < proof);
  // Resizing the window or an allow button under the pointer counts as a move.
  assert.ok(cs.includes('allowOnce.Resize += moved;') && cs.includes('allowSession.Resize += moved;'));
  assert.match(member('protected override void OnResize(EventArgs e)'), /movedAt = clock\.ElapsedMilliseconds;/);
  // The self-test feeds the warp cases on Windows.
  const selfTest = fs.readFileSync(path.join(repo, 'test/desktop/SelfTest.cs'), 'utf8');
  for (const name of ['pointer warped without a move event: does not count', 'injected move before the press: does not count', 'injected move between press and release: does not count', 'moved there by hand, clicked: counts']) assert.ok(selfTest.includes(name), name);

  // Accessibility "invoke" does nothing, keyboard cannot press the button.
  const button = member('internal sealed class MouseOnlyButton : Button');
  assert.ok(button.includes('SetStyle(ControlStyles.Selectable, false);'));
  assert.ok(button.includes('protected override AccessibleObject CreateAccessibilityInstance()'));
  assert.match(codeOnly(button), /public override void DoDefaultAction\(\)\s*\{\s*\}/);
});

test('S14: run and input are refused with the confirm-pending prefix while a dialog is open', () => {
  assert.ok(cs.includes('internal const string ConfirmPending = "confirm-pending:";'));
  const run = member('internal static Dictionary<string, object> Run(Dictionary<string, object> p)', cs.slice(cs.indexOf('internal static class Runner')));
  const guard = run.indexOf('if (ui != null && ui.ConfirmOpen)');
  assert.ok(guard > 0 && guard < run.indexOf('BuildStartInfo('), 'checked before anything is started');
  assert.ok(run.slice(guard).includes('throw new HelperException(HelperException.ConfirmPending + '));
  const allowed = member('static void CheckAllowed()');
  assert.ok(allowed.includes('throw new HelperException(HelperException.ConfirmPending + '));
  // The prefix stays at the start when input adds how far it got.
  const input = member('internal static Dictionary<string, object> Run(Dictionary<string, object> p)', cs.slice(cs.indexOf('internal static class InputOps')));
  assert.ok(input.includes('if (e.Message.StartsWith(HelperException.ConfirmPending, StringComparison.Ordinal))'));
  assert.ok(input.includes('throw new HelperException(e.Message + " " + done + " of " + actions.Length + " action(s) were done.");'));
});

test('ping.features names what this helper can do (CONTRACTS H.4)', () => {
  assert.ok(cs.includes('d["features"] = new string[] { "confirm-guard", "run-kill-on-close", "input-budget" };'));
});

test('a run in progress ends with its connection; a finished one is forgotten; reader threads end', () => {
  const conn = member('internal sealed class Connection');
  assert.match(conn, /try \{ ReadLoop\(\); \}\s*finally\s*\{[^}]*KillRuns\(\);/, 'every end of the read loop ends the runs');
  assert.ok(conn.includes('current = this;'), 'request threads know their connection');
  const kill = member('void KillRuns()');
  assert.ok(kill.includes('runsClosed = true;') && kill.includes('Runner.KillTree(pid);'));
  assert.ok(member('internal bool TrackRun(int pid)').includes('if (runsClosed) return false;'));

  const exec = member('internal static Dictionary<string, object> Execute(ProcessStartInfo psi, int timeoutMs)');
  assert.ok(exec.includes('if (conn != null && !conn.TrackRun(pid)) KillTree(pid);'));
  const fin = exec.slice(exec.lastIndexOf('finally'));
  assert.ok(fin.includes('conn.ForgetRun(pid);') && fin.includes('outC.Stop();') && fin.includes('errC.Stop();'));
  // Join with a limit, then stop the readers before the text is taken.
  assert.ok(exec.indexOf('outC.Join(2000);') < exec.indexOf('outC.Stop();') && exec.indexOf('outC.Stop();') < exec.indexOf('outC.Text()'));
  const stop = member('internal void Stop()', cs.slice(cs.indexOf('sealed class Collector')));
  assert.ok(stop.includes('Native.CancelSynchronousIo(threadHandle)'), 'a blocked read is cancelled, not waited for');
  assert.ok(cs.includes('while (!stop && (n = stream.Read(b, 0, b.Length)) > 0)'));
});

test('input budget, cut output, icon file and screenshot height (CONTRACTS H.4, I9)', () => {
  const input = member('internal static Dictionary<string, object> Run(Dictionary<string, object> p)', cs.slice(cs.indexOf('internal static class InputOps')));
  assert.ok(input.includes('Json.TryNum(Json.Get(p, "budgetMs"), out budget)'));
  assert.equal(input.split('"timeout: " + done + " of " + actions.Length + " actions done"').length - 1, 1);
  assert.ok(input.includes('throw new HelperException("timeout: 0 of " + actions.Length + " actions done");'));
  assert.ok(input.indexOf('CheckBudget();') < input.indexOf('CheckAllowed();'), 'the budget is checked before each action');
  assert.ok(cs.includes('Pause(Math.Max(0, Math.Min(10000, Json.Int(a, "ms", 0))));'), 'a wait ends with the budget');

  assert.ok(cs.includes('if (cut) len = CompleteUtf8Length(data, off, len);'));
  assert.ok(cs.includes('string s = DecodeOutput(data, t || c);'));

  assert.ok(cs.includes('case "--write-icon": o.WriteIcon = Path.GetFullPath(TakeValue(args, ref i, inline, name)); break;'));
  assert.ok(cs.includes('UiHost.WriteIconFile(Opts.WriteIcon);'));
  assert.ok(cs.indexOf('UiHost.WriteIconFile(Opts.WriteIcon);') < cs.indexOf('Log.Init(Opts.LogPath);'), 'before the log, the instance check and any window');
  assert.ok(readText('desktop/build.ps1').includes("'--write-icon'"));
  assert.ok(readText('desktop/build.ps1').includes("'/r:Accessibility.dll'"));

  assert.ok(cs.includes('int maxHeight = Json.Int(p, "maxHeight", 0);'));
  assert.ok(cs.includes('if (maxHeight > 0 && oh > maxHeight)'));
});

test('tray menu shows the run level of the helper', () => {
  assert.ok(cs.includes('Program.Elevated ? "运行级别：管理员权限" : "运行级别：普通权限"'));
});

test('the Windows test programs cover the new behaviour (they are the manual checks)', () => {
  const st = readText('test/desktop/SelfTest.cs');
  for (const s of [
    'closing the connection ends the run within 3 s', 'what a finished run left running survives the end of the connection',
    'no output reader thread stays behind', '"timeout: 1 of 3 actions done"', '9 MB of CJK output is cut at 8 MB and still decoded as UTF-8',
    'PostMessage(b.Handle, 0x00F5, IntPtr.Zero, IntPtr.Zero);', 'b.AccessibilityObject.DoDefaultAction();', 'StartsWith("confirm-pending:", StringComparison.Ordinal)',
    'UiHost.WriteIconFile(ico);', 'names.Contains("confirm-guard")',
  ]) assert.ok(st.includes(s), s);
  const sm = readText('test/desktop/smoke.ps1');
  for (const s of [
    "$psi.EnvironmentVariables['SSH_ORIGINAL_COMMAND'] = 'bunshin mcp'", "method = 'tools/call'; params = @{ name = 'screenshot'; arguments = @{ format = 'png'",
    "'89504e470d0a1a0a'", '[Windows.Automation.InvokePattern]::Pattern', "'timeout: 1 of 3 actions done'", "-like 'confirm-pending:*'",
    "closing the connection ended the command and its child within 3 s", "maxHeight = 200",
  ]) assert.ok(sm.includes(s), s);
});

test('SelfTest.cs uses no C# 6+ syntax either (it is compiled into the same assembly)', () => {
  const stCode = codeOnly(readText('test/desktop/SelfTest.cs'));
  for (const [re, what] of BANNED) {
    const m = stCode.match(re);
    assert.ok(!m, `${what}: ...${m ? stCode.slice(Math.max(0, m.index - 60), m.index + 40) : ''}...`);
  }
});

test('Chinese UI strings are present', () => {
  for (const s of ['允许一次', '本次连接都允许', '拒绝', '秒后自动拒绝', '打开管理界面', '最近记录', '退出', ' 正在使用', 'bunshin：']) {
    assert.ok(cs.includes(s), s);
  }
});

test('build.ps1 compiles as DESIGN §7 says and is Windows PowerShell 5.1 friendly', () => {
  const b = readBuf('desktop/build.ps1');
  assert.ok(b.every((x) => x < 0x80), 'ASCII only (PowerShell 5.1 reads BOM-less scripts as ANSI)');
  const ps = b.toString('utf8');
  for (const s of ["'/nologo'", "'/optimize+'", "'/target:' + $Target", "$Target = 'winexe'", "'/win32manifest:' + $Manifest", "'/r:System.Windows.Forms.dll'", "'/r:System.Drawing.dll'", "'/r:System.Web.Extensions.dll'", "'/codepage:65001'", 'Framework64\\v4.0.30319\\csc.exe', '[Parameter(Mandatory = $true)] [string] $OutDir']) {
    assert.ok(ps.includes(s), s);
  }
  const psCode = ps.replace(/<#[\s\S]*?#>/g, '').replace(/#.*$/gm, '').replace(/'[^']*'/g, "''");
  assert.equal(/&&|\|\||\?\?/.test(psCode), false, 'no PowerShell 7 operators');
});

test('app.manifest: per-monitor v2 DPI awareness, asInvoker', () => {
  const m = readText('desktop/app.manifest');
  assert.match(m, /<dpiAware[^>]*>true\/PM<\/dpiAware>/);
  assert.match(m, /<dpiAwareness[^>]*>PerMonitorV2/);
  assert.match(m, /requestedExecutionLevel level="asInvoker" uiAccess="false"/);
  const open = (m.match(/<[A-Za-z][^>]*[^/]>/g) || []).filter((t) => !t.startsWith('<?')).length;
  const close = (m.match(/<\/[A-Za-z][^>]*>/g) || []).length;
  assert.equal(open, close, 'balanced tags');
});

test('Windows test scripts are ASCII (PowerShell 5.1 / any code page)', () => {
  for (const f of ['test/desktop/smoke.ps1', 'test/desktop/SelfTest.cs']) {
    assert.ok(readBuf(f).every((x) => x < 0x80), f);
  }
});

test('no personal data in the desktop helper files', () => {
  const files = ['desktop/BunshinDesktop.cs', 'desktop/build.ps1', 'desktop/app.manifest', 'desktop/README.md', 'test/desktop/SelfTest.cs', 'test/desktop/smoke.ps1'];
  for (const f of files) {
    const t = readText(f);
    // Dotted quads starting below 10 are version numbers (0.1.0.0, 4.0.0.0); anything else must be
    // loopback or the documentation range.
    for (const ip of t.match(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/g) || []) {
      assert.ok(Number(ip.split('.')[0]) < 10 || ip === '127.0.0.1' || ip.startsWith('192.0.2.'), `${f}: ${ip}`);
    }
    assert.equal(/[\w.+-]+@[\w-]+\.[\w.]+/.test(t.replace(/\b(?:noreply|alice)@example\.\w+/g, '')), false, `${f}: e-mail address`);
    assert.equal(/\\Users\\(?!alice\\|Alice\\|<|%)[A-Za-z]/.test(t), false, `${f}: real user profile path`);
  }
});
