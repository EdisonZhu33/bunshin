// Windows-only self-test for desktop/BunshinDesktop.cs. Compiled into the same assembly as the
// helper; shows no window, sends no input and does not touch the clipboard.
// With --ui it also opens one confirm dialog for a few seconds and checks that nothing but a
// real mouse click can approve it (do not click it; it closes by itself). That part posts
// window messages to the dialog's own buttons and needs an interactive desktop session.
//
// Build and run (Windows PowerShell 5.1, from the repo root):
//   powershell -NoProfile -ExecutionPolicy Bypass -File desktop\build.ps1 -OutDir $env:TEMP\bunshin-selftest `
//     -Name selftest.exe -Target exe -Main Bunshin.Desktop.Tests.SelfTest -Extra test\desktop\SelfTest.cs
//   & $env:TEMP\bunshin-selftest\selftest.exe [WORKDIR] [--ui]
// Exit code = number of failures. Run it once non-elevated (rendezvous ACL checks) and,
// optionally, once elevated. It takes about a minute (the run lifetime checks wait for
// programs that are left running on purpose). C# 5 only.

using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Windows.Forms;

namespace Bunshin.Desktop.Tests
{
    internal static class SelfTest
    {
        static int passed, failed;
        static string workDir;

        [STAThread]
        static int Main(string[] args)
        {
            Console.OutputEncoding = new UTF8Encoding(false);
            bool withUi = false;
            string dirArg = null;
            foreach (string a in args)
            {
                if (a == "--ui") withUi = true;
                else if (dirArg == null) dirArg = a;
            }
            workDir = dirArg != null ? Path.GetFullPath(dirArg) : Path.Combine(Path.GetTempPath(), "bunshin-selftest-" + Guid.NewGuid().ToString("N").Substring(0, 8));
            Directory.CreateDirectory(workDir);
            Console.WriteLine("work dir: " + workDir + ", elevated: " + IsElevated() + ", session: " + Process.GetCurrentProcess().SessionId + ", ANSI code page: " + Encoding.Default.CodePage);

            Section("json", JsonTests);
            Section("options", OptionsTests);
            Section("keys", KeyTests);
            Section("normalize", NormalizeTests);
            Section("image mapping", MappingTests);
            Section("line reader", LineReaderTests);
            Section("runner", RunnerTests);
            Section("output decoding", DecodeTests);
            Section("run lifetime", LifetimeTests);
            Section("input budget", BudgetTests);
            Section("ping", PingTests);
            Section("rendezvous", RendezvousTests);
            Section("ui objects", UiObjectTests);
            Section("pointer moved by hand", PointerTests);
            Section("icon file", IconTests);
            Section("screens (read-only)", ScreenInfo);
            if (withUi) Section("confirm guard (shows a dialog)", ConfirmGuardTests);
            else Console.WriteLine("== confirm guard: skipped (run with --ui on an interactive desktop; it shows a dialog for a few seconds)");

            Console.WriteLine();
            Console.WriteLine(passed + " passed, " + failed + " failed");
            return failed;
        }

        static void Section(string name, Action body)
        {
            Console.WriteLine("== " + name);
            try { body(); }
            catch (Exception e) { Fail(name + " threw " + e.GetType().Name + ": " + e.Message); }
        }

        static void Ok(string name, bool ok, string detail)
        {
            if (ok) { passed++; Console.WriteLine("  ok   " + name); }
            else Fail(name + (detail != null ? " -- " + detail : ""));
        }

        static void Ok(string name, bool ok) { Ok(name, ok, null); }

        static void Fail(string what)
        {
            failed++;
            Console.WriteLine("  FAIL " + what);
        }

        static void Eq(string name, object expected, object actual)
        {
            Ok(name, object.Equals(expected, actual), "expected <" + expected + "> got <" + actual + ">");
        }

        static void Throws<T>(string name, Action a) where T : Exception
        {
            try
            {
                a();
                Fail(name + " -- no exception");
            }
            catch (T e)
            {
                passed++;
                Console.WriteLine("  ok   " + name + " (" + e.Message + ")");
            }
            catch (Exception e) { Fail(name + " -- wrong exception " + e.GetType().Name + ": " + e.Message); }
        }

        static bool IsElevated()
        {
            using (WindowsIdentity id = WindowsIdentity.GetCurrent())
                return new WindowsPrincipal(id).IsInRole(WindowsBuiltInRole.Administrator);
        }

        static string Join(List<ushort> l)
        {
            List<string> s = new List<string>();
            foreach (ushort v in l) s.Add("0x" + v.ToString("X2"));
            return string.Join(",", s.ToArray());
        }

        // ---------------------------------------------------------------------------------

        static void JsonTests()
        {
            Eq("AsciiSafe escapes non-ASCII", "a\\u4e2db\\u00e9", Json.AsciiSafe("a\u4e2db\u00e9"));
            Dictionary<string, object> d = new Dictionary<string, object>();
            d["text"] = "\u4e2d\u6587 \"q\" \\ \n";
            d["n"] = 5;
            d["b"] = true;
            d["nil"] = null;
            string s = Json.Serialize(d);
            bool ascii = true;
            foreach (char c in s) if (c > (char)0x7e) ascii = false;
            Ok("Serialize output is ASCII", ascii, s);
            Dictionary<string, object> back = Json.ParseObject(s);
            Ok("round trip", back != null && (string)back["text"] == (string)d["text"] && Json.Int(back, "n", 0) == 5 && Json.Bool(back, "b", false), s);
            Ok("ParseObject rejects non-object", Json.ParseObject("[1,2]") == null && Json.ParseObject("nope") == null && Json.ParseObject("") == null);
            Dictionary<string, object> p = Json.ParseObject("{\"a\":1.6,\"s\":\"12\",\"t\":true,\"arr\":[1,2],\"o\":{\"x\":1}}");
            Eq("Int rounds decimals", 2, Json.Int(p, "a", 0));
            Eq("Int parses numeric strings", 12, Json.Int(p, "s", 0));
            Eq("Int ignores bools", 7, Json.Int(p, "t", 7));
            Eq("Arr", 2, Json.Arr(p, "arr").Length);
            Ok("Obj", Json.Obj(p, "o") != null && Json.Obj(p, "a") == null);
            Eq("Str of number", "1.6", Json.Str(p, "a", null));
        }

