<#
.SYNOPSIS
  Minimal zero-install Windows PowerShell bridge for Linux-in-Wasm (no Node, no npm, no admin).
  Uses raw TcpListener bound strictly to 127.0.0.1 (no HttpListener URL ACLs or firewall prompts).

  Provides:
    - /wisp/       Wisp v1 WebSocket-to-TCP proxy (outbound curl/apk/yum using Windows DNS & VPN)
    - /ssh-bridge  Multiplexed WebSocket-to-vsock bridge <-> TCP 127.0.0.1:<SshPort> (for PuTTY/WinSCP)
    - -Serve       Optional static file server (COOP/COEP + HTTP Range + ETag/304 + /api/distros)
                   so you can run a pre-built Linux-in-Wasm folder without Node.js at all.

.EXAMPLE
  # Minimal PuTTY + Wisp bridge only (default ports 8787 and 2222):
  powershell -NoProfile -ExecutionPolicy Bypass -File .\bridge.ps1

.EXAMPLE
  # Serve the full Linux-in-Wasm app + PuTTY + Wisp without Node.js:
  powershell -NoProfile -ExecutionPolicy Bypass -File .\bridge.ps1 -Port 8080 -Serve

.EXAMPLE
  # Allow corporate LAN repos (10.x / 172.16-31.x / 192.168.x) and a hosted HTTPS UI origin:
  powershell -NoProfile -ExecutionPolicy Bypass -File .\bridge.ps1 -AllowPrivateIps -AllowOrigin "https://my-host.example"
