using System.Collections.Concurrent;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text.Json.Nodes;
using MediaBrowser.Common.Configuration;
using MediaBrowser.Controller.MediaEncoding;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.DiscMenus;

/// <summary>Owns the open discs and converts their video for browsers.</summary>
public sealed class SessionManager : IDisposable
{
    private const int MaxSessions = 10;

    // ARM servers are mostly small boards like the Raspberry Pi, so trade some file size for speed.
    private static readonly string _preset = RuntimeInformation.ProcessArchitecture == Architecture.Arm64 ? "superfast" : "veryfast";
    private static readonly TimeSpan _idleLimit = TimeSpan.FromMinutes(30);
    private static readonly TimeSpan _clipAge = TimeSpan.FromDays(7);
    private readonly ConcurrentDictionary<string, DiscSession> _sessions = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, SemaphoreSlim> _clipLocks = new(StringComparer.Ordinal);
    private readonly IMediaEncoder _encoder;
    private readonly ILogger<SessionManager> _logger;
    private readonly string _sessionRoot;
    private readonly string _clipRoot;
    private readonly Timer _cleanup;

    public SessionManager(IApplicationPaths paths, IMediaEncoder encoder, ILogger<SessionManager> logger)
    {
        _encoder = encoder;
        _logger = logger;
        _sessionRoot = Path.Combine(paths.CachePath, "discmenus", "sessions");
        _clipRoot = Path.Combine(paths.CachePath, "discmenus", "clips");
        if (Directory.Exists(_sessionRoot))
        {
            Directory.Delete(_sessionRoot, true);
        }

        Directory.CreateDirectory(_sessionRoot);
        Directory.CreateDirectory(_clipRoot);
        _cleanup = new Timer(_ => Cleanup(), null, TimeSpan.Zero, TimeSpan.FromMinutes(1));
    }

    public async Task<DiscSession> OpenAsync(string path, string language, Guid userId)
    {
        if (_sessions.Count >= MaxSessions)
        {
            var oldest = _sessions.Values.MaxBy(s => s.Idle);
            if (oldest is null || oldest.Idle < TimeSpan.FromMinutes(2))
            {
                throw new DiscException("Too many discs are open. Close one and try again.");
            }

            Close(oldest.Id);
        }

        var folder = Path.Combine(_sessionRoot, Guid.NewGuid().ToString("N"));
        var session = new DiscSession(HelperPath(), path, folder, language, userId, _logger);
        try
        {
            await session.SendAsync(null).ConfigureAwait(false);
        }
        catch
        {
            session.Dispose();
            throw;
        }

        _sessions[session.Id] = session;
        return session;
    }

    public DiscSession? Get(string id)
    {
        if (!_sessions.TryGetValue(id, out var session))
        {
            return null;
        }

        session.Touch();
        return session;
    }

    public void Close(string id)
    {
        if (_sessions.TryRemove(id, out var session))
        {
            session.Dispose();
        }
    }

    /// <summary>Converts a menu clip to MP4. Clips are cached by content, so a revisited menu opens at once.</summary>
    public async Task<string?> GetClipAsync(DiscSession session, int id, CancellationToken cancellation)
    {
        var source = Path.Combine(session.Folder, $"seg{id}.vob");
        if (!File.Exists(source))
        {
            return null;
        }

        var state = session.State!;
        var (width, height) = Size((int)state["height"]!, (bool)state["wide"]!);
        string hash;
        await using (var input = File.OpenRead(source))
        {
            hash = Convert.ToHexString(await SHA256.HashDataAsync(input, cancellation).ConfigureAwait(false))[..32];
        }

        var target = Path.Combine(_clipRoot, $"{hash}-{width}x{height}.mp4");
        var gate = _clipLocks.GetOrAdd(target, _ => new SemaphoreSlim(1, 1));
        await gate.WaitAsync(cancellation).ConfigureAwait(false);
        try
        {
            if (File.Exists(target))
            {
                File.SetLastWriteTimeUtc(target, DateTime.UtcNow);
                return target;
            }

            var partial = target + ".tmp";
            string[] args =
            [
                "-nostdin", "-v", "error", "-y", "-f", "mpeg", "-i", source, "-map", "0:v:0", "-map", "0:a:0?",
                .. Video(width, height), "-movflags", "+faststart", "-f", "mp4", partial
            ];
            using var ffmpeg = DiscSession.Start(_encoder.EncoderPath, args, stdin: false);
            try
            {
                var errors = ffmpeg.StandardError.ReadToEndAsync(cancellation);
                await ffmpeg.WaitForExitAsync(cancellation).ConfigureAwait(false);
                if (ffmpeg.ExitCode != 0)
                {
                    _logger.LogError("Couldn't convert a menu clip from {Path}: {Error}", session.DiscPath, await errors.ConfigureAwait(false));
                    throw new DiscException("This menu's video couldn't be converted.");
                }
            }
            finally
            {
                DiscSession.Kill(ffmpeg);
            }

            File.Move(partial, target, true);
            return target;
        }
        finally
        {
            gate.Release();
        }
    }