        static void OptionsTests()
        {
            string savedRun = Environment.GetEnvironmentVariable("BUNSHIN_RUN_DIR");
            string savedRoot = Environment.GetEnvironmentVariable("BUNSHIN_ROOT");
            Environment.SetEnvironmentVariable("BUNSHIN_RUN_DIR", null);
            Environment.SetEnvironmentVariable("BUNSHIN_ROOT", null);
            try
            {
                Options o = Options.Parse(new string[] { "--run-dir", @"C:\x\run", "--no-tray", "--root", @"C:\r" });
                Ok("--run-dir/--root/--no-tray", o.RunDir == @"C:\x\run" && o.Root == @"C:\r" && o.NoTray && !o.OpenUi, o.RunDir + " " + o.Root);
                o = Options.Parse(new string[] { @"--root=C:\r2", "--open-ui" });
                Ok("run dir defaults to ROOT\\run", o.RunDir == @"C:\r2\run" && o.OpenUi, o.RunDir);
                o = Options.Parse(new string[0]);
                Ok("default root is %ProgramData%\\bunshin", o.Root.EndsWith(@"\bunshin", StringComparison.OrdinalIgnoreCase) && o.RunDir.EndsWith(@"\bunshin\run", StringComparison.OrdinalIgnoreCase), o.Root);
                Environment.SetEnvironmentVariable("BUNSHIN_RUN_DIR", @"C:\env\run");
                o = Options.Parse(new string[0]);
                Eq("BUNSHIN_RUN_DIR is honored", @"C:\env\run", o.RunDir);
                Throws<ArgumentException>("unknown option", delegate { Options.Parse(new string[] { "--bogus" }); });
                Throws<ArgumentException>("missing value", delegate { Options.Parse(new string[] { "--root" }); });
                Throws<ArgumentException>("flag with value", delegate { Options.Parse(new string[] { "--no-tray=1" }); });
                o = Options.Parse(new string[] { "--write-icon", @"C:\x\bunshin.ico" });
                Eq("--write-icon", @"C:\x\bunshin.ico", o.WriteIcon);
                Ok("no --write-icon by default", Options.Parse(new string[0]).WriteIcon == null);
                Throws<ArgumentException>("--write-icon needs a file", delegate { Options.Parse(new string[] { "--write-icon" }); });
            }
            finally
            {
                Environment.SetEnvironmentVariable("BUNSHIN_RUN_DIR", savedRun);
                Environment.SetEnvironmentVariable("BUNSHIN_ROOT", savedRoot);
            }
        }

        static void KeyTests()
        {
            Eq("ctrl+shift+esc", "0x11,0x10,0x1B", Join(InputOps.ParseKeys("ctrl+shift+esc")));
            Eq("Ctrl+C (case-insensitive)", "0x11,0x43", Join(InputOps.ParseKeys("Ctrl+C")));
            Eq("win+r", "0x5B,0x52", Join(InputOps.ParseKeys("win+r")));
            Eq("alt+tab", "0x12,0x09", Join(InputOps.ParseKeys("alt+tab")));
            Eq("f12", "0x7B", Join(InputOps.ParseKeys("f12")));
            Eq("F24", "0x87", Join(InputOps.ParseKeys("F24")));
            Eq("ctrl + space (spaces around +)", "0x11,0x20", Join(InputOps.ParseKeys("ctrl + space")));
            Eq("pagedown, 0..9", "0x22,0x30,0x39", Join(InputOps.ParseKeys("pagedown+0+9")));
            List<ushort> plus = InputOps.ParseKeys("ctrl++");
            short scan = Native.VkKeyScan('+');
            Ok("ctrl++ ends with the '+' key", plus[0] == 0x11 && plus[plus.Count - 1] == (ushort)(scan & 0xff), Join(plus));
            Eq("SplitCombo '+'", 1, InputOps.SplitCombo("+").Count);
            Throws<HelperException>("unknown key name", delegate { InputOps.ParseKeys("ctrl+bogus"); });
            Throws<HelperException>("empty keys", delegate { InputOps.ParseKeys("  "); });
            Throws<HelperException>("null keys", delegate { InputOps.ParseKeys(null); });
        }

        static void NormalizeTests()
        {
            int[] sizes = new int[] { 1024, 1366, 1920, 2560, 3440, 3840, 5120, 5760, 7680, 11520 };
            int bad = 0;
            string first = null;
            foreach (int size in sizes)
            {
                int[] offsets = new int[] { 0, 1, 2, size / 3, size / 2, size - 2, size - 1 };
                foreach (int off in offsets)
                {
                    int n = InputOps.Normalize(off, size);
                    long back = ((long)n * size) >> 16;
                    if (n < 0 || n > 65535 || back != off)
                    {
                        bad++;
                        if (first == null) first = "size " + size + " offset " + off + " -> " + n + " -> " + back;
                    }
                }
            }
            Ok("normalized coordinates map back to the same pixel", bad == 0, first);
            Eq("degenerate size", 0, InputOps.Normalize(5, 1));
        }

        static void MappingTests()
        {
            ImageMap m = new ImageMap();
            m.X = -1920; m.Y = 0; m.Width = 3840; m.Height = 2160; m.ImageWidth = 1600; m.ImageHeight = 900;
            m.Scale = 1600.0 / 3840.0;
            Eq("origin", new Point(-1920, 0), Screens.FromImage(0, 0, m));
            Eq("center", new Point(0, 1080), Screens.FromImage(800, 450, m));
            Eq("far edge is clamped inside", new Point(1919, 2159), Screens.FromImage(1600, 900, m));
            Throws<HelperException>("outside the image", delegate { Screens.FromImage(-1, 0, m); });
            Throws<HelperException>("beyond the image", delegate { Screens.FromImage(10, 901, m); });
        }

