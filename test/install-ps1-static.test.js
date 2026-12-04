// Static checks of the PowerShell files (install/install.ps1, install/uninstall.ps1,
// desktop/build.ps1, desktop/set-run-level.ps1, test/desktop/smoke.ps1). None of them can run on
// the machines the test suite runs on, so these tests pin the properties that were reasoned out
// on paper: the order in which the installer closes its directories, what it records, what the
// uninstaller may delete. With `pwsh` on PATH the files are also parsed by the real parser.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FILES = {
  install: 'install/install.ps1',
  uninstall: 'install/uninstall.ps1',
  build: 'desktop/build.ps1',
  runLevel: 'desktop/set-run-level.ps1',
  smoke: 'test/desktop/smoke.ps1',
};
const read = (rel) => fs.readFileSync(path.join(REPO, rel), 'utf8');
const TEXT = Object.fromEntries(Object.entries(FILES).map(([k, rel]) => [k, read(rel)]));

/**
 * A small PowerShell lexer: enough to tell code from strings and comments and to check that
 * brackets pair up. Returns the code with every string and comment body replaced by spaces
 * (same length, same line breaks) and the list of bracket errors.
 */
function lex(text) {
  const out = text.split('');
  const errors = [];
  const stack = [];
  const pairs = { ')': '(', ']': '[', '}': '{' };
  let line = 1;
  let i = 0;
  const blank = (from, to) => {
    for (let k = from; k < to; k++) if (out[k] !== '\n') out[k] = ' ';
  };
  while (i < text.length) {
    const c = text[i];
    if (c === '\n') { line++; i++; continue; }
    if (c === '<' && text[i + 1] === '#') {
      const end = text.indexOf('#>', i + 2);
      const stop = end === -1 ? text.length : end + 2;
      if (end === -1) errors.push(`line ${line}: block comment is not closed`);
      line += text.slice(i, stop).split('\n').length - 1;
      blank(i, stop);
      i = stop;
      continue;
    }
    if (c === '#' && (i === 0 || /[\s({;]/.test(text[i - 1]))) {
      let end = text.indexOf('\n', i);
      if (end === -1) end = text.length;
      blank(i, end);
      i = end;
      continue;
    }
    if (c === "'") {
      let j = i + 1;
      for (;;) {
        if (j >= text.length || text[j] === '\n') { errors.push(`line ${line}: single-quoted string is not closed`); break; }
        if (text[j] === "'") {
          if (text[j + 1] === "'") { j += 2; continue; }
          break;
        }
        j++;
      }
      blank(i + 1, j);
      i = j + 1;
      continue;
    }
    if (c === '"') {
      let j = i + 1;
      for (;;) {
        if (j >= text.length || text[j] === '\n') { errors.push(`line ${line}: double-quoted string is not closed`); break; }
        if (text[j] === '`') { j += 2; continue; }
        if (text[j] === '"') {
          if (text[j + 1] === '"') { j += 2; continue; }
          break;
        }
        j++;
      }
      blank(i + 1, j);
      i = j + 1;
      continue;
    }
    if (c === '`') { i += 2; continue; }
    if (c === '(' || c === '[' || c === '{') stack.push({ c, line });
    else if (c === ')' || c === ']' || c === '}') {
      const top = stack.pop();
      if (!top || top.c !== pairs[c]) errors.push(`line ${line}: "${c}" does not close ${top ? `"${top.c}" of line ${top.line}` : 'anything'}`);
    }
    i++;
  }
  for (const left of stack) errors.push(`line ${left.line}: "${left.c}" is never closed`);
  return { code: out.join(''), errors };
}

/** Text of `function <name> ... { ... }` (the body with its braces), found by brace counting on the lexed code. */
function functionBody(text, name) {
  const { code } = lex(text);
  const m = new RegExp(`\\bfunction ${name}\\b`).exec(code);
  assert.ok(m, `function ${name} exists`);
  const open = code.indexOf('{', m.index);
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    if (code[i] === '{') depth++;
    else if (code[i] === '}' && --depth === 0) return text.slice(open, i + 1);
  }
  assert.fail(`function ${name} is not closed`);
  return '';
}

const INSTALL = TEXT.install;
const MAIN = functionBody(INSTALL, 'Main');
const UNINSTALL = TEXT.uninstall;

test('PowerShell files: ASCII only, brackets and quotes pair up, Windows PowerShell 5.1 syntax', () => {
  for (const [key, rel] of Object.entries(FILES)) {
    const text = TEXT[key];
    const bad = text.split('\n').findIndex((l) => /[^\x00-\x7f]/.test(l));
    assert.equal(bad, -1, `${rel} line ${bad + 1} is not ASCII`);
    assert.ok(!text.includes('\r'), `${rel} uses LF line ends like the rest of the repository`);
    const { code, errors } = lex(text);
    assert.deepEqual(errors, [], rel);
    // Operators that only PowerShell 7 has.
    const lines = code.split('\n');
    for (let n = 0; n < lines.length; n++) {
      assert.ok(!/&&|\|\||\?\?|\?\./.test(lines[n]), `${rel} line ${n + 1} uses an operator Windows PowerShell 5.1 does not have: ${lines[n].trim()}`);
    }
  }
});

test('PowerShell files parse with the real parser (needs pwsh)', { skip: spawnSync('pwsh', ['-NoProfile', '-Command', 'exit 0'], { stdio: 'ignore' }).status !== 0 }, () => {
  for (const rel of Object.values(FILES)) {
    // The path travels in the environment: everything after -Command is joined into one script text.
    const script = '$e = $null; $t = $null; [void] [System.Management.Automation.Language.Parser]::ParseFile($env:BUNSHIN_PS_FILE, [ref] $t, [ref] $e); if ($e -and $e.Count) { $e | ForEach-Object { [Console]::Error.WriteLine($_.ToString()) }; exit 1 }; exit 0';
    const r = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', env: { ...process.env, BUNSHIN_PS_FILE: path.join(REPO, rel) } });
    assert.equal(r.status, 0, `${rel}: ${r.stderr}`);
  }
});

// Off Windows the script cannot change a task, but its two failure paths run anywhere: whatever
// goes wrong, the caller (the installer, the gate) gets exactly one JSON line and exit code 1.
test('set-run-level.ps1 answers with one JSON line and exit code 1 when it cannot work (needs pwsh)', { skip: process.platform === 'win32' || spawnSync('pwsh', ['-NoProfile', '-Command', 'exit 0'], { stdio: 'ignore' }).status !== 0 }, () => {
  const run = (...args) => spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-File', path.join(REPO, 'desktop/set-run-level.ps1'), ...args], { encoding: 'utf8' });
  for (const args of [['-Elevated', '2'], [], ['-Elevated', '1'], ['-Elevated', '0', '-TaskName', 'no-such-task']]) {
    const r = run(...args);
    assert.equal(r.status, 1, `${args.join(' ')}: ${r.stdout}${r.stderr}`);
    const lines = r.stdout.split(/\r?\n/).filter((l) => l.trim());
    assert.equal(lines.length, 1, `${args.join(' ')}: one line: ${r.stdout}`);
    const reply = JSON.parse(lines[0]);
    assert.deepEqual(Object.keys(reply).sort(), ['error', 'ok']);
    assert.equal(reply.ok, false);
    assert.ok(typeof reply.error === 'string' && reply.error.length > 0);
    assert.ok(/^[\x20-\x7e]*$/.test(lines[0]), 'ASCII only');
  }
  assert.match(JSON.parse(run('-Elevated', '2').stdout).error, /^usage: set-run-level\.ps1 -Elevated <0\|1>/);
});

test('I1: the install directories are closed in the step that creates them, before anything is written', () => {
  assert.match(INSTALL, /\[switch\] \$Repair\b/);
  // No directory of the install root is ever made by a bare New-Item: only through Close-Dir.
  for (const line of INSTALL.split('\n')) {
    if (/New-Item\b/.test(line)) assert.ok(!/\$(Root|DataDir|RunDir|BinDir)\b/.test(line), `bare New-Item of an install directory: ${line.trim()}`);
  }
  assert.ok(!/New-Item/.test(functionBody(INSTALL, 'Save-State')), 'Save-State does not create the data directory');

  // New-ClosedDir: create under a random name (with the security descriptor, or plainly as a
  // fallback), close it, then rename it into place; Close-Dir sets owner and the whole ACL of a
  // directory that was already there (see the round 3 test for the checks before that).
  const fresh = functionBody(INSTALL, 'New-ClosedDir');
  const created = fresh.indexOf('[void] [IO.Directory]::CreateDirectory($fresh, (New-DirSecurity $kind $true))');
  const plain = fresh.indexOf('New-Item -ItemType Directory -Path $fresh');
  const freshOwner = fresh.indexOf("Invoke-Icacls @($fresh, '/setowner', ('*' + $SidAdmins), '/Q')");
  const freshAcl = fresh.indexOf('Set-DirAcl $fresh $kind');
  const rename = fresh.indexOf('[IO.Directory]::Move($fresh, $dir)');
  assert.ok(created > 0 && plain > created && freshOwner > plain && freshAcl > freshOwner && rename > freshAcl, 'New-ClosedDir creates, sets owner and ACL, then renames');
  const close = functionBody(INSTALL, 'Close-Dir');
  const owner = close.indexOf("Invoke-Icacls @($dir, '/setowner', ('*' + $SidAdmins), '/Q')");
  const whole = close.indexOf('Set-DirAcl $dir $kind');
  const acl = close.indexOf('Invoke-Icacls (@($dir) + $AclOf[$kind])');
  assert.ok(owner > 0 && whole > owner && acl > whole, 'Close-Dir sets the owner, then the whole ACL');
  for (const body of [fresh, close]) {
    for (const m of body.matchAll(/\b(Copy-Item|Set-Content|Out-File|Expand-Archive|Invoke-WebRequest|Write-Utf8|WriteAllText)\b/g)) assert.fail(`Close-Dir writes something: ${m[0]}`);
  }
  const sec = functionBody(INSTALL, 'New-DirSecurity');
  assert.ok(sec.includes('SetAccessRuleProtection($true, $false)'), 'new directories do not inherit');
  assert.ok(sec.includes('SetOwner('), 'new directories are owned by Administrators');

  // The final ACL of each kind: inheritance off; data without Users; run with create-only for Users.
  const aclOf = INSTALL.slice(INSTALL.indexOf('$AclOf = @{'), INSTALL.indexOf('$WriteMask'));
  const kind = (k) => new RegExp(`\\b${k} = @\\(([^\\n]*)\\)`).exec(aclOf)?.[1] || '';
  for (const k of ['root', 'data', 'run']) assert.ok(kind(k).includes("'/inheritance:r'") && kind(k).includes("'*S-1-5-18:(OI)(CI)F'") && kind(k).includes("'*S-1-5-32-544:(OI)(CI)F'"), k);
  assert.ok(kind('root').includes("'*S-1-5-32-545:(OI)(CI)RX'"));
  assert.ok(!kind('data').includes('S-1-5-32-545'), 'data: no access for Users');
  assert.ok(kind('run').includes("'*S-1-5-32-545:(WD)'"));

  // In Main the four directories are closed before the first thing that writes or downloads.
  const calls = ["Close-Dir $Root 'root'", "Close-Dir $DataDir 'data'", "Close-Dir $RunDir 'run'", "Close-Dir $BinDir 'root'"].map((c) => MAIN.indexOf(c));
  for (const at of calls) assert.ok(at > 0, 'every install directory goes through Close-Dir');
  assert.deepEqual([...calls].sort((a, b) => a - b), calls, 'ROOT first, then data, run, bin');
  const firstWrite = MAIN.search(/\b(Copy-Item|Copy-App|Set-Content|Out-File|Expand-Archive|Expand-Tar|Invoke-WebRequest|Invoke-RestMethod|Write-Utf8|Save-State|Load-State|WriteAllText|Add-WindowsCapability|Install-PrivateNode)\b/);
  assert.ok(firstWrite > Math.max(...calls), 'nothing is written, downloaded or installed before the directories are closed');

  // An existing ROOT is checked first, and refused without -Repair.
  const check = MAIN.indexOf('$problem = Get-RootProblem');
  assert.ok(check > 0 && check < calls[0]);
  const refusal = MAIN.slice(check, calls[0]);
  assert.match(refusal, /if \(-not \$Repair\) \{\s*throw /);
  assert.ok(refusal.includes('Repair-Root'));
  // Owner: SYSTEM, Administrators or the account running the installer, compared as SIDs.
  const entry = functionBody(INSTALL, 'Get-EntryProblem');
  assert.ok(entry.includes('@($SidSystem, $SidAdmins, $MeSid) -notcontains $owner'));
  assert.ok(entry.includes('GetOwner([Security.Principal.SecurityIdentifier])'));
  assert.ok(entry.includes('$WriteMask'));
  // -Repair never resets ACLs recursively on ROOT itself (that would reopen it for a moment) and
  // never deletes through links.
  const repair = functionBody(INSTALL, 'Repair-Root');
  assert.ok(!/@\(\$Root, '\/reset'/.test(repair));
  assert.ok(!/Remove-Item/.test(repair) && !/Remove-Item/.test(functionBody(INSTALL, 'Remove-Tree')), '-Repair deletes with Remove-Tree, which does not follow links');
});

test('I2: the state records the interactive user, the helper lives only in app\\desktop', () => {
  assert.ok(MAIN.includes('if ($userSid) { $state.userSid = $userSid } else { $state.Remove(\'userSid\') }'));
  assert.ok(MAIN.includes('$userSid = Get-ConsoleUserSid $consoleUser'));
  assert.ok(MAIN.includes("$helperExe = Join-Path $AppDir 'desktop\\bunshin-desktop.exe'"));
  assert.ok(MAIN.includes('New-ScheduledTaskAction -Execute $helperExe '));
  assert.ok(MAIN.includes("-OutDir (Join-Path $AppDir 'desktop')"));
  // Nothing is ever put into ROOT\run by the installer.
  const runUses = INSTALL.split('\n').filter((l) => /\$RunDir\b/.test(l)).map((l) => l.trim());
  assert.deepEqual(runUses, ["$RunDir = Join-Path $Root 'run'", "Close-Dir $RunDir 'run'"]);
  // build.ps1: a running helper is renamed aside in the same directory, under the one name
  // pattern the gate trusts (CONTRACTS H.1).
  const b = TEXT.build;
  assert.ok(b.includes("$aside = Join-Path $OutDir ($stem + '.old-' + (Get-Date -Format 'yyyyMMddHHmmss') + '-' + [Guid]::NewGuid().ToString('N').Substring(0, 4) + '.exe')"));
  assert.match('bunshin-desktop.old-20260101120000-1a2b.exe', /^bunshin-desktop\.old-\d{14}-[0-9a-f]{4}\.exe$/);
});

test('I4: set-run-level.ps1 has the contract parameters and outputs; install.ps1 uses it', () => {
  const s = TEXT.runLevel;
  assert.match(s, /\[string\] \$Elevated = ''/);
  assert.match(s, /\[string\] \$TaskName = 'bunshin-desktop'/);
  assert.ok(s.includes(`'{"ok":true,"runLevel":"' + $level + '"}') 0`), 'success line and exit code 0');
  assert.ok(s.includes(`'{"ok":false,"error":"' + `) && /"\}'\) 1\n/.test(s), 'failure line and exit code 1');
  for (const need of ['Get-ScheduledTask', 'Set-ScheduledTask -InputObject $task', 'Stop-ScheduledTask', 'Start-ScheduledTask', "'Highest'", "'Limited'", 'needs elevation']) assert.ok(s.includes(need), need);
  // Exactly one line is printed: one place writes to stdout.
  assert.equal(s.split('[Console]::Out.WriteLine').length, 2);
  assert.ok(!/Write-Output|Write-Host/.test(lex(s).code));
  // install.ps1: registered Limited, then the script decides (first install, re-install, -DesktopElevated).
  const reg = MAIN.indexOf('Register-ScheduledTask -TaskName $TaskName');
  const call = MAIN.indexOf('-File $setLevel -Elevated $levelArg -TaskName $TaskName');
  assert.ok(reg > 0 && call > reg);
  assert.ok(MAIN.includes("$setLevel = Join-Path $AppDir 'desktop\\set-run-level.ps1'"));
  assert.ok(MAIN.includes("if ($elevatedHelper) { $levelArg = '1' }"));
});

test('I5: the task retries a failed start; the installer always starts it again', () => {
  // RestartCount covers a start that fails, not a helper that exited or was killed: that one is
  // started again by the gate (schtasks /Run, src/gate/desktop-client.js). The comment must not
  // promise more (round 3, I5).
  assert.ok(MAIN.includes('-RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)'));
  assert.ok(!/a helper that crashed or was killed comes back by itself/.test(INSTALL));
  assert.ok(MAIN.includes('# RestartCount / RestartInterval only cover a start that fails'));
  // By absolute path since round 4 (NEW-bare-exe-cwd-hijack): SYSTEM32('schtasks.exe').
  assert.match(read('src/gate/desktop-client.js'), /execFileSync\(SYSTEM32\('schtasks\.exe'\), \['\/Run', '\/TN', 'bunshin-desktop'\]/);
  assert.ok(MAIN.includes('-MultipleInstances IgnoreNew'));
  // Stopped only just before the app directory is renamed.
  const copy = MAIN.indexOf('Copy-App $src $new');
  const stop = MAIN.indexOf('Stop-Helper');
  const rename = MAIN.indexOf('Rename-Item -LiteralPath $AppDir');
  assert.ok(copy > 0 && stop > copy && rename > stop);
  assert.equal(MAIN.split(/\bStop-Helper\b/).length, 2, 'one Stop-Helper in Main');
  assert.ok(functionBody(INSTALL, 'Stop-Helper').includes('$St.helperStopped = $true'));
  const fin = INSTALL.slice(INSTALL.lastIndexOf('} finally {'));
  assert.match(fin, /if \(\$St\.helperStopped -and -not \$St\.helperStarted\) \{\s*try \{ Start-ScheduledTask -TaskName \$TaskName/);
});

test('I6: PATH, sshd state and the firewall scope are recorded and never reset by a re-run', () => {
  // -AllowFrom has a default, so "given" comes from $PSBoundParameters, outside the child scope.
  const outer = INSTALL.slice(0, INSTALL.indexOf('\n& {'));
  assert.ok(outer.includes("$PSBoundParameters.ContainsKey('AllowFrom')"));
  assert.ok(functionBody(INSTALL, 'Invoke-Elevated').includes("if ($BunshinAllowFromGiven -and $AllowFrom) { $a += @('-AllowFrom'"));
  // PATH
  const addPath = functionBody(INSTALL, 'Add-MachinePath');
  assert.ok(addPath.includes('DoNotExpandEnvironmentNames') && addPath.includes("TrimEnd('\\')") && addPath.includes('-ieq $want'));
  assert.match(MAIN, /if \(Add-MachinePath \$BinDir\) \{\s*\$state\.pathAdded = \$true/);
  assert.ok(functionBody(INSTALL, 'Send-EnvironmentChange').includes("'Environment'"));
  // statusBefore: one assignment, one of the three words, only on a first install.
  assert.equal(INSTALL.split('$state.sshd.statusBefore =').length, 2);
  // (a "first" install for sshd is also the first full install after a client-only one)
  assert.ok(MAIN.includes("$sshdFirst = $firstInstall -or ($state.clientOnly -eq $true)"));
  const sb = MAIN.slice(MAIN.indexOf("if ($sshdFirst -and -not $state.sshd.ContainsKey('statusBefore'))"), MAIN.indexOf('$state.sshd.statusBefore = $before'));
  assert.ok(sb.length > 0, 'statusBefore is recorded only by a first install that has none');
  for (const w of ["'Running'", "'Stopped'", "'Absent'"]) assert.ok(sb.includes(w), w);
  assert.ok(MAIN.indexOf('$state.sshd.statusBefore = $before') < MAIN.search(/Add-WindowsCapability|Set-Service|Start-Service/), 'recorded before the service is touched');
  assert.ok(MAIN.includes("if (-not $state.sshd.ContainsKey('startupTypeBefore'))"));
  // sshd creates its own directory; the fallback closes the one the installer makes.
  assert.ok(MAIN.indexOf('try { Start-Service -Name sshd -ErrorAction Stop } catch { }') < MAIN.indexOf('$port = Get-SshdPort $SshdConfig'));
  assert.match(MAIN, /New-Item -ItemType Directory -Force -Path \$SshDir \| Out-Null\s*Invoke-Icacls @\(\$SshDir, '\/inheritance:r'/);
  // Firewall: which rule counts as covering.
  const cover = functionBody(INSTALL, 'Find-CoveringRule');
  for (const need of ['Get-NetConnectionProfile', '$r.Enabled', '$r.Direction', '$r.Action', '$r.Profile', '$af.RemoteAddress', '$app.Program', '$sf.Service', "'bunshin-sshd'"]) assert.ok(cover.includes(need), need);
  assert.ok(MAIN.includes("Set-NetFirewallRule -Name 'bunshin-sshd' -Protocol TCP -LocalPort $port\n"), 'a re-run without -AllowFrom changes only the port');
  assert.ok(MAIN.includes("$state.firewall = @{ rule = 'bunshin-sshd'; allowFrom = $scope }"));
  assert.ok(MAIN.includes("$state.firewall = @{ rule = 'bunshin-sshd'; allowFrom = $want }"));
  assert.ok(MAIN.includes('if (-not $BunshinAllowFromGiven -and $stored.Count -gt 0) { $want = $stored }'));
  assert.ok(MAIN.includes("$state.firewallRule = 'bunshin-sshd'"), 'the old field stays for old readers');

  // uninstall.ps1 reverts the same things.
  for (const k of ['pathAdded', 'statusBefore', 'firewall.rule', 'firewallRule', 'startupTypeBefore', 'configBackup', 'configCreated', 'authorizedKeysCreated', 'capabilityInstalled']) assert.ok(UNINSTALL.includes(k), k);
  assert.ok(UNINSTALL.includes('if ($state -and $state.pathAdded -eq $true)'));
  // The service is stopped only inside the branch for 'Stopped' / 'Absent'.
  const lines = UNINSTALL.split('\n');
  const stops = lines.map((l, n) => (/\bStop-Service\b/.test(lex(l).code) ? n : -1)).filter((n) => n >= 0);
  assert.equal(stops.length, 1, 'one Stop-Service in uninstall.ps1');
  let n = stops[0];
  while (n >= 0 && !/^\s*if \(/.test(lines[n])) n--;
  assert.equal(lines[n].trim(), "if ($before -eq 'Stopped' -or $before -eq 'Absent') {");
  assert.ok(UNINSTALL.includes("if (@('Running', 'Stopped', 'Absent') -contains $sb) { $before = $sb }"));
  assert.ok(UNINSTALL.includes("if (-not $before -and -not $clientOnly -and $svc.Status -eq 'Running')"), 'unknown state: left running, and said so (not after a client-only install)');
});

test('I7: uninstall.ps1 deletes only bunshin\'s own children of a marked install directory', () => {
  assert.ok(UNINSTALL.includes("$Known = @('app', 'app.prev', 'bin', 'node', 'engine', 'run')"));
  assert.ok(UNINSTALL.includes("if (-not $KeepData) { $names += 'data' }"));
  // The directory itself: one Remove-Item, not recursive, in the guarded function, when empty.
  const rootRemovals = UNINSTALL.split('\n').filter((l) => /Remove-Item\b[^\n]*\$Root\b/.test(l));
  assert.equal(rootRemovals.length, 1);
  assert.ok(!/-Recurse/.test(rootRemovals[0]));
  const sweep = functionBody(UNINSTALL, 'Remove-RootFiles');
  assert.ok(sweep.includes(rootRemovals[0].trim()));
  assert.match(sweep, /\.Count -eq 0\) \{\s*try \{ Remove-Item -LiteralPath \$Root -Force/);
  assert.ok(sweep.includes('if ($names -contains $n -or $n -match $KnownLeftover) { Remove-Known $item.FullName; continue }'));
  assert.ok(sweep.includes('Stop-RootProcesses'));
  assert.ok(!/Remove-Item[^\n]*-Recurse/.test(UNINSTALL), 'trees are deleted by Remove-Tree (no link following), never by Remove-Item -Recurse');
  // Called only after a successful CLI uninstall, or in the fallback behind the marker test.
  const main = functionBody(UNINSTALL, 'Main');
  assert.equal(main.split('Remove-RootFiles').length, 3);
  assert.match(main, /if \(\$done\) \{[^}]*Remove-RootFiles\s*\} else \{\s*\$marked = Test-RootMarkers\s*Remove-Leftovers\s*if \(\$marked\) \{\s*Remove-RootFiles/);
  assert.ok(main.includes('if ($code -eq 0) { $done = $true }'));
  const markers = functionBody(UNINSTALL, 'Test-RootMarkers');
  assert.ok(markers.includes("'app\\bin\\bunshin.mjs'") && markers.includes('$StateFile'));
  // Fallback: the engine marker is read before anything is deleted; in-use files go to the reboot list.
  const left = functionBody(UNINSTALL, 'Remove-Leftovers');
  assert.ok(left.includes("'engine\\bunshin-engine.json'") && left.includes("PSObject.Properties['stateCreated']"));
  for (const need of ['Unregister-ScheduledTask', 'Remove-NetFirewallRule', 'Remove-MachinePath', 'Remove-KeysBlock', 'Set-Service -Name sshd -StartupType']) assert.ok(left.includes(need), need);
  assert.ok(functionBody(UNINSTALL, 'Register-RebootDelete').includes('MoveFileEx($full, [IntPtr]::Zero, 4)'));
  assert.ok(functionBody(UNINSTALL, 'Remove-KeysBlock').includes("'# >>> bunshin managed block'"));
});

test('I8: Node 22.12 rule, install base, gate sync and the management-key hint in install.ps1', () => {
  assert.ok(INSTALL.includes('$NodeNeed = New-Object Version(22, 12, 0)'));
  assert.ok(!/Get-NodeMajor/.test(INSTALL));
  assert.ok(MAIN.includes('if ($ourVer -ge $NodeNeed) {') && MAIN.includes('} elseif (-not $hasOur -and $sysVer -ge $NodeNeed) {'));
  const node = functionBody(INSTALL, 'Install-PrivateNode');
  assert.ok(node.includes('if ($actual -ne $sum)'), 'the checksum check stays');
  assert.ok(node.indexOf("Get-NodeVersion (Join-Path $newNode 'node.exe')") < node.indexOf("Rename-Item -LiteralPath $newNode -NewName 'node'"), 'the new Node must start before it replaces the old one');
  assert.ok(INSTALL.includes('$env:BUNSHIN_INSTALL_BASE') && INSTALL.includes("$AppUrl = $Base + '/bunshin.tgz'"));
  assert.ok(INSTALL.includes('[string] $InstallBase'));
  const init = MAIN.indexOf("Invoke-Native 'bunshin gate init'");
  const sync = MAIN.indexOf('& $Launcher gate sync');
  assert.ok(init > 0 && sync > init);
  assert.ok(MAIN.includes('& $Launcher mcp register --instructions'));
  assert.ok(!/Get-Command claude[^\n]*\{\s*\n\s*& \$Launcher mcp register/.test(MAIN), 'mcp register does not depend on finding a client');
  // Both commands of CONTRACTS I. The texts are \u escapes; the command words are ASCII.
  const hint = MAIN.slice(MAIN.indexOf('if ($adminMissing) {'));
  assert.match(hint, /\$run \+ \(T ' init /);
  assert.match(hint, /\$run \+ \(T ' machine admin-key --all /);
});

test('I9 / I10: shortcut icon, account check, ASCII launcher', () => {
  assert.ok(MAIN.includes("$ico = Join-Path $AppDir 'desktop\\bunshin.ico'"));
  assert.ok(MAIN.includes("if (Test-Path -LiteralPath $ico) { $lnk.IconLocation = $ico + ',0' }"));
  assert.ok(TEXT.build.includes("'--write-icon'"));
  assert.ok(/Write-Output \$exePath\nexit 0\n$/.test(TEXT.build), 'build.ps1 still ends by printing the exe path');
  assert.match(INSTALL, /\[switch\] \$AsCurrentAccount\b/);
  assert.match(MAIN, /if \(\$firstInstall -and -not \$AsCurrentAccount\) \{\s*throw /);
  assert.ok(MAIN.includes('[IO.File]::WriteAllText($Launcher, $cmdText + "`r`n", [Text.Encoding]::ASCII)'));
  assert.ok(!INSTALL.includes('OEMCodePage'));
  assert.ok(functionBody(INSTALL, 'Get-AsciiPath').includes('ShortPath'));
});

test('round 2: nothing reaches ROOT from %TEMP%; the work directory lives in the closed ROOT', () => {
  // $Tmp is a child of ROOT, created only after ROOT (and its fixed children) were closed, so
  // downloads cannot be swapped after their check and unpacked trees carry ROOT's ACL.
  assert.match(INSTALL, /\n {2}\$Tmp = Join-Path \$Root \('tmp-install-'/);
  const close = MAIN.indexOf("Close-Dir $BinDir 'root'");
  const made = MAIN.indexOf('New-Item -ItemType Directory -Force -Path $Tmp');
  assert.ok(close > 0 && made > close, '$Tmp is created after the install directories are closed');
  assert.equal(INSTALL.split('New-Item -ItemType Directory -Force -Path $Tmp').length, 2, '$Tmp is created in one place');
  const firstUse = lex(MAIN).code.search(/\$Tmp\b/);
  assert.ok(firstUse >= made, 'nothing is put into $Tmp before it exists');
  // %TEMP% appears only on the non-elevated side (the copy of this script for the relaunch).
  const code = lex(INSTALL).code;
  const temps = [...code.matchAll(/\$env:TEMP\b|GetTempPath|GetTempFileName/gi)].map((m) => m.index);
  const elevated = functionBody(INSTALL, 'Invoke-Elevated');
  const elevatedAt = INSTALL.indexOf(elevated);
  for (const at of temps) assert.ok(at > elevatedAt && at < elevatedAt + elevated.length, `%TEMP% used outside Invoke-Elevated at offset ${at}`);
  // Every rename into ROOT comes from ROOT itself (node.new from $Tmp, app.new is copied, not renamed).
  for (const line of INSTALL.split('\n')) {
    if (!/\bMove-Item\b|\[IO\.(Directory|File)\]::Move\(/.test(lex(line).code)) continue;
    assert.ok(!/TEMP|GetTemp/i.test(line), `move from the temp folder: ${line.trim()}`);
  }
  const node = functionBody(INSTALL, 'Install-PrivateNode');
  assert.ok(node.includes('$zip = Join-Path $Tmp $file'), 'the Node archive is downloaded into $Tmp');
  assert.ok(node.includes("Expand-Tar $zip (Join-Path $Tmp 'node')"));
  assert.ok(node.indexOf("Move-Item -LiteralPath (Join-Path (Join-Path $Tmp 'node')") < node.indexOf("Get-NodeVersion (Join-Path $newNode 'node.exe')"));
  // A leftover work directory is bunshin's own: -Repair checks it like the program files, the
  // uninstaller removes it.
  assert.ok(functionBody(INSTALL, 'Repair-Root').includes("'^(?i)tmp-install-[0-9a-f]+$'"));
  assert.match(UNINSTALL, /\$KnownLeftover = '[^'\n]*\|tmp-install-\[0-9a-f\]\+\|/);
  assert.match(UNINSTALL, /\$KnownLeftover = '[^'\n]*\|engine\\\.staging-\[0-9a-f\]\+\|/);
  // Same for the work directory of an elevated `bunshin update` (src/ops/update.js unpacks into
  // ROOT\tmp-update-<6 chars of fs.mkdtemp>, never into %TEMP%).
  assert.ok(functionBody(INSTALL, 'Repair-Root').includes("'^(?i)tmp-update-[0-9a-z]+$'"));
  const leftover = new RegExp(/\$KnownLeftover = '([^'\n]*)'/.exec(UNINSTALL)[1]);
  assert.ok(leftover.test('tmp-update-a1b2c3'), 'uninstall.ps1 lowercases the name before matching');
  assert.ok(!leftover.test('tmp-update-'));
  assert.match(read('src/ops/update.js'), /fs\.mkdtempSync\(windows \? path\.join\(root, 'tmp-update-'\)/);
});

test('install.ps1 records the run level it applied where the gate looks for it (desktop-run-level.json)', () => {
  // src/gate/manage.js re-applies a stored desktopElevated value only when this record is
  // missing or names the other value; the installer writes it after a successful
  // set-run-level.ps1, BOM-free (JSON.parse rejects a BOM), next to gate.json.
  assert.match(read('src/gate/manage.js'), /const RUN_LEVEL_FILE = 'desktop-run-level\.json';/);
  const i = INSTALL.indexOf("'desktop-run-level.json'");
  assert.ok(i > 0);
  const ok = INSTALL.lastIndexOf('if ($res -and $res.ok) {', i);
  assert.ok(ok > 0 && INSTALL.indexOf('} else {', ok) > i, 'only after the script reported success');
  const line = INSTALL.slice(INSTALL.lastIndexOf('\n', i), INSTALL.indexOf('\n', i));
  assert.match(line, /Write-Utf8 \(Join-Path \$DataDir 'desktop-run-level\.json'\)/);
  assert.match(INSTALL.slice(ok, i), /\$applied = @\{ elevated = \$elevatedHelper; at = /);
});

test('round 2: -Repair never walks or resets a tree another account can still change', () => {
  const repair = functionBody(INSTALL, 'Repair-Root');
  // A program directory is deleted in place only when Get-TreeProblem found nothing; otherwise
  // it goes aside in one rename.
  const removes = [...repair.matchAll(/Remove-Tree \$c\.FullName/g)];
  assert.equal(removes.length, 1);
  const before = repair.slice(0, removes[0].index);
  assert.ok(/\$why = Get-TreeProblem \$c \$role\s*if \(-not \$why\) \{\s*try \{ $/m.test(before), 'Remove-Tree only after a clean Get-TreeProblem');
  assert.match(repair, /Move-Aside \$c\.FullName \$n\s*\}/);
  // Get-TreeProblem: owner SYSTEM / Administrators only, no link, nobody else may write, every entry.
  const tree = functionBody(INSTALL, 'Get-TreeProblem');
  assert.ok(tree.includes('Get-EntryProblem $item $role $true'));
  assert.ok(tree.includes("Get-TreeProblem $c 'child'"));
  assert.ok(!/Remove|Delete|icacls|takeown|Set-Acl|SetAccessControl/i.test(lex(tree).code), 'the check only reads');
  const entry = functionBody(INSTALL, 'Get-EntryProblem');
  assert.ok(entry.includes('if ($adminOwner -and @($SidSystem, $SidAdmins) -notcontains $owner)'));
  // Move-Aside: a single rename, nothing below it is opened.
  const aside = lex(functionBody(INSTALL, 'Move-Aside')).code;
  assert.ok(/\[IO\.Directory\]::Move\(\$path, \$dest\)/.test(aside) && /\[IO\.File\]::Move\(\$path, \$dest\)/.test(aside));
  assert.ok(!/Get-ChildItem|Remove-|icacls|takeown|::Delete/i.test(aside));
  // No recursive icacls / takeown anywhere in -Repair; data entries are reset one at a time,
  // children before their parent.
  for (const fn of ['Repair-Root', 'Repair-DataDir', 'Take-Over', 'Get-DataWriters']) {
    const body = lex(functionBody(INSTALL, fn)).code;
    assert.ok(!/'\/T'|\s\/T\b|'\/R'|\s\/R\b/.test(body), `${fn}: no recursive icacls / takeown`);
  }
  const data = functionBody(INSTALL, 'Repair-DataDir');
  assert.ok(data.indexOf('Repair-DataDir $c.FullName $name $admins') < data.indexOf('Take-Over $c.FullName'), 'children first, then the entry itself');
  assert.ok(data.includes('$acl.GetAccessRules($true, $false, [Security.Principal.SecurityIdentifier])'), 'explicit entries are looked at');
  assert.ok(/if \(\$open\) \{ Move-Aside \$c\.FullName \$name; continue \}/.test(data), 'an entry someone else may write is moved aside');
});

test('round 2 (I1): when others could change the gate data, -Repair keeps none of it', () => {
  const repair = functionBody(INSTALL, 'Repair-Root');
  // Judged before ROOT is closed (closing changes what data inherits).
  const judged = repair.indexOf('$writers = Get-DataWriters $admins');
  assert.ok(judged > 0 && judged < repair.indexOf('takeown.exe /F $Root'), 'Get-DataWriters runs before ROOT is taken over');
  assert.match(repair, /if \(\$writers\.Count -gt 0\) \{[\s\S]*?Warn \([^\n]*\$writers -join[^\n]*\n\s*Move-Aside \$DataDir 'data'\s*\} else \{/);
  const writers = functionBody(INSTALL, 'Get-DataWriters');
  assert.ok(writers.includes('GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])'), 'own and inherited entries');
  assert.ok(writers.includes('0x100C0000'), 'WRITE_DAC / WRITE_OWNER / GENERIC_ALL count');
  assert.ok(writers.includes('[Security.AccessControl.InheritanceFlags]::ObjectInherit'), 'write that reaches the files counts');
  assert.ok(writers.includes('$admins -notcontains $owner'), 'a data directory owned by someone else counts');
  // The texts say what happens (decoded).
  const T = (s) => s.replace(/\\u([0-9a-f]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
  assert.match(T(repair), /重新配对/);
  assert.match(T(MAIN), /加上 -Repair（[^）]*只移到一边、不删除[^）]*重新配对）/);
});

test('round 3: an install directory that appears while the installer creates it is checked, not adopted', () => {
  // Close-Dir knows whether it made the directory: New-ClosedDir renames a closed directory into
  // place, and that rename fails when anything is there by then. Anything else is checked like an
  // existing ROOT before it is taken over.
  const fresh = functionBody(INSTALL, 'New-ClosedDir');
  assert.match(fresh, /\$fresh = Join-Path \(Split-Path -Parent \$dir\) \(\(Split-Path -Leaf \$dir\) \+ '\.new-' \+ \[Guid\]::NewGuid\(\)\.ToString\('N'\)\)/);
  assert.ok(!/CreateDirectory\(\$dir\b/.test(fresh) && !/-Path \$dir\b/.test(fresh), 'nothing is created at $dir itself');
  assert.ok(!/New-Item[^\n]*-Force/.test(fresh), 'no New-Item -Force: an existing directory is never silently reused');
  assert.ok(fresh.includes('return $moved'));
  assert.match(fresh, /finally \{\s*if \(-not \$moved\) \{ try \{ \[IO\.Directory\]::Delete\(\$fresh, \$false\) \} catch \{ \} \}/);
  // A failed rename is "something is there" only when something is there; then Close-Dir checks it.
  assert.ok(fresh.includes('if (-not (Test-Path -LiteralPath $dir) -and -not (Get-Item -LiteralPath $dir -Force -ErrorAction SilentlyContinue)) { throw }'));

  const close = functionBody(INSTALL, 'Close-Dir');
  assert.match(close, /if \(-not \(Test-Path -LiteralPath \$dir\)\) \{\s*if \(New-ClosedDir \$dir \$kind\) \{ return \}\s*\}/);
  assert.ok(!/CreateDirectory|New-Item/.test(lex(close).code), 'Close-Dir never creates a directory itself');
  const check = close.indexOf('if ($dir -eq $Root) { $problem = Get-RootProblem } else { $problem = Get-EntryProblem $item $kind }');
  const refuse = close.indexOf('if ($problem) {');
  const owner = close.indexOf("Invoke-Icacls @($dir, '/setowner'");
  assert.ok(check > 0 && refuse > check && owner > refuse, 'checked and refused before the owner or ACL is touched');
  assert.match(close.slice(refuse, owner), /^if \(\$problem\) \{\s*throw /);

  // The whole DACL is replaced (icacls /grant:r would keep explicit entries for other accounts).
  const set = functionBody(INSTALL, 'Set-DirAcl');
  assert.ok(set.includes('$sec = New-DirSecurity $kind $false'));
  assert.ok(set.includes('[IO.Directory]::SetAccessControl($dir, $sec)'));
  assert.ok(set.includes('[IO.FileSystemAclExtensions]::SetAccessControl((New-Object IO.DirectoryInfo($dir)), $sec)'));
  assert.ok(!/catch/.test(lex(set).code), 'a failure to set the ACL is not swallowed');

  // Step 1 checks ROOT again once all four directories are closed, before anything is put in it.
  const last = MAIN.indexOf("Close-Dir $BinDir 'root'");
  const recheck = MAIN.indexOf('$problem = Get-RootProblem', last);
  const tmp = MAIN.indexOf('New-Item -ItemType Directory -Force -Path $Tmp');
  assert.ok(last > 0 && recheck > last && tmp > recheck, 'Get-RootProblem runs after the last Close-Dir and before $Tmp');
  assert.match(MAIN.slice(recheck, tmp), /\$problem = Get-RootProblem\s*if \(\$problem\) \{ throw /);
});

test('round 3: the helper task stays with the person at the desktop when their SID cannot be found', () => {
  // No silent switch to the elevating account: only "nobody at the console" falls back to it.
  assert.ok(!/if \(-not \$userSid\) \{ \$consoleUser = \$me/.test(MAIN));
  assert.match(MAIN, /if \(\$consoleUser\) \{[^]*?\$userSid = Get-ConsoleUserSid \$consoleUser\s*\} else \{[^]*?\$consoleUser = \$me\s*\$userSid = \$MeSid\s*\}/);
  // Unknown SID: warned, and the account check compares the names.
  assert.ok(MAIN.includes('if ($userSid) { $otherAccount = $userSid -ne $MeSid } else { $otherAccount = $consoleUser -ine $me }'));
  assert.match(MAIN, /if \(-not \$userSid\) \{\s*Warn /);
  assert.ok(MAIN.includes('if ($otherAccount) {'));
  assert.ok(!MAIN.includes('if ($userSid -ne $MeSid)'));
  // The other way to the SID: the owner of the console user's explorer.exe.
  const sid = functionBody(INSTALL, 'Get-ConsoleUserSid');
  assert.ok(sid.includes('$sid = Get-AccountSid $account'));
  assert.ok(sid.includes(`Get-CimInstance -ClassName Win32_Process -Filter "Name = 'explorer.exe'"`));
  assert.ok(sid.includes('-ine $account') && sid.includes('-MethodName GetOwnerSid'));
  // The task: the console user (by SID only when the name does not translate but the SID is known).
  assert.ok(MAIN.includes('$taskUser = $consoleUser'));
  assert.ok(MAIN.includes('if ($userSid -and -not (Get-AccountSid $consoleUser)) { $taskUser = $userSid }'));
  assert.ok(MAIN.includes('New-ScheduledTaskTrigger -AtLogOn -User $taskUser'));
  assert.ok(MAIN.includes('New-ScheduledTaskPrincipal -UserId $taskUser -LogonType Interactive'));
  // A task that cannot be registered for that account is reported, never registered for another.
  assert.match(MAIN, /try \{\s*Register-ScheduledTask [^\n]*-ErrorAction Stop \| Out-Null\s*\$registered = \$true\s*\} catch \{[^}]*Warn /);
  assert.ok(MAIN.includes('if ($helperOk -and $registered) {'));
  assert.ok(MAIN.includes('} elseif (-not $helperOk) {'));
});

test('round 3: uninstall.ps1 knows every leftover src/ops creates under ROOT', () => {
  const leftover = new RegExp(/\$KnownLeftover = '([^'\n]*)'/.exec(UNINSTALL)[1], 'i');
  // Each name, as its source writes it (the source is checked too, so a rename there shows up here).
  const bundle = read('src/ops/bundle.js');
  const engine = read('src/ops/engine-install.js');
  const update = read('src/ops/update.js');
  assert.ok(bundle.includes("path.join(root, 'app.new')"));
  assert.ok(bundle.includes("path.join(root, 'app.prev.old')"));
  assert.ok(bundle.includes('path.join(root, `app.swap-${process.pid}`)'));
  assert.ok(engine.includes('`${target}.old-${crypto.randomBytes(4).toString(\'hex\')}`'));
  assert.ok(engine.includes('`${target}.staging-${crypto.randomBytes(4).toString(\'hex\')}`'));
  assert.ok(update.includes("path.join(root, 'tmp-update-')"));
  // ROOT/update.lock and the name a stale one is moved to (src/ops/lockfile.js).
  assert.ok(update.includes("path.join(root, 'update.lock')"));
  assert.ok(read('src/ops/lockfile.js').includes("`${file.replace(/\\.lock$/, '')}.stale-${crypto.randomBytes(6).toString('hex')}.lock`"));
  for (const name of ['app.new', 'app.prev.old', 'app.swap-1234', 'tmp-update-a1B2c3', 'engine.old-0a1b2c3d', 'engine.staging-0a1b2c3d', 'tmp-install-0a1b2c', 'node.new', 'node.old-20260101120000', 'app.prev-20260101120000', `data.new-${'0123456789abcdef'.repeat(2)}`, `run.new-${'a'.repeat(32)}`, 'update.lock', 'update.stale-0a1b2c3d4e5f.lock', 'update.takeover.lock', 'update.takeover.stale-0a1b2c3d4e5f.lock']) {
    assert.ok(leftover.test(name), `uninstall.ps1 removes ${name}`);
  }
  for (const name of ['app.swap-', 'app.swap-12a', 'alice', 'app.swap-1234.txt', 'data', 'data.new-1234', 'alice.new-' + 'a'.repeat(32), 'update.lock.txt', 'update.stale-.lock', 'notes-update.lock', 'update.takeover.lock.txt', 'update.stale-0a1b.takeover.lock']) assert.ok(!leftover.test(name), `not a leftover: ${name}`);
  // New-ClosedDir's temporary name next to the directory it makes.
  assert.ok(functionBody(INSTALL, 'New-ClosedDir').includes("'.new-' + [Guid]::NewGuid().ToString('N')"));
  // install.ps1 -Repair treats the same names as bunshin's own.
  const repair = functionBody(INSTALL, 'Repair-Root');
  const own = (n) => /^(?:app|node|engine)(?:[.-].*)?$/i.test(n) || /^tmp-install-[0-9a-f]+$/i.test(n) || /^tmp-update-[0-9a-z]+$/i.test(n) || /^update(\.takeover)?(\.stale-[0-9a-f]+)?\.lock$/i.test(n);
  assert.ok(repair.includes("$n -match '^(?i)(app|node|engine)([.-].*)?$'"));
  assert.ok(repair.includes("$n -match '^(?i)update(\\.takeover)?(\\.stale-[0-9a-f]+)?\\.lock$'"), '-Repair knows the update lock and its takeover guard');
  for (const name of ['app.swap-1234', 'app.new', 'app.prev.old', 'engine.old-0a1b2c3d', 'engine.staging-0a1b2c3d', 'tmp-update-a1b2c3', 'update.lock', 'UPDATE.STALE-0a1b2c3d4e5f.lock', 'update.takeover.lock', 'update.takeover.stale-0a1b2c3d4e5f.lock']) assert.ok(own(name), name);
  assert.ok(!own('update.lock.bak'));
});

test('integration 3: install.ps1 holds ROOT\\update.lock like `bunshin update`, from the closed ROOT to the end', () => {
  // Same file and format as src/ops/update.js / lockfile.js: the pid on the first line, 'wx'-like create.
  assert.ok(INSTALL.includes("$UpdateLock = Join-Path $Root 'update.lock'"));
  const lock = functionBody(INSTALL, 'Lock-Update');
  assert.ok(functionBody(INSTALL, 'New-LockFile').includes('[IO.FileMode]::CreateNew'), 'never opens an existing lock');
  assert.ok(lock.includes('New-LockFile $UpdateLock (([string] $PID) + "`n")'));
  const same = functionBody(INSTALL, 'Remove-LockIfSame');
  assert.ok(same.includes("($file -replace '\\.lock$', '') + '.stale-' + [Guid]::NewGuid().ToString('N').Substring(0, 12) + '.lock'"), 'a stale lock is moved aside under the name uninstall/-Repair know');
  assert.ok(same.includes('[IO.File]::Move($aside, $file)'), 'a lock moved by mistake is put back');
  const owner = functionBody(INSTALL, 'Get-LockOwner');
  assert.ok(owner.includes('7200000'), 'stale after 2 h like UPDATE_LOCK_STALE_MS');
  assert.ok(owner.includes('10000'), 'an empty lock is being written for 10 s like FRESH_EMPTY_MS');
  assert.ok(owner.includes('Get-Process -Id $owner'));
  assert.ok(!/\$pid\b/.test(lex(owner).code.replace(/\$PID\b/g, '')), 'no local variable named $pid (it is the read-only $PID)');
  // Taken after ROOT is closed and checked once more, before anything is unpacked or replaced.
  const at = MAIN.indexOf('    Lock-Update\n');
  assert.ok(at > MAIN.indexOf('$problem = Get-RootProblem\n    if ($problem) { throw ((T') && at < MAIN.indexOf('New-Item -ItemType Directory -Force -Path $Tmp'));
  assert.ok(at < MAIN.indexOf('Stop-Helper'));
  // Released in the outer finally, only while it is still this run's.
  const fin = INSTALL.slice(INSTALL.lastIndexOf('} finally {'));
  assert.ok(fin.includes('Unlock-Update'));
  assert.ok(functionBody(INSTALL, 'Unlock-Update').includes('if ($first -eq ([string] $PID)) { [IO.File]::Delete($UpdateLock) }'));
});

test('round 4: install.ps1 replaces a stale update.lock only while holding the takeover guard (NEW-lockfile-stale-takeover-3way)', () => {
  // Same guard file as src/ops/lockfile.js takeoverGuardFile(): ROOT\\update.takeover.lock.
  assert.ok(read('src/ops/lockfile.js').includes("return `${file.replace(/\\.lock$/, '')}.takeover.lock`;"));
  assert.ok(INSTALL.includes("$TakeoverGuard = Join-Path $Root 'update.takeover.lock'"));
  const lock = functionBody(INSTALL, 'Lock-Update');
  const code = lex(lock).code;
  // The guard is created with CreateNew (New-LockFile) and taken before anything moves the lock;
  // Lock-Update itself never moves or deletes update.lock: only Remove-LockIfSame, under the guard.
  const enter = functionBody(INSTALL, 'Enter-TakeoverGuard');
  assert.ok(enter.includes('New-LockFile $TakeoverGuard $mine'));
  assert.ok(enter.includes('Get-LockOwner $TakeoverGuard 10000'), 'a guard is stale after 10 s like GUARD_STALE_MS');
  assert.ok(enter.includes('Remove-LockIfSame $TakeoverGuard $ident'), 'a stale guard is removed by identity');
  assert.ok(!/\[IO\.File\]::(Move|Delete)|Remove-Item|Move-Item/.test(code), 'no direct move/delete of the lock in Lock-Update');
  const g = code.indexOf('$guard = Enter-TakeoverGuard');
  const rm = code.indexOf('Remove-LockIfSame $UpdateLock $ident');
  assert.ok(g > 0 && rm > g, 'the guard is held before the stale lock is removed');
  assert.ok(code.indexOf('finally { Exit-TakeoverGuard $guard }') > rm, 'released in a finally');
  assert.ok(functionBody(INSTALL, 'Exit-TakeoverGuard').includes('-ceq $mine'), 'released only while it is still ours');
  // Identity as lockfile.js identityOf: times, length and content, compared case-sensitively.
  const ident = functionBody(INSTALL, 'Get-LockIdentity');
  for (const part of ['CreationTimeUtc', 'LastWriteTimeUtc', 'Length', 'ReadAllText']) assert.ok(ident.includes(part), part);
  assert.ok(functionBody(INSTALL, 'Remove-LockIfSame').includes('-cne $ident'));
  // A live guard: wait (bounded) and look again, then report another update with owner '?'.
  assert.ok(lock.includes("if ((Get-Date) -ge $deadline) { throw (& $busy '?') }"));
  assert.ok(lock.includes('$deadline = (Get-Date).AddMilliseconds(2000)'));
  // Leftovers of a killed process: uninstall.ps1 and -Repair know the guard and its stale names.
  const leftover = new RegExp(/\$KnownLeftover = '([^'\n]*)'/.exec(UNINSTALL)[1], 'i');
  for (const n of ['update.takeover.lock', 'update.takeover.stale-00ff00ff00ff.lock']) assert.ok(leftover.test(n), n);
});

test('integration 3: install.ps1 -ClientOnly ($cl=1) installs only the part that accesses other machines', () => {
  assert.match(INSTALL, /\[switch\] \$ClientOnly,/);
  // the one-line form, read like $c, and passed on to the elevated window as the switch
  assert.ok(MAIN.includes('$clv = Get-Variable -Name cl -ValueOnly -ErrorAction SilentlyContinue'));
  assert.ok(MAIN.includes('$St.code = Invoke-Elevated $pairCode $clientOnly'));
  assert.ok(functionBody(INSTALL, 'Invoke-Elevated').includes("if ($clientOnly) { $a += '-ClientOnly' }"));
  // refused combinations, before elevation and before anything is changed
  const firstChange = MAIN.indexOf("Step (T '1/11");
  for (const need of ['if ($SshPort -gt 0 -or $KeyOnly -or $DesktopElevated -or $BunshinAllowFromGiven) { throw', "if ($kind -ne 'accessor') { throw", "if ($clientOnly -and (Test-Path -LiteralPath (Join-Path $DataDir 'gate.json'))) { throw"]) {
    const i = MAIN.indexOf(need);
    assert.ok(i > 0 && i < firstChange, need);
  }
  assert.ok(MAIN.indexOf("if ($kind -ne 'accessor') { throw") < MAIN.indexOf('Invoke-Elevated $pairCode'), 'a join code is refused before the UAC prompt');
  // nothing of sshd, the firewall, the helper or the gate runs in client-only mode
  const branch = (marker) => {
    const i = MAIN.indexOf(marker);
    assert.ok(i > 0, marker);
    const { code } = lex(MAIN);
    const open = code.indexOf('{', i);
    let depth = 0;
    for (let k = open; k < code.length; k++) {
      if (code[k] === '{') depth++;
      else if (code[k] === '}' && --depth === 0) return MAIN.slice(open, k + 1);
    }
    return '';
  };
  const s2 = MAIN.indexOf('# --- 2. OpenSSH server (3. firewall)');
  const s4 = MAIN.indexOf('# --- 4. Node.js');
  const gated = MAIN.slice(MAIN.indexOf('} else {', s2), s4);
  for (const need of ['Add-WindowsCapability', 'Set-Service', 'Start-Service', 'New-NetFirewallRule', 'Set-NetFirewallRule', '$state.sshd.statusBefore = $before']) {
    assert.ok(gated.includes(need), need);
    assert.ok(MAIN.indexOf(need) > s2 && MAIN.lastIndexOf(need) < s4, `${need} only in the full-install branch`);
  }
  assert.ok(branch('if ($clientOnly) {\n      Step (T').length > 0);
  const step7 = MAIN.slice(MAIN.indexOf("Step (T '7/11"), MAIN.indexOf("Step (T '8/11"));
  assert.ok(step7.indexOf('if ($clientOnly) {') < step7.indexOf('Register-ScheduledTask'));
  assert.ok(step7.indexOf('} else {') < step7.indexOf('desktop\\build.ps1'));
  const step9 = MAIN.slice(MAIN.indexOf("Step (T '9/11"), MAIN.indexOf("Step (T '10/11"));
  const gate = branch('# The gate role and this machine as its own entry: only for a full install.');
  for (const need of ["@('gate', 'init')", '& $Launcher gate sync', 'init --self', 'desktopElevated']) assert.ok(gate.includes(need), need);
  assert.ok(step9.indexOf("Invoke-Native 'bunshin init' { & $Launcher @initArgs }") < step9.indexOf('if (-not $clientOnly) {\n      $gateArgs'), 'the client keys are made in both modes');
  assert.ok(branch("    if (-not $clientOnly) {\n      $adminKeys").includes('authorizedKeysCreated'));
  // the record: the flag while client-only, dropped by the first full install, which records sshd
  assert.ok(MAIN.includes('if ($clientOnly) { $state.clientOnly = $true }'));
  assert.ok(gated.includes("if ($state.ContainsKey('clientOnly')) { $state.Remove('clientOnly') }"));
  // pairing code kind: base64url JSON with k:'a' for accessor codes (src/core/pairing.js)
  const kind = functionBody(INSTALL, 'Get-CodeKind');
  assert.ok(kind.includes("StartsWith('bunshin1.')") && kind.includes(".Replace('-', '+').Replace('_', '/')") && kind.includes("if ($o.k -eq 'a') { return 'accessor' }"));
  assert.ok(read('src/core/pairing.js').includes("export const CODE_PREFIX = 'bunshin1.';"));
  assert.ok(read('src/core/pairing.js').includes("const kind = obj.k === 'a' ? 'accessor' : 'join';"));
  // the uninstallers know the flag
  assert.ok(UNINSTALL.includes('if ($state -and $state.clientOnly -eq $true) { $clientOnly = $true }'));
  assert.ok(read('src/ops/uninstall.js').includes("state?.clientOnly !== true"));
});

test('round 4: the re-own in step 1 follows what was actually taken over, also a ROOT that appeared during Close-Dir', () => {
  // The flag lives in $St (shared with the functions, like $St.aside) and starts off.
  assert.match(INSTALL, /\$St = @\{[^\n]*\breown = \$false \}/);
  const owner = functionBody(INSTALL, 'Get-OwnerSid');
  assert.match(owner, /try \{ return \[string\] \(Get-Acl -LiteralPath \$path\)\.GetOwner\(\[Security\.Principal\.SecurityIdentifier\]\)\.Value \} catch \{ return '' \}/, "an owner that cannot be read is '' (= not an administrator: re-owned)");

  // Close-Dir: every directory it adopts, i.e. every path that does not end in "New-ClosedDir made
  // it", sets the flag when its owner is not SYSTEM / Administrators. That includes a ROOT that was
  // missing at the first look and appeared while New-ClosedDir ran (New-ClosedDir returns $false).
  const close = functionBody(INSTALL, 'Close-Dir');
  const made = close.indexOf('if (New-ClosedDir $dir $kind) { return }');
  const refuse = close.indexOf('if ($problem) {');
  const flag = close.indexOf('if (@($SidSystem, $SidAdmins) -notcontains (Get-OwnerSid $dir)) { $St.reown = $true }');
  const setOwner = close.indexOf("Invoke-Icacls @($dir, '/setowner', ('*' + $SidAdmins), '/Q')");
  assert.ok(made > 0 && refuse > made && flag > refuse && setOwner > flag, 'the owner found is recorded after the checks and before it is replaced');
  const between = lex(close.slice(made + 'if (New-ClosedDir $dir $kind) { return }'.length, flag)).code;
  assert.ok(!/\breturn\b/.test(between), 'no way out between "not made here" and the flag except a refusal (throw)');

  // Main: no decision from the first look alone any more.
  assert.ok(!/\$ownerBefore\b/.test(INSTALL), '$ownerBefore is gone');
  const step1 = MAIN.slice(MAIN.indexOf("Step (T '1/11"), MAIN.indexOf("Step (T '2/11"));
  const look = step1.indexOf('if (Test-Path -LiteralPath $Root) {');
  const lookFlag = step1.indexOf('if (@($SidSystem, $SidAdmins) -notcontains (Get-OwnerSid $Root)) { $St.reown = $true }');
  const firstClose = step1.indexOf("Close-Dir $Root 'root'");
  const lastClose = step1.indexOf("Close-Dir $BinDir 'root'");
  const tmp = step1.indexOf('New-Item -ItemType Directory -Force -Path $Tmp');
  const kids = step1.indexOf('$reownKids = @(Get-ChildItem -LiteralPath $Root -Force | Where-Object {');
  const kidFlag = step1.indexOf('if (@($SidSystem, $SidAdmins) -notcontains (Get-OwnerSid $c.FullName)) { $St.reown = $true }');
  const gate = step1.indexOf('if ($St.reown) {');
  const reown = step1.indexOf("Invoke-IcaclsSoft @($c.FullName, '/setowner', ('*' + $SidAdmins), '/T', '/C', '/Q')");
  assert.ok(look > 0 && lookFlag > look && firstClose > lookFlag, 'ROOT as found at the first look (an install owned by the administrator account) sets the flag');
  assert.ok(lastClose > firstClose && tmp > lastClose && kids > tmp && kidFlag > kids && gate > kidFlag && reown > gate, 'decided after all four Close-Dir calls, with the direct children of ROOT as they are now');
  // The re-own is gated by the flag alone and walks the same list.
  const gated = step1.slice(gate, step1.indexOf('}', reown) + 1);
  assert.match(gated, /^if \(\$St\.reown\) \{\s*foreach \(\$c in \$reownKids\) \{ Invoke-IcaclsSoft /);
  // run keeps what Users created in it; an earlier -Repair's aside directory is not walked.
  const filter = step1.slice(kids, step1.indexOf('\n', kids));
  assert.ok(filter.includes("$_.Name -ine 'run'") && filter.includes("$_.Name -notmatch '^untrusted-\\d+$'"), filter);
  // Nothing resets the flag.
  for (const m of INSTALL.matchAll(/\$St\.reown = (\$\w+)/g)) assert.equal(m[1], '$true');

  // The smoke test checks the result on a real machine: every entry below ROOT except run.
  const smoke = TEXT.smoke;
  assert.ok(smoke.includes("Check 'everything below ROOT (except run) is owned by SYSTEM or Administrators'"));
  assert.ok(smoke.includes("-not ($e.Attributes -band [IO.FileAttributes]::ReparsePoint)"), 'the smoke walk does not follow links');
});
