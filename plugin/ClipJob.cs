using System.Diagnostics;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.DiscMenus;

/// <summary>
/// Converts one menu clip. The fragmented partial file can be played while it grows, so a slow server
/// shows the menu within moments; the finished file is then stored in a form that can be looped.
/// </summary>
public sealed class ClipJob(string ffmpeg, string source, string target, bool webm, string[] videoArgs, ILogger logger)
{
    private readonly string _partial = target + "." + Guid.NewGuid().ToString("N")[..8] + ".part";

    public Task Completion { get; private set; } = Task.CompletedTask;

    public void Start() => Completion = Task.Run(ConvertAsync);

    /// <summary>Waits until there is something to play. Throws a <see cref="DiscException"/> if the conversion failed first.</summary>
    public async Task<FileStream?> OpenAsync(CancellationToken cancellation)
    {
        while (!Completion.IsCompleted)
        {
            if (File.Exists(_partial) && new FileInfo(_partial).Length > 0)
            {
                try
                {
                    return new FileStream(_partial, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
                }
                catch (FileNotFoundException)
                {
                    // It finished between the check and the open.
                }
            }

            await Task.Delay(40, cancellation).ConfigureAwait(false);
        }

        await Completion.ConfigureAwait(false);
        return null;
    }

    /// <summary>Copies the growing file to a viewer until the conversion ends.</summary>
    public async Task FollowAsync(FileStream file, Stream output, CancellationToken cancellation)
    {
        var buffer = new byte[1 << 16];
        while (true)
        {
            var done = Completion.IsCompleted;
            var read = await file.ReadAsync(buffer, cancellation).ConfigureAwait(false);
            if (read > 0)
            {
                await output.WriteAsync(buffer.AsMemory(0, read), cancellation).ConfigureAwait(false);
                await output.FlushAsync(cancellation).ConfigureAwait(false);
            }
            else if (done)
            {
                return;
            }
            else
            {
                await Task.Delay(40, cancellation).ConfigureAwait(false);
            }
        }
    }

    private async Task ConvertAsync()
    {
        var clock = Stopwatch.StartNew();
        var size = new FileInfo(source).Length;
        var finished = _partial + (webm ? ".webm" : ".mp4");
        try
        {
            await RunAsync(
            [
                "-nostdin", "-v", "error", "-y", "-f", "mpeg", "-i", source, "-map", "0:v:0", "-map", "0:a:0?", .. videoArgs,
                "-g", "15", "-flush_packets", "1", .. SessionManager.Live(webm), _partial
            ]).ConfigureAwait(false);
            await RunAsync(["-nostdin", "-v", "error", "-y", "-i", _partial, "-map", "0", "-c", "copy", .. webm ? (string[])[] : ["-movflags", "+faststart"], finished]).ConfigureAwait(false);
            File.Move(finished, target, true);
            logger.LogInformation("Converted a {Size} KB menu clip in {Seconds:F1} s", size / 1024, clock.Elapsed.TotalSeconds);
        }
        finally
        {
            File.Delete(finished);
            File.Delete(_partial);
        }
    }

    private async Task RunAsync(string[] args)
    {
        using var process = DiscSession.Start(ffmpeg, args, stdin: false);
        var output = process.StandardOutput.ReadToEndAsync();
        var errors = await process.StandardError.ReadToEndAsync().ConfigureAwait(false);
        await output.ConfigureAwait(false);
        await process.WaitForExitAsync().ConfigureAwait(false);
        if (process.ExitCode != 0)
        {
            logger.LogError("Couldn't convert a menu clip: {Error}", errors.Length > 2000 ? errors[..2000] : errors);
            throw new DiscException("This menu's video couldn't be converted. The Jellyfin log has the details.");
        }
    }
}