        sealed class TrickleStream : Stream
        {
            readonly byte[] data;
            int pos;
            internal TrickleStream(byte[] d) { data = d; }
            public override int Read(byte[] buffer, int offset, int count)
            {
                if (pos >= data.Length || count == 0) return 0;
                buffer[offset] = data[pos++];
                return 1;
            }
            public override bool CanRead { get { return true; } }
            public override bool CanSeek { get { return false; } }
            public override bool CanWrite { get { return false; } }
            public override long Length { get { throw new NotSupportedException(); } }
            public override long Position { get { throw new NotSupportedException(); } set { throw new NotSupportedException(); } }
            public override void Flush() { }
            public override long Seek(long o, SeekOrigin s) { throw new NotSupportedException(); }
            public override void SetLength(long v) { throw new NotSupportedException(); }
            public override void Write(byte[] b, int o, int c) { throw new NotSupportedException(); }
        }

        static string ReadAll(LineReader r)
        {
            List<string> lines = new List<string>();
            byte[] l;
            while ((l = r.ReadLine()) != null) lines.Add(Encoding.UTF8.GetString(l));
            return string.Join("|", lines.ToArray());
        }

        static void LineReaderTests()
        {
            byte[] input = Encoding.UTF8.GetBytes("a\r\nb\n\n\u4e2d\nlast");
            Eq("lines (one read)", "a|b||\u4e2d|last", ReadAll(new LineReader(new MemoryStream(input), 100)));
            Eq("lines (byte by byte)", "a|b||\u4e2d|last", ReadAll(new LineReader(new TrickleStream(input), 100)));
            byte[] big = new byte[300000];
            for (int i = 0; i < big.Length; i++) big[i] = (byte)'x';
            Throws<InvalidDataException>("line too long", delegate { new LineReader(new MemoryStream(big), 1000).ReadLine(); });
            Eq("empty stream", null, new LineReader(new MemoryStream(new byte[0]), 10).ReadLine());
        }

        static Dictionary<string, object> RunCmd(string shell, string command, int timeoutMs, string cwd)
        {
            Dictionary<string, object> p = new Dictionary<string, object>();
            p["shell"] = shell;
            p["command"] = command;
            p["timeoutMs"] = timeoutMs;
            if (cwd != null) p["cwd"] = cwd;
            return Runner.Run(p);
        }

        static void RunnerTests()
        {
            Dictionary<string, object> r = RunCmd("powershell", "Write-Output '\u4e2d\u6587 ok'; [Console]::Error.WriteLine('err-line'); Write-Error 'boom'; exit 3", 60000, null);
            string so = (string)r["stdout"], se = (string)r["stderr"];
            Eq("powershell exit code", 3, r["exitCode"]);
            Ok("powershell UTF-8 stdout", so.Contains("\u4e2d\u6587 ok"), so);
            Ok("powershell stderr is plain text (no CLIXML)", se.Contains("err-line") && se.Contains("boom") && !se.Contains("CLIXML"), se);
            Eq("not timed out", false, r["timedOut"]);

            r = RunCmd("powershell", "Write-Error 'boom'; [Console]::Error.WriteLine('after'); Write-Warning 'careful'; Write-Output out", 60000, null);
            se = (string)r["stderr"];
            Ok("raw stderr after an error and warnings survive", se.Contains("after") && se.Contains("boom") && se.Contains("WARNING: careful") && !se.Contains("<"), se);
            Eq("stdout alongside", "out", ((string)r["stdout"]).Trim());

            r = RunCmd("powershell", "Write-Output ('a\"b' + \"c'd\" + '\\')", 60000, null);
            Eq("powershell quoting survives", "a\"bc'd\\", ((string)r["stdout"]).Trim());

            r = RunCmd("powershell", "Write-Output (Get-Location).Path", 60000, workDir);
            Ok("cwd", string.Equals(((string)r["stdout"]).Trim().TrimEnd('\\'), workDir.TrimEnd('\\'), StringComparison.OrdinalIgnoreCase), (string)r["stdout"]);

            r = RunCmd("cmd", "echo \u4e2d\u6587& exit /b 4", 60000, null);
            Eq("cmd exit code", 4, r["exitCode"]);
            Ok("cmd UTF-8 stdout", ((string)r["stdout"]).Contains("\u4e2d\u6587"), (string)r["stdout"]);

            Stopwatch sw = Stopwatch.StartNew();
            r = RunCmd("powershell", "Start-Sleep -Seconds 30", 1500, null);
            Ok("timeout kills the process", (bool)r["timedOut"] && (int)r["exitCode"] == -1 && sw.ElapsedMilliseconds < 15000, "ms=" + sw.ElapsedMilliseconds);

            Throws<HelperException>("unknown shell", delegate { RunCmd("bash", "ls", 1000, null); });
            Throws<HelperException>("empty command", delegate { RunCmd("powershell", "  ", 1000, null); });
            Throws<HelperException>("missing cwd", delegate { RunCmd("powershell", "1", 1000, Path.Combine(workDir, "nope")); });

            Eq("QuoteArg empty", "\"\"", Runner.QuoteArg(""));
            Eq("QuoteArg plain", "abc", Runner.QuoteArg("abc"));
            Eq("QuoteArg space", "\"a b\"", Runner.QuoteArg("a b"));
            Eq("QuoteArg quote", "\"a\\\"b\"", Runner.QuoteArg("a\"b"));
            Eq("QuoteArg trailing backslash", "\"a b\\\\\"", Runner.QuoteArg("a b\\"));

            // Real layout (PowerShell 5.1, -EncodedCommand, stderr redirected): raw stderr text after
            // the header, one <Objs> block at the end; warnings use S="warning" (lower case).
            string clixml = "raw1\r\n#< CLIXML\r\nraw2\r\n<Objs Version=\"1.1.0.1\" xmlns=\"http://schemas.microsoft.com/powershell/2004/04\"><Obj S=\"progress\" RefId=\"0\"><TN RefId=\"0\"><T>System.Management.Automation.PSCustomObject</T></TN></Obj><S S=\"Error\">boom 1&gt;&amp;2_x000D__x000A_</S><S S=\"warning\">careful</S><S S=\"Error\">a &lt; b_x000D__x000A_</S></Objs>";
            Eq("StripClixml", "raw1\r\nraw2\r\nboom 1>&2\r\nWARNING: careful\r\na < b\r\n", Runner.StripClixml(clixml));
            Eq("StripClixml drops an unterminated block", "x", Runner.StripClixml("x#< CLIXML\r\n<Objs Version=\"1.1.0.1\"><Obj S=\"progress\""));
            Eq("StripClixml keeps plain text", "plain", Runner.StripClixml("plain"));

            Eq("DecodeOutput UTF-8 with BOM", "\u4e2d", Runner.DecodeOutput(new byte[] { 0xEF, 0xBB, 0xBF, 0xE4, 0xB8, 0xAD }));
            if (Encoding.Default.CodePage == 936)
                Eq("DecodeOutput GBK", "\u4f60\u597d", Runner.DecodeOutput(new byte[] { 0xC4, 0xE3, 0xBA, 0xC3 }));
            else Console.WriteLine("  skip DecodeOutput GBK (ANSI code page " + Encoding.Default.CodePage + ")");

            // More than the 8 MB capture limit of a 3-byte character: the limit falls inside a
            // character, and the text must still come back as UTF-8.
            r = RunCmd("powershell", "[Console]::Out.Write(('\u4e2d' * 3100000))", 180000, null);
            so = (string)r["stdout"];
            int note = so.IndexOf("\n[bunshin: output truncated at 8 MB]", StringComparison.Ordinal);
            bool allCjk = note >= 2796200 && note <= 2796203;
            for (int i = 0; allCjk && i < note; i++) if (so[i] != '\u4e2d') allCjk = false;
            Ok("9 MB of CJK output is cut at 8 MB and still decoded as UTF-8", allCjk,
                "note at " + note + ", length " + so.Length + ", starts with " + Json.AsciiSafe(so.Substring(0, Math.Min(8, so.Length))));
        }

