// bunshin desktop helper (桌面助手), DESIGN §7.
//
// A single-file WinForms app that lives in the logged-in user's desktop session and serves the
// bunshin gate over a token-protected loopback socket: screenshots, keyboard/mouse input,
// clipboard, confirm dialogs, notifications, a tray icon and desktop-session commands.
//
// C# 5 ONLY. It is compiled at install time by the csc.exe that ships with .NET Framework 4.x
// (see build.ps1). Do not use string interpolation, ?. , nameof, lambdas-as-members
// (expression-bodied members), auto-property initializers, index initializers, exception
// filters or 'using static'. Anonymous methods are written with the 'delegate' keyword.

using System;
using System.Collections;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.Media;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

[assembly: System.Reflection.AssemblyTitle("bunshin desktop helper")]
[assembly: System.Reflection.AssemblyProduct("bunshin")]
[assembly: System.Reflection.AssemblyVersion("0.1.0.0")]
[assembly: System.Reflection.AssemblyFileVersion("0.1.0.0")]

namespace Bunshin.Desktop
{
    /// <summary>An error whose message is returned to the gate (short English sentence).</summary>
    internal sealed class HelperException : Exception
    {
        /// <summary>
        /// Start of the message of a call that was refused because a confirmation dialog is open.
        /// The gate recognizes the prefix, so it stays at the very start of the message.
        /// </summary>
        internal const string ConfirmPending = "confirm-pending:";

        internal HelperException(string message) : base(message) { }
    }

    // ------------------------------------------------------------------------------------------
    // Program: entry point, process-wide state, lifecycle
    // ------------------------------------------------------------------------------------------

    /// <summary>Entry point and process-wide state.</summary>
    internal static class Program
    {
        /// <summary>Keep in sync with src/core/version.js VERSION.</summary>
        internal const string Version = "0.1.0-beta.2";
        internal const string MutexName = @"Local\bunshin-desktop";

        internal static Options Opts;
        internal static UiHost Ui;
        internal static Server Srv;
        internal static Rendezvous Rdv;
        internal static int SessionId;
        internal static int Pid;
        internal static string User = "";
        internal static bool Elevated;

        static Mutex instanceMutex;
        static int shutdownStarted;
        static int exitRequested;

        [STAThread]
        static int Main(string[] args)
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.SetUnhandledExceptionMode(UnhandledExceptionMode.CatchException);
            Dpi.Enable();
            try
            {
                Opts = Options.Parse(args);
            }
            catch (Exception e)
            {
                if (Array.IndexOf(args, "--no-tray") < 0)
                    MessageBox.Show(e.Message + "\r\n\r\n" + Options.Usage, "bunshin", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return 2;
            }
            if (Opts.WriteIcon != null)
            {
                // Build step (desktop\build.ps1): write the icon file and leave. No log, no
                // instance check, no window: a helper may be running in this session.
                try
                {
                    UiHost.WriteIconFile(Opts.WriteIcon);
                    return 0;
                }
                catch (Exception e)
                {
                    try { Console.Error.WriteLine("bunshin-desktop: cannot write " + Opts.WriteIcon + ": " + e.Message); }
                    catch (Exception) { }
                    return 4;
                }
            }
            Log.Init(Opts.LogPath);
            using (Process me = Process.GetCurrentProcess())
            {
                Pid = me.Id;
                SessionId = me.SessionId;
            }
            User = Environment.UserName;
            Elevated = IsElevated();
            Log.Write("start version=" + Version + " pid=" + Pid + " session=" + SessionId + " elevated=" + Elevated + " runDir=" + Opts.RunDir);

            bool first = AcquireInstance();
            if (Opts.OpenUi) LaunchUi(null);
            if (!first)
            {
                Log.Write("another instance is already running in this session; exiting");
                return 0;
            }

            Application.ThreadException += delegate(object s, ThreadExceptionEventArgs e)
            {
                Log.Write("UI thread exception: " + e.Exception);
            };
            AppDomain.CurrentDomain.UnhandledException += delegate(object s, UnhandledExceptionEventArgs e)
            {
                Log.Write("unhandled exception: " + e.ExceptionObject);
                Shutdown();
            };
            AppDomain.CurrentDomain.ProcessExit += delegate(object s, EventArgs e) { Shutdown(); };

            Ui = new UiHost(!Opts.NoTray);
            Srv = new Server();
            try
            {
                Srv.Start();
                Rdv = Rendezvous.Publish(Opts.RunDir, Srv.Port, Srv.Token);
            }
            catch (Exception e)
            {
                Log.Write("startup failed: " + e);
                Shutdown();
                return 3;
            }
            Log.Write("listening on 127.0.0.1:" + Srv.Port + "; rendezvous " + Rdv.FilePath);
            CloseWatch.Install();
            Application.Run(new ApplicationContext());
            Shutdown();
            GC.KeepAlive(instanceMutex);
            return 0;
        }

        /// <summary>Stop listening, delete the rendezvous file, remove the tray icon. Idempotent.</summary>
        internal static void Shutdown()
        {
            if (Interlocked.Exchange(ref shutdownStarted, 1) == 1) return;
            try { if (Srv != null) Srv.Stop(); } catch (Exception) { }
            try { if (Rdv != null) Rdv.Delete(); } catch (Exception) { }
            try { if (Ui != null && !Ui.IsDisposed && !Ui.InvokeRequired) Ui.RemoveTray(); } catch (Exception) { }
            Log.Write("stopped");
        }

        /// <summary>Ask the UI thread to end the message loop (tray menu 退出, WM_CLOSE).</summary>
        internal static void RequestExit()
        {
            UiHost ui = Ui;
            if (ui == null || ui.IsDisposed) return;
            if (Interlocked.Exchange(ref exitRequested, 1) == 1) return;
            try { ui.BeginInvoke((MethodInvoker)delegate { Application.Exit(); }); }
            catch (Exception) { }
        }

        static bool AcquireInstance()
        {
            bool created;
            try { instanceMutex = new Mutex(true, MutexName, out created); }
            catch (UnauthorizedAccessException) { return false; } // held by an elevated instance
            if (created) return true;
            try { return instanceMutex.WaitOne(0); }
            catch (AbandonedMutexException) { return true; }
        }

        static bool IsElevated()
        {
            try
            {
                using (WindowsIdentity id = WindowsIdentity.GetCurrent())
                    return new WindowsPrincipal(id).IsInRole(WindowsBuiltInRole.Administrator);
            }
            catch (Exception) { return false; }
        }

        /// <summary>Start the management UI: ROOT\bin\bunshin.cmd ui [--page PAGE], hidden console.</summary>
        internal static void LaunchUi(string page)
        {
            string launcher = Path.Combine(Opts.Root, "bin", "bunshin.cmd");
            if (!File.Exists(launcher))
            {
                Log.Write("launcher not found: " + launcher);
                if (!Opts.NoTray)
                    MessageBox.Show("找不到 bunshin 启动器：\r\n" + launcher + "\r\n\r\n请重新安装 bunshin。", "bunshin", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }
            try
            {
                string inner = "\"" + launcher + "\" ui";
                if (!string.IsNullOrEmpty(page)) inner += " --page " + page;
                ProcessStartInfo psi = new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "cmd.exe"));
                psi.Arguments = "/d /s /c \"" + inner + "\"";
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                psi.WindowStyle = ProcessWindowStyle.Hidden;
                if (Directory.Exists(Opts.Root)) psi.WorkingDirectory = Opts.Root;
                using (Process.Start(psi)) { }
            }
            catch (Exception e)
            {
                Log.Write("could not start the UI: " + e.Message);
                if (!Opts.NoTray)
                    MessageBox.Show("无法打开管理界面：" + e.Message, "bunshin", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
        }
    }

    /// <summary>Command-line options.</summary>
    internal sealed class Options
    {
        internal const string Usage = "bunshin-desktop.exe [--root DIR] [--run-dir DIR] [--open-ui] [--no-tray] [--log FILE]\r\nbunshin-desktop.exe --write-icon FILE";

        internal string Root;
        internal string RunDir;
        internal bool OpenUi;
        internal bool NoTray;
        internal string LogPath;
        /// <summary>--write-icon FILE: write the bunshin icon as an .ico file and exit.</summary>
        internal string WriteIcon;

        /// <summary>
        /// Parse the command line. Defaults: root = BUNSHIN_ROOT or %ProgramData%\bunshin,
        /// run dir = BUNSHIN_RUN_DIR or ROOT\run (same overrides as src/core/platform.js).
        /// </summary>
        internal static Options Parse(string[] args)
        {
            Options o = new Options();
            string root = null, runDir = null;
            for (int i = 0; i < args.Length; i++)
            {
                string name = args[i];
                string inline = null;
                int eq = name.IndexOf('=');
                if (name.StartsWith("--", StringComparison.Ordinal) && eq > 2)
                {
                    inline = name.Substring(eq + 1);
                    name = name.Substring(0, eq);
                }
                switch (name)
                {
                    case "--open-ui":
                    case "--no-tray":
                        if (inline != null) throw new ArgumentException(name + " takes no value");
                        if (name == "--open-ui") o.OpenUi = true; else o.NoTray = true;
                        break;
                    case "--root": root = TakeValue(args, ref i, inline, name); break;
                    case "--run-dir": runDir = TakeValue(args, ref i, inline, name); break;
                    case "--log": o.LogPath = Path.GetFullPath(TakeValue(args, ref i, inline, name)); break;
                    case "--write-icon": o.WriteIcon = Path.GetFullPath(TakeValue(args, ref i, inline, name)); break;
                    default: throw new ArgumentException("Unknown option: " + args[i]);
                }
            }
            if (string.IsNullOrEmpty(root)) root = Env("BUNSHIN_ROOT");
            if (string.IsNullOrEmpty(root))
            {
                string pd = Env("ProgramData");
                if (string.IsNullOrEmpty(pd)) pd = Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData);
                root = Path.Combine(pd, "bunshin");
            }
            if (string.IsNullOrEmpty(runDir)) runDir = Env("BUNSHIN_RUN_DIR");
            if (string.IsNullOrEmpty(runDir)) runDir = Path.Combine(root, "run");
            o.Root = Path.GetFullPath(root);
            o.RunDir = Path.GetFullPath(runDir);
            return o;
        }

        static string TakeValue(string[] args, ref int i, string inline, string name)
        {
            if (inline != null)
            {
                if (inline.Length == 0) throw new ArgumentException(name + " needs a value");
                return inline;
            }
            if (i + 1 >= args.Length || args[i + 1].Length == 0) throw new ArgumentException(name + " needs a value");
            i++;
            return args[i];
        }

        static string Env(string name)
        {
            string v = Environment.GetEnvironmentVariable(name);
            return v == null ? null : v.Trim();
        }
    }

    /// <summary>Optional diagnostic log (--log FILE). Never logs tokens, typed text, clipboard or command text.</summary>
    internal static class Log
    {
        static string path;
        static readonly object sync = new object();

        internal static void Init(string file) { path = file; }

