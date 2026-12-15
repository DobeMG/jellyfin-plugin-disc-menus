using System.Collections.Concurrent;
using System.Globalization;
using Jellyfin.Data.Enums;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Entities.Movies;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.Providers;
using MediaBrowser.Model.Entities;
using MediaBrowser.Model.Tasks;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.DiscMenus;

public sealed record DiscTitle(int Number, double Seconds, int Chapters);

/// <summary>
/// Reads the film's length from the disc. Jellyfin estimates it from the start of the image, which is
/// usually a short clip, so a DVD image tends to show a running time of a minute or so.
/// </summary>
public static class RunningTime
{
    private static readonly TimeSpan _limit = TimeSpan.FromSeconds(60);
    private static readonly ConcurrentDictionary<string, (DateTime Modified, IReadOnlyList<DiscTitle> Titles)> _known = new(StringComparer.Ordinal);

    /// <summary>Corrects the item in memory. Returns whether anything changed.</summary>
    public static async Task<bool> CorrectAsync(Video item, ILogger logger, CancellationToken cancellation)
    {
        if (item.VideoType is not (VideoType.Iso or VideoType.Dvd)
            || string.IsNullOrEmpty(item.Path)
            || item.IsLocked
            || item.LockedFields.Contains(MetadataField.Runtime)
            || !DiscType.IsDvd(item.Path))
        {
            return false;
        }

        long ticks;
        try
        {
            (ticks, _) = await ReadAsync(item.Path, cancellation).ConfigureAwait(false);
        }
        catch (Exception e) when (IsReadError(e))
        {
            logger.LogWarning(e, "Couldn't read the running time of {Path}", item.Path);
            return false;
        }

        if (ticks <= 0 || Math.Abs((item.RunTimeTicks ?? 0) - ticks) < TimeSpan.TicksPerSecond)
        {
            return false;
        }

        logger.LogInformation("Running time of {Name} corrected to {Time}", item.Name, TimeSpan.FromTicks(ticks));
        item.RunTimeTicks = ticks;
        return true;
    }

    /// <summary>
    /// Finds the title that is the film. Returns 0 if it can't be read, or if Jellyfin has a very different
    /// running time: it would then decide wrongly when the film counts as watched.
    /// </summary>
    public static async Task<int> FilmAsync(Video item, ILogger logger, CancellationToken cancellation)
    {
        try
        {
            var (ticks, title) = await ReadAsync(item.Path, cancellation).ConfigureAwait(false);
            return Math.Abs((item.RunTimeTicks ?? 0) - ticks) <= ticks / 20 ? title : 0;
        }
        catch (Exception e) when (IsReadError(e))
        {
            logger.LogWarning(e, "Couldn't tell which title of {Path} is the film", item.Path);
            return 0;
        }
    }

    internal static bool IsReadError(Exception e)
        => e is DiscException or IOException or UnauthorizedAccessException or InvalidOperationException or System.ComponentModel.Win32Exception;

    private static async Task<(long Ticks, int Title)> ReadAsync(string path, CancellationToken cancellation)
    {
        var film = (await TitlesAsync(path, cancellation).ConfigureAwait(false)).MaxBy(t => t.Seconds)!;
        return (TimeSpan.FromSeconds(film.Seconds).Ticks, film.Number);
    }

    public static async Task<IReadOnlyList<DiscTitle>> TitlesAsync(string path, CancellationToken cancellation)
    {
        var modified = File.GetLastWriteTimeUtc(path);
        if (_known.TryGetValue(path, out var known) && known.Modified == modified)
        {
            return known.Titles;
        }

        using var process = DiscSession.Start(SessionManager.HelperPath(), ["titles", path], stdin: false);
        process.ErrorDataReceived += (_, _) => { };
        process.BeginErrorReadLine();
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellation);
        timeout.CancelAfter(_limit);
        try
        {
            var text = await process.StandardOutput.ReadToEndAsync(timeout.Token).ConfigureAwait(false);
            var titles = new List<DiscTitle>();
            foreach (var line in text.Split('\n', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
            {
                if (line.Split(' ') is [var n, var length, var parts]
                    && int.TryParse(n, NumberStyles.None, CultureInfo.InvariantCulture, out var number)
                    && double.TryParse(length, NumberStyles.Float, CultureInfo.InvariantCulture, out var seconds)
                    && int.TryParse(parts, NumberStyles.None, CultureInfo.InvariantCulture, out var chapters))
                {
                    titles.Add(new DiscTitle(number, seconds, chapters));
                }
            }

            if (titles.Count == 0)
            {
                throw new DiscException("The disc's list of titles couldn't be read.");
            }

            _known[path] = (modified, titles);
            return titles;
        }
        catch (OperationCanceledException) when (!cancellation.IsCancellationRequested)
        {
            throw new DiscException("The disc took too long to read.");
        }
        finally
        {
            DiscSession.Kill(process);
        }
    }
}

/// <summary>Corrects a disc's running time whenever Jellyfin scans or refreshes it.</summary>
public class RunningTimeProvider(ILogger<RunningTimeProvider> logger) : ICustomMetadataProvider<Movie>, ICustomMetadataProvider<Video>, IHasOrder
{
    public string Name => "Disc Menus";

    // After Jellyfin's own probe, which is 100.
    public int Order => 1000;

    public Task<ItemUpdateType> FetchAsync(Movie item, MetadataRefreshOptions options, CancellationToken cancellationToken) => CorrectAsync(item, cancellationToken);

    public Task<ItemUpdateType> FetchAsync(Video item, MetadataRefreshOptions options, CancellationToken cancellationToken) => CorrectAsync(item, cancellationToken);

    private async Task<ItemUpdateType> CorrectAsync(Video item, CancellationToken cancellation)
        => await RunningTime.CorrectAsync(item, logger, cancellation).ConfigureAwait(false) ? ItemUpdateType.MetadataImport : ItemUpdateType.None;
}

/// <summary>Corrects discs that were in the library before the plugin.</summary>
public class RunningTimeTask(ILibraryManager library, ILogger<RunningTimeTask> logger) : IScheduledTask
{
    public string Name => "Read DVD running times";

    public string Key => "DiscMenusRunningTimes";

    public string Description => "Corrects the running time of movies stored as DVD images.";

    public string Category => "Library";

    public IEnumerable<TaskTriggerInfo> GetDefaultTriggers() =>
    [
        new TaskTriggerInfo { Type = TaskTriggerInfoType.StartupTrigger },
        new TaskTriggerInfo { Type = TaskTriggerInfoType.IntervalTrigger, IntervalTicks = TimeSpan.FromHours(24).Ticks }
    ];

    public async Task ExecuteAsync(IProgress<double> progress, CancellationToken cancellationToken)
    {
        var items = library.GetItemList(new InternalItemsQuery
        {
            IncludeItemTypes = [BaseItemKind.Movie, BaseItemKind.Video],
            VideoTypes = [VideoType.Iso, VideoType.Dvd],
            Recursive = true
        });
        for (var i = 0; i < items.Count; i++)
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (items[i] is Video video && await RunningTime.CorrectAsync(video, logger, cancellationToken).ConfigureAwait(false))
            {
                await video.UpdateToRepositoryAsync(ItemUpdateType.MetadataImport, cancellationToken).ConfigureAwait(false);
            }

            progress.Report(100.0 * (i + 1) / items.Count);
        }
    }
}