        static void DecodeTests()
        {
            byte[] cjk = Encoding.UTF8.GetBytes("ab\u4e2d\u6587"); // 2 + 3 + 3 bytes
            Eq("complete text keeps its length", 8, Runner.CompleteUtf8Length(cjk, 0, 8));
            Eq("cut after 1 of 3 bytes", 5, Runner.CompleteUtf8Length(cjk, 0, 6));
            Eq("cut after 2 of 3 bytes", 5, Runner.CompleteUtf8Length(cjk, 0, 7));
            Eq("with an offset", 3, Runner.CompleteUtf8Length(cjk, 2, 5));
            byte[] four = Encoding.UTF8.GetBytes("a\U0001F600"); // 1 + 4 bytes
            Eq("4-byte character complete", 5, Runner.CompleteUtf8Length(four, 0, 5));
            Eq("cut after 1 of 4 bytes", 1, Runner.CompleteUtf8Length(four, 0, 2));
            Eq("cut after 3 of 4 bytes", 1, Runner.CompleteUtf8Length(four, 0, 4));
            byte[] two = Encoding.UTF8.GetBytes("a\u00e9"); // 1 + 2 bytes
            Eq("cut after 1 of 2 bytes", 1, Runner.CompleteUtf8Length(two, 0, 2));
            Eq("ASCII only", 3, Runner.CompleteUtf8Length(Encoding.ASCII.GetBytes("abc"), 0, 3));
            Eq("empty", 0, Runner.CompleteUtf8Length(new byte[0], 0, 0));
            Eq("only continuation bytes are left alone", 2, Runner.CompleteUtf8Length(new byte[] { 0x80, 0x80 }, 0, 2));

            byte[] cutCjk = new byte[7];
            Array.Copy(cjk, cutCjk, 7);
            Eq("DecodeOutput drops a cut character", "ab\u4e2d", Runner.DecodeOutput(cutCjk, true));
            Ok("DecodeOutput of complete output is strict as before", Runner.DecodeOutput(cutCjk) != "ab\u4e2d");
            Eq("DecodeOutput cut, with BOM", "\u4e2d", Runner.DecodeOutput(new byte[] { 0xEF, 0xBB, 0xBF, 0xE4, 0xB8, 0xAD, 0xE6 }, true));
            Eq("DecodeOutput cut, nothing to drop", "ab\u4e2d\u6587", Runner.DecodeOutput(cjk, true));
            if (Encoding.Default.CodePage == 936)
                Eq("DecodeOutput cut GBK still falls back to the ANSI code page", "\u4f60\u597d", Runner.DecodeOutput(new byte[] { 0xC4, 0xE3, 0xBA, 0xC3 }, true));
        }

        // ---- run lifetime ----------------------------------------------------------------

        static string PsQuote(string s)
        {
            return "'" + s.Replace("'", "''") + "'";
        }

        /// <summary>A cmd command that starts a hidden PowerShell which writes its pid to a file and stays for 40 s.</summary>
        static string LeaveBehind(string pidFile)
        {
            return "start \"\" /b powershell -NoProfile -Command \"Set-Content -LiteralPath " + PsQuote(pidFile) + " -Value $PID; Start-Sleep -Seconds 40\"";
        }

        static int WaitPid(string file, int ms)
        {
            Stopwatch sw = Stopwatch.StartNew();
            while (sw.ElapsedMilliseconds < ms)
            {
                try
                {
                    int pid;
                    if (File.Exists(file) && int.TryParse(File.ReadAllText(file).Trim(), out pid) && pid > 0) return pid;
                }
                catch (IOException) { }
                Thread.Sleep(100);
            }
            return 0;
        }

        static bool Alive(int pid)
        {
            try
            {
                using (Process p = Process.GetProcessById(pid)) return !p.HasExited;
            }
            catch (ArgumentException) { return false; }
            catch (InvalidOperationException) { return false; }
            catch (Win32Exception) { return true; }
        }