        internal static void Write(string message)
        {
            if (path == null) return;
            try
            {
                string line = DateTime.UtcNow.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture) + " " + message + "\r\n";
                lock (sync) File.AppendAllText(path, line, new UTF8Encoding(false));
            }
            catch (Exception) { }
        }
    }

    /// <summary>Per-monitor DPI awareness (the manifest declares it too).</summary>
    internal static class Dpi
    {
        internal static void Enable()
        {
            // Fall back only when an API does not exist; a failing call usually means the
            // manifest already set the awareness, and a weaker call must not override it.
            try { Native.SetProcessDpiAwarenessContext(new IntPtr(-4)); return; } // PER_MONITOR_AWARE_V2
            catch (EntryPointNotFoundException) { }
            try { Native.SetProcessDpiAwareness(2); return; } // PROCESS_PER_MONITOR_DPI_AWARE
            catch (DllNotFoundException) { }
            catch (EntryPointNotFoundException) { }
            try { Native.SetProcessDPIAware(); }
            catch (Exception) { }
        }

        /// <summary>System DPI / 96 (used to size the confirm dialog).</summary>
        internal static float SystemScale()
        {
            IntPtr dc = Native.GetDC(IntPtr.Zero);
            if (dc == IntPtr.Zero) return 1f;
            try
            {
                int dpi = Native.GetDeviceCaps(dc, 88); // LOGPIXELSX
                return dpi > 0 ? dpi / 96f : 1f;
            }
            finally { Native.ReleaseDC(IntPtr.Zero, dc); }
        }
    }

    // ------------------------------------------------------------------------------------------
    // JSON helpers
    // ------------------------------------------------------------------------------------------

    /// <summary>JSON via JavaScriptSerializer; output is ASCII-safe like src/core/jsonl.js.</summary>
    internal static class Json
    {
        static JavaScriptSerializer Create()
        {
            JavaScriptSerializer s = new JavaScriptSerializer();
            s.MaxJsonLength = int.MaxValue;
            s.RecursionLimit = 100;
            return s;
        }

        /// <summary>Serialize and escape every char above 0x7e as \uXXXX.</summary>
        internal static string Serialize(object value)
        {
            return AsciiSafe(Create().Serialize(value));
        }

        /// <summary>Escape every char above 0x7e as \uXXXX (valid anywhere in serialized JSON).</summary>
        internal static string AsciiSafe(string s)
        {
            int i = 0;
            while (i < s.Length && s[i] <= (char)0x7e) i++;
            if (i == s.Length) return s;
            StringBuilder sb = new StringBuilder(s.Length + 64);
            sb.Append(s, 0, i);
            for (; i < s.Length; i++)
            {
                char c = s[i];
                if (c > (char)0x7e) sb.Append("\\u").Append(((int)c).ToString("x4", CultureInfo.InvariantCulture));
                else sb.Append(c);
            }
            return sb.ToString();
        }

        /// <summary>Parse a JSON object; null when the text is not a JSON object.</summary>
        internal static Dictionary<string, object> ParseObject(string text)
        {
            try { return Create().DeserializeObject(text) as Dictionary<string, object>; }
            catch (Exception) { return null; }
        }

        internal static object Get(Dictionary<string, object> d, string key)
        {
            object v;
            if (d != null && d.TryGetValue(key, out v)) return v;
            return null;
        }

        internal static bool Has(Dictionary<string, object> d, string key)
        {
            return Get(d, key) != null;
        }

        internal static string Str(Dictionary<string, object> d, string key, string def)
        {
            object v = Get(d, key);
            if (v == null) return def;
            string s = v as string;
            if (s != null) return s;
            if (v is bool) return (bool)v ? "true" : "false";
            return Convert.ToString(v, CultureInfo.InvariantCulture);
        }

        internal static bool TryNum(object v, out double result)
        {
            result = 0;
            if (v == null || v is bool) return false;
            string s = v as string;
            if (s != null) return double.TryParse(s.Trim(), NumberStyles.Float, CultureInfo.InvariantCulture, out result) && !double.IsNaN(result) && !double.IsInfinity(result);
            if (v is int || v is long || v is decimal || v is double || v is float || v is short || v is byte || v is uint || v is ulong)
            {
                result = Convert.ToDouble(v, CultureInfo.InvariantCulture);
                return !double.IsNaN(result) && !double.IsInfinity(result);
            }
            return false;
        }

        internal static double Num(Dictionary<string, object> d, string key, double def)
        {
            double r;
            return TryNum(Get(d, key), out r) ? r : def;
        }

        internal static int Int(Dictionary<string, object> d, string key, int def)
        {
            double r;
            if (!TryNum(Get(d, key), out r)) return def;
            if (r >= int.MaxValue) return int.MaxValue;
            if (r <= int.MinValue) return int.MinValue;
            return (int)Math.Round(r);
        }

        internal static bool Bool(Dictionary<string, object> d, string key, bool def)
        {
            object v = Get(d, key);
            if (v is bool) return (bool)v;
            string s = v as string;
            if (s == "true") return true;
            if (s == "false") return false;
            return def;
        }

        internal static Dictionary<string, object> Obj(Dictionary<string, object> d, string key)
        {
            return Get(d, key) as Dictionary<string, object>;
        }

        internal static object[] Arr(Dictionary<string, object> d, string key)
        {
            object v = Get(d, key);
            object[] a = v as object[];
            if (a != null) return a;
            ArrayList l = v as ArrayList;
            if (l != null) return l.ToArray();
            return null;
        }

        internal static Dictionary<string, object> RectDict(Rectangle r)
        {
            Dictionary<string, object> d = new Dictionary<string, object>();
            d["x"] = r.X;
            d["y"] = r.Y;
            d["width"] = r.Width;
            d["height"] = r.Height;
            return d;
        }
    }

    // ------------------------------------------------------------------------------------------
    // Rendezvous file
    // ------------------------------------------------------------------------------------------

    /// <summary>
    /// RUN\desktop-&lt;sessionId&gt;.json: {port, token, pid, sessionId, user, elevated, version, started}.
    /// The file is created with its final protected DACL already in place (SYSTEM + Administrators
    /// full control; OWNER RIGHTS limited to delete), so a non-elevated process can never read the
    /// token, not even for a moment, and the owner cannot re-grant itself read access.
    /// </summary>
    internal sealed class Rendezvous
    {
        internal string FilePath;
        int deleted;

        /// <summary>Write the rendezvous file for this session and return a handle for deleting it.</summary>
        internal static Rendezvous Publish(string dir, int port, string token)
        {
            Directory.CreateDirectory(dir);
            string sid = Program.SessionId.ToString(CultureInfo.InvariantCulture);
            string target = Path.Combine(dir, "desktop-" + sid + ".json");
            // The session mutex guarantees no other helper runs in this session, so an existing
            // file is stale. If it cannot be removed (e.g. an elevated instance owned it), use a
            // pid-suffixed name; the gate picks the newest file whose pid is alive.
            if (!TryDelete(target)) target = Path.Combine(dir, "desktop-" + sid + "-" + Program.Pid.ToString(CultureInfo.InvariantCulture) + ".json");
            CleanupStale(dir, sid, target);

            Dictionary<string, object> info = new Dictionary<string, object>();
            info["port"] = port;
            info["token"] = token;
            info["pid"] = Program.Pid;
            info["sessionId"] = Program.SessionId;
            info["user"] = Program.User;
            info["elevated"] = Program.Elevated;
            info["version"] = Program.Version;
            info["started"] = DateTime.UtcNow.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture);
            WriteProtected(target, new UTF8Encoding(false).GetBytes(Json.Serialize(info) + "\n"));

            Rendezvous r = new Rendezvous();
            r.FilePath = target;
            return r;
        }

        /// <summary>Create <paramref name="target"/> directly with the protected DACL.</summary>
        /// <remarks>
        /// The installer gives Users only "create files" on RUN (no rename, no listing), so a
        /// temp-file-plus-rename fails with access denied. A newly created file grants the creating
        /// handle the requested access whatever its DACL says, so the content is written through
        /// this handle only. Readers treat unparsable JSON as "not ready".
        /// </remarks>
        internal static void WriteProtected(string target, byte[] data)
        {
            using (FileStream fs = new FileStream(target, FileMode.CreateNew, FileSystemRights.Write, FileShare.None, 4096, FileOptions.WriteThrough, ProtectedSecurity()))
            {
                fs.Write(data, 0, data.Length);
                fs.Flush(true);
            }
        }

        /// <summary>SYSTEM + Administrators full control, protected; OWNER RIGHTS: delete only.</summary>
        internal static FileSecurity ProtectedSecurity()
        {
            FileSecurity s = new FileSecurity();
            s.SetAccessRuleProtection(true, false);
            s.AddAccessRule(new FileSystemAccessRule(new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null), FileSystemRights.FullControl, AccessControlType.Allow));
            s.AddAccessRule(new FileSystemAccessRule(new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null), FileSystemRights.FullControl, AccessControlType.Allow));
            // OWNER RIGHTS (S-1-3-4) replaces the owner's implicit READ_CONTROL and WRITE_DAC: the
            // non-elevated owner may delete the file on exit but cannot read it or change its DACL.
            s.AddAccessRule(new FileSystemAccessRule(new SecurityIdentifier("S-1-3-4"), FileSystemRights.Delete | FileSystemRights.ReadAttributes | FileSystemRights.Synchronize, AccessControlType.Allow));
            return s;
        }

        static void CleanupStale(string dir, string sid, string keep)
        {
            try
            {
                foreach (string pattern in new string[] { "desktop-" + sid + "-*.json", "desktop-" + sid + ".json.*.tmp", "desktop-" + sid + "-*.json.*.tmp" })
                {
                    foreach (string f in Directory.GetFiles(dir, pattern))
                    {
                        if (!string.Equals(f, keep, StringComparison.OrdinalIgnoreCase)) TryDelete(f);
                    }
                }
            }
            catch (Exception) { } // RUN may not be listable by Users; stale files are harmless
        }

        internal static bool TryDelete(string file)
        {
            try
            {
                File.Delete(file);
                return true;
            }
            catch (Exception) { return false; }
        }

        /// <summary>Delete the file (once).</summary>
        internal void Delete()
        {
            if (Interlocked.Exchange(ref deleted, 1) == 1) return;
            if (!TryDelete(FilePath)) Log.Write("could not delete " + FilePath);
        }
    }

    // ------------------------------------------------------------------------------------------
    // Socket server
    // ------------------------------------------------------------------------------------------

    /// <summary>Reads "\n"-terminated lines (tolerates "\r\n") with a length limit.</summary>
    internal sealed class LineReader
    {
        readonly Stream stream;
        readonly int maxLine;
        readonly byte[] buf = new byte[65536];
        int start, end;
        bool eof;

        internal LineReader(Stream stream, int maxLine)
        {
            this.stream = stream;
            this.maxLine = maxLine;
        }

        /// <summary>Next line without its terminator; null at end of stream. Throws InvalidDataException when too long.</summary>
        internal byte[] ReadLine()
        {
            MemoryStream acc = null;
            while (true)
            {
                if (start < end)
                {
                    int nl = Array.IndexOf<byte>(buf, (byte)10, start, end - start);
                    if (nl >= 0)
                    {
                        int count = nl - start;
                        byte[] line;
                        if (acc == null)
                        {
                            line = new byte[count];
                            Buffer.BlockCopy(buf, start, line, 0, count);
                        }
                        else
                        {
                            acc.Write(buf, start, count);
                            line = acc.ToArray();
                        }
                        start = nl + 1;
                        if (line.Length > maxLine) throw new InvalidDataException("line too long");
                        return TrimCr(line);
                    }
                    if (acc == null) acc = new MemoryStream();
                    acc.Write(buf, start, end - start);
                    start = end;
                    if (acc.Length > maxLine) throw new InvalidDataException("line too long");
                }
                if (eof) return acc != null && acc.Length > 0 ? TrimCr(acc.ToArray()) : null;
                int n = stream.Read(buf, 0, buf.Length);
                start = 0;
                end = n > 0 ? n : 0;
                if (n <= 0) eof = true;
            }
        }

        static byte[] TrimCr(byte[] line)
        {
            if (line.Length == 0 || line[line.Length - 1] != 13) return line;
            byte[] r = new byte[line.Length - 1];
            Buffer.BlockCopy(line, 0, r, 0, r.Length);
            return r;
        }
    }

    /// <summary>Loopback TCP listener; one thread per connection, one thread per request.</summary>
    internal sealed class Server
    {
        internal const int MaxLine = 16 * 1024 * 1024;
        internal const int MaxConnections = 32;

        TcpListener listener;
        volatile bool stopping;
        int connections;

        internal int Port;
        internal string Token;

        internal void Start()
        {
            Token = RandomHex(32);
            listener = new TcpListener(IPAddress.Loopback, 0);
            listener.ExclusiveAddressUse = true;
            listener.Start(32);
            Port = ((IPEndPoint)listener.LocalEndpoint).Port;
            Thread t = new Thread(AcceptLoop);
            t.IsBackground = true;
            t.Name = "accept";
            t.Start();
        }

        internal void Stop()
        {
            stopping = true;
            try { if (listener != null) listener.Stop(); } catch (Exception) { }
        }

        internal static string RandomHex(int bytes)
        {
            byte[] b = new byte[bytes];
            using (RNGCryptoServiceProvider rng = new RNGCryptoServiceProvider()) rng.GetBytes(b);
            StringBuilder sb = new StringBuilder(bytes * 2);
            foreach (byte x in b) sb.Append(x.ToString("x2", CultureInfo.InvariantCulture));
            return sb.ToString();
        }

        /// <summary>Constant-time token comparison.</summary>
        internal bool TokenOk(object value)
        {
            string t = value as string;
            if (t == null || Token == null || t.Length != Token.Length) return false;
            int diff = 0;
            for (int i = 0; i < t.Length; i++) diff |= t[i] ^ Token[i];
            return diff == 0;
        }

        void AcceptLoop()
        {
            while (!stopping)
            {
                TcpClient client;
                try { client = listener.AcceptTcpClient(); }
                catch (ObjectDisposedException) { break; }
                catch (InvalidOperationException) { break; }
                catch (SocketException e)
                {
                    if (stopping) break;
                    Log.Write("accept failed: " + e.Message);
                    Thread.Sleep(100);
                    continue;
                }
                if (Interlocked.Increment(ref connections) > MaxConnections)
                {
                    Interlocked.Decrement(ref connections);
                    try { client.Close(); } catch (Exception) { }
                    continue;
                }
                TcpClient c = client;
                Thread t = new Thread(delegate()
                {
                    try { new Connection(this, c).Run(); }
                    catch (Exception e) { Log.Write("connection error: " + e.Message); }
                    finally { Interlocked.Decrement(ref connections); }
                });
                t.IsBackground = true;
                t.Name = "conn";
                t.Start();
            }
        }
    }

    /// <summary>
    /// One client connection: newline-delimited JSON requests {id, token, method, params}.
    /// Requests run concurrently (a confirm dialog must not hold up activity or screenshots);
    /// responses {id, result} / {id, error} are written whole under a lock, possibly out of order.
    /// A wrong token or a malformed line closes the connection without a response.
    /// </summary>
    internal sealed class Connection
    {
        readonly Server server;
        readonly TcpClient client;
        readonly object writeLock = new object();
        readonly object pendingLock = new object();
        // Process ids of the `run` commands this connection is waiting for (guarded by itself).
        readonly List<int> runs = new List<int>();
        bool runsClosed;
        NetworkStream stream;
        int pending;
        volatile bool closed;

        [ThreadStatic]
        static Connection current;

        /// <summary>The connection whose request the calling thread is handling, or null.</summary>
        internal static Connection Current { get { return current; } }

        internal Connection(Server server, TcpClient client)
        {
            this.server = server;
            this.client = client;
        }

        internal void Run()
        {
            using (client)
            {
                try { ReadLoop(); }
                finally
                {
                    // Whatever ended the reading (the peer closed or reset the connection, a bad
                    // line): nobody is left to read the result of a command that is still
                    // running, so it must not run on (a gate that died would leave it for hours).
                    KillRuns();
                }
                if (closed) return;
                // The peer finished sending: answer what is still running, then close.
                lock (pendingLock)
                {
                    while (pending > 0) Monitor.Wait(pendingLock);
                }
                closed = true;
            }
        }

        void ReadLoop()
        {
            client.NoDelay = true;
            stream = client.GetStream();
            stream.ReadTimeout = 15000; // the first request must come soon
            stream.WriteTimeout = 120000;
            LineReader reader = new LineReader(stream, Server.MaxLine);
            bool authed = false;
            while (true)
            {
                byte[] raw;
                try { raw = reader.ReadLine(); }
                catch (InvalidDataException)
                {
                    Log.Write("request line too long; closing connection");
                    closed = true;
                    return;
                }
                catch (IOException) { return; }
                catch (ObjectDisposedException) { return; }
                if (raw == null) return;
                if (raw.Length == 0) continue;
                Dictionary<string, object> req = Json.ParseObject(Encoding.UTF8.GetString(raw));
                if (req == null || !server.TokenOk(Json.Get(req, "token")))
                {
                    Log.Write(req == null ? "malformed request; closing connection" : "wrong token; closing connection");
                    closed = true;
                    return;
                }
                if (!authed)
                {
                    authed = true;
                    stream.ReadTimeout = Timeout.Infinite;
                }
                Dispatch(req);
            }
        }

        /// <summary>
        /// Remember a `run` process this connection waits for. False when the connection is
        /// already closed: the caller ends the process at once.
        /// </summary>
        internal bool TrackRun(int pid)
        {
            lock (runs)
            {
                if (runsClosed) return false;
                runs.Add(pid);
                return true;
            }
        }

        /// <summary>
        /// The `run` returned (or is about to): what the command left running is the user's now
        /// (a program the AI opened for them) and stays when the connection closes.
        /// </summary>
        internal void ForgetRun(int pid)
        {
            lock (runs) runs.Remove(pid);
        }

        /// <summary>
        /// End the process tree of every `run` that has not returned yet. Under the lock, so a
        /// process id is never used after its run forgot it (the id could belong to another
        /// process by then).
        /// </summary>
        void KillRuns()
        {
            lock (runs)
            {
                runsClosed = true;
                foreach (int pid in runs)
                {
                    Log.Write("connection closed while run pid=" + pid + " was in progress; ending its process tree");
                    try { Runner.KillTree(pid); }
                    catch (Exception e) { Log.Write("could not end pid=" + pid + ": " + e.Message); }
                }
                runs.Clear();
            }
        }

        void Dispatch(Dictionary<string, object> req)
        {
            object id = Json.Get(req, "id");
            string method = Json.Str(req, "method", "");
            Dictionary<string, object> prm = Json.Obj(req, "params");
            if (prm == null) prm = new Dictionary<string, object>();
            lock (pendingLock) pending++;
            Thread t = new Thread(delegate()
            {
                current = this;
                try { Send(Methods.Handle(id, method, prm)); }
                finally
                {
                    lock (pendingLock)
                    {
                        pending--;
                        if (pending == 0) Monitor.PulseAll(pendingLock);
                    }
                }
            });
            t.IsBackground = true;
            t.Name = "req";
            t.Start();
        }

        void Send(Dictionary<string, object> resp)
        {
            string json;
            try { json = Json.Serialize(resp); }
            catch (Exception e)
            {
                Dictionary<string, object> err = new Dictionary<string, object>();
                err["id"] = Json.Get(resp, "id");
                err["error"] = "Could not encode the result: " + e.Message;
                json = Json.Serialize(err);
            }
            byte[] bytes = Encoding.ASCII.GetBytes(json + "\n");
            lock (writeLock)
            {
                if (closed) return;
                try { stream.Write(bytes, 0, bytes.Length); }
                catch (Exception e)
                {
                    Log.Write("write failed: " + e.Message);
                    closed = true;
                    try { client.Close(); } catch (Exception) { }
                }
            }
        }
    }

    /// <summary>Method dispatch (DESIGN §7).</summary>
    internal static class Methods
    {
        internal static readonly string[] Names = new string[]
        {
            "ping", "monitors", "screenshot", "windows", "input", "clipboard_get", "clipboard_set",
            "run", "confirm", "notify", "activity",
        };

        /// <summary>Run one request and build its response object.</summary>
        internal static Dictionary<string, object> Handle(object id, string method, Dictionary<string, object> p)
        {
            Dictionary<string, object> resp = new Dictionary<string, object>();
            resp["id"] = id;
            Stopwatch sw = Stopwatch.StartNew();
            try
            {
                resp["result"] = Call(method, p);
                Log.Write(method + " ok (" + sw.ElapsedMilliseconds + " ms)");
            }
            catch (HelperException e)
            {
                resp["error"] = e.Message;
                Log.Write(method + " error: " + e.Message);
            }
            catch (Exception e)
            {
                resp["error"] = "Desktop helper error in " + method + ": " + e.Message;
                Log.Write(method + " failed: " + e);
            }
            return resp;
        }

        static object Call(string method, Dictionary<string, object> p)
        {
            switch (method)
            {
                case "ping": return Ping();
                case "monitors": return Screens.MonitorList();
                case "screenshot": return Screens.Screenshot(p);
                case "windows": return WindowList.List();
                case "input": return InputOps.Run(p);
                case "clipboard_get": return RequireUi().ClipboardGet();
                case "clipboard_set": return RequireUi().ClipboardSet(Json.Str(p, "text", null));
                case "run": return Runner.Run(p);
                case "confirm": return RequireUi().Confirm(Json.Str(p, "title", ""), Json.Str(p, "message", ""), Json.Int(p, "timeoutSec", 60));
                case "notify": return RequireUi().Notify(Json.Str(p, "title", ""), Json.Str(p, "message", ""));
                case "activity": return RequireUi().Activity(Json.Str(p, "peer", ""), Json.Str(p, "text", ""));
                default: throw new HelperException("Unknown method: " + method);
            }
        }

        static UiHost RequireUi()
        {
            UiHost ui = Program.Ui;
            if (ui == null || ui.IsDisposed) throw new HelperException("The desktop helper is shutting down.");
            return ui;
        }

        static Dictionary<string, object> Ping()
        {
            Dictionary<string, object> d = new Dictionary<string, object>();
            d["version"] = Program.Version;
            d["sessionId"] = Program.SessionId;
            d["user"] = Program.User;
            d["elevated"] = Program.Elevated;
            d["locked"] = LockState.IsLocked();
            d["pid"] = Program.Pid;
            d["tray"] = Program.Opts != null && !Program.Opts.NoTray;
            // What this build can do beyond the first protocol; the gate reads the list defensively.
            d["features"] = new string[] { "confirm-guard", "run-kill-on-close", "input-budget" };
            return d;
        }
    }

    // ------------------------------------------------------------------------------------------
    // Screen: lock state, monitors, screenshots, windows
    // ------------------------------------------------------------------------------------------

    /// <summary>Whether the user's desktop is unavailable (locked, secure desktop, disconnected).</summary>
    internal static class LockState
    {
        /// <summary>True when OpenInputDesktop fails, the input desktop is not "Default", or LockApp is in front.</summary>
        internal static bool IsLocked()
        {
            IntPtr desk = Native.OpenInputDesktop(0, false, Native.DESKTOP_READOBJECTS | Native.DESKTOP_SWITCHDESKTOP);
            if (desk == IntPtr.Zero) return true;
            try
            {
                string name = DesktopName(desk);
                if (!string.IsNullOrEmpty(name) && !string.Equals(name, "Default", StringComparison.OrdinalIgnoreCase)) return true;
            }
            finally { Native.CloseDesktop(desk); }
            IntPtr fg = Native.GetForegroundWindow();
            if (fg != IntPtr.Zero)
            {
                uint pid;
                Native.GetWindowThreadProcessId(fg, out pid);
                if (string.Equals(WindowList.ProcessName((int)pid), "LockApp", StringComparison.OrdinalIgnoreCase)) return true;
            }
            return false;
        }

        static string DesktopName(IntPtr desk)
        {
            byte[] b = new byte[512];
            int needed;
            if (!Native.GetUserObjectInformation(desk, Native.UOI_NAME, b, b.Length, out needed)) return null;
            return Encoding.Unicode.GetString(b, 0, Math.Min(Math.Max(needed, 0), b.Length)).TrimEnd('\0');
        }
    }

    internal sealed class MonitorInfo
    {
        internal int Index;
        internal bool Primary;
        internal Rectangle Bounds;
        internal string Name;
    }

    /// <summary>Last screenshot mapping: screen = (X + ix / Scale, Y + iy / Scale).</summary>
    internal sealed class ImageMap
    {
        internal int X, Y, Width, Height, ImageWidth, ImageHeight;
        internal double Scale;
    }

    /// <summary>Monitors and screenshots, in physical pixels of the virtual screen.</summary>
    internal static class Screens
    {
        static readonly object mapLock = new object();
        static ImageMap lastMap;

        internal static ImageMap LastMap
        {
            get { lock (mapLock) return lastMap; }
            set { lock (mapLock) lastMap = value; }
        }

        internal static List<MonitorInfo> Enumerate()
        {
            List<MonitorInfo> list = new List<MonitorInfo>();
            Native.MonitorEnumProc cb = delegate(IntPtr hMon, IntPtr hdc, IntPtr rect, IntPtr data)
            {
                Native.MONITORINFOEX mi = new Native.MONITORINFOEX();
                mi.cbSize = Marshal.SizeOf(typeof(Native.MONITORINFOEX));
                if (Native.GetMonitorInfo(hMon, ref mi))
                {
                    MonitorInfo m = new MonitorInfo();
                    m.Index = list.Count;
                    m.Primary = (mi.dwFlags & 1) != 0;
                    m.Bounds = Rectangle.FromLTRB(mi.rcMonitor.Left, mi.rcMonitor.Top, mi.rcMonitor.Right, mi.rcMonitor.Bottom);
                    m.Name = mi.szDevice ?? "";
                    list.Add(m);
                }
                return true;
            };
            Native.EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, cb, IntPtr.Zero);
            GC.KeepAlive(cb);
            if (list.Count == 0)
            {
                MonitorInfo m = new MonitorInfo();
                m.Primary = true;
                m.Bounds = new Rectangle(0, 0, Native.GetSystemMetrics(Native.SM_CXSCREEN), Native.GetSystemMetrics(Native.SM_CYSCREEN));
                m.Name = "";
                list.Add(m);
            }
            return list;
        }

        /// <summary>Union of all monitor rectangles.</summary>
        internal static Rectangle Union(List<MonitorInfo> mons)
        {
            Rectangle u = Rectangle.Empty;
            foreach (MonitorInfo m in mons) u = u.IsEmpty ? m.Bounds : Rectangle.Union(u, m.Bounds);
            return u;
        }

        /// <summary>The virtual screen as Windows maps MOUSEEVENTF_VIRTUALDESK onto it.</summary>
        internal static Rectangle VirtualDesk()
        {
            int w = Native.GetSystemMetrics(Native.SM_CXVIRTUALSCREEN), h = Native.GetSystemMetrics(Native.SM_CYVIRTUALSCREEN);
            if (w > 0 && h > 0) return new Rectangle(Native.GetSystemMetrics(Native.SM_XVIRTUALSCREEN), Native.GetSystemMetrics(Native.SM_YVIRTUALSCREEN), w, h);
            return Union(Enumerate());
        }

        static MonitorInfo PrimaryOf(List<MonitorInfo> mons)
        {
            foreach (MonitorInfo m in mons) if (m.Primary) return m;
            return mons[0];
        }

        internal static string Describe(Rectangle r)
        {
            return "(" + r.X + "," + r.Y + " " + r.Width + "x" + r.Height + ")";
        }

        /// <summary>monitors → [{index, primary, x, y, width, height, name}].</summary>
        internal static List<object> MonitorList()
        {
            List<object> res = new List<object>();
            foreach (MonitorInfo m in Enumerate())
            {
                Dictionary<string, object> d = new Dictionary<string, object>();
                d["index"] = m.Index;
                d["primary"] = m.Primary;
                d["x"] = m.Bounds.X;
                d["y"] = m.Bounds.Y;
                d["width"] = m.Bounds.Width;
                d["height"] = m.Bounds.Height;
                d["name"] = m.Name;
                res.Add(d);
            }
            return res;
        }

        /// <summary>
        /// screenshot {monitor?: int|"all", region?: {x,y,width,height}, maxWidth?: 1600,
        /// maxHeight?: none, format?: "jpeg"|"png", quality?: 80}. region is in virtual-screen
        /// pixels and wins over monitor. The picture is scaled down, keeping its proportions,
        /// until it fits both limits.
        /// </summary>
        internal static Dictionary<string, object> Screenshot(Dictionary<string, object> p)
        {
            if (LockState.IsLocked()) throw new HelperException("Screen is locked");
            List<MonitorInfo> mons = Enumerate();
            Rectangle virt = Union(mons);
            Rectangle src;
            Dictionary<string, object> region = Json.Obj(p, "region");
            if (region != null)
            {
                double rx, ry, rw, rh;
                if (!Json.TryNum(Json.Get(region, "x"), out rx) || !Json.TryNum(Json.Get(region, "y"), out ry)
                    || !Json.TryNum(Json.Get(region, "width"), out rw) || !Json.TryNum(Json.Get(region, "height"), out rh))
                    throw new HelperException("region needs numeric x, y, width and height (screen pixels).");
                if (rw < 1 || rh < 1) throw new HelperException("region width and height must be at least 1.");
                src = new Rectangle((int)Math.Round(rx), (int)Math.Round(ry), (int)Math.Round(rw), (int)Math.Round(rh));
                src.Intersect(virt);
                if (src.Width < 1 || src.Height < 1) throw new HelperException("region is outside the screen " + Describe(virt) + ".");
            }
            else
            {
                object m = Json.Get(p, "monitor");
                string ms = m as string;
                double idx;
                if (m == null) src = PrimaryOf(mons).Bounds;
                else if (ms != null && ms.Trim().Equals("all", StringComparison.OrdinalIgnoreCase)) src = virt;
                else if (Json.TryNum(m, out idx))
                {
                    int i = (int)idx;
                    if (i != idx || i < 0 || i >= mons.Count)
                        throw new HelperException("monitor " + idx.ToString(CultureInfo.InvariantCulture) + " does not exist; this computer has " + mons.Count + " monitor(s): use 0 to " + (mons.Count - 1) + " or \"all\".");
                    src = mons[i].Bounds;
                }
                else throw new HelperException("monitor must be a monitor index or \"all\".");
            }

            string format = Json.Str(p, "format", "jpeg").Trim().ToLowerInvariant();
            if (format == "jpg") format = "jpeg";
            if (format != "jpeg" && format != "png") throw new HelperException("format must be \"jpeg\" or \"png\".");
            int quality = Math.Max(1, Math.Min(100, Json.Int(p, "quality", 80)));
            int maxWidth = Json.Int(p, "maxWidth", 1600);
            int maxHeight = Json.Int(p, "maxHeight", 0);
            double scale = 1.0;
            int ow = src.Width, oh = src.Height;
            if (maxWidth > 0 && src.Width > maxWidth)
            {
                scale = (double)maxWidth / src.Width;
                ow = maxWidth;
                oh = Math.Max(1, (int)Math.Round(src.Height * scale));
            }
            if (maxHeight > 0 && oh > maxHeight)
            {
                // A portrait monitor or a tall region: the height is the tighter limit.
                scale = (double)maxHeight / src.Height;
                oh = maxHeight;
                ow = Math.Max(1, (int)Math.Round(src.Width * scale));
            }

            byte[] bytes;
            using (Bitmap shot = Capture(src))
            {
                if (ow != src.Width || oh != src.Height)
                {
                    using (Bitmap small = Resize(shot, ow, oh)) bytes = Encode(small, format, quality);
                }
                else bytes = Encode(shot, format, quality);
            }

            ImageMap map = new ImageMap();
            map.X = src.X;
            map.Y = src.Y;
            map.Width = src.Width;
            map.Height = src.Height;
            map.ImageWidth = ow;
            map.ImageHeight = oh;
            map.Scale = scale;
            LastMap = map;

            Dictionary<string, object> res = new Dictionary<string, object>();
            res["data"] = Convert.ToBase64String(bytes);
            res["mime"] = format == "png" ? "image/png" : "image/jpeg";
            res["width"] = ow;
            res["height"] = oh;
            res["source"] = Json.RectDict(src);
            res["scale"] = scale;
            Native.POINT cur;
            if (Native.GetCursorPos(out cur))
            {
                Dictionary<string, object> c = new Dictionary<string, object>();
                c["x"] = cur.X;
                c["y"] = cur.Y;
                res["cursor"] = c;
            }
            return res;
        }

        static Bitmap Capture(Rectangle r)
        {
            Bitmap bmp = new Bitmap(r.Width, r.Height, PixelFormat.Format24bppRgb);
            try
            {
                using (Graphics g = Graphics.FromImage(bmp))
                    g.CopyFromScreen(r.X, r.Y, 0, 0, r.Size, CopyPixelOperation.SourceCopy);
                return bmp;
            }
            catch (Win32Exception e)
            {
                bmp.Dispose();
                throw new HelperException("Screen capture failed (" + e.Message + "); the session may be locked or disconnected.");
            }
        }

        static Bitmap Resize(Bitmap src, int w, int h)
        {
            Bitmap dst = new Bitmap(w, h, PixelFormat.Format24bppRgb);
            using (Graphics g = Graphics.FromImage(dst))
            using (ImageAttributes ia = new ImageAttributes())
            {
                g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                g.CompositingQuality = CompositingQuality.HighQuality;
                ia.SetWrapMode(WrapMode.TileFlipXY);
                g.DrawImage(src, new Rectangle(0, 0, w, h), 0, 0, src.Width, src.Height, GraphicsUnit.Pixel, ia);
            }
            return dst;
        }

        static byte[] Encode(Bitmap b, string format, int quality)
        {
            using (MemoryStream ms = new MemoryStream())
            {
                if (format == "png") b.Save(ms, ImageFormat.Png);
                else
                {
                    ImageCodecInfo codec = null;
                    foreach (ImageCodecInfo c in ImageCodecInfo.GetImageEncoders())
                        if (c.MimeType == "image/jpeg") codec = c;
                    if (codec == null) b.Save(ms, ImageFormat.Jpeg);
                    else
                    {
                        using (EncoderParameters ep = new EncoderParameters(1))
                        {
                            ep.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, (long)quality);
                            b.Save(ms, codec, ep);
                        }
                    }
                }
                return ms.ToArray();
            }
        }

        /// <summary>Map a point given in last-screenshot pixels to screen pixels.</summary>
        internal static Point FromImage(double ix, double iy, ImageMap map)
        {
            if (ix < 0 || iy < 0 || ix > map.ImageWidth || iy > map.ImageHeight)
                throw new HelperException("point (" + Fmt(ix) + "," + Fmt(iy) + ") is outside the last screenshot (" + map.ImageWidth + "x" + map.ImageHeight + ").");
            int x = map.X + (int)Math.Round(ix / map.Scale);
            int y = map.Y + (int)Math.Round(iy / map.Scale);
            x = Math.Min(x, map.X + map.Width - 1);
            y = Math.Min(y, map.Y + map.Height - 1);
            return new Point(x, y);
        }

        static string Fmt(double v)
        {
            return v.ToString("0.##", CultureInfo.InvariantCulture);
        }
    }

    /// <summary>Visible top-level windows.</summary>
    internal static class WindowList
    {
        /// <summary>windows → [{hwnd, title, pid, process, x, y, width, height, minimized, foreground}] in z-order.</summary>
        internal static List<object> List()
        {
            List<object> res = new List<object>();
            IntPtr fg = Native.GetForegroundWindow();
            Dictionary<uint, string> names = new Dictionary<uint, string>();
            Native.EnumWindowsProc cb = delegate(IntPtr h, IntPtr l)
            {
                try
                {
                    Dictionary<string, object> d = Describe(h, fg, names);
                    if (d != null) res.Add(d);
                }
                catch (Exception) { }
                return true;
            };
            Native.EnumWindows(cb, IntPtr.Zero);
            GC.KeepAlive(cb);
            return res;
        }

        static Dictionary<string, object> Describe(IntPtr h, IntPtr fg, Dictionary<uint, string> names)
        {
            if (!Native.IsWindowVisible(h)) return null;
            int len = Native.GetWindowTextLength(h);
            if (len <= 0) return null;
            if (IsCloaked(h)) return null;
            StringBuilder sb = new StringBuilder(len + 2);
            Native.GetWindowText(h, sb, sb.Capacity);
            string title = sb.ToString();
            if (title.Length == 0) return null;
            uint pid;
            Native.GetWindowThreadProcessId(h, out pid);
            string pname;
            if (!names.TryGetValue(pid, out pname))
            {
                pname = ProcessName((int)pid);
                names[pid] = pname;
            }
            Rectangle r = Bounds(h);
            Dictionary<string, object> d = new Dictionary<string, object>();
            d["hwnd"] = h.ToInt64();
            d["title"] = title;
            d["pid"] = (long)pid;
            d["process"] = pname;
            d["x"] = r.X;
            d["y"] = r.Y;
            d["width"] = r.Width;
            d["height"] = r.Height;
            d["minimized"] = Native.IsIconic(h);
            d["foreground"] = h == fg;
            return d;
        }

        /// <summary>First visible titled window whose title equals (preferred) or contains <paramref name="title"/>, case-insensitive.</summary>
        internal static IntPtr FindByTitle(string title)
        {
            IntPtr partial = IntPtr.Zero;
            foreach (object o in List())
            {
                Dictionary<string, object> d = (Dictionary<string, object>)o;
                string t = (string)d["title"];
                IntPtr h = new IntPtr((long)d["hwnd"]);
                if (string.Equals(t, title, StringComparison.OrdinalIgnoreCase)) return h;
                if (partial == IntPtr.Zero && t.IndexOf(title, StringComparison.OrdinalIgnoreCase) >= 0) partial = h;
            }
            return partial;
        }

        static bool IsCloaked(IntPtr h)
        {
            try
            {
                int v;
                return Native.DwmGetWindowAttributeInt(h, Native.DWMWA_CLOAKED, out v, 4) == 0 && v != 0;
            }
            catch (DllNotFoundException) { return false; }
            catch (EntryPointNotFoundException) { return false; }
        }

        static Rectangle Bounds(IntPtr h)
        {
            Native.RECT r;
            try
            {
                if (Native.DwmGetWindowAttribute(h, Native.DWMWA_EXTENDED_FRAME_BOUNDS, out r, Marshal.SizeOf(typeof(Native.RECT))) == 0)
                    return Rectangle.FromLTRB(r.Left, r.Top, r.Right, r.Bottom);
            }
            catch (DllNotFoundException) { }
            catch (EntryPointNotFoundException) { }
            if (Native.GetWindowRect(h, out r)) return Rectangle.FromLTRB(r.Left, r.Top, r.Right, r.Bottom);
            return Rectangle.Empty;
        }

        /// <summary>Process name without ".exe", or "" when it cannot be read.</summary>
        internal static string ProcessName(int pid)
        {
            try
            {
                using (Process p = Process.GetProcessById(pid)) return p.ProcessName;
            }
            catch (Exception) { return ""; }
        }
    }

    // ------------------------------------------------------------------------------------------
    // Input
    // ------------------------------------------------------------------------------------------

    /// <summary>
    /// input {actions:[...], coords?: "screen"|"image", budgetMs?} via SendInput. With budgetMs the
    /// call stops once that much time has passed since it arrived and fails with
    /// "timeout: N of M actions done": the gate gives up after its own limit and must not find
    /// the helper still typing afterwards.
    /// </summary>
    internal static class InputOps
    {
        const ushort VK_SHIFT = 0x10, VK_CONTROL = 0x11, VK_MENU = 0x12, VK_RETURN = 0x0D, VK_TAB = 0x09;
        static readonly object inputLock = new object();
        static readonly Dictionary<string, ushort> Named = BuildNamed();

        // The budget of the input call the current thread is running; null = no limit.
        [ThreadStatic]
        static Stopwatch budgetClock;
        [ThreadStatic]
        static long budgetLimit;

        /// <summary>Thrown inside one input call when its budget is used up; never leaves Run.</summary>
        sealed class BudgetExceeded : Exception
        {
        }

        static void CheckBudget()
        {
            if (budgetClock != null && budgetClock.ElapsedMilliseconds >= budgetLimit) throw new BudgetExceeded();
        }

        /// <summary>Sleep in short slices so the budget also ends a long wait.</summary>
        static void Pause(int ms)
        {
            Stopwatch sw = Stopwatch.StartNew();
            while (true)
            {
                CheckBudget();
                long left = ms - sw.ElapsedMilliseconds;
                if (left <= 0) return;
                Thread.Sleep((int)Math.Min(left, 50));
            }
        }

        internal static Dictionary<string, object> Run(Dictionary<string, object> p)
        {
            object[] actions = Json.Arr(p, "actions");
            if (actions == null || actions.Length == 0) throw new HelperException("input needs a non-empty actions array.");
            if (actions.Length > 1000) throw new HelperException("input accepts at most 1000 actions per call.");
            string coords = Json.Str(p, "coords", "screen");
            ImageMap map = null;
            if (coords == "image")
            {
                map = Screens.LastMap;
                if (map == null) throw new HelperException("coords \"image\" needs a screenshot first: take one, then use its pixel coordinates.");
            }
            else if (coords != "screen") throw new HelperException("coords must be \"screen\" or \"image\".");

            // The budget counts from the arrival of the call: waiting for another input call to
            // finish uses it up as well.
            double budget;
            bool limited = Json.TryNum(Json.Get(p, "budgetMs"), out budget);
            long limit = !limited || budget <= 0 ? 0 : (long)Math.Min(budget, 24.0 * 3600 * 1000);
            Stopwatch sw = Stopwatch.StartNew();

            int done = 0;
            bool locked = false;
            try
            {
                if (limited) Monitor.TryEnter(inputLock, (int)limit, ref locked);
                else Monitor.Enter(inputLock, ref locked);
                if (!locked) throw new HelperException("timeout: 0 of " + actions.Length + " actions done");
                budgetClock = limited ? sw : null;
                budgetLimit = limit;
                for (int i = 0; i < actions.Length; i++)
                {
                    Dictionary<string, object> a = actions[i] as Dictionary<string, object>;
                    string type = a == null ? "" : Json.Str(a, "type", "");
                    try
                    {
                        CheckBudget();
                        CheckAllowed();
                        if (a == null) throw new HelperException("each action must be an object.");
                        Perform(type, a, map);
                    }
                    catch (BudgetExceeded)
                    {
                        // Exactly this text (the gate matches it): an action that was cut short
                        // (a long wait, a long text) does not count as done.
                        throw new HelperException("timeout: " + done + " of " + actions.Length + " actions done");
                    }
                    catch (HelperException e)
                    {
                        // The gate recognizes the prefix: it stays at the start of the message.
                        if (e.Message.StartsWith(HelperException.ConfirmPending, StringComparison.Ordinal))
                            throw new HelperException(e.Message + " " + done + " of " + actions.Length + " action(s) were done.");
                        throw new HelperException("Action " + i + " (" + (type.Length > 0 ? type : "?") + ") failed: " + e.Message
                            + " " + done + " of " + actions.Length + " action(s) were done.");
                    }
                    done++;
                }
            }
            finally
            {
                budgetClock = null;
                if (locked) Monitor.Exit(inputLock);
            }
            Dictionary<string, object> res = new Dictionary<string, object>();
            res["done"] = done;
            return res;
        }

        static void CheckAllowed()
        {
            UiHost ui = Program.Ui;
            if (ui != null && ui.ConfirmOpen)
                throw new HelperException(HelperException.ConfirmPending + " a bunshin confirmation dialog is open on this computer; input is blocked until the person there answers it.");
            if (LockState.IsLocked()) throw new HelperException("Screen is locked");
        }

        static void Perform(string type, Dictionary<string, object> a, ImageMap map)
        {
            Point pt;
            switch (type)
            {
                case "move":
                    if (!TryPoint(a, map, out pt)) throw new HelperException("move needs x and y.");
                    MoveTo(pt);
                    break;
                case "click":
                    if (TryPoint(a, map, out pt)) MoveTo(pt);
                    Click(Json.Str(a, "button", "left"), Math.Max(1, Math.Min(10, Json.Int(a, "count", 1))));
                    break;
                case "down":
                case "up":
                {
                    uint down, up;
                    ButtonFlags(Json.Str(a, "button", "left"), out down, out up);
                    SendMouse(type == "down" ? down : up, 0);
                    break;
                }
                case "scroll":
                    if (TryPoint(a, map, out pt)) MoveTo(pt);
                    Scroll(Json.Num(a, "dy", 0), Json.Num(a, "dx", 0));
                    break;
                case "type":
                    TypeText(Json.Str(a, "text", null));
                    break;
                case "key":
                    PressKeys(ParseKeys(Json.Str(a, "keys", null)));
                    break;
                case "wait":
                    Pause(Math.Max(0, Math.Min(10000, Json.Int(a, "ms", 0))));
                    break;
                case "focus":
                    Focus(a);
                    break;
                case "launch":
                    Launch(a);
                    break;
                default:
                    throw new HelperException("unknown action type \"" + type + "\"; use move, click, down, up, scroll, type, key, wait, focus or launch.");
            }
        }

        static bool TryPoint(Dictionary<string, object> a, ImageMap map, out Point pt)
        {
            pt = Point.Empty;
            bool hx = Json.Has(a, "x"), hy = Json.Has(a, "y");
            if (!hx && !hy) return false;
            double x, y;
            if (!hx || !hy || !Json.TryNum(Json.Get(a, "x"), out x) || !Json.TryNum(Json.Get(a, "y"), out y))
                throw new HelperException("x and y must both be numbers.");
            pt = map != null ? Screens.FromImage(x, y, map) : new Point((int)Math.Round(x), (int)Math.Round(y));
            Rectangle v = Screens.Union(Screens.Enumerate());
            if (!v.Contains(pt)) throw new HelperException("point (" + pt.X + "," + pt.Y + ") is outside the screen " + Screens.Describe(v) + ".");
            return true;
        }

        /// <summary>
        /// Normalized absolute coordinate (0..65535) for a pixel offset within the virtual desk.
        /// Windows maps n back to floor(n * size / 65536); this rounding always lands on the pixel.
        /// </summary>
        internal static int Normalize(int offset, int size)
        {
            if (size <= 1) return 0;
            long n = ((long)offset * 65536) / size + (offset < 0 ? -1 : 1);
            if (n < 0) n = 0;
            if (n > 65535) n = 65535;
            return (int)n;
        }

        /// <summary>Absolute move (MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK), verified with GetCursorPos.</summary>
        internal static void MoveTo(Point pt)
        {
            Rectangle v = Screens.VirtualDesk();
            Native.INPUT[] inp = new Native.INPUT[1];
            inp[0].type = Native.INPUT_MOUSE;
            inp[0].U.mi.dx = Normalize(pt.X - v.X, v.Width);
            inp[0].U.mi.dy = Normalize(pt.Y - v.Y, v.Height);
            inp[0].U.mi.dwFlags = Native.MOUSEEVENTF_MOVE | Native.MOUSEEVENTF_ABSOLUTE | Native.MOUSEEVENTF_VIRTUALDESK;
            Send(inp);
            // SendInput is applied asynchronously; give it a moment, then correct any rounding.
            for (int i = 0; i < 10; i++)
            {
                Native.POINT cur;
                if (Native.GetCursorPos(out cur) && cur.X == pt.X && cur.Y == pt.Y) return;
                Thread.Sleep(5);
            }
            Native.SetCursorPos(pt.X, pt.Y);
        }

        static void ButtonFlags(string button, out uint down, out uint up)
        {
            switch ((button ?? "left").ToLowerInvariant())
            {
                case "left": down = Native.MOUSEEVENTF_LEFTDOWN; up = Native.MOUSEEVENTF_LEFTUP; break;
                case "right": down = Native.MOUSEEVENTF_RIGHTDOWN; up = Native.MOUSEEVENTF_RIGHTUP; break;
                case "middle": down = Native.MOUSEEVENTF_MIDDLEDOWN; up = Native.MOUSEEVENTF_MIDDLEUP; break;
                default: throw new HelperException("button must be left, right or middle.");
            }
        }

        static void Click(string button, int count)
        {
            uint down, up;
            ButtonFlags(button, out down, out up);
            for (int i = 0; i < count; i++)
            {
                SendMouse(down, 0);
                Thread.Sleep(10);
                SendMouse(up, 0);
                if (i + 1 < count) Thread.Sleep(40);
            }
        }

        static void Scroll(double dy, double dx)
        {
            if (dy == 0 && dx == 0) throw new HelperException("scroll needs dy (wheel notches, + = up) or dx (+ = right).");
            dy = Math.Max(-100, Math.Min(100, dy));
            dx = Math.Max(-100, Math.Min(100, dx));
            if (dy != 0) SendMouse(Native.MOUSEEVENTF_WHEEL, (int)Math.Round(dy * 120));
            if (dx != 0) SendMouse(Native.MOUSEEVENTF_HWHEEL, (int)Math.Round(dx * 120));
        }

        static void SendMouse(uint flags, int data)
        {
            Native.INPUT[] inp = new Native.INPUT[1];
            inp[0].type = Native.INPUT_MOUSE;
            inp[0].U.mi.dwFlags = flags;
            inp[0].U.mi.mouseData = unchecked((uint)data);
            Send(inp);
        }

        static void Send(Native.INPUT[] inputs)
        {
            if (inputs.Length == 0) return;
            uint n = Native.SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(Native.INPUT)));
            if (n != inputs.Length)
                throw new HelperException("Windows rejected the input (error " + Marshal.GetLastWin32Error() + "); the screen may be locked or a secure desktop (UAC prompt) is showing.");
        }

        static Native.INPUT KeyInput(ushort vk, bool up)
        {
            Native.INPUT i = new Native.INPUT();
            i.type = Native.INPUT_KEYBOARD;
            i.U.ki.wVk = vk;
            i.U.ki.wScan = (ushort)Native.MapVirtualKey(vk, 0);
            i.U.ki.dwFlags = (up ? Native.KEYEVENTF_KEYUP : 0) | (IsExtended(vk) ? Native.KEYEVENTF_EXTENDEDKEY : 0);
            return i;
        }

        static Native.INPUT CharInput(char c, bool up)
        {
            Native.INPUT i = new Native.INPUT();
            i.type = Native.INPUT_KEYBOARD;
            i.U.ki.wScan = c;
            i.U.ki.dwFlags = Native.KEYEVENTF_UNICODE | (up ? Native.KEYEVENTF_KEYUP : 0);
            return i;
        }

        static bool IsExtended(ushort vk)
        {
            return (vk >= 0x21 && vk <= 0x28) || vk == 0x2C || vk == 0x2D || vk == 0x2E || vk == 0x5B || vk == 0x5C || vk == 0x5D
                || vk == 0x6F || vk == 0x90 || vk == 0xA3 || vk == 0xA5;
        }

        /// <summary>type {text}: KEYEVENTF_UNICODE per UTF-16 unit; "\n" (or "\r\n") → Enter, "\t" → Tab.</summary>
        static void TypeText(string text)
        {
            if (text == null) throw new HelperException("type needs text.");
            if (text.Length > 100000) throw new HelperException("type accepts at most 100000 characters per action.");
            List<Native.INPUT> batch = new List<Native.INPUT>();
            for (int i = 0; i < text.Length; i++)
            {
                char c = text[i];
                if (c == '\r' || c == '\n')
                {
                    if (c == '\r' && i + 1 < text.Length && text[i + 1] == '\n') continue;
                    batch.Add(KeyInput(VK_RETURN, false));
                    batch.Add(KeyInput(VK_RETURN, true));
                }
                else if (c == '\t')
                {
                    batch.Add(KeyInput(VK_TAB, false));
                    batch.Add(KeyInput(VK_TAB, true));
                }
                else
                {
                    batch.Add(CharInput(c, false));
                    batch.Add(CharInput(c, true));
                }
                if (batch.Count >= 64 && !char.IsHighSurrogate(c))
                {
                    Send(batch.ToArray());
                    batch.Clear();
                    Thread.Sleep(8);
                    CheckBudget(); // a long text stops between batches, never inside a character
                }
            }
            if (batch.Count > 0) Send(batch.ToArray());
        }

        static Dictionary<string, ushort> BuildNamed()
        {
            Dictionary<string, ushort> d = new Dictionary<string, ushort>(StringComparer.OrdinalIgnoreCase);
            d["ctrl"] = VK_CONTROL; d["control"] = VK_CONTROL;
            d["alt"] = VK_MENU; d["option"] = VK_MENU;
            d["shift"] = VK_SHIFT;
            d["win"] = 0x5B; d["windows"] = 0x5B; d["cmd"] = 0x5B; d["meta"] = 0x5B; d["super"] = 0x5B;
            d["enter"] = VK_RETURN; d["return"] = VK_RETURN;
            d["esc"] = 0x1B; d["escape"] = 0x1B;
            d["tab"] = VK_TAB;
            d["backspace"] = 0x08;
            d["delete"] = 0x2E; d["del"] = 0x2E;
            d["insert"] = 0x2D; d["ins"] = 0x2D;
            d["home"] = 0x24; d["end"] = 0x23;
            d["pageup"] = 0x21; d["pgup"] = 0x21;
            d["pagedown"] = 0x22; d["pgdn"] = 0x22;
            d["up"] = 0x26; d["down"] = 0x28; d["left"] = 0x25; d["right"] = 0x27;
            d["space"] = 0x20;
            d["capslock"] = 0x14; d["numlock"] = 0x90; d["scrolllock"] = 0x91;
            d["printscreen"] = 0x2C; d["prtsc"] = 0x2C; d["pause"] = 0x13;
            d["apps"] = 0x5D; d["contextmenu"] = 0x5D;
            for (int i = 1; i <= 24; i++) d["f" + i.ToString(CultureInfo.InvariantCulture)] = (ushort)(0x70 + i - 1);
            return d;
        }

        /// <summary>Split "ctrl+shift+esc" (also "ctrl++") into key names.</summary>
        internal static List<string> SplitCombo(string spec)
        {
            List<string> parts = new List<string>();
            StringBuilder cur = new StringBuilder();
            foreach (char c in spec)
            {
                if (c == '+' && cur.ToString().Trim().Length > 0)
                {
                    parts.Add(cur.ToString());
                    cur.Length = 0;
                }
                else cur.Append(c);
            }
            if (cur.Length > 0) parts.Add(cur.ToString());
            return parts;
        }

        /// <summary>Virtual-key codes to press, in order (released in reverse). Throws HelperException for unknown names.</summary>
        internal static List<ushort> ParseKeys(string spec)
        {
            if (spec == null || spec.Trim().Length == 0) throw new HelperException("key needs keys, e.g. \"ctrl+c\".");
            List<ushort> vks = new List<ushort>();
            foreach (string raw in SplitCombo(spec))
            {
                string name = raw.Trim();
                if (name.Length == 0) name = raw.Length > 0 ? raw.Substring(0, 1) : raw;
                ushort vk;
                int mods;
                if (!LookupKey(name, out vk, out mods))
                    throw new HelperException("unknown key \"" + name + "\"; use names like ctrl, alt, shift, win, enter, esc, tab, f1-f24, a-z, 0-9 or a single character.");
                if ((mods & 2) != 0) AddUnique(vks, VK_CONTROL);
                if ((mods & 4) != 0) AddUnique(vks, VK_MENU);
                if ((mods & 1) != 0) AddUnique(vks, VK_SHIFT);
                AddUnique(vks, vk);
            }
            return vks;
        }

        static void AddUnique(List<ushort> list, ushort vk)
        {
            if (!list.Contains(vk)) list.Add(vk);
        }

        static bool LookupKey(string name, out ushort vk, out int mods)
        {
            mods = 0;
            if (Named.TryGetValue(name, out vk)) return true;
            if (name.Length == 1)
            {
                char c = name[0];
                if (c >= 'a' && c <= 'z') { vk = (ushort)(c - 'a' + 0x41); return true; }
                if (c >= 'A' && c <= 'Z') { vk = (ushort)c; return true; }
                if (c >= '0' && c <= '9') { vk = (ushort)c; return true; }
                short r = Native.VkKeyScan(c);
                if (r == -1 || (r & 0xff) == 0xff) { vk = 0; return false; }
                vk = (ushort)(r & 0xff);
                mods = (r >> 8) & 0x7;
                return true;
            }
            vk = 0;
            return false;
        }

        static void PressKeys(List<ushort> vks)
        {
            Native.INPUT[] inp = new Native.INPUT[vks.Count * 2];
            for (int i = 0; i < vks.Count; i++)
            {
                inp[i] = KeyInput(vks[i], false);
                inp[vks.Count * 2 - 1 - i] = KeyInput(vks[i], true);
            }
            Send(inp);
        }

        static void Focus(Dictionary<string, object> a)
        {
            IntPtr h;
            if (Json.Has(a, "hwnd"))
            {
                double v;
                if (!Json.TryNum(Json.Get(a, "hwnd"), out v)) throw new HelperException("hwnd must be a number.");
                h = new IntPtr((long)v);
                if (!Native.IsWindow(h)) throw new HelperException("no window with hwnd " + ((long)v).ToString(CultureInfo.InvariantCulture) + "; list windows first.");
            }
            else
            {
                string title = Json.Str(a, "title", "");
                if (title.Length == 0) throw new HelperException("focus needs hwnd or title.");
                h = WindowList.FindByTitle(title);
                if (h == IntPtr.Zero) throw new HelperException("no visible window title contains \"" + title + "\".");
            }
            if (Native.IsIconic(h)) Native.ShowWindow(h, Native.SW_RESTORE);
            if (!ForceForeground(h)) throw new HelperException("Windows did not let bunshin bring the window to the front.");
        }

        static bool ForceForeground(IntPtr h)
        {
            if (Native.GetForegroundWindow() == h) return true;
            Native.SetForegroundWindow(h);
            if (WaitForeground(h)) return true;
            uint pid;
            uint fgThread = Native.GetWindowThreadProcessId(Native.GetForegroundWindow(), out pid);
            uint me = Native.GetCurrentThreadId();
            bool attached = fgThread != 0 && fgThread != me && Native.AttachThreadInput(me, fgThread, true);
            try
            {
                Native.BringWindowToTop(h);
                Native.SetForegroundWindow(h);
            }
            finally
            {
                if (attached) Native.AttachThreadInput(me, fgThread, false);
            }
            if (WaitForeground(h)) return true;
            // Last resort: a synthetic Alt press makes this process the source of the last input
            // event, which lifts the foreground lock for the next SetForegroundWindow.
            Send(new Native.INPUT[] { KeyInput(VK_MENU, false) });
            Native.SetForegroundWindow(h);
            Send(new Native.INPUT[] { KeyInput(VK_MENU, true) });
            return WaitForeground(h);
        }

        static bool WaitForeground(IntPtr h)
        {
            for (int i = 0; i < 10; i++)
            {
                if (Native.GetForegroundWindow() == h) return true;
                Thread.Sleep(20);
            }
            return false;
        }

        static void Launch(Dictionary<string, object> a)
        {
            string path = Json.Str(a, "path", "");
            if (path.Length == 0) throw new HelperException("launch needs path.");
            string args = null;
            object[] list = Json.Arr(a, "args");
            if (list != null)
            {
                List<string> quoted = new List<string>();
                foreach (object o in list) quoted.Add(Runner.QuoteArg(Convert.ToString(o, CultureInfo.InvariantCulture)));
                args = string.Join(" ", quoted.ToArray());
            }
            else args = Json.Str(a, "args", null);
            UiHost ui = Program.Ui;
            if (ui == null) throw new HelperException("The desktop helper is shutting down.");
            ui.Launch(path, args);
        }
    }

    // ------------------------------------------------------------------------------------------
    // Commands in the desktop session
    // ------------------------------------------------------------------------------------------

    /// <summary>run {command, cwd?, timeoutMs?: 60000, shell?: "powershell"|"cmd"} → {exitCode, stdout, stderr, timedOut}.</summary>
    internal static class Runner
    {
        /// <summary>Same prefix as the gate's service-session PowerShell (DESIGN §5.4).</summary>
        internal const string PsPrefix = "[Console]::OutputEncoding=[Text.Encoding]::UTF8;$OutputEncoding=[Text.Encoding]::UTF8;$ProgressPreference='SilentlyContinue';";
        const int MaxCapture = 8 * 1024 * 1024;

        internal static Dictionary<string, object> Run(Dictionary<string, object> p)
        {
            string command = Json.Str(p, "command", null);
            if (command == null || command.Trim().Length == 0) throw new HelperException("run needs a command.");
            string shell = Json.Str(p, "shell", "powershell").Trim().ToLowerInvariant();
            int timeoutMs = Math.Max(1, Math.Min(24 * 3600 * 1000, Json.Int(p, "timeoutMs", 60000)));
            // Nothing is started behind a question the person has not answered yet (the command
            // could be what answers it, or what the answer is about).
            UiHost ui = Program.Ui;
            if (ui != null && ui.ConfirmOpen)
                throw new HelperException(HelperException.ConfirmPending + " a bunshin confirmation dialog is open on this computer; run is refused until the person there answers it.");
            ProcessStartInfo psi = BuildStartInfo(shell, command);
            string cwd = Json.Str(p, "cwd", null);
            if (!string.IsNullOrEmpty(cwd))
            {
                if (!Directory.Exists(cwd)) throw new HelperException("cwd does not exist: " + cwd);
                psi.WorkingDirectory = cwd;
            }
            else psi.WorkingDirectory = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
            return Execute(psi, timeoutMs);
        }

        /// <summary>
        /// powershell: -EncodedCommand, so no quoting problems (its error stream comes back as CLIXML,
        /// which Execute turns into plain text); cmd: /d /s /c "chcp 65001>nul &amp; ...".
        /// </summary>
        internal static ProcessStartInfo BuildStartInfo(string shell, string command)
        {
            ProcessStartInfo psi;
            if (shell == "powershell")
            {
                string encoded = Convert.ToBase64String(Encoding.Unicode.GetBytes(PsPrefix + command));
                if (encoded.Length > 32000) throw new HelperException("command is too long for the desktop session (about 12000 characters at most); put it in a script file.");
                psi = new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, @"WindowsPowerShell\v1.0\powershell.exe"));
                psi.Arguments = "-NoProfile -NonInteractive -EncodedCommand " + encoded;
            }
            else if (shell == "cmd")
            {
                if (command.Length > 8000) throw new HelperException("command is too long for cmd (8000 characters at most); use powershell or a script file.");
                psi = new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "cmd.exe"));
                psi.Arguments = "/d /s /c \"chcp 65001>nul & " + command + "\"";
            }
            else throw new HelperException("shell must be \"powershell\" or \"cmd\".");
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.WindowStyle = ProcessWindowStyle.Hidden;
            psi.RedirectStandardInput = true;
            psi.RedirectStandardOutput = true;
            psi.RedirectStandardError = true;
            return psi;
        }

        internal static Dictionary<string, object> Execute(ProcessStartInfo psi, int timeoutMs)
        {
            Stopwatch sw = Stopwatch.StartNew();
            Process proc;
            try { proc = Process.Start(psi); }
            catch (Win32Exception e) { throw new HelperException("could not start " + Path.GetFileName(psi.FileName) + ": " + e.Message); }
            using (proc)
            {
                // The connection that asked for this command: when it closes before the command
                // returned, Connection.KillRuns ends the process tree.
                Connection conn = Connection.Current;
                int pid = proc.Id;
                Collector outC = null, errC = null;
                try
                {
                    if (conn != null && !conn.TrackRun(pid)) KillTree(pid); // closed while the process was starting
                    try { proc.StandardInput.Close(); } catch (Exception) { }
                    outC = new Collector(proc.StandardOutput.BaseStream, MaxCapture);
                    errC = new Collector(proc.StandardError.BaseStream, MaxCapture);
                    bool timedOut = !proc.WaitForExit(timeoutMs);
                    if (timedOut)
                    {
                        KillTree(pid);
                        proc.WaitForExit(5000);
                    }
                    // Grandchildren may keep the pipes open; do not wait for them forever, and do
                    // not leave a reader thread behind for each such command either.
                    outC.Join(2000);
                    errC.Join(2000);
                    outC.Stop();
                    errC.Stop();
                    int exitCode = -1;
                    if (!timedOut)
                    {
                        try { exitCode = proc.ExitCode; } catch (Exception) { }
                    }
                    Dictionary<string, object> res = new Dictionary<string, object>();
                    res["exitCode"] = exitCode;
                    res["stdout"] = outC.Text();
                    res["stderr"] = StripClixml(errC.Text());
                    res["timedOut"] = timedOut;
                    res["ms"] = sw.ElapsedMilliseconds;
                    return res;
                }
                finally
                {
                    // Before proc is disposed: while its handle is open the process id cannot be
                    // given to another process, so the connection never ends a stranger.
                    if (conn != null) conn.ForgetRun(pid);
                    if (outC != null) outC.Stop();
                    if (errC != null) errC.Stop();
                }
            }
        }

        /// <summary>taskkill /T /F: the process and everything it started.</summary>
        internal static void KillTree(int pid)
        {
            try
            {
                ProcessStartInfo k = new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "taskkill.exe"), "/PID " + pid.ToString(CultureInfo.InvariantCulture) + " /T /F");
                k.UseShellExecute = false;
                k.CreateNoWindow = true;
                k.WindowStyle = ProcessWindowStyle.Hidden;
                k.RedirectStandardOutput = true;
                k.RedirectStandardError = true;
                using (Process p = Process.Start(k))
                {
                    p.StandardOutput.ReadToEnd();
                    p.WaitForExit(10000);
                }
            }
            catch (Exception e) { Log.Write("taskkill failed: " + e.Message); }
        }

        /// <summary>UTF-8 when valid (BOM stripped), else the ANSI code page (e.g. GBK).</summary>
        internal static string DecodeOutput(byte[] data)
        {
            return DecodeOutput(data, false);
        }

        /// <summary>
        /// <paramref name="cut"/>: the bytes may stop in the middle of a character (output cut at
        /// the capture limit, or reading stopped before the end). An incomplete last UTF-8
        /// sequence is dropped first, or megabytes of valid UTF-8 would be decoded with the ANSI
        /// code page because of one cut character.
        /// </summary>
        internal static string DecodeOutput(byte[] data, bool cut)
        {
            int off = data.Length >= 3 && data[0] == 0xEF && data[1] == 0xBB && data[2] == 0xBF ? 3 : 0;
            int len = data.Length - off;
            if (cut) len = CompleteUtf8Length(data, off, len);
            try { return new UTF8Encoding(false, true).GetString(data, off, len); }
            catch (ArgumentException) { return Encoding.Default.GetString(data); }
        }

        /// <summary>
        /// Length of data[off .. off+len) without an incomplete UTF-8 sequence at its end (looks
        /// back at most 3 bytes). Bytes that are not UTF-8 at all are left as they are.
        /// </summary>
        internal static int CompleteUtf8Length(byte[] data, int off, int len)
        {
            int end = off + len;
            int i = end - 1;
            int back = 0;
            while (i >= off && back < 3 && (data[i] & 0xC0) == 0x80)
            {
                i--;
                back++;
            }
            if (i < off) return len;
            int lead = data[i];
            int need = lead >= 0xF0 ? 4 : lead >= 0xE0 ? 3 : lead >= 0xC0 ? 2 : 1;
            if (need > 1 && end - i < need) return i - off;
            return len;
        }

        /// <summary>
        /// Turn PowerShell "#&lt; CLIXML" serialization (written to stderr by -EncodedCommand when
        /// stderr is redirected) into plain text: text outside the &lt;Objs&gt; block is kept, error /
        /// warning / verbose / debug / information strings become lines, progress records are dropped.
        /// </summary>
        internal static string StripClixml(string s)
        {
            if (s.IndexOf("#< CLIXML", StringComparison.Ordinal) < 0) return s;
            s = Regex.Replace(s, "#< CLIXML\r?\n?", "");
            return Regex.Replace(s, "<Objs\\b[\\s\\S]*?(?:</Objs>|$)", delegate(Match objs)
            {
                StringBuilder sb = new StringBuilder();
                foreach (Match m in Regex.Matches(objs.Value, "<S S=\"(Error|Warning|Verbose|Debug|Information)\">([\\s\\S]*?)</S>", RegexOptions.IgnoreCase))
                {
                    string kind = m.Groups[1].Value.ToLowerInvariant();
                    string text = UnescapePsXml(WebUtility.HtmlDecode(m.Groups[2].Value));
                    if (kind == "warning" || kind == "verbose" || kind == "debug")
                    {
                        text = kind.ToUpperInvariant() + ": " + text;
                        if (!text.EndsWith("\n", StringComparison.Ordinal)) text += "\r\n";
                    }
                    sb.Append(text);
                }
                return sb.ToString();
            });
        }

        static string UnescapePsXml(string s)
        {
            StringBuilder sb = new StringBuilder(s.Length);
            for (int i = 0; i < s.Length; i++)
            {
                int code;
                if (s[i] == '_' && i + 6 < s.Length && s[i + 1] == 'x' && s[i + 6] == '_'
                    && int.TryParse(s.Substring(i + 2, 4), NumberStyles.HexNumber, CultureInfo.InvariantCulture, out code))
                {
                    sb.Append((char)code);
                    i += 6;
                }
                else sb.Append(s[i]);
            }
            return sb.ToString();
        }

        /// <summary>Quote one argument for CreateProcess / CommandLineToArgvW.</summary>
        internal static string QuoteArg(string s)
        {
            if (s == null) s = "";
            if (s.Length > 0 && s.IndexOfAny(new char[] { ' ', '\t', '"' }) < 0) return s;
            StringBuilder sb = new StringBuilder("\"");
            int backslashes = 0;
            foreach (char c in s)
            {
                if (c == '\\')
                {
                    backslashes++;
                    continue;
                }
                if (c == '"')
                {
                    sb.Append('\\', backslashes * 2 + 1);
                    sb.Append('"');
                }
                else
                {
                    sb.Append('\\', backslashes);
                    sb.Append(c);
                }
                backslashes = 0;
            }
            sb.Append('\\', backslashes * 2);
            sb.Append('"');
            return sb.ToString();
        }

        /// <summary>Reads a stream to the end on a background thread, keeping at most <c>cap</c> bytes.</summary>
        sealed class Collector
        {
            readonly Stream stream;
            readonly int cap;
            readonly MemoryStream buf = new MemoryStream();
            readonly Thread thread;
            readonly object handleLock = new object();
            IntPtr threadHandle = IntPtr.Zero; // real handle of the reader thread while it reads (handleLock)
            volatile bool stop;
            bool stopCalled; // only the thread that runs the command calls Stop
            bool truncated;
            bool cut; // reading was stopped before the end of the stream (guarded by buf)

            internal Collector(Stream stream, int cap)
            {
                this.stream = stream;
                this.cap = cap;
                thread = new Thread(Loop);
                thread.IsBackground = true;
                thread.Name = "run-output";
                thread.Start();
            }

            void Loop()
            {
                byte[] b = new byte[65536];
                try
                {
                    // Stop() needs a real handle of this thread to interrupt a blocked read.
                    IntPtr self = Native.GetCurrentProcess();
                    IntPtr h;
                    if (Native.DuplicateHandle(self, Native.GetCurrentThread(), self, out h, 0, false, Native.DUPLICATE_SAME_ACCESS))
                    {
                        lock (handleLock) threadHandle = h;
                    }
                    int n;
                    while (!stop && (n = stream.Read(b, 0, b.Length)) > 0)
                    {
                        lock (buf)
                        {
                            int room = cap - (int)buf.Length;
                            if (room > 0) buf.Write(b, 0, Math.Min(room, n));
                            if (n > room) truncated = true;
                        }
                    }
                }
                catch (Exception) { }
                finally
                {
                    lock (handleLock)
                    {
                        if (threadHandle != IntPtr.Zero) Native.CloseHandle(threadHandle);
                        threadHandle = IntPtr.Zero;
                    }
                }
            }

            internal void Join(int ms) { thread.Join(ms); }

            /// <summary>
            /// End the reader thread when it is still waiting for output (a program the command
            /// left running holds the pipe open and may do so for days). Closing the stream from
            /// here would not end a read that is in progress on a synchronous pipe; cancelling the
            /// thread's pending I/O does. Idempotent.
            /// </summary>
            internal void Stop()
            {
                if (stopCalled) return;
                stopCalled = true;
                if (thread.IsAlive)
                {
                    lock (buf) cut = true;
                }
                stop = true;
                // The thread may be between two reads at this moment: ask again until it is gone.
                for (int i = 0; i < 40 && thread.IsAlive; i++)
                {
                    lock (handleLock)
                    {
                        if (threadHandle != IntPtr.Zero) Native.CancelSynchronousIo(threadHandle);
                    }
                    thread.Join(25);
                }
                if (thread.IsAlive)
                {
                    Log.Write("run: an output reader is still waiting for a program the command left running");
                    return;
                }
                try { stream.Dispose(); } catch (Exception) { }
            }

            internal string Text()
            {
                byte[] data;
                bool t, c;
                lock (buf)
                {
                    data = buf.ToArray();
                    t = truncated;
                    c = cut;
                }
                string s = DecodeOutput(data, t || c);
                if (t) s += "\n[bunshin: output truncated at " + (cap / (1024 * 1024)) + " MB]";
                return s;
            }
        }
    }

    // ------------------------------------------------------------------------------------------
    // UI thread: tray, clipboard, notifications, confirm dialogs, launching
    // ------------------------------------------------------------------------------------------

    /// <summary>
    /// Hidden form owned by the WinForms (STA) thread. Everything that needs that thread
    /// (clipboard, dialogs, tray, ShellExecute) is marshalled here with Control.Invoke.
    /// </summary>
    internal sealed class UiHost : Form
    {
        const string IdleText = "bunshin 影分身 桌面助手";
        NotifyIcon tray;
        Icon idleIcon, activeIcon;
        System.Windows.Forms.Timer activityTimer;
        int pendingConfirms; // any thread (Interlocked)
        int openDialogs;     // UI thread only

        internal UiHost(bool withTray)
        {
            ShowInTaskbar = false;
            FormBorderStyle = FormBorderStyle.None;
            StartPosition = FormStartPosition.Manual;
            Location = new Point(-32000, -32000);
            Size = new Size(1, 1);
            Text = "bunshin-desktop";
            CreateHandle();
            if (withTray) SetupTray();
        }

        protected override void SetVisibleCore(bool value)
        {
            base.SetVisibleCore(false); // never shown
        }

        protected override void WndProc(ref Message m)
        {
            if (m.Msg == 0x0010) // WM_CLOSE: exit cleanly (CloseWatch); never let Form dispose this window
            {
                Program.RequestExit();
                return;
            }
            if (m.Msg == 0x0016 && m.WParam != IntPtr.Zero) // WM_ENDSESSION: logoff/shutdown, the process ends soon
                Program.Shutdown();
            base.WndProc(ref m);
        }

        /// <summary>True while a confirm request is pending (input is refused meanwhile).</summary>
        internal bool ConfirmOpen
        {
            get { return Thread.VolatileRead(ref pendingConfirms) > 0; }
        }

        /// <summary>Run <paramref name="f"/> on the UI thread and return its result (exceptions propagate).</summary>
        internal object OnUi(Func<object> f)
        {
            if (IsDisposed) throw new HelperException("The desktop helper is shutting down.");
            if (!InvokeRequired) return f();
            try { return Invoke(f); }
            catch (ObjectDisposedException) { throw new HelperException("The desktop helper is shutting down."); }
            catch (InvalidOperationException)
            {
                if (IsDisposed || !IsHandleCreated) throw new HelperException("The desktop helper is shutting down.");
                throw;
            }
        }

        void Post(MethodInvoker m)
        {
            try { if (!IsDisposed) BeginInvoke(m); }
            catch (Exception) { }
        }

        // ---- tray ----

        void SetupTray()
        {
            idleIcon = MakeIcon(Color.FromArgb(140, 140, 140));
            activeIcon = MakeIcon(Color.FromArgb(0, 120, 215));
            ContextMenuStrip menu = new ContextMenuStrip();
            menu.Items.Add("打开管理界面", null, delegate(object s, EventArgs e) { Program.LaunchUi(null); });
            menu.Items.Add("最近记录", null, delegate(object s, EventArgs e) { Program.LaunchUi("logs"); });
            menu.Items.Add(new ToolStripSeparator());
            // Which token this helper has (desktop\set-run-level.ps1 changes it): with
            // administrator rights it can also operate elevated windows.
            ToolStripItem level = menu.Items.Add(Program.Elevated ? "运行级别：管理员权限" : "运行级别：普通权限");
            level.Enabled = false;
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add("退出", null, delegate(object s, EventArgs e) { Program.RequestExit(); });
            tray = new NotifyIcon();
            tray.Icon = idleIcon;
            tray.Text = IdleText;
            tray.ContextMenuStrip = menu;
            tray.MouseDoubleClick += delegate(object s, MouseEventArgs e)
            {
                if (e.Button == MouseButtons.Left) Program.LaunchUi(null);
            };
            tray.Visible = true;
            activityTimer = new System.Windows.Forms.Timer();
            activityTimer.Interval = 10000;
            activityTimer.Tick += delegate(object s, EventArgs e)
            {
                activityTimer.Stop();
                if (tray != null)
                {
                    tray.Icon = idleIcon;
                    tray.Text = IdleText;
                }
            };
        }

        /// <summary>A filled circle drawn at runtime (grey idle, blue active).</summary>
        internal static Icon MakeIcon(Color fill)
        {
            int s = Math.Max(16, SystemInformation.SmallIconSize.Width);
            using (Bitmap b = DrawIcon(s, fill))
            {
                IntPtr h = b.GetHicon();
                try
                {
                    using (Icon tmp = Icon.FromHandle(h)) return (Icon)tmp.Clone();
                }
                finally { Native.DestroyIcon(h); }
            }
        }

        /// <summary>The icon picture at s x s pixels, 32-bit with alpha. The caller disposes it.</summary>
        internal static Bitmap DrawIcon(int s, Color fill)
        {
            Bitmap b = new Bitmap(s, s, PixelFormat.Format32bppArgb);
            using (Graphics g = Graphics.FromImage(b))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.Clear(Color.Transparent);
                float pad = s / 10f;
                using (Brush br = new SolidBrush(fill)) g.FillEllipse(br, pad, pad, s - 2 * pad - 1, s - 2 * pad - 1);
                using (Pen pen = new Pen(Color.FromArgb(220, Color.White), Math.Max(1f, s / 12f)))
                    g.DrawEllipse(pen, pad, pad, s - 2 * pad - 1, s - 2 * pad - 1);
            }
            return b;
        }

        /// <summary>
        /// --write-icon: the active (blue) icon as an .ico file with 16, 32, 48 and 256 pixel
        /// pictures, for the Start menu shortcut. The small ones are classic 32-bit bitmaps, the
        /// large one is a PNG, which is what Explorer expects.
        /// </summary>
        internal static void WriteIconFile(string path)
        {
            int[] sizes = new int[] { 16, 32, 48, 256 };
            Color fill = Color.FromArgb(0, 120, 215);
            List<byte[]> images = new List<byte[]>();
            foreach (int s in sizes)
            {
                using (Bitmap b = DrawIcon(s, fill))
                {
                    if (s >= 256)
                    {
                        using (MemoryStream png = new MemoryStream())
                        {
                            b.Save(png, ImageFormat.Png);
                            images.Add(png.ToArray());
                        }
                    }
                    else images.Add(IconDib(b));
                }
            }
            using (MemoryStream ms = new MemoryStream())
            using (BinaryWriter w = new BinaryWriter(ms))
            {
                w.Write((ushort)0);             // ICONDIR: reserved
                w.Write((ushort)1);             // type: icon
                w.Write((ushort)sizes.Length);
                int offset = 6 + 16 * sizes.Length;
                for (int i = 0; i < sizes.Length; i++)
                {
                    w.Write((byte)(sizes[i] >= 256 ? 0 : sizes[i])); // ICONDIRENTRY: width (0 = 256)
                    w.Write((byte)(sizes[i] >= 256 ? 0 : sizes[i])); // height
                    w.Write((byte)0);           // colors in the palette
                    w.Write((byte)0);           // reserved
                    w.Write((ushort)1);         // planes
                    w.Write((ushort)32);        // bits per pixel
                    w.Write((uint)images[i].Length);
                    w.Write((uint)offset);
                    offset += images[i].Length;
                }
                foreach (byte[] img in images) w.Write(img);
                w.Flush();
                File.WriteAllBytes(path, ms.ToArray());
            }
        }

        /// <summary>
        /// One picture of an .ico file in the classic form: BITMAPINFOHEADER with twice the
        /// height, the pixels bottom-up as BGRA, then the 1-bit mask (all zero: alpha decides).
        /// </summary>
        static byte[] IconDib(Bitmap b)
        {
            int s = b.Width;
            int maskRow = ((s + 31) / 32) * 4;
            using (MemoryStream ms = new MemoryStream())
            using (BinaryWriter w = new BinaryWriter(ms))
            {
                w.Write((uint)40);              // biSize
                w.Write(s);                     // biWidth
                w.Write(s * 2);                 // biHeight: picture + mask
                w.Write((ushort)1);             // biPlanes
                w.Write((ushort)32);            // biBitCount
                w.Write((uint)0);               // biCompression: BI_RGB
                w.Write((uint)(s * s * 4 + maskRow * s)); // biSizeImage
                w.Write(0);                     // biXPelsPerMeter
                w.Write(0);                     // biYPelsPerMeter
                w.Write((uint)0);               // biClrUsed
                w.Write((uint)0);               // biClrImportant
                for (int y = s - 1; y >= 0; y--)
                {
                    for (int x = 0; x < s; x++)
                    {
                        Color c = b.GetPixel(x, y);
                        w.Write(c.B);
                        w.Write(c.G);
                        w.Write(c.R);
                        w.Write(c.A);
                    }
                }
                w.Write(new byte[maskRow * s]);
                w.Flush();
                return ms.ToArray();
            }
        }

        /// <summary>Remove the tray icon (UI thread).</summary>
        internal void RemoveTray()
        {
            if (tray == null) return;
            tray.Visible = false;
            tray.Dispose();
            tray = null;
        }

        static string Clip(string s, int max)
        {
            s = (s ?? "").Replace("\r", " ").Replace("\n", " ");
            if (s.Length <= max) return s;
            int n = max - 1;
            if (n > 0 && char.IsHighSurrogate(s[n - 1])) n--;
            return s.Substring(0, n) + "…";
        }

        /// <summary>activity {peer, text}: tray tooltip "bunshin：&lt;peer&gt; 正在使用（&lt;text&gt;）" and active icon for 10 s.</summary>
        internal Dictionary<string, object> Activity(string peer, string text)
        {
            Post(delegate
            {
                if (tray == null) return;
                string tip = "bunshin：" + (string.IsNullOrEmpty(peer) ? "?" : peer) + " 正在使用" + (string.IsNullOrEmpty(text) ? "" : "（" + text + "）");
                tray.Text = Clip(tip, 63); // NotifyIcon.Text is limited to 63 chars on .NET Framework
                tray.Icon = activeIcon;
                activityTimer.Stop();
                activityTimer.Start();
            });
            return new Dictionary<string, object>();
        }

        /// <summary>notify {title, message}: balloon / toast from the tray icon.</summary>
        internal Dictionary<string, object> Notify(string title, string message)
        {
            object shown = OnUi(delegate
            {
                if (tray == null) return false;
                tray.ShowBalloonTip(5000, Clip(string.IsNullOrEmpty(title) ? "bunshin" : title, 63), Clip(string.IsNullOrEmpty(message) ? " " : message, 255), ToolTipIcon.Info);
                return true;
            });
            Dictionary<string, object> res = new Dictionary<string, object>();
            res["shown"] = shown;
            return res;
        }

        // ---- clipboard ----

        internal Dictionary<string, object> ClipboardGet()
        {
            object text = OnUi(delegate
            {
                for (int i = 0; ; i++)
                {
                    try
                    {
                        return Clipboard.ContainsText(TextDataFormat.UnicodeText) ? Clipboard.GetText(TextDataFormat.UnicodeText) : "";
                    }
                    catch (ExternalException)
                    {
                        if (i >= 9) throw new HelperException("The clipboard is busy (another program has it open). Try again.");
                        Thread.Sleep(50);
                    }
                }
            });
            Dictionary<string, object> res = new Dictionary<string, object>();
            res["text"] = text;
            return res;
        }

        internal Dictionary<string, object> ClipboardSet(string text)
        {
            if (text == null) throw new HelperException("clipboard_set needs text.");
            OnUi(delegate
            {
                try
                {
                    if (text.Length == 0) Clipboard.Clear();
                    else Clipboard.SetDataObject(text, true, 10, 50);
                }
                catch (ExternalException) { throw new HelperException("The clipboard is busy (another program has it open). Try again."); }
                return null;
            });
            Dictionary<string, object> res = new Dictionary<string, object>();
            res["ok"] = true;
            return res;
        }

        // ---- launch ----

        /// <summary>ShellExecute on the STA thread (documents, URLs and programs; non-elevated).</summary>
        internal void Launch(string path, string args)
        {
            OnUi(delegate
            {
                ProcessStartInfo psi = new ProcessStartInfo(path);
                if (!string.IsNullOrEmpty(args)) psi.Arguments = args;
                psi.UseShellExecute = true;
                psi.WorkingDirectory = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
                try { using (Process.Start(psi)) { } }
                catch (Win32Exception e) { throw new HelperException("could not launch \"" + path + "\": " + e.Message); }
                catch (InvalidOperationException e) { throw new HelperException("could not launch \"" + path + "\": " + e.Message); }
                return null;
            });
        }

        // ---- confirm ----

        /// <summary>confirm {title, message, timeoutSec} → {decision: allow | allow_session | deny | timeout}.</summary>
        internal Dictionary<string, object> Confirm(string title, string message, int timeoutSec)
        {
            if (timeoutSec <= 0) timeoutSec = 60;
            if (timeoutSec > 3600) timeoutSec = 3600;
            ConfirmRequest req = new ConfirmRequest();
            Interlocked.Increment(ref pendingConfirms);
            try
            {
                ConfirmForm form = null;
                OnUi(delegate
                {
                    form = ShowConfirm(req, title, message, timeoutSec);
                    return null;
                });
                if (!req.Done.WaitOne(TimeSpan.FromSeconds(timeoutSec + 5)))
                {
                    req.Decide("timeout");
                    ConfirmForm f = form;
                    Post(delegate { if (f != null && !f.IsDisposed) f.Close(); });
                }
            }
            finally { Interlocked.Decrement(ref pendingConfirms); }
            Dictionary<string, object> res = new Dictionary<string, object>();
            res["decision"] = req.Decision;
            return res;
        }

        ConfirmForm ShowConfirm(ConfirmRequest req, string title, string message, int timeoutSec)
        {
            ConfirmForm f = new ConfirmForm(req, title, message, timeoutSec, openDialogs);
            bool shown = false;
            f.FormClosed += delegate(object s, FormClosedEventArgs e)
            {
                req.Decide("deny"); // closed without an answer (Alt+F4, X, exit) = deny
                if (!shown) return;
                openDialogs--;
                MouseGuard.Release();
            };
            f.Show();
            // Same UI-thread turn as Show: the hook is active before any click can be processed
            // (and the allow buttons stay disabled for ArmDelayMs anyway).
            shown = true;
            openDialogs++;
            MouseGuard.Acquire();
            f.Attention();
            return f;
        }
    }

    /// <summary>
    /// Clean exit on WM_CLOSE to a hidden helper window of the UI thread (the hidden form, the
    /// WinForms-internal windows, SystemEvents' window, the default IME window). `taskkill /PID`
    /// without /F sends WM_CLOSE to one window it picks, usually one of these; it is not
    /// guaranteed to pick one (a forced kill then leaves a stale rendezvous file, which the next
    /// start replaces and clients ignore because its pid is dead). Sent (WH_CALLWNDPROC,
    /// thread-local) and posted (message filter) WM_CLOSE are both watched. Visible windows
    /// (confirm dialogs, message boxes) close normally.
    /// </summary>
    internal static class CloseWatch
    {
        static IntPtr hook = IntPtr.Zero;
        static Native.HookProc proc; // keeps the delegate alive

        /// <summary>Call on the UI thread before Application.Run.</summary>
        internal static void Install()
        {
            proc = CallWndProc;
            hook = Native.SetWindowsHookEx(Native.WH_CALLWNDPROC, proc, IntPtr.Zero, Native.GetCurrentThreadId());
            if (hook == IntPtr.Zero) Log.Write("WH_CALLWNDPROC hook unavailable (error " + Marshal.GetLastWin32Error() + ")");
            Application.AddMessageFilter(new Filter());
        }

        static IntPtr CallWndProc(int nCode, IntPtr wParam, IntPtr lParam)
        {
            if (nCode >= 0)
            {
                // CWPSTRUCT { LPARAM lParam; WPARAM wParam; UINT message; HWND hwnd; }
                int msg = Marshal.ReadInt32(lParam, IntPtr.Size * 2);
                if (msg == 0x0010) Consider(Marshal.ReadIntPtr(lParam, IntPtr.Size * 3), "sent");
            }
            return Native.CallNextHookEx(hook, nCode, wParam, lParam);
        }

        static bool Consider(IntPtr hwnd, string how)
        {
            if (Native.IsWindowVisible(hwnd)) return false;
            StringBuilder sb = new StringBuilder(256);
            Native.GetClassName(hwnd, sb, sb.Capacity);
            string cls = sb.ToString();
            // Only the helper's own infrastructure windows (never IME/TSF helper windows).
            if (!cls.StartsWith("WindowsForms10.", StringComparison.Ordinal) && !cls.StartsWith(".NET-BroadcastEventWindow", StringComparison.Ordinal) && cls != "IME")
                return false;
            Log.Write("WM_CLOSE (" + how + ") to hidden window " + cls + "; exiting");
            Program.RequestExit();
            return true;
        }

        sealed class Filter : IMessageFilter
        {
            public bool PreFilterMessage(ref Message m)
            {
                return m.Msg == 0x0010 && Consider(m.HWnd, "posted");
            }
        }
    }

    /// <summary>One confirm request; the first decision wins.</summary>
    internal sealed class ConfirmRequest
    {
        internal readonly ManualResetEvent Done = new ManualResetEvent(false);
        readonly object sync = new object();
        string decision;

        internal string Decision
        {
            get { lock (sync) return decision ?? "deny"; }
        }

        internal void Decide(string d)
        {
            lock (sync)
            {
                if (decision != null) return;
                decision = d;
            }
            Done.Set();
        }
    }

    /// <summary>
    /// A button that only reacts to the mouse: it never takes focus, so Enter/Space cannot press
    /// it, and "press" through the accessibility interfaces (MSAA DoDefaultAction, UI Automation
    /// Invoke) does nothing. Screen readers still see its name, role and state.
    /// </summary>
    internal sealed class MouseOnlyButton : Button
    {
        internal MouseOnlyButton()
        {
            SetStyle(ControlStyles.Selectable, false);
            TabStop = false;
        }

        protected override AccessibleObject CreateAccessibilityInstance()
        {
            return new InertAccessible(this);
        }

        sealed class InertAccessible : ButtonBaseAccessibleObject
        {
            internal InertAccessible(Control owner) : base(owner) { }

            public override void DoDefaultAction()
            {
                // Deliberately nothing: only a click the mouse hook saw can approve (ConfirmForm.OnAllow).
            }
        }
    }

    /// <summary>
    /// The confirm dialog: topmost, shown without taking focus (keystrokes meant for another
    /// window cannot answer it), Chinese buttons 允许一次 / 本次连接都允许 / 拒绝, countdown,
    /// Esc = 拒绝. Allow buttons are mouse-only and armed after a short delay. An allow counts
    /// only with proof from the low-level mouse hook: a press and a release that were not
    /// injected by software, both on that button, the release at most ClickProofMs ago. A Click
    /// that arrives any other way (SendInput, posted BM_CLICK or mouse messages, accessibility
    /// "invoke", PerformClick) has no such proof and is ignored, so neither bunshin's own input
    /// tool nor a script can approve a request. "Deny" needs no proof.
    /// Limit: a program that runs elevated in the same session can still forge the click.
    /// </summary>
    internal sealed class ConfirmForm : Form
    {
        const int ArmDelayMs = 800;
        const int ClickProofMs = 500;
        readonly ConfirmRequest req;
        readonly int timeoutSec;
        readonly int slot;
        readonly Stopwatch clock = new Stopwatch();
        readonly System.Windows.Forms.Timer tick = new System.Windows.Forms.Timer();
        readonly Label countdown = new Label();
        readonly Label warning = new Label();
        readonly Button allowOnce = new MouseOnlyButton();
        readonly Button allowSession = new MouseOnlyButton();
        readonly Button deny = new Button();
        bool finished;
        long movedAt; // clock time of the last move of the window or of an allow button

        internal ConfirmForm(ConfirmRequest req, string title, string message, int timeoutSec, int slot)
        {
            this.req = req;
            this.timeoutSec = timeoutSec;
            this.slot = slot;
            float k = Dpi.SystemScale();
            int width = (int)(520 * k);

            AutoScaleMode = AutoScaleMode.None;
            Font = new Font("Microsoft YaHei UI", 10f);
            Text = "bunshin 确认";
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            MinimizeBox = false;
            ShowInTaskbar = true;
            StartPosition = FormStartPosition.Manual;
            AutoSize = true;
            AutoSizeMode = AutoSizeMode.GrowAndShrink;

            TableLayoutPanel table = new TableLayoutPanel();
            table.ColumnCount = 1;
            table.AutoSize = true;
            table.AutoSizeMode = AutoSizeMode.GrowAndShrink;
            table.Padding = new Padding((int)(14 * k));

            Label head = new Label();
            head.AutoSize = true;
            head.MaximumSize = new Size(width, 0);
            head.Font = new Font(Font, FontStyle.Bold);
            head.Text = string.IsNullOrEmpty(title) ? "bunshin 请求确认" : title;
            head.Margin = new Padding(0, 0, 0, (int)(8 * k));

            TextBox body = new TextBox();
            body.Multiline = true;
            body.ReadOnly = true;
            body.WordWrap = true;
            body.ScrollBars = ScrollBars.Vertical;
            body.TabStop = false;
            body.BackColor = SystemColors.Window;
            body.Size = new Size(width, (int)(100 * k));
            body.Text = (message ?? "").Replace("\r\n", "\n").Replace("\n", "\r\n");

            countdown.AutoSize = true;
            countdown.Margin = new Padding(0, (int)(8 * k), 0, 0);

            warning.AutoSize = true;
            warning.MaximumSize = new Size(width, 0);
            warning.ForeColor = Color.Firebrick;
            warning.Visible = false;

            FlowLayoutPanel buttons = new FlowLayoutPanel();
            buttons.FlowDirection = FlowDirection.RightToLeft;
            buttons.WrapContents = false;
            buttons.AutoSize = true;
            buttons.AutoSizeMode = AutoSizeMode.GrowAndShrink;
            buttons.Anchor = AnchorStyles.Right;
            buttons.Margin = new Padding(0, (int)(10 * k), 0, 0);
            Size min = new Size((int)(100 * k), (int)(32 * k));
            deny.Text = "拒绝";
            allowSession.Text = "本次连接都允许";
            allowOnce.Text = "允许一次";
            foreach (Button b in new Button[] { deny, allowSession, allowOnce })
            {
                b.AutoSize = true;
                b.MinimumSize = min;
                b.UseMnemonic = false;
                buttons.Controls.Add(b);
            }
            allowOnce.Enabled = false;
            allowSession.Enabled = false;
            deny.Click += delegate(object s, EventArgs e) { Finish("deny"); };
            allowOnce.Click += delegate(object s, EventArgs e) { OnAllow(allowOnce, "allow"); };
            allowSession.Click += delegate(object s, EventArgs e) { OnAllow(allowSession, "allow_session"); };
            // Another program can move a button under the pointer just before a click that was
            // meant for something else: a click shortly after a move does not count. Growing a
            // button (or the window) under the pointer has the same effect as moving it.
            EventHandler moved = delegate(object s, EventArgs e) { movedAt = clock.ElapsedMilliseconds; };
            allowOnce.Move += moved;
            allowSession.Move += moved;
            allowOnce.Resize += moved;
            allowSession.Resize += moved;

            table.Controls.Add(head);
            table.Controls.Add(body);
            table.Controls.Add(countdown);
            table.Controls.Add(warning);
            table.Controls.Add(buttons);
            Controls.Add(table);
            CancelButton = deny;
            ActiveControl = deny;

            tick.Interval = 250;
            tick.Tick += delegate(object s, EventArgs e) { OnTick(); };
            UpdateCountdown(timeoutSec);
        }

        protected override bool ShowWithoutActivation
        {
            get { return true; }
        }

        protected override CreateParams CreateParams
        {
            get
            {
                CreateParams cp = base.CreateParams;
                cp.ExStyle |= Native.WS_EX_TOPMOST; // topmost without the activation that TopMost=true causes
                return cp;
            }
        }

        protected override void OnLoad(EventArgs e)
        {
            base.OnLoad(e);
            Rectangle wa = Screen.PrimaryScreen.WorkingArea;
            int step = (int)(28 * Dpi.SystemScale()) * (slot % 8);
            Location = new Point(wa.X + Math.Max(0, (wa.Width - Width) / 2) + step, wa.Y + Math.Max(0, (wa.Height - Height) / 2) + step);
            clock.Start();
            tick.Start();
        }

        protected override void OnMove(EventArgs e)
        {
            base.OnMove(e);
            movedAt = clock.ElapsedMilliseconds;
        }

        protected override void OnResize(EventArgs e)
        {
            base.OnResize(e);
            movedAt = clock.ElapsedMilliseconds;
        }

        /// <summary>Flash the taskbar button and play a sound so the person notices the request.</summary>
        internal void Attention()
        {
            try
            {
                Native.FLASHWINFO fi = new Native.FLASHWINFO();
                fi.cbSize = (uint)Marshal.SizeOf(typeof(Native.FLASHWINFO));
                fi.hwnd = Handle;
                fi.dwFlags = Native.FLASHW_ALL | Native.FLASHW_TIMERNOFG;
                Native.FlashWindowEx(ref fi);
                SystemSounds.Exclamation.Play();
            }
            catch (Exception) { }
        }

        void OnTick()
        {
            if (finished) return;
            long ms = clock.ElapsedMilliseconds;
            if (ms >= ArmDelayMs && !allowOnce.Enabled)
            {
                MouseGuard.Consume(); // a click on the still disabled button is no approval
                allowOnce.Enabled = true;
                allowSession.Enabled = true;
            }
            int left = timeoutSec - (int)(ms / 1000);
            if (left <= 0)
            {
                Finish("timeout");
                return;
            }
            UpdateCountdown(left);
        }

        void UpdateCountdown(int left)
        {
            countdown.Text = left + " 秒后自动拒绝";
        }

        void OnAllow(Button button, string decision)
        {
            if (finished) return;
            string problem = null;
            if (MouseGuard.LastClickInjected)
                problem = "检测到由程序模拟的点击，已忽略。请在这台电脑前亲手用鼠标点击。";
            else if (clock.ElapsedMilliseconds - movedAt < ArmDelayMs)
                problem = "窗口刚刚移动过，为安全起见这次点击已忽略。请再点一次。";
            else if (MouseGuard.ClickRecorded && !MouseGuard.LastClickByHand)
                problem = "鼠标指针不是你亲手移到按钮上的（可能被程序挪动过），已忽略。请亲手移动鼠标到按钮上再点一次。";
            else if (!MouseGuard.RealClickOn(button, ClickProofMs))
                problem = "没有检测到真实的鼠标点击，已忽略。请在这台电脑前亲手用鼠标再点一次。";
            if (problem != null)
            {
                // Fail closed. The hook may be gone without notice (Windows removes a low-level
                // hook that answered too slowly once): install it again for the next click.
                MouseGuard.Rehook();
                long before = movedAt;
                if (warning.Text != problem) warning.Text = problem;
                warning.Visible = true;
                movedAt = before; // showing the warning shifts the buttons: that is not a move by someone else
                return;
            }
            MouseGuard.Consume(); // one click approves one request
            Finish(decision);
        }

        void Finish(string decision)
        {
            if (finished) return;
            finished = true;
            tick.Stop();
            req.Decide(decision);
            Close();
        }

        protected override void OnFormClosed(FormClosedEventArgs e)
        {
            tick.Stop();
            tick.Dispose();
            base.OnFormClosed(e);
        }
    }

    /// <summary>
    /// WH_MOUSE_LL hook installed only while a confirm dialog is open. It remembers the last
    /// press and release of a mouse button: where they were and whether software injected them
    /// (LLMHF_INJECTED, LLMHF_LOWER_IL_INJECTED). It also follows the pointer: a press or release
    /// counts only where the last mouse move left it and when that move was not injected, so a
    /// program that puts the pointer on the button (SetCursorPos, an injected move) just before
    /// the person clicks for something else does not get an approval. The confirm dialog approves
    /// only with that record (RealClickOn); without the hook nothing can be approved.
    /// All members are for the UI thread: a low-level hook is called on the thread that
    /// installed it.
    /// </summary>
    internal static class MouseGuard
    {
        static IntPtr hook = IntPtr.Zero;
        static Native.HookProc proc; // keeps the delegate alive while hooked
        static int users;
        static volatile bool injected;
        static readonly Stopwatch clock = Stopwatch.StartNew();
        static long downMsg;   // WM_LBUTTONDOWN / WM_RBUTTONDOWN / WM_MBUTTONDOWN of the last press, 0 = none
        static bool downReal;  // the press was not injected
        static bool upSeen;    // the same button was released after that press
        static bool upReal;    // the release was not injected
        static Point downAt, upAt; // physical screen pixels
        static long upTime;
        static bool handMoveSeen;   // a non-injected move was seen since the hook was installed
        static bool softwareMoved;  // an injected move came after the last non-injected one
        static Point handAt;        // where the last non-injected move put the pointer
        static bool downByHand, upByHand; // the press / release was where the hand had put the pointer
        const int HandSlackPx = 2;

        /// <summary>True when the hook is active and the last button event was injected by software.</summary>
        internal static bool LastClickInjected
        {
            get { return hook != IntPtr.Zero && injected; }
        }

        /// <summary>True while the hook is installed (as far as this process knows).</summary>
        internal static bool Active
        {
            get { return hook != IntPtr.Zero; }
        }

        /// <summary>UI thread only.</summary>
        internal static void Acquire()
        {
            users++;
            if (users != 1 || hook != IntPtr.Zero) return;
            Install();
        }

        static void Install()
        {
            // Moves made while no hook was watching are unknown: the pointer has to be moved by
            // hand again before a click counts.
            handMoveSeen = false;
            softwareMoved = false;
            proc = HookProc;
            hook = Native.SetWindowsHookEx(Native.WH_MOUSE_LL, proc, Native.GetModuleHandle(null), 0);
            if (hook == IntPtr.Zero) Log.Write("mouse hook unavailable (error " + Marshal.GetLastWin32Error() + "); requests cannot be approved in the dialog");
        }

        /// <summary>UI thread only.</summary>
        internal static void Release()
        {
            if (users > 0) users--;
            if (users > 0) return;
            if (hook != IntPtr.Zero)
            {
                Native.UnhookWindowsHookEx(hook);
                hook = IntPtr.Zero;
            }
            injected = false;
            Consume();
        }

        /// <summary>Install the hook again while a dialog is open (it may have been removed by Windows).</summary>
        internal static void Rehook()
        {
            if (users <= 0) return;
            if (hook != IntPtr.Zero) Native.UnhookWindowsHookEx(hook);
            hook = IntPtr.Zero;
            Consume();
            Install();
        }

        /// <summary>Forget the recorded click: it cannot be used (again).</summary>
        internal static void Consume()
        {
            downMsg = 0;
            upSeen = false;
        }

        /// <summary>True when a press and its release are recorded (whatever their origin).</summary>
        internal static bool ClickRecorded
        {
            get { return hook != IntPtr.Zero && downMsg != 0 && upSeen; }
        }

        /// <summary>
        /// True when the recorded press and release both happened where the last mouse move put
        /// the pointer and that move was not injected (the pointer was not warped onto the button).
        /// </summary>
        internal static bool LastClickByHand
        {
            get { return downByHand && upByHand; }
        }

        /// <summary>
        /// True when the hook saw a press and a release of one mouse button, neither injected,
        /// both inside the window of <paramref name="c"/>, the release at most
        /// <paramref name="maxAgeMs"/> ago, and that window is what is at the release point
        /// right now (nothing was slid over or under the pointer).
        /// </summary>
        internal static bool RealClickOn(Control c, int maxAgeMs)
        {
            if (hook == IntPtr.Zero || c == null || !c.IsHandleCreated) return false;
            if (downMsg == 0 || !upSeen || !downReal || !upReal) return false;
            if (!downByHand || !upByHand) return false;
            if (clock.ElapsedMilliseconds - upTime > maxAgeMs) return false;
            Native.RECT r;
            if (!Native.GetWindowRect(c.Handle, out r)) return false;
            if (!Inside(r, downAt) || !Inside(r, upAt)) return false;
            Native.POINT p;
            p.X = upAt.X;
            p.Y = upAt.Y;
            return Native.WindowFromPoint(p) == c.Handle;
        }

        static bool Inside(Native.RECT r, Point p)
        {
            return p.X >= r.Left && p.X < r.Right && p.Y >= r.Top && p.Y < r.Bottom;
        }

        static IntPtr HookProc(int nCode, IntPtr wParam, IntPtr lParam)
        {
            if (nCode >= 0)
            {
                // MSLLHOOKSTRUCT: pt.x at 0, pt.y at 4, flags at 12 (1 = injected, 2 = injected from lower integrity)
                bool isInjected = (Marshal.ReadInt32(lParam, 12) & 3) != 0;
                Point at = new Point(Marshal.ReadInt32(lParam, 0), Marshal.ReadInt32(lParam, 4));
                Record(wParam.ToInt64(), at, isInjected);
            }
            return Native.CallNextHookEx(hook, nCode, wParam, lParam);
        }

        /// <summary>
        /// One event seen by the hook (separate from HookProc so the self-test can feed events).
        /// A pointer warp with SetCursorPos may not reach the hook at all; then the next press is
        /// somewhere the last seen move did not put the pointer, which is caught the same way.
        /// </summary>
        internal static void Record(long msg, Point at, bool isInjected)
        {
            if (msg == 0x0200) // WM_MOUSEMOVE
            {
                if (isInjected) softwareMoved = true;
                else
                {
                    handMoveSeen = true;
                    softwareMoved = false;
                    handAt = at;
                }
                return;
            }
            bool down = msg == 0x0201 || msg == 0x0204 || msg == 0x0207;
            bool up = msg == 0x0202 || msg == 0x0205 || msg == 0x0208;
            if (!down && !up) return;
            if (down)
            {
                injected = isInjected;
                downMsg = msg;
                downReal = !isInjected;
                downAt = at;
                downByHand = ByHand(at);
                upSeen = false;
            }
            else
            {
                if (isInjected) injected = true;
                if (downMsg != 0 && msg == downMsg + 1)
                {
                    upSeen = true;
                    upReal = !isInjected;
                    upAt = at;
                    upByHand = ByHand(at);
                    upTime = clock.ElapsedMilliseconds;
                }
                else Consume(); // a release without its press proves nothing
            }
        }

        static bool ByHand(Point at)
        {
            return handMoveSeen && !softwareMoved && Math.Abs(at.X - handAt.X) <= HandSlackPx && Math.Abs(at.Y - handAt.Y) <= HandSlackPx;
        }

        /// <summary>Self-test only: as if the hook had just been installed (no move seen, no click).</summary>
        internal static void ResetForTest()
        {
            handMoveSeen = false;
            softwareMoved = false;
            injected = false;
            Consume();
        }
    }

    // ------------------------------------------------------------------------------------------
    // Win32
    // ------------------------------------------------------------------------------------------

    internal static class Native
    {
        internal const uint INPUT_MOUSE = 0, INPUT_KEYBOARD = 1;
        internal const uint MOUSEEVENTF_MOVE = 0x0001, MOUSEEVENTF_LEFTDOWN = 0x0002, MOUSEEVENTF_LEFTUP = 0x0004;
        internal const uint MOUSEEVENTF_RIGHTDOWN = 0x0008, MOUSEEVENTF_RIGHTUP = 0x0010, MOUSEEVENTF_MIDDLEDOWN = 0x0020, MOUSEEVENTF_MIDDLEUP = 0x0040;
        internal const uint MOUSEEVENTF_WHEEL = 0x0800, MOUSEEVENTF_HWHEEL = 0x1000, MOUSEEVENTF_VIRTUALDESK = 0x4000, MOUSEEVENTF_ABSOLUTE = 0x8000;
        internal const uint KEYEVENTF_EXTENDEDKEY = 0x0001, KEYEVENTF_KEYUP = 0x0002, KEYEVENTF_UNICODE = 0x0004;
        internal const int SM_CXSCREEN = 0, SM_CYSCREEN = 1;
        internal const int SM_XVIRTUALSCREEN = 76, SM_YVIRTUALSCREEN = 77, SM_CXVIRTUALSCREEN = 78, SM_CYVIRTUALSCREEN = 79;
        internal const uint DESKTOP_READOBJECTS = 0x0001, DESKTOP_SWITCHDESKTOP = 0x0100;
        internal const int UOI_NAME = 2;
        internal const int DWMWA_EXTENDED_FRAME_BOUNDS = 9, DWMWA_CLOAKED = 14;
        internal const int WH_MOUSE_LL = 14, WH_CALLWNDPROC = 4;
        internal const uint DUPLICATE_SAME_ACCESS = 2;
        internal const int SW_RESTORE = 9;
        internal const int WS_EX_TOPMOST = 0x0008;
        internal const uint FLASHW_ALL = 3, FLASHW_TIMERNOFG = 12;

        [StructLayout(LayoutKind.Sequential)]
        internal struct RECT { public int Left, Top, Right, Bottom; }

        [StructLayout(LayoutKind.Sequential)]
        internal struct POINT { public int X, Y; }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        internal struct MONITORINFOEX
        {
            public int cbSize;
            public RECT rcMonitor;
            public RECT rcWork;
            public uint dwFlags;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
            public string szDevice;
        }

        [StructLayout(LayoutKind.Sequential)]
        internal struct MOUSEINPUT
        {
            public int dx;
            public int dy;
            public uint mouseData;
            public uint dwFlags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        internal struct KEYBDINPUT
        {
            public ushort wVk;
            public ushort wScan;
            public uint dwFlags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        internal struct HARDWAREINPUT
        {
            public uint uMsg;
            public ushort wParamL;
            public ushort wParamH;
        }

        [StructLayout(LayoutKind.Explicit)]
        internal struct InputUnion
        {
            [FieldOffset(0)] public MOUSEINPUT mi;
            [FieldOffset(0)] public KEYBDINPUT ki;
            [FieldOffset(0)] public HARDWAREINPUT hi;
        }

        [StructLayout(LayoutKind.Sequential)]
        internal struct INPUT
        {
            public uint type;
            public InputUnion U;
        }

        [StructLayout(LayoutKind.Sequential)]
        internal struct FLASHWINFO
        {
            public uint cbSize;
            public IntPtr hwnd;
            public uint dwFlags;
            public uint uCount;
            public uint dwTimeout;
        }

        internal delegate bool MonitorEnumProc(IntPtr hMonitor, IntPtr hdcMonitor, IntPtr lprcMonitor, IntPtr dwData);
        internal delegate bool EnumWindowsProc(IntPtr hwnd, IntPtr lParam);
        internal delegate IntPtr HookProc(int nCode, IntPtr wParam, IntPtr lParam);

        [DllImport("user32.dll", SetLastError = true)] internal static extern bool SetProcessDpiAwarenessContext(IntPtr value);
        [DllImport("shcore.dll")] internal static extern int SetProcessDpiAwareness(int value);
        [DllImport("user32.dll")] internal static extern bool SetProcessDPIAware();
        [DllImport("user32.dll")] internal static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr clip, MonitorEnumProc proc, IntPtr data);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] internal static extern bool GetMonitorInfo(IntPtr hMonitor, ref MONITORINFOEX info);
        [DllImport("user32.dll")] internal static extern int GetSystemMetrics(int index);
        [DllImport("user32.dll", SetLastError = true)] internal static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
        [DllImport("user32.dll")] internal static extern bool CloseDesktop(IntPtr desktop);
        [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] internal static extern bool GetUserObjectInformation(IntPtr obj, int index, byte[] info, int length, out int needed);
        [DllImport("user32.dll")] internal static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] internal static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
        [DllImport("user32.dll")] internal static extern bool EnumWindows(EnumWindowsProc proc, IntPtr lParam);
        [DllImport("user32.dll")] internal static extern bool IsWindowVisible(IntPtr hwnd);
        [DllImport("user32.dll")] internal static extern bool IsWindow(IntPtr hwnd);
        [DllImport("user32.dll")] internal static extern bool IsIconic(IntPtr hwnd);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] internal static extern int GetWindowTextLength(IntPtr hwnd);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] internal static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int max);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] internal static extern int GetClassName(IntPtr hwnd, StringBuilder name, int max);
        [DllImport("user32.dll")] internal static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
        [DllImport("dwmapi.dll")] internal static extern int DwmGetWindowAttribute(IntPtr hwnd, int attr, out RECT value, int size);
        [DllImport("dwmapi.dll", EntryPoint = "DwmGetWindowAttribute")] internal static extern int DwmGetWindowAttributeInt(IntPtr hwnd, int attr, out int value, int size);
        [DllImport("user32.dll")] internal static extern bool ShowWindow(IntPtr hwnd, int cmd);
        [DllImport("user32.dll")] internal static extern bool SetForegroundWindow(IntPtr hwnd);
        [DllImport("user32.dll")] internal static extern bool BringWindowToTop(IntPtr hwnd);
        [DllImport("user32.dll")] internal static extern bool AttachThreadInput(uint attach, uint attachTo, bool doAttach);
        [DllImport("kernel32.dll")] internal static extern uint GetCurrentThreadId();
        [DllImport("kernel32.dll")] internal static extern IntPtr GetCurrentProcess();
        [DllImport("kernel32.dll")] internal static extern IntPtr GetCurrentThread();
        [DllImport("kernel32.dll", SetLastError = true)] internal static extern bool DuplicateHandle(IntPtr sourceProcess, IntPtr source, IntPtr targetProcess, out IntPtr target, uint access, bool inherit, uint options);
        [DllImport("kernel32.dll", SetLastError = true)] internal static extern bool CancelSynchronousIo(IntPtr thread);
        [DllImport("kernel32.dll")] internal static extern bool CloseHandle(IntPtr handle);
        [DllImport("user32.dll")] internal static extern IntPtr WindowFromPoint(POINT point);
        [DllImport("user32.dll", SetLastError = true)] internal static extern uint SendInput(uint count, INPUT[] inputs, int size);
        [DllImport("user32.dll")] internal static extern bool GetCursorPos(out POINT pt);
        [DllImport("user32.dll")] internal static extern bool SetCursorPos(int x, int y);
        [DllImport("user32.dll")] internal static extern uint MapVirtualKey(uint code, uint mapType);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] internal static extern short VkKeyScan(char ch);
        [DllImport("user32.dll", SetLastError = true)] internal static extern IntPtr SetWindowsHookEx(int id, HookProc proc, IntPtr module, uint threadId);
        [DllImport("user32.dll")] internal static extern bool UnhookWindowsHookEx(IntPtr hook);
        [DllImport("user32.dll")] internal static extern IntPtr CallNextHookEx(IntPtr hook, int nCode, IntPtr wParam, IntPtr lParam);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] internal static extern IntPtr GetModuleHandle(string name);
        [DllImport("user32.dll")] internal static extern bool DestroyIcon(IntPtr icon);
        [DllImport("user32.dll")] internal static extern bool FlashWindowEx(ref FLASHWINFO info);
        [DllImport("user32.dll")] internal static extern IntPtr GetDC(IntPtr hwnd);
        [DllImport("user32.dll")] internal static extern int ReleaseDC(IntPtr hwnd, IntPtr dc);
        [DllImport("gdi32.dll")] internal static extern int GetDeviceCaps(IntPtr dc, int index);
    }
}
