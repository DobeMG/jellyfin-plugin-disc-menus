using System.Diagnostics;
using System.Text.Json.Nodes;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.DiscMenus;

/// <summary>A user-facing problem reported by the disc or the menu engine.</summary>
public class DiscException(string message) : Exception(message);

/// <summary>One viewer's running disc: a discnav process plus the clips it has written.</summary>
public sealed class DiscSession : IDisposable
{
    private static readonly TimeSpan _commandTimeout = TimeSpan.FromSeconds(60);
    private readonly SemaphoreSlim _lock = new(1, 1);
    private readonly Process _process;
    private readonly ILogger _logger;
    private long _lastUsed = Environment.TickCount64;
    private int _streams;
    private int _disposed;

    public DiscSession(string helper, string discPath, string folder, string language, Guid userId, ILogger logger)
    {
        DiscPath = discPath;
        Folder = folder;
        UserId = userId;
        _logger = logger;
        Directory.CreateDirectory(folder);
        _process = Start(helper, ["menu", discPath, folder, language], stdin: true);
        _process.ErrorDataReceived += (_, e) =>
        {
            if (!string.IsNullOrWhiteSpace(e.Data))
            {
                _logger.LogDebug("discnav: {Line}", e.Data);
            }
        };
        _process.BeginErrorReadLine();
    }

    public string Id { get; } = Convert.ToHexString(System.Security.Cryptography.RandomNumberGenerator.GetBytes(16));

    public string DiscPath { get; }

    public string Folder { get; }

    public Guid UserId { get; }

    public JsonNode? State { get; private set; }

    /// <summary>Gets or sets the number of the title that is the film, or 0 if unknown.</summary>
    public int Film { get; set; }

    /// <summary>Gets or sets the subtitles of the newest title stream.</summary>
    public SubtitleFeed? Subtitles { get; set; }

    public TimeSpan Idle => Volatile.Read(ref _streams) > 0
        ? TimeSpan.Zero
        : TimeSpan.FromMilliseconds(Environment.TickCount64 - Interlocked.Read(ref _lastUsed));

    public static Process Start(string file, IEnumerable<string> args, bool stdin)
    {
        var info = new ProcessStartInfo(file, args)
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = stdin,
            RedirectStandardOutput = true,
            RedirectStandardError = true
        };
        return Process.Start(info) ?? throw new InvalidOperationException("Couldn't start " + file);
    }

    public static void Kill(Process process)
    {
        try
        {
            if (!process.HasExited)
            {
                process.Kill(true);
            }
        }
        catch (Exception e) when (e is InvalidOperationException or System.ComponentModel.Win32Exception or AggregateException)
        {
            // Already gone, or going.
        }
    }

    public void Touch() => Interlocked.Exchange(ref _lastUsed, Environment.TickCount64);

    public IDisposable TrackStream()
    {
        Interlocked.Increment(ref _streams);
        return new StreamToken(this);
    }

    /// <summary>Sends one command (or none, to read the opening state) and returns the disc's next state.</summary>
    public async Task<JsonNode> SendAsync(string? command)
    {
        Touch();
        await _lock.WaitAsync().ConfigureAwait(false);
        try
        {
            string? line;
            using var timeout = new CancellationTokenSource(_commandTimeout);
            try
            {
                if (command is not null)
                {
                    await _process.StandardInput.WriteLineAsync(command.AsMemory(), timeout.Token).ConfigureAwait(false);
                    await _process.StandardInput.FlushAsync(timeout.Token).ConfigureAwait(false);
                }

                line = await _process.StandardOutput.ReadLineAsync(timeout.Token).ConfigureAwait(false);
            }
            catch (Exception e) when (e is OperationCanceledException or IOException or InvalidOperationException)
            {
                // Replies would be out of step after this, so the session can't continue.
                _logger.LogWarning(e, "The menu engine stopped responding for {Path}", DiscPath);
                Dispose();
                throw new DiscException("The disc stopped responding.");
            }

            if (line is null)
            {
                Dispose();
                throw new DiscException("The menu engine stopped unexpectedly.");
            }

            var reply = JsonNode.Parse(line)!;
            if ((string?)reply["type"] == "error")
            {
                throw new DiscException((string?)reply["message"] ?? "The disc reported an error.");
            }

            if ((string?)reply["end"] != "stay")
            {
                State = reply;
                DeleteOldFiles(reply);
            }

            return reply;
        }
        finally
        {
            Touch();
            _lock.Release();
        }
    }

    public void Dispose()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0)
        {
            return;
        }

        Kill(_process);
        _process.Dispose();
        try
        {
            Directory.Delete(Folder, true);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            _logger.LogDebug(e, "Couldn't delete {Folder}", Folder);
        }
    }

    private void DeleteOldFiles(JsonNode state)
    {
        var keep = new HashSet<string>(StringComparer.Ordinal);
        foreach (var segment in state["segments"]!.AsArray())
        {
            keep.Add($"seg{segment!["id"]}.vob");
            foreach (var menu in segment["menus"]!.AsArray())
            {
                keep.Add($"spu{menu!["spu"]?["id"]}.bin");
            }
        }

        foreach (var file in Directory.EnumerateFiles(Folder))
        {
            if (!keep.Contains(Path.GetFileName(file)))
            {
                try
                {
                    File.Delete(file);
                }
                catch (IOException)
                {
                    // Still being converted or sent; the next state or Dispose removes it.
                }
            }
        }
    }

    private sealed class StreamToken(DiscSession session) : IDisposable
    {
        private int _done;

        public void Dispose()
        {
            if (Interlocked.Exchange(ref _done, 1) == 0)
            {
                session.Touch();
                Interlocked.Decrement(ref session._streams);
            }
        }
    }
}