        static bool WaitGone(int pid, int ms)
        {
            Stopwatch sw = Stopwatch.StartNew();
            while (sw.ElapsedMilliseconds < ms)
            {
                if (!Alive(pid)) return true;
                Thread.Sleep(50);
            }
            return !Alive(pid);
        }

        static void KillPid(int pid)
        {
            try
            {
                using (Process p = Process.GetProcessById(pid)) p.Kill();
            }
            catch (Exception) { }
        }

        static int ThreadCount()
        {
            using (Process me = Process.GetCurrentProcess()) return me.Threads.Count;
        }

        /// <summary>ping.exe processes started at or after <paramref name="since"/> (those of the test).</summary>
        static int NewPings(DateTime since)
        {
            int n = 0;
            foreach (Process p in Process.GetProcessesByName("PING"))
            {
                try { if (!p.HasExited && p.StartTime >= since) n++; }
                catch (Exception) { }
                finally { p.Dispose(); }
            }
            return n;
        }

        static TcpClient Connect(Server srv)
        {
            TcpClient c = new TcpClient();
            c.Connect("127.0.0.1", srv.Port);
            c.NoDelay = true;
            return c;
        }

        static void SendReq(TcpClient c, Server srv, int id, string method, Dictionary<string, object> prm)
        {
            Dictionary<string, object> req = new Dictionary<string, object>();
            req["id"] = id;
            req["token"] = srv.Token;
            req["method"] = method;
            req["params"] = prm;
            byte[] b = Encoding.ASCII.GetBytes(Json.Serialize(req) + "\n");
            c.GetStream().Write(b, 0, b.Length);
        }

        static Dictionary<string, object> ReadResp(TcpClient c, int timeoutMs)
        {
            NetworkStream s = c.GetStream();
            s.ReadTimeout = timeoutMs;
            try
            {
                byte[] line = new LineReader(s, Server.MaxLine).ReadLine();
                return line == null ? null : Json.ParseObject(Encoding.UTF8.GetString(line));
            }
            catch (IOException) { return null; }
        }

        static Dictionary<string, object> RunParams(string shell, string command, int timeoutMs)
        {
            Dictionary<string, object> p = new Dictionary<string, object>();
            p["shell"] = shell;
            p["command"] = command;
            p["timeoutMs"] = timeoutMs;
            return p;
        }

        static void LifetimeTests()
        {
            List<int> leftBehind = new List<int>();
            try
            {
                // 1. Commands that leave a program running which holds their output pipes open:
                //    each call returns, and no reader thread stays behind.
                int before = ThreadCount();
                Stopwatch sw = Stopwatch.StartNew();
                bool returned = true;
                for (int i = 0; i < 3; i++)
                {
                    string f = Path.Combine(workDir, "left-" + i + "-" + Guid.NewGuid().ToString("N").Substring(0, 6) + ".txt");
                    Dictionary<string, object> r = RunCmd("cmd", LeaveBehind(f), 60000, null);
                    if ((bool)r["timedOut"] || (int)r["exitCode"] != 0) returned = false;
                    int pid = WaitPid(f, 15000);
                    if (pid > 0) leftBehind.Add(pid);
                }
                Ok("commands that leave a program running return", returned && sw.ElapsedMilliseconds < 45000, "ms=" + sw.ElapsedMilliseconds);
                Thread.Sleep(500);
                int after = ThreadCount();
                Ok("no output reader thread stays behind", after <= before + 2, "threads before " + before + ", after " + after + " (3 commands, 2 readers each)");
                bool allAlive = leftBehind.Count == 3;
                foreach (int pid in leftBehind) if (!Alive(pid)) allAlive = false;
                Ok("the programs they left running are still there", allAlive, leftBehind.Count + " of 3 started");

                Server srv = new Server();
                srv.Start();
                try
                {
                    // 2. A run that is still in progress ends with its connection.
                    DateTime since = DateTime.Now.AddSeconds(-1);
                    string pidFile = Path.Combine(workDir, "run-" + Guid.NewGuid().ToString("N").Substring(0, 6) + ".txt");
                    TcpClient c = Connect(srv);
                    SendReq(c, srv, 1, "run", RunParams("powershell", "Set-Content -LiteralPath " + PsQuote(pidFile) + " -Value $PID; ping -n 60 127.0.0.1 | Out-Null", 120000));
                    int runPid = WaitPid(pidFile, 30000);
                    Ok("a run over a connection starts", runPid > 0 && Alive(runPid));
                    Stopwatch pw = Stopwatch.StartNew();
                    while (NewPings(since) == 0 && pw.ElapsedMilliseconds < 5000) Thread.Sleep(100);
                    Ok("its child process is running", NewPings(since) > 0);
                    c.Close();
                    bool gone = runPid > 0 && WaitGone(runPid, 3000);
                    Ok("closing the connection ends the run within 3 s", gone);
                    pw.Restart();
                    while (NewPings(since) > 0 && pw.ElapsedMilliseconds < 3000) Thread.Sleep(100);
                    Ok("and its child process", NewPings(since) == 0);
                    if (runPid > 0 && !gone) Runner.KillTree(runPid);

                    // 3. A run that already returned is forgotten: what it left running stays
                    //    when the connection closes.
                    string childFile = Path.Combine(workDir, "child-" + Guid.NewGuid().ToString("N").Substring(0, 6) + ".txt");
                    c = Connect(srv);
                    SendReq(c, srv, 2, "run", RunParams("cmd", LeaveBehind(childFile), 60000));
                    Dictionary<string, object> resp = ReadResp(c, 45000);
                    Dictionary<string, object> res = resp == null ? null : Json.Obj(resp, "result");
                    Ok("a run that leaves a program running answers", res != null && Json.Int(res, "exitCode", -1) == 0, resp == null ? "no response" : Json.Serialize(resp));
                    int child = WaitPid(childFile, 15000);
                    if (child > 0) leftBehind.Add(child);
                    c.Close();
                    Thread.Sleep(1500);
                    Ok("what a finished run left running survives the end of the connection", child > 0 && Alive(child));

                    // 4. A connection that closes with nothing in progress, and one with a wrong token.
                    c = Connect(srv);
                    SendReq(c, srv, 3, "ping", new Dictionary<string, object>());
                    resp = ReadResp(c, 10000);
                    Ok("ping over the connection", resp != null && Json.Obj(resp, "result") != null);
                    c.Close();
                }
                finally { srv.Stop(); }
            }
            finally
            {
                foreach (int pid in leftBehind) KillPid(pid);
            }
        }