    /// <summary>Streams a title as fragmented MP4, starting at the given second.</summary>
    public async Task StreamTitleAsync(DiscSession session, JsonNode title, double start, int audio, Stream output, CancellationToken cancellation)
    {
        var (width, height) = Size((int)session.State!["height"]!, (bool)title["wide"]!);
        var ms = (long)(Math.Max(0, start) * 1000);
        using var tracking = session.TrackStream();
        string[] dumpArgs =
        [
            "dump", session.DiscPath, title["title"]!.ToString(), title["pgcn"]!.ToString(), "1", ms.ToString(CultureInfo.InvariantCulture)
        ];
        string[] ffmpegArgs =
        [
            "-v", "error", "-f", "mpeg", "-probesize", "20M", "-analyzeduration", "10M", "-i", "pipe:0",
            "-map", "0:v:0", "-map", $"0:i:0x{audio:x}?", .. Video(width, height),
            "-g", "48", "-movflags", "frag_keyframe+empty_moov+default_base_moof", "-f", "mp4", "pipe:1"
        ];
        using var dump = DiscSession.Start(HelperPath(), dumpArgs, stdin: false);
        using var ffmpeg = DiscSession.Start(_encoder.EncoderPath, ffmpegArgs, stdin: true);
        dump.ErrorDataReceived += (_, _) => { };
        dump.BeginErrorReadLine();
        ffmpeg.ErrorDataReceived += (_, e) =>
        {
            if (!string.IsNullOrWhiteSpace(e.Data))
            {
                _logger.LogDebug("ffmpeg: {Line}", e.Data);
            }
        };
        ffmpeg.BeginErrorReadLine();
        var feed = FeedAsync(dump.StandardOutput.BaseStream, ffmpeg.StandardInput.BaseStream, cancellation);
        try
        {
            await ffmpeg.StandardOutput.BaseStream.CopyToAsync(output, cancellation).ConfigureAwait(false);
        }
        catch (Exception e) when (e is OperationCanceledException or IOException)
        {
            // The viewer stopped, sought or went back to the menu.
        }
        finally
        {
            DiscSession.Kill(dump);
            DiscSession.Kill(ffmpeg);
            await feed.ConfigureAwait(false);
        }
    }

    public void Dispose()
    {
        _cleanup.Dispose();
        foreach (var id in _sessions.Keys)
        {
            Close(id);
        }
    }

    private static async Task FeedAsync(Stream from, Stream to, CancellationToken cancellation)
    {
        try
        {
            await using (to.ConfigureAwait(false))
            {
                await from.CopyToAsync(to, 1 << 18, cancellation).ConfigureAwait(false);
            }
        }
        catch (Exception e) when (e is OperationCanceledException or IOException or ObjectDisposedException)
        {
            // One side was stopped.
        }
    }

    private static (int Width, int Height) Size(int height, bool wide) => height >= 576
        ? (wide ? 1024 : 768, 576)
        : (wide ? 854 : 640, 480);

    private static string[] Video(int width, int height) =>
    [
        "-vf", $"bwdif=deint=interlaced,scale={width}:{height},setsar=1", "-c:v", "libx264", "-preset", _preset, "-crf", "19",
        "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-ac", "2"
    ];

    private static string HelperPath()
    {
        var rid = OperatingSystem.IsWindows() ? "win" : OperatingSystem.IsLinux() ? "linux" : "osx";
        rid += "-" + RuntimeInformation.ProcessArchitecture.ToString().ToLowerInvariant();
        var folder = Path.GetDirectoryName(Plugin.Instance!.AssemblyFilePath)!;
        var path = Path.Combine(folder, "native", rid, OperatingSystem.IsWindows() ? "discnav.exe" : "discnav");
        if (!File.Exists(path))
        {
            throw new DiscException($"Disc menus aren't available for this server type ({rid}) yet.");
        }

        if (!OperatingSystem.IsWindows())
        {
            // Installing from a zip drops the executable flag.
            var mode = File.GetUnixFileMode(path);
            if (!mode.HasFlag(UnixFileMode.UserExecute))
            {
                File.SetUnixFileMode(path, mode | UnixFileMode.UserExecute | UnixFileMode.GroupExecute | UnixFileMode.OtherExecute);
            }
        }

        return path;
    }

    private void Cleanup()
    {
        try
        {
            foreach (var session in _sessions.Values.Where(s => s.Idle > _idleLimit))
            {
                Close(session.Id);
            }

            foreach (var file in Directory.EnumerateFiles(_clipRoot).Where(f => DateTime.UtcNow - File.GetLastWriteTimeUtc(f) > _clipAge))
            {
                File.Delete(file);
            }
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            _logger.LogWarning(e, "Disc menu cleanup failed");
        }
    }
}