#>
param(
    [int]$Port = 8787,
    [int]$SshPort = 2222,
    [switch]$Serve,
    [string]$Root = $PSScriptRoot,
    [switch]$AllowPrivateIps,
    [switch]$AllowLoopbackIps,
    [string[]]$AllowOrigin = @()
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

if (-not $Root) { $Root = (Get-Location).Path }
$Root = (Resolve-Path -LiteralPath $Root).Path

$csharp = @'
using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

public sealed class LwBridgeServer
{
    private const int WispInitialCredit = 128;
    private const int WispRefillEvery = 32;
    private const int MaxWsFrame = 16 * 1024 * 1024;
    private const string WsGuid = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

    private readonly int _port;
    private readonly int _sshPort;
    private readonly bool _serve;
    private readonly string _root;
    private readonly HashSet<string> _extraOrigins;
    private volatile bool _allowPrivate;
    private volatile bool _allowLoopback;
    private readonly CancellationTokenSource _cts = new CancellationTokenSource();

    private TcpListener _httpListener;
    private TcpListener _sshListener;

    private readonly object _sshLock = new object();
    private SshBridgeClient _activeSsh;
    private uint _nextSshStreamId = 1;

    private static readonly Dictionary<string, string> Mime = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
    {
        { ".html", "text/html; charset=utf-8" },
        { ".css", "text/css; charset=utf-8" },
        { ".js", "text/javascript; charset=utf-8" },
        { ".mjs", "text/javascript; charset=utf-8" },
        { ".json", "application/json; charset=utf-8" },
        { ".wasm", "application/wasm" },
        { ".svg", "image/svg+xml" },
        { ".png", "image/png" },
        { ".ico", "image/x-icon" },
        { ".txt", "text/plain; charset=utf-8" },
        { ".ps1", "text/plain; charset=utf-8" },
        { ".map", "application/json; charset=utf-8" },
        { ".erofs", "application/octet-stream" },
        { ".ext4", "application/octet-stream" },
        { ".img", "application/octet-stream" },
        { ".snap", "application/octet-stream" }
    };

    public LwBridgeServer(int port, int sshPort, bool serve, string root, bool allowPrivate, bool allowLoopback, string[] extraOrigins)
    {
        _port = port;
        _sshPort = sshPort;
        _serve = serve;
        _root = root;
        _allowPrivate = allowPrivate;
        _allowLoopback = allowLoopback;
        _extraOrigins = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        if (extraOrigins != null)
        {
            foreach (var o in extraOrigins)
                if (!string.IsNullOrWhiteSpace(o)) _extraOrigins.Add(o.Trim().TrimEnd('/'));
        }
    }

    public void Start()
    {
        _httpListener = new TcpListener(IPAddress.Loopback, _port);
        _httpListener.Start();
        _sshListener = new TcpListener(IPAddress.Loopback, _sshPort);
        _sshListener.Start();

        Task.Run(() => AcceptLoop(_httpListener, HandleHttpClientAsync));
        Task.Run(() => AcceptLoop(_sshListener, HandleSshTcpAsync));

        Console.WriteLine("[bridge] Wisp proxy:       ws://127.0.0.1:" + _port + "/wisp/");
        Console.WriteLine("[bridge] SSH WS endpoint:  ws://127.0.0.1:" + _port + "/ssh-bridge");
        Console.WriteLine("[bridge] PuTTY TCP listen: 127.0.0.1:" + _sshPort + " (loopback only, no admin)");
        if (_serve)
            Console.WriteLine("[bridge] Web UI:           http://127.0.0.1:" + _port + "/ (COOP/COEP + Range + 304)");
        Console.WriteLine("[bridge] Private IPs: " + (_allowPrivate ? "ON" : "OFF") + " | Loopback: " + (_allowLoopback ? "ON" : "OFF"));
        Console.WriteLine("[bridge] Press Ctrl+C to stop.");
    }

    public void Stop()
    {
        _cts.Cancel();
        try { _httpListener.Stop(); } catch { }
        try { _sshListener.Stop(); } catch { }
        lock (_sshLock)
        {
            if (_activeSsh != null) { _activeSsh.Dispose(); _activeSsh = null; }
        }
    }

    private async Task AcceptLoop(TcpListener listener, Func<TcpClient, Task> handler)
    {
        while (!_cts.IsCancellationRequested)
        {
            TcpClient client;
            try { client = await listener.AcceptTcpClientAsync().ConfigureAwait(false); }
            catch { break; }
            client.NoDelay = true;
            var _ = Task.Run(() => handler(client));
        }
    }

    private bool IsAllowedOrigin(Dictionary<string, string> headers)
    {
        string origin;
        if (!headers.TryGetValue("origin", out origin) || string.IsNullOrEmpty(origin))
            return true; // Non-browser CLI clients
        origin = origin.Trim().TrimEnd('/');
        if (_extraOrigins.Contains(origin)) return true;
        Uri u;
        if (!Uri.TryCreate(origin, UriKind.Absolute, out u)) return false;
        if (u.Scheme != "http" && u.Scheme != "https") return false;
        string h = u.Host;
        return string.Equals(h, "127.0.0.1", StringComparison.OrdinalIgnoreCase)
            || string.Equals(h, "localhost", StringComparison.OrdinalIgnoreCase)
            || string.Equals(h, "::1", StringComparison.OrdinalIgnoreCase)
            || string.Equals(h, "[::1]", StringComparison.OrdinalIgnoreCase);
    }

    private static async Task<byte[]> ReadHttpHeaderBlockAsync(Stream s, CancellationToken ct)
    {
        var ms = new MemoryStream();
        var buf = new byte[1];
        int match = 0;
        while (ms.Length < 16384)
        {
            int n = await s.ReadAsync(buf, 0, 1, ct).ConfigureAwait(false);
            if (n == 0) return null;
            byte b = buf[0];
            ms.WriteByte(b);
            if ((match == 0 || match == 2) && b == '\r') match++;
            else if ((match == 1 || match == 3) && b == '\n') match++;
            else match = (b == '\r') ? 1 : 0;
            if (match == 4) return ms.ToArray();
        }
        return null;
    }

    private static async Task<bool> ReadExactAsync(Stream s, byte[] buf, int off, int len, CancellationToken ct)
    {
        int got = 0;
        while (got < len)
        {
            int n = await s.ReadAsync(buf, off + got, len - got, ct).ConfigureAwait(false);
            if (n == 0) return false;
            got += n;
        }
        return true;
    }

    private async Task HandleHttpClientAsync(TcpClient client)
    {
        using (client)
        {
            var stream = client.GetStream();
            try
            {
                var raw = await ReadHttpHeaderBlockAsync(stream, _cts.Token).ConfigureAwait(false);
                if (raw == null) return;
                var text = Encoding.ASCII.GetString(raw);
                var lines = text.Split(new[] { "\r\n" }, StringSplitOptions.None);
                if (lines.Length == 0) return;
                var parts = lines[0].Split(' ');
                if (parts.Length < 2) return;
                string method = parts[0];
                string rawTarget = parts[1];
                int q = rawTarget.IndexOf('?');
                string path = q >= 0 ? rawTarget.Substring(0, q) : rawTarget;
                string query = q >= 0 ? rawTarget.Substring(q + 1) : "";

                var headers = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                for (int i = 1; i < lines.Length; i++)
                {
                    if (string.IsNullOrEmpty(lines[i])) break;
                    int c = lines[i].IndexOf(':');
                    if (c > 0) headers[lines[i].Substring(0, c).Trim()] = lines[i].Substring(c + 1).Trim();
                }

                string upgrade;
                if (headers.TryGetValue("upgrade", out upgrade) && string.Equals(upgrade, "websocket", StringComparison.OrdinalIgnoreCase))
                {
                    if (!IsAllowedOrigin(headers))
                    {
                        await SendSimpleAsync(stream, 403, "Forbidden", "text/plain", "Cross-origin WebSocket blocked").ConfigureAwait(false);
                        return;
                    }
                    string wsKey;
                    if (!headers.TryGetValue("sec-websocket-key", out wsKey) || string.IsNullOrEmpty(wsKey))
                    {
                        await SendSimpleAsync(stream, 400, "Bad Request", "text/plain", "Missing Sec-WebSocket-Key").ConfigureAwait(false);
                        return;
                    }
                    if (path != "/wisp" && path != "/wisp/" && path != "/ssh-bridge")
                    {
                        await SendSimpleAsync(stream, 404, "Not Found", "text/plain", "Unknown WebSocket endpoint").ConfigureAwait(false);
                        return;
                    }
                    string accept;
                    using (var sha = SHA1.Create())
                        accept = Convert.ToBase64String(sha.ComputeHash(Encoding.ASCII.GetBytes(wsKey.Trim() + WsGuid)));
                    var resp = Encoding.ASCII.GetBytes(
                        "HTTP/1.1 101 Switching Protocols\r\n" +
                        "Upgrade: websocket\r\n" +
                        "Connection: Upgrade\r\n" +
                        "Sec-WebSocket-Accept: " + accept + "\r\n\r\n");
                    await stream.WriteAsync(resp, 0, resp.Length, _cts.Token).ConfigureAwait(false);
                    var ws = new WsConn(stream);
                    if (path == "/ssh-bridge")
                        await HandleSshWsAsync(ws, query).ConfigureAwait(false);
                    else
                        await HandleWispWsAsync(ws).ConfigureAwait(false);
                    return;
                }

                if (path == "/api/wisp-config" && (method == "GET" || method == "POST"))
                {
                    await HandleWispConfigAsync(stream, method, headers).ConfigureAwait(false);
                    return;
                }

                if (method != "GET" && method != "HEAD")
                {
                    await SendSimpleAsync(stream, 405, "Method Not Allowed", "text/plain", "Method Not Allowed").ConfigureAwait(false);
                    return;
                }

                if (!_serve)
                {
                    var info = "{\"ok\":true,\"mode\":\"bridge\",\"wisp\":\"ws://127.0.0.1:" + _port + "/wisp/\",\"sshBridge\":\"ws://127.0.0.1:" + _port + "/ssh-bridge\",\"sshPort\":" + _sshPort + "}";
                    await SendSimpleAsync(stream, 200, "OK", "application/json; charset=utf-8", method == "HEAD" ? "" : info).ConfigureAwait(false);
                    return;
                }

                if (path == "/api/distros")
                {
                    await HandleApiDistrosAsync(stream).ConfigureAwait(false);
                    return;
                }
                if (path == "/bridge.ps1")
                {
                    await ServeFileAsync(stream, method, headers, Path.Combine(_root, "bridge.ps1"), false).ConfigureAwait(false);
                    return;
                }

                string filePath = null;
                bool immutable = false;
                if (path.StartsWith("/distros/")) filePath = SafeJoin(Path.Combine(_root, "distros"), path.Substring(8));
                else if (path.StartsWith("/vendor/unkernel/")) { filePath = SafeJoin(Path.Combine(_root, "node_modules", "unkernel", "dist"), path.Substring(16)); immutable = true; }
                else if (path.StartsWith("/vendor/xterm/")) { filePath = SafeJoin(Path.Combine(_root, "node_modules", "@xterm", "xterm"), path.Substring(13)); immutable = true; }
                else if (path.StartsWith("/vendor/xterm-fit/")) { filePath = SafeJoin(Path.Combine(_root, "node_modules", "@xterm", "addon-fit"), path.Substring(17)); immutable = true; }
                else filePath = SafeJoin(Path.Combine(_root, "public"), path == "/" ? "/index.html" : path);

                if (filePath == null)
                    await SendSimpleAsync(stream, 403, "Forbidden", "text/plain", "Forbidden").ConfigureAwait(false);
                else
                    await ServeFileAsync(stream, method, headers, filePath, immutable).ConfigureAwait(false);
            }
            catch { }
        }
    }

    private static string SafeJoin(string baseDir, string rel)
    {
        try
        {
            string fullBase = Path.GetFullPath(baseDir);
            if (!fullBase.EndsWith(Path.DirectorySeparatorChar.ToString())) fullBase += Path.DirectorySeparatorChar;
            string decoded = Uri.UnescapeDataString(rel).Replace('/', Path.DirectorySeparatorChar).TrimStart(Path.DirectorySeparatorChar);
            string resolved = Path.GetFullPath(Path.Combine(fullBase, decoded));
            return resolved.StartsWith(fullBase, StringComparison.OrdinalIgnoreCase) ? resolved : null;
        }
        catch { return null; }
    }

    private static string IsoHeaders()
    {
        return "Cross-Origin-Opener-Policy: same-origin\r\n" +
               "Cross-Origin-Embedder-Policy: require-corp\r\n" +
               "Cross-Origin-Resource-Policy: same-origin\r\n" +
               "X-Content-Type-Options: nosniff\r\n";
    }

    private static async Task SendSimpleAsync(Stream s, int code, string reason, string ct, string body, string extra = "")
    {
        var bytes = Encoding.UTF8.GetBytes(body ?? "");
        var hdr = "HTTP/1.1 " + code + " " + reason + "\r\n" +
                  IsoHeaders() +
                  "Content-Type: " + ct + "\r\n" +
                  "Content-Length: " + bytes.Length + "\r\n" +
                  "Connection: close\r\n" + extra + "\r\n";
        var hb = Encoding.ASCII.GetBytes(hdr);
        await s.WriteAsync(hb, 0, hb.Length).ConfigureAwait(false);
        if (bytes.Length > 0) await s.WriteAsync(bytes, 0, bytes.Length).ConfigureAwait(false);
    }

    private async Task HandleWispConfigAsync(Stream stream, string method, Dictionary<string, string> headers)
    {
        if (!IsAllowedOrigin(headers))
        {
            await SendSimpleAsync(stream, 403, "Forbidden", "application/json", "{\"error\":\"Cross-origin blocked\"}").ConfigureAwait(false);
            return;
        }
        if (method == "POST")
        {
            string xrw;
            if (!headers.TryGetValue("x-requested-with", out xrw) || xrw != "linux-wasm")
            {
                await SendSimpleAsync(stream, 403, "Forbidden", "application/json", "{\"error\":\"Missing X-Requested-With\"}").ConfigureAwait(false);
                return;
            }
            string clStr;
            int cl = 0;
            if (headers.TryGetValue("content-length", out clStr)) int.TryParse(clStr, out cl);
            if (cl > 0 && cl <= 8192)
            {
                var body = new byte[cl];
                if (await ReadExactAsync(stream, body, 0, cl, _cts.Token).ConfigureAwait(false))
                {
                    string js = Encoding.UTF8.GetString(body).Replace(" ", "").Replace("\t", "").Replace("\r", "").Replace("\n", "");
                    if (js.Contains("\"allowPrivateIps\":true")) _allowPrivate = true;
                    else if (js.Contains("\"allowPrivateIps\":false")) _allowPrivate = false;
                    if (js.Contains("\"allowLoopbackIps\":true")) _allowLoopback = true;
                    else if (js.Contains("\"allowLoopbackIps\":false")) _allowLoopback = false;
                    Console.WriteLine("[wisp] allowPrivateIps=" + _allowPrivate + " allowLoopbackIps=" + _allowLoopback);
                }
            }
        }
        var json = "{\"allowPrivateIps\":" + (_allowPrivate ? "true" : "false") +
                   ",\"allowLoopbackIps\":" + (_allowLoopback ? "true" : "false") +
                   ",\"allowDirectIp\":true,\"dnsResultOrder\":\"ipv4first\"}";
        await SendSimpleAsync(stream, 200, "OK", "application/json; charset=utf-8", json, "Cache-Control: no-store\r\n").ConfigureAwait(false);
    }

    private static string JsonEsc(string s)
    {
        return "\"" + (s ?? "").Replace("\\", "\\\\").Replace("\"", "\\\"") + "\"";
    }

    private async Task HandleApiDistrosAsync(Stream stream)
    {
        var dir = Path.Combine(_root, "distros");
        var list = new List<string>();
        var known = new Dictionary<string, string[]>
        {
            { "alpine-java.erofs", new[] { "alpinejava", "Alpine 3.24 + Java 21 + SSH", "V1 \u00b7 Fast & Minimal", "Ultra-trimmed 64-bit aarch64 Linux with OpenJDK 21, OpenSSH, curl, wget, and bash.", "1024", "4", "false", "4", "0", "apk" } },
            { "rocky9-desktop.erofs", new[] { "rocky9", "Rocky Linux 9 + GNOME + Java 21 + VS Code", "V2 \u00b7 Full Enterprise", "Full 64-bit aarch64 RHEL-compatible Rocky Linux 9 with RPM/yum/dnf, OpenJDK 21, OpenSSH, GNOME, and VS Code.", "3072", "4", "true", "8", "2048", "yum / dnf" } }
        };
        if (Directory.Exists(dir))
        {
            foreach (var f in Directory.GetFiles(dir).OrderBy(x => x))
            {
                if (!f.EndsWith(".erofs", StringComparison.OrdinalIgnoreCase) && !f.EndsWith(".ext4", StringComparison.OrdinalIgnoreCase)) continue;
                var fi = new FileInfo(f);
                var name = fi.Name;
                string[] m;
                if (!known.TryGetValue(name, out m))
                    m = new[] { Path.GetFileNameWithoutExtension(name).ToLowerInvariant(), name, "Custom", "Custom aarch64 unkernel image.", "1024", "4", "false", "4", "0", "unknown" };
                list.Add("{\"id\":" + JsonEsc(m[0]) + ",\"name\":" + JsonEsc(m[1]) + ",\"tag\":" + JsonEsc(m[2]) +
                         ",\"desc\":" + JsonEsc(m[3]) + ",\"defaultMemMiB\":" + m[4] + ",\"defaultCpus\":" + m[5] +
                         ",\"defaultGui\":" + m[6] + ",\"dataDiskGiB\":" + m[7] + (m[8] != "0" ? ",\"swapMiB\":" + m[8] : "") +
                         ",\"sshUser\":\"user\",\"sshPass\":\"linux\",\"pkgManager\":" + JsonEsc(m[9]) +
                         ",\"file\":" + JsonEsc(name) + ",\"url\":" + JsonEsc("/distros/" + Uri.EscapeDataString(name)) +
                         ",\"sizeBytes\":" + fi.Length + ",\"mtime\":" + JsonEsc(fi.LastWriteTimeUtc.ToString("O")) + "}");
            }
        }
        string activeVm = null;
        int sessions = 0;
        lock (_sshLock) { if (_activeSsh != null) { activeVm = _activeSsh.Label; sessions = _activeSsh.SessionCount; } }
        var body = "{\"distros\":[" + string.Join(",", list) + "],\"sshBridge\":{\"host\":\"127.0.0.1\",\"port\":" + _sshPort +
                   ",\"activeVm\":" + (activeVm == null ? "null" : JsonEsc(activeVm)) + ",\"sessions\":" + sessions +
                   "},\"wispPath\":\"/wisp/\",\"wispConfig\":{\"allowPrivateIps\":" + (_allowPrivate ? "true" : "false") +
                   ",\"allowLoopbackIps\":" + (_allowLoopback ? "true" : "false") + "}}";
        await SendSimpleAsync(stream, 200, "OK", "application/json; charset=utf-8", body, "Cache-Control: no-store\r\n").ConfigureAwait(false);
    }

    private async Task ServeFileAsync(Stream stream, string method, Dictionary<string, string> headers, string filePath, bool immutable)
    {
        if (Directory.Exists(filePath)) filePath = Path.Combine(filePath, "index.html");
        if (!File.Exists(filePath))
        {
            await SendSimpleAsync(stream, 404, "Not Found", "text/plain", "Not found").ConfigureAwait(false);
            return;
        }
        var fi = new FileInfo(filePath);
        string ext = fi.Extension;
        string ct;
        if (!Mime.TryGetValue(ext, out ct)) ct = "application/octet-stream";
        long unixMs = (long)(fi.LastWriteTimeUtc - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds;
        string etag = "\"" + fi.Length.ToString("x") + "-" + unixMs.ToString("x") + "\"";
        string lastMod = fi.LastWriteTimeUtc.ToString("R");
        string cache = immutable ? "public, max-age=3600" : "no-cache";
        string common = IsoHeaders() + "Content-Type: " + ct + "\r\nAccept-Ranges: bytes\r\nETag: " + etag +
                        "\r\nLast-Modified: " + lastMod + "\r\nCache-Control: " + cache + "\r\nConnection: close\r\n";

        string range;
        bool hasRange = headers.TryGetValue("range", out range) && range.StartsWith("bytes=");
        if (!hasRange)
        {
            string inm;
            if (headers.TryGetValue("if-none-match", out inm) && (inm.Trim() == "*" || inm.Replace("W/", "").Split(',').Any(t => t.Trim() == etag)))
            {
                var hb = Encoding.ASCII.GetBytes("HTTP/1.1 304 Not Modified\r\n" + common + "\r\n");
                await stream.WriteAsync(hb, 0, hb.Length).ConfigureAwait(false);
                return;
            }
        }
        if (method == "HEAD")
        {
            var hb = Encoding.ASCII.GetBytes("HTTP/1.1 200 OK\r\n" + common + "Content-Length: " + fi.Length + "\r\n\r\n");
            await stream.WriteAsync(hb, 0, hb.Length).ConfigureAwait(false);
            return;
        }

        long start = 0, end = fi.Length - 1;
        bool partial = false;
        if (hasRange)
        {
            string ifRange;
            if (!headers.TryGetValue("if-range", out ifRange) || ifRange == etag || ifRange == lastMod)
            {
                var spec = range.Substring(6).Split(',')[0].Trim().Split('-');
                if (spec.Length == 2)
                {
                    if (string.IsNullOrEmpty(spec[0]))
                    {
                        long suffix;
                        if (long.TryParse(spec[1], out suffix) && suffix > 0) { start = Math.Max(0, fi.Length - suffix); partial = true; }
                    }
                    else if (long.TryParse(spec[0], out start))
                    {
                        if (!string.IsNullOrEmpty(spec[1])) long.TryParse(spec[1], out end);
                        partial = true;
                    }
                    if (partial && (start < 0 || start >= fi.Length || end < start))
                    {
                        var hb = Encoding.ASCII.GetBytes("HTTP/1.1 416 Range Not Satisfiable\r\n" + IsoHeaders() + "Content-Range: bytes */" + fi.Length + "\r\nConnection: close\r\n\r\n");
                        await stream.WriteAsync(hb, 0, hb.Length).ConfigureAwait(false);
                        return;
                    }
                    if (end >= fi.Length) end = fi.Length - 1;
                }
            }
        }

        long len = fi.Length == 0 ? 0 : (end - start + 1);
        string statusLine = partial ? "HTTP/1.1 206 Partial Content\r\n" : "HTTP/1.1 200 OK\r\n";
        string rangeHdr = partial ? ("Content-Range: bytes " + start + "-" + end + "/" + fi.Length + "\r\n") : "";
        var headerBytes = Encoding.ASCII.GetBytes(statusLine + common + rangeHdr + "Content-Length: " + len + "\r\n\r\n");
        await stream.WriteAsync(headerBytes, 0, headerBytes.Length).ConfigureAwait(false);
        if (len == 0) return;

        using (var fs = new FileStream(filePath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite, 65536, true))
        {
            if (start > 0) fs.Seek(start, SeekOrigin.Begin);
            var buf = new byte[65536];
            long rem = len;
            while (rem > 0)
            {
                int want = (int)Math.Min(buf.Length, rem);
                int n = await fs.ReadAsync(buf, 0, want, _cts.Token).ConfigureAwait(false);
                if (n <= 0) break;
                await stream.WriteAsync(buf, 0, n, _cts.Token).ConfigureAwait(false);
                rem -= n;
            }
        }
    }

    // --- IP policy ---
    private bool IsIpAllowed(IPAddress ip)
    {
        if (ip.IsIPv4MappedToIPv6) ip = ip.MapToIPv4();
        if (IPAddress.IsLoopback(ip)) return _allowLoopback;
        if (ip.AddressFamily == AddressFamily.InterNetwork)
        {
            var b = ip.GetAddressBytes();
            if (b[0] == 127) return _allowLoopback;
            if (b[0] == 0 || b[0] >= 224) return false;
            bool priv = b[0] == 10
                || (b[0] == 172 && b[1] >= 16 && b[1] <= 31)
                || (b[0] == 192 && b[1] == 168)
                || (b[0] == 169 && b[1] == 254)
                || (b[0] == 100 && b[1] >= 64 && b[1] <= 127);
            return !priv || _allowPrivate;
        }
        if (ip.AddressFamily == AddressFamily.InterNetworkV6)
        {
            if (ip.IsIPv6Multicast || ip.Equals(IPAddress.IPv6None)) return false;
            var b = ip.GetAddressBytes();
            bool priv = ip.IsIPv6LinkLocal || ip.IsIPv6SiteLocal || (b[0] & 0xfe) == 0xfc;
            return !priv || _allowPrivate;
        }
        return false;
    }

    // --- Wisp v1 TCP proxy ---
    private sealed class WispStream
    {
        public readonly uint Id;
        public readonly ConcurrentQueue<byte[]> OutQueue = new ConcurrentQueue<byte[]>();
        public readonly SemaphoreSlim Signal = new SemaphoreSlim(0);
        public TcpClient Tcp;
        public volatile bool Closed;
        public int RecvCount;
        public WispStream(uint id) { Id = id; }
        public void Close()
        {
            if (Closed) return;
            Closed = true;
            try { Signal.Release(); } catch { }
            try { if (Tcp != null) Tcp.Close(); } catch { }
        }
    }

    private static byte[] WispContinue(uint id, uint credit)
    {
        var p = new byte[9];
        p[0] = 3;
        WriteU32LE(p, 1, id);
        WriteU32LE(p, 5, credit);
        return p;
    }

    private static byte[] WispClose(uint id, byte reason)
    {
        var p = new byte[6];
        p[0] = 4;
        WriteU32LE(p, 1, id);
        p[5] = reason;
        return p;
    }

    private async Task HandleWispWsAsync(WsConn ws)
    {
        var streams = new ConcurrentDictionary<uint, WispStream>();
        try
        {
            await ws.SendAsync(2, WispContinue(0, WispInitialCredit), _cts.Token).ConfigureAwait(false);
            while (!_cts.IsCancellationRequested)
            {
                var frame = await ws.ReceiveAsync(_cts.Token).ConfigureAwait(false);
                if (frame == null || frame.Opcode == 8) break;
                if (frame.Opcode == 9) { await ws.SendAsync(10, frame.Payload, _cts.Token).ConfigureAwait(false); continue; }
                if (frame.Opcode != 2 || frame.Payload.Length < 5) continue;
                var m = frame.Payload;
                byte type = m[0];
                uint id = ReadU32LE(m, 1);

                if (type == 1) // CONNECT
                {
                    if (m.Length < 8) { await ws.SendAsync(2, WispClose(id, 0x03), _cts.Token).ConfigureAwait(false); continue; }
                    byte stype = m[5];
                    int port = m[6] | (m[7] << 8);
                    string host = Encoding.UTF8.GetString(m, 8, m.Length - 8).Trim();
                    if (stype != 1) // TCP only
                    {
                        await ws.SendAsync(2, WispClose(id, 0x41), _cts.Token).ConfigureAwait(false);
                        continue;
                    }
                    var st = new WispStream(id);
                    streams[id] = st;
                    var _ = Task.Run(() => RunWispTcpAsync(ws, streams, st, host, port));
                }
                else if (type == 2) // DATA
                {
                    WispStream st;
                    if (streams.TryGetValue(id, out st) && !st.Closed)
                    {
                        var data = new byte[m.Length - 5];
                        Buffer.BlockCopy(m, 5, data, 0, data.Length);
                        st.OutQueue.Enqueue(data);
                        st.Signal.Release();
                    }
                }
                else if (type == 4) // CLOSE
                {
                    WispStream st;
                    if (streams.TryRemove(id, out st)) st.Close();
                }
            }
        }
        catch { }
        finally
        {
            foreach (var st in streams.Values) st.Close();
        }
    }

    private async Task RunWispTcpAsync(WsConn ws, ConcurrentDictionary<uint, WispStream> streams, WispStream st, string host, int port)
    {
        byte closeReason = 0x02;
        bool shouldNotify = false;
        try
        {
            if (port <= 0 || port > 65535 || string.IsNullOrEmpty(host)) { closeReason = 0x42; }
            else
            {
                IPAddress parsed;
                IPAddress[] addrs = IPAddress.TryParse(host, out parsed)
                    ? new[] { parsed }
                    : await Dns.GetHostAddressesAsync(host).ConfigureAwait(false);
                if (addrs == null || addrs.Length == 0) { closeReason = 0x43; }
                else if (addrs.Any(a => !IsIpAllowed(a))) { closeReason = 0x42; }
                else
                {
                    var target = addrs.FirstOrDefault(a => a.AddressFamily == AddressFamily.InterNetwork) ?? addrs[0];
                    var tcp = new TcpClient(target.AddressFamily);
                    tcp.NoDelay = true;
                    st.Tcp = tcp;
                    if (st.Closed) { tcp.Close(); }
                    else
                    {
                        await tcp.ConnectAsync(target, port).ConfigureAwait(false);
                        var ns = tcp.GetStream();

                        var writer = Task.Run(async () =>
                        {
                            try
                            {
                                while (!st.Closed && !_cts.IsCancellationRequested)
                                {
                                    await st.Signal.WaitAsync(_cts.Token).ConfigureAwait(false);
                                    byte[] chunk;
                                    while (!st.Closed && st.OutQueue.TryDequeue(out chunk))
                                    {
                                        if (chunk.Length > 0)
                                            await ns.WriteAsync(chunk, 0, chunk.Length, _cts.Token).ConfigureAwait(false);
                                        st.RecvCount++;
                                        if (st.RecvCount >= WispRefillEvery)
                                        {
                                            st.RecvCount = 0;
                                            await ws.SendAsync(2, WispContinue(st.Id, WispInitialCredit), _cts.Token).ConfigureAwait(false);
                                        }
                                    }
                                }
                            }
                            catch { st.Close(); }
                        });

                        var buf = new byte[16384];
                        while (!st.Closed && !_cts.IsCancellationRequested)
                        {
                            int n = await ns.ReadAsync(buf, 0, buf.Length, _cts.Token).ConfigureAwait(false);
                            if (n <= 0) break;
                            var pkt = new byte[5 + n];
                            pkt[0] = 2;
                            WriteU32LE(pkt, 1, st.Id);
                            Buffer.BlockCopy(buf, 0, pkt, 5, n);
                            await ws.SendAsync(2, pkt, _cts.Token).ConfigureAwait(false);
                        }
                        st.Close();
                        try { await writer.ConfigureAwait(false); } catch { }
                    }
                }
            }
        }
        catch (SocketException se)
        {
            closeReason = (se.SocketErrorCode == SocketError.ConnectionRefused) ? (byte)0x44 : (byte)0x43;
        }
        catch
        {
            closeReason = 0x43;
        }
        finally
        {
            WispStream removed;
            if (streams.TryRemove(st.Id, out removed)) shouldNotify = true;
            st.Close();
        }
        if (shouldNotify)
        {
            try { await ws.SendAsync(2, WispClose(st.Id, closeReason), _cts.Token).ConfigureAwait(false); } catch { }
        }
    }

    // --- PuTTY SSH TCP <-> WebSocket bridge ---
    private sealed class SshBridgeClient : IDisposable
    {
        public readonly WsConn Ws;
        public readonly string Label;
        public readonly ConcurrentDictionary<uint, TcpClient> Streams = new ConcurrentDictionary<uint, TcpClient>();
        public int SessionCount { get { return Streams.Count; } }
        public SshBridgeClient(WsConn ws, string label) { Ws = ws; Label = label; }
        public void Dispose()
        {
            foreach (var c in Streams.Values) { try { c.Close(); } catch { } }
            Streams.Clear();
        }
    }

    private static byte[] SshFrame(uint id, byte op, byte[] data, int off, int len)
    {
        var b = new byte[5 + len];
        b[0] = (byte)(id >> 24); b[1] = (byte)(id >> 16); b[2] = (byte)(id >> 8); b[3] = (byte)id;
        b[4] = op;
        if (len > 0) Buffer.BlockCopy(data, off, b, 5, len);
        return b;
    }

    private Task SendSshStatusAsync(SshBridgeClient b)
    {
        var json = "{\"type\":\"status\",\"sshHost\":\"127.0.0.1\",\"sshPort\":" + _sshPort + ",\"sessions\":" + b.SessionCount + "}";
        return b.Ws.SendAsync(1, Encoding.UTF8.GetBytes(json), _cts.Token);
    }

    private async Task HandleSshWsAsync(WsConn ws, string query)
    {
        string label = "vm";
        foreach (var part in query.Split('&'))
        {
            if (part.StartsWith("vm=")) label = Uri.UnescapeDataString(part.Substring(3));
        }
        var bridge = new SshBridgeClient(ws, label);
        SshBridgeClient prev;
        lock (_sshLock) { prev = _activeSsh; _activeSsh = bridge; }
        if (prev != null)
        {
            try { await prev.Ws.SendAsync(1, Encoding.UTF8.GetBytes("{\"type\":\"replaced\",\"by\":" + JsonEsc(label) + "}"), _cts.Token).ConfigureAwait(false); } catch { }
            prev.Dispose();
        }
        Console.WriteLine("[ssh-bridge] Bound browser VM: " + label + " (PuTTY -> 127.0.0.1:" + _sshPort + ")");
        try
        {
            await SendSshStatusAsync(bridge).ConfigureAwait(false);
            while (!_cts.IsCancellationRequested)
            {
                var frame = await ws.ReceiveAsync(_cts.Token).ConfigureAwait(false);
                if (frame == null || frame.Opcode == 8) break;
                if (frame.Opcode == 9) { await ws.SendAsync(10, frame.Payload, _cts.Token).ConfigureAwait(false); continue; }
                if (frame.Opcode == 1)
                {
                    var txt = Encoding.UTF8.GetString(frame.Payload);
                    if (txt.Contains("\"type\":\"error\""))
                    {
                        int idx = txt.IndexOf("\"id\":");
                        if (idx >= 0)
                        {
                            string rest = txt.Substring(idx + 5).TrimStart();
                            int end = 0; while (end < rest.Length && char.IsDigit(rest[end])) end++;
                            uint eid;
                            TcpClient es;
                            if (end > 0 && uint.TryParse(rest.Substring(0, end), out eid) && bridge.Streams.TryRemove(eid, out es))
                            {
                                try { es.Close(); } catch { }
                                await SendSshStatusAsync(bridge).ConfigureAwait(false);
                            }
                        }
                    }
                    continue;
                }
                if (frame.Opcode != 2 || frame.Payload.Length < 5) continue;
                var m = frame.Payload;
                uint id = ((uint)m[0] << 24) | ((uint)m[1] << 16) | ((uint)m[2] << 8) | m[3];
                byte op = m[4];
                TcpClient sock;
                if (!bridge.Streams.TryGetValue(id, out sock)) continue;
                try
                {
                    if (op == 0 && m.Length > 5)
                        await sock.GetStream().WriteAsync(m, 5, m.Length - 5, _cts.Token).ConfigureAwait(false);
                    else if (op == 1)
                        sock.Client.Shutdown(SocketShutdown.Send);
                    else if (op == 2)
                    {
                        TcpClient rem;
                        if (bridge.Streams.TryRemove(id, out rem)) rem.Close();
                        await SendSshStatusAsync(bridge).ConfigureAwait(false);
                    }
                }
                catch
                {
                    TcpClient rem;
                    if (bridge.Streams.TryRemove(id, out rem)) { try { rem.Close(); } catch { } }
                }
            }
        }
        catch { }
        finally
        {
            bridge.Dispose();
            lock (_sshLock) { if (_activeSsh == bridge) _activeSsh = null; }
            Console.WriteLine("[ssh-bridge] Unbound browser VM: " + label);
        }
    }

    private async Task HandleSshTcpAsync(TcpClient sock)
    {
        using (sock)
        {
            SshBridgeClient bridge;
            uint id;
            lock (_sshLock)
            {
                bridge = _activeSsh;
                if (bridge == null)
                {
                    var msg = Encoding.ASCII.GetBytes("No browser VM connected to SSH bridge.\r\n");
                    try { sock.GetStream().Write(msg, 0, msg.Length); } catch { }
                    return;
                }
                id = _nextSshStreamId++;
            }
            bridge.Streams[id] = sock;
            bool removedStream = false;
            try
            {
                await bridge.Ws.SendAsync(1, Encoding.UTF8.GetBytes("{\"type\":\"open\",\"id\":" + id + ",\"port\":22}"), _cts.Token).ConfigureAwait(false);
                await SendSshStatusAsync(bridge).ConfigureAwait(false);
                var ns = sock.GetStream();
                var buf = new byte[32768];
                while (!_cts.IsCancellationRequested)
                {
                    int n = await ns.ReadAsync(buf, 0, buf.Length, _cts.Token).ConfigureAwait(false);
                    if (n <= 0)
                    {
                        await bridge.Ws.SendAsync(2, SshFrame(id, 1, null, 0, 0), _cts.Token).ConfigureAwait(false);
                        break;
                    }
                    await bridge.Ws.SendAsync(2, SshFrame(id, 0, buf, 0, n), _cts.Token).ConfigureAwait(false);
                }
            }
            catch { }
            finally
            {
                TcpClient rem;
                removedStream = bridge.Streams.TryRemove(id, out rem);
            }
            if (removedStream)
            {
                try { await bridge.Ws.SendAsync(2, SshFrame(id, 2, null, 0, 0), _cts.Token).ConfigureAwait(false); } catch { }
                try { await SendSshStatusAsync(bridge).ConfigureAwait(false); } catch { }
            }
        }
    }

    // --- Minimal RFC 6455 WebSocket wrapper ---
    private sealed class WsFrame { public int Opcode; public byte[] Payload; }
    private sealed class WsConn
    {
        private readonly Stream _s;
        private readonly SemaphoreSlim _sendLock = new SemaphoreSlim(1, 1);
        public WsConn(Stream s) { _s = s; }

        public async Task SendAsync(int opcode, byte[] payload, CancellationToken ct)
        {
            payload = payload ?? new byte[0];
            int len = payload.Length;
            int hlen = len < 126 ? 2 : (len <= 65535 ? 4 : 10);
            var hdr = new byte[hlen];
            hdr[0] = (byte)(0x80 | (opcode & 0x0f));
            if (len < 126) hdr[1] = (byte)len;
            else if (len <= 65535) { hdr[1] = 126; hdr[2] = (byte)(len >> 8); hdr[3] = (byte)len; }
            else { hdr[1] = 127; for (int i = 0; i < 8; i++) hdr[9 - i] = (byte)(((ulong)len) >> (8 * i)); }

            await _sendLock.WaitAsync(ct).ConfigureAwait(false);
            try
            {
                await _s.WriteAsync(hdr, 0, hdr.Length, ct).ConfigureAwait(false);
                if (len > 0) await _s.WriteAsync(payload, 0, len, ct).ConfigureAwait(false);
            }
            finally { _sendLock.Release(); }
        }

        public async Task<WsFrame> ReceiveAsync(CancellationToken ct)
        {
            MemoryStream frag = null;
            int fragOp = 0;
            while (true)
            {
                var h = new byte[2];
                if (!await ReadExactAsync(_s, h, 0, 2, ct).ConfigureAwait(false)) return null;
                bool fin = (h[0] & 0x80) != 0;
                int op = h[0] & 0x0f;
                bool masked = (h[1] & 0x80) != 0;
                ulong len = (ulong)(h[1] & 0x7f);
                if (len == 126)
                {
                    var ext = new byte[2];
                    if (!await ReadExactAsync(_s, ext, 0, 2, ct).ConfigureAwait(false)) return null;
                    len = (ulong)((ext[0] << 8) | ext[1]);
                }
                else if (len == 127)
                {
                    var ext = new byte[8];
                    if (!await ReadExactAsync(_s, ext, 0, 8, ct).ConfigureAwait(false)) return null;
                    len = 0;
                    for (int i = 0; i < 8; i++) len = (len << 8) | ext[i];
                }
                if (len > (ulong)MaxWsFrame) return null;
                byte[] mask = null;
                if (masked)
                {
                    mask = new byte[4];
                    if (!await ReadExactAsync(_s, mask, 0, 4, ct).ConfigureAwait(false)) return null;
                }
                var data = new byte[(int)len];
                if (len > 0 && !await ReadExactAsync(_s, data, 0, (int)len, ct).ConfigureAwait(false)) return null;
                if (masked) { for (int i = 0; i < data.Length; i++) data[i] ^= mask[i & 3]; }

                if (op >= 8) return new WsFrame { Opcode = op, Payload = data }; // Control frame
                if (fin && frag == null) return new WsFrame { Opcode = op, Payload = data };
                if (frag == null) { frag = new MemoryStream(); fragOp = op; }
                if (data.Length > 0) frag.Write(data, 0, data.Length);
                if (frag.Length > MaxWsFrame) return null;
                if (fin) return new WsFrame { Opcode = fragOp, Payload = frag.ToArray() };
            }
        }
    }

    private static uint ReadU32LE(byte[] b, int o) { return (uint)(b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)); }
    private static void WriteU32LE(byte[] b, int o, uint v) { b[o] = (byte)v; b[o + 1] = (byte)(v >> 8); b[o + 2] = (byte)(v >> 16); b[o + 3] = (byte)(v >> 24); }
}
'@

if (-not ("LwBridgeServer" -as [type])) {
    Add-Type -TypeDefinition $csharp -Language CSharp
}

$srv = New-Object LwBridgeServer($Port, $SshPort, [bool]$Serve, $Root, [bool]$AllowPrivateIps, [bool]$AllowLoopbackIps, $AllowOrigin)
$srv.Start()
try {
    while ($true) { Start-Sleep -Seconds 1 }
} finally {
    $srv.Stop()
}