        // ---- input budget, ping --------------------------------------------------------------

        static string InputError(string json)
        {
            try
            {
                InputOps.Run(Json.ParseObject(json));
                return null;
            }
            catch (HelperException e) { return e.Message; }
        }

        static void BudgetTests()
        {
            if (LockState.IsLocked())
            {
                Console.WriteLine("  skip (the screen is locked or this is not the interactive desktop: input is refused before the budget matters)");
                return;
            }
            // Only "wait" actions: nothing is typed, clicked or moved.
            Stopwatch sw = Stopwatch.StartNew();
            string err = InputError("{\"budgetMs\":1000,\"actions\":[{\"type\":\"wait\",\"ms\":600},{\"type\":\"wait\",\"ms\":600},{\"type\":\"wait\",\"ms\":600}]}");
            long ms = sw.ElapsedMilliseconds;
            Eq("budget used up during the second action", "timeout: 1 of 3 actions done", err);
            Ok("the call stops at its budget", ms >= 900 && ms < 1700, "ms=" + ms);
            Eq("budget 0", "timeout: 0 of 1 actions done", InputError("{\"budgetMs\":0,\"actions\":[{\"type\":\"wait\",\"ms\":10}]}"));
            Eq("within the budget", null, InputError("{\"budgetMs\":5000,\"actions\":[{\"type\":\"wait\",\"ms\":10},{\"type\":\"wait\",\"ms\":10}]}"));
            sw.Restart();
            Eq("no budget: no limit", null, InputError("{\"actions\":[{\"type\":\"wait\",\"ms\":1200}]}"));
            Ok("the wait took its time", sw.ElapsedMilliseconds >= 1100, "ms=" + sw.ElapsedMilliseconds);
            string bad = InputError("{\"budgetMs\":5000,\"actions\":[{\"type\":\"wait\",\"ms\":1},{\"type\":\"bogus\"}]}");
            Ok("other errors keep their text", bad != null && bad.StartsWith("Action 1 (bogus) failed:", StringComparison.Ordinal) && bad.EndsWith("1 of 2 action(s) were done.", StringComparison.Ordinal), bad);
        }

        static void PingTests()
        {
            Dictionary<string, object> resp = Methods.Handle(7, "ping", new Dictionary<string, object>());
            Dictionary<string, object> back = Json.ParseObject(Json.Serialize(resp));
            Dictionary<string, object> res = back == null ? null : Json.Obj(back, "result");
            object[] features = res == null ? null : Json.Arr(res, "features");
            List<string> names = new List<string>();
            if (features != null) foreach (object f in features) names.Add(f as string);
            Ok("ping.features", names.Contains("confirm-guard") && names.Contains("run-kill-on-close") && names.Contains("input-budget"), string.Join(",", names.ToArray()));
            Ok("ping keeps its fields", res != null && Json.Has(res, "version") && Json.Has(res, "elevated") && Json.Has(res, "locked") && Json.Has(res, "pid"));
        }

        static void RendezvousTests()
        {
            string dir = Path.Combine(workDir, "rdv-" + Guid.NewGuid().ToString("N").Substring(0, 6));
            Directory.CreateDirectory(dir);
            string file = Path.Combine(dir, "desktop-99.json");
            byte[] content = Encoding.UTF8.GetBytes("{\"token\":\"secret\"}\n");
            Rendezvous.WriteProtected(file, content);
            Ok("file exists", File.Exists(file));
            Eq("no temp file left", 0, Directory.GetFiles(dir, "*.tmp").Length);
            if (!IsElevated())
            {
                Throws<UnauthorizedAccessException>("non-elevated owner cannot read the token", delegate { File.ReadAllBytes(file); });
                Throws<UnauthorizedAccessException>("non-elevated owner cannot read the DACL", delegate { File.GetAccessControl(file); });
                Throws<UnauthorizedAccessException>("non-elevated owner cannot rewrite the DACL", delegate
                {
                    FileSecurity fs = new FileSecurity();
                    fs.AddAccessRule(new FileSystemAccessRule(WindowsIdentity.GetCurrent().User, FileSystemRights.Read, AccessControlType.Allow));
                    File.SetAccessControl(file, fs);
                });
            }
            else
            {
                Eq("elevated admin can read", Encoding.UTF8.GetString(content), Encoding.UTF8.GetString(File.ReadAllBytes(file)));
                FileSecurity acl = File.GetAccessControl(file);
                AuthorizationRuleCollection rules = acl.GetAccessRules(true, true, typeof(SecurityIdentifier));
                List<string> sids = new List<string>();
                foreach (FileSystemAccessRule rule in rules) sids.Add(rule.IdentityReference.Value + (rule.IsInherited ? "(inherited)" : ""));
                Ok("DACL is protected", acl.AreAccessRulesProtected);
                sids.Sort(StringComparer.Ordinal);
                Eq("DACL entries", "S-1-3-4,S-1-5-18,S-1-5-32-544", string.Join(",", sids.ToArray()));
            }
            Ok("owner can delete it", Rendezvous.TryDelete(file) && !File.Exists(file));
            Ok("TryDelete of a missing file", Rendezvous.TryDelete(file));
            try { Directory.Delete(dir, true); } catch (Exception) { }
        }

        static void UiObjectTests()
        {
            using (Icon i = UiHost.MakeIcon(Color.FromArgb(0, 120, 215)))
                Ok("tray icon is drawn", i != null && i.Width >= 16, i == null ? null : i.Width + "px");

            ConfirmRequest req = new ConfirmRequest();
            Eq("undecided request reads as deny", "deny", req.Decision);
            req.Decide("allow");
            req.Decide("deny");
            Ok("first decision wins", req.Decision == "allow" && req.Done.WaitOne(0));

            // Builds the dialog's controls without showing it (no handle, no window).
            using (ConfirmForm f = new ConfirmForm(new ConfirmRequest(), "bunshin\uff1aalice \u8bf7\u6c42\u8fd0\u884c\u547d\u4ee4", "nvidia-smi\n\u7b2c\u4e8c\u884c", 30, 0))
            {
                Size pref = f.PreferredSize;
                Ok("confirm dialog lays out", pref.Width > 300 && pref.Height > 150, pref.ToString());
            }
            Ok("mouse guard idle", !MouseGuard.LastClickInjected && !MouseGuard.Active);
            using (Button plain = new Button())
                Ok("no click proof without the hook", !MouseGuard.RealClickOn(plain, 500));
            using (MouseOnlyButton b = new MouseOnlyButton())
            {
                int clicks = 0;
                b.Click += delegate(object s, EventArgs e) { clicks++; };
                b.AccessibilityObject.DoDefaultAction();
                b.PerformClick();
                Eq("accessibility and PerformClick do not press a mouse-only button", 0, clicks);
            }
        }

        // MouseGuard's record of how the pointer reached the press: events are fed directly
        // (no hook, no window), as the hook would pass them.
        static void PointerTests()
        {
            const long Move = 0x0200, Down = 0x0201, Up = 0x0202;
            Point on = new Point(500, 400), away = new Point(40, 30);
            MouseGuard.ResetForTest();
            MouseGuard.Record(Move, away, false);
            MouseGuard.Record(Move, on, false);
            MouseGuard.Record(Down, on, false);
            MouseGuard.Record(Up, on, false);
            Ok("moved there by hand, clicked: counts", MouseGuard.LastClickByHand);

            MouseGuard.ResetForTest();
            MouseGuard.Record(Down, on, false);
            MouseGuard.Record(Up, on, false);
            Ok("no move seen since the hook was installed: does not count", !MouseGuard.LastClickByHand);

            // SetCursorPos that never reaches the hook: the real press is not where the hand left the pointer.
            MouseGuard.ResetForTest();
            MouseGuard.Record(Move, away, false);
            MouseGuard.Record(Down, on, false);
            MouseGuard.Record(Up, on, false);
            Ok("pointer warped without a move event: does not count", !MouseGuard.LastClickByHand);

            // A warp that the hook sees as an injected move.
            MouseGuard.ResetForTest();
            MouseGuard.Record(Move, away, false);
            MouseGuard.Record(Move, on, true);
            MouseGuard.Record(Down, on, false);
            MouseGuard.Record(Up, on, false);
            Ok("injected move before the press: does not count", !MouseGuard.LastClickByHand);

            // Warped between press and release.
            MouseGuard.ResetForTest();
            MouseGuard.Record(Move, away, false);
            MouseGuard.Record(Down, away, false);
            MouseGuard.Record(Move, on, true);
            MouseGuard.Record(Up, on, false);
            Ok("injected move between press and release: does not count", !MouseGuard.LastClickByHand);

            // After a warp the person moves the pointer by hand: that is their pointer again.
            MouseGuard.ResetForTest();
            MouseGuard.Record(Move, on, true);
            MouseGuard.Record(Move, new Point(on.X + 1, on.Y), false);
            MouseGuard.Record(Down, new Point(on.X + 1, on.Y), false);
            MouseGuard.Record(Up, new Point(on.X + 1, on.Y), false);
            Ok("moved by hand after a warp: counts", MouseGuard.LastClickByHand);
            MouseGuard.ResetForTest();
        }

        static void IconTests()
        {
            string ico = Path.Combine(workDir, "icon-" + Guid.NewGuid().ToString("N").Substring(0, 6) + ".ico");
            UiHost.WriteIconFile(ico);
            byte[] b = File.ReadAllBytes(ico);
            Ok("ICO header with 4 pictures", b.Length > 70 && b[0] == 0 && b[1] == 0 && b[2] == 1 && b[3] == 0 && b[4] == 4 && b[5] == 0, b.Length + " bytes");
            int[] sizes = new int[] { 16, 32, 48, 0 }; // 0 stands for 256
            bool entries = true;
            int expectOffset = 6 + 16 * 4;
            int pngAt = 0;
            for (int i = 0; i < 4 && entries; i++)
            {
                int e = 6 + 16 * i;
                int size = BitConverter.ToInt32(b, e + 8), offset = BitConverter.ToInt32(b, e + 12);
                if (b[e] != sizes[i] || b[e + 1] != sizes[i] || BitConverter.ToUInt16(b, e + 6) != 32 || offset != expectOffset || size <= 0) entries = false;
                if (i == 3) pngAt = offset;
                expectOffset = offset + size;
            }
            Ok("directory entries are consistent", entries && expectOffset == b.Length, "end " + expectOffset + " of " + b.Length);
            Ok("first picture is a 16 px bitmap", BitConverter.ToInt32(b, 70) == 40 && BitConverter.ToInt32(b, 74) == 16 && BitConverter.ToInt32(b, 78) == 32);
            Ok("256 px picture is a PNG", entries && b[pngAt] == 0x89 && b[pngAt + 1] == 0x50 && b[pngAt + 2] == 0x4E && b[pngAt + 3] == 0x47);
            // The 16 px picture: 40-byte header, then rows bottom-up, 4 bytes (B, G, R, A) per pixel.
            int px = 70 + 40;
            int corner = px;                     // x = 0, y = 15
            int mid = px + (7 * 16 + 8) * 4;     // x = 8, y = 8
            Ok("blue circle on a transparent background", b[corner + 3] == 0 && b[mid] > 150 && b[mid + 2] < 80 && b[mid + 3] == 255,
                "corner alpha " + b[corner + 3] + ", middle BGRA " + b[mid] + "," + b[mid + 1] + "," + b[mid + 2] + "," + b[mid + 3]);
            using (Icon small = new Icon(ico, 16, 16))
            using (Icon medium = new Icon(ico, 32, 32))
                Ok("Windows loads it at 16 and 32 px", small.Width == 16 && medium.Width == 32, small.Width + ", " + medium.Width);
            try { File.Delete(ico); } catch (Exception) { }
        }

        // ---- confirm guard (--ui) --------------------------------------------------------------

        [DllImport("user32.dll")]
        static extern bool PostMessage(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);

        /// <summary>Run the message loop of this (UI) thread for up to ms, or until the condition holds.</summary>
        static bool Pump(int ms, Func<bool> until)
        {
            Stopwatch sw = Stopwatch.StartNew();
            while (sw.ElapsedMilliseconds < ms)
            {
                Application.DoEvents();
                if (until != null && until()) return true;
                Thread.Sleep(15);
            }
            return until == null;
        }

        static ConfirmForm OpenConfirm()
        {
            foreach (Form f in Application.OpenForms)
            {
                ConfirmForm c = f as ConfirmForm;
                if (c != null && !c.IsDisposed) return c;
            }
            return null;
        }

        static Button FindButton(Control root, string text)
        {
            foreach (Control c in root.Controls)
            {
                Button b = c as Button;
                if (b != null && b.Text == text) return b;
                Button inner = FindButton(c, text);
                if (inner != null) return inner;
            }
            return null;
        }

        static string RefusedWith(Action a)
        {
            try
            {
                a();
                return null;
            }
            catch (HelperException e) { return e.Message; }
        }

        static void ConfirmGuardTests()
        {
            if (!Environment.UserInteractive || Process.GetCurrentProcess().SessionId == 0)
            {
                Console.WriteLine("  skip (not an interactive desktop session)");
                return;
            }
            Console.WriteLine("  a bunshin dialog opens now: do not click it, it closes by itself");
            Program.Ui = new UiHost(false);
            Dictionary<string, object> answer = null;
            Thread asker = new Thread(delegate()
            {
                answer = Program.Ui.Confirm("bunshin selftest", "This dialog belongs to the self-test and closes by itself.\nDo not click it.", 40);
            });
            asker.IsBackground = true;
            asker.Start();
            ConfirmForm form = null;
            Pump(8000, delegate { form = OpenConfirm(); return form != null; });
            Ok("the dialog opens", form != null);
            if (form == null) return;
            try
            {
                Ok("the helper knows a dialog is open", Program.Ui.ConfirmOpen && MouseGuard.Active);

                string run = RefusedWith(delegate { RunCmd("cmd", "echo should-not-run", 5000, null); });
                Ok("run is refused while the dialog is open", run != null && run.StartsWith("confirm-pending:", StringComparison.Ordinal), run);
                string input = RefusedWith(delegate { InputOps.Run(Json.ParseObject("{\"actions\":[{\"type\":\"wait\",\"ms\":1}]}")); });
                Ok("input is refused while the dialog is open", input != null && input.StartsWith("confirm-pending:", StringComparison.Ordinal) && input.EndsWith("0 of 1 action(s) were done.", StringComparison.Ordinal), input);

                Button allow = FindButton(form, "\u5141\u8bb8\u4e00\u6b21");
                Button session = FindButton(form, "\u672c\u6b21\u8fde\u63a5\u90fd\u5141\u8bb8");
                Ok("both allow buttons exist", allow != null && session != null);
                if (allow == null || session == null) return;
                Pump(3000, delegate { return allow.Enabled; });
                Ok("the allow buttons are armed after the delay", allow.Enabled && session.Enabled);
                Pump(1000, null); // past the re-arm time after the initial layout

                foreach (Button b in new Button[] { allow, session })
                {
                    string which = b == allow ? "allow once" : "allow for the session";
                    b.AccessibilityObject.DoDefaultAction();
                    Pump(250, null);
                    Ok(which + ": accessibility default action does not approve", answer == null && form.Visible);
                    b.PerformClick();
                    Pump(250, null);
                    Ok(which + ": PerformClick does not approve", answer == null && form.Visible);
                    PostMessage(b.Handle, 0x00F5, IntPtr.Zero, IntPtr.Zero); // BM_CLICK
                    Pump(400, null);
                    Ok(which + ": posted BM_CLICK does not approve", answer == null && form.Visible);
                    IntPtr at = new IntPtr(((b.Height / 2) << 16) | (b.Width / 2));
                    PostMessage(b.Handle, 0x0201, new IntPtr(1), at); // WM_LBUTTONDOWN, MK_LBUTTON
                    PostMessage(b.Handle, 0x0202, IntPtr.Zero, at);   // WM_LBUTTONUP
                    Pump(400, null);
                    Ok(which + ": posted mouse messages do not approve", answer == null && form.Visible);
                }
                Ok("the hook is still installed after the refused clicks", MouseGuard.Active);
            }
            finally
            {
                if (!form.IsDisposed) form.Close();
                Pump(5000, delegate { return answer != null; });
            }
            Eq("closing the dialog denies", "deny", answer == null ? null : answer["decision"]);
            Ok("no dialog is open afterwards", !Program.Ui.ConfirmOpen && !MouseGuard.Active);
            Eq("run works again", 0, RunCmd("cmd", "exit /b 0", 20000, null)["exitCode"]);
        }

        static void ScreenInfo()
        {
            List<MonitorInfo> mons = Screens.Enumerate();
            foreach (MonitorInfo m in mons)
                Console.WriteLine("  monitor " + m.Index + (m.Primary ? " (primary)" : "") + " " + Screens.Describe(m.Bounds));
            Rectangle union = Screens.Union(mons), desk = Screens.VirtualDesk();
            Console.WriteLine("  union " + Screens.Describe(union) + ", virtual desk " + Screens.Describe(desk) + ", locked " + LockState.IsLocked());
            if (Process.GetCurrentProcess().SessionId != 0)
                Ok("virtual desk metrics equal the monitor union (per-monitor DPI aware)", union == desk, Screens.Describe(union) + " vs " + Screens.Describe(desk));
            else Console.WriteLine("  skip virtual desk check (session 0)");
        }
    }
}
