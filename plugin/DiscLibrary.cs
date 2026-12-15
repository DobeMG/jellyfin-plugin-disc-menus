using System.Text.Json.Nodes;
using Jellyfin.Data.Enums;
using Jellyfin.Database.Implementations.Entities;
using MediaBrowser.Controller.Chapters;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Library;
using MediaBrowser.Model.Entities;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.DiscMenus;

/// <summary>A disc image, and the separate video file that holds its film, if there is one next to it.</summary>
public sealed record Disc(Video Image, Video? Film)
{
    /// <summary>Gets the item Jellyfin shows; the other versions of a movie are folded into it.</summary>
    public Guid ShownId => Film is null ? Image.PrimaryVersionId ?? Image.Id : Film.PrimaryVersionId ?? Film.Id;

    /// <summary>Gets every item whose Play button should open this disc.</summary>
    public IEnumerable<Guid> Ids => new[] { ShownId, Image.Id, Image.PrimaryVersionId, Film?.Id, Film?.PrimaryVersionId }.OfType<Guid>().Distinct();
}

/// <summary>Finds disc images in the library and pairs them with films kept as ordinary video files.</summary>
public class DiscLibrary(ILibraryManager library, IChapterManager chapters, IUserDataManager userData, ILogger<DiscLibrary> logger)
{
    public IEnumerable<Disc> All(User user)
        => library.GetItemList(new InternalItemsQuery(user)
        {
            IncludeItemTypes = [BaseItemKind.Movie, BaseItemKind.Video, BaseItemKind.Episode, BaseItemKind.MusicVideo],
            VideoTypes = [VideoType.Iso, VideoType.Dvd],
            IncludeAlternateVersions = true,
            Recursive = true
        }).OfType<Video>()

            // For a movie with several versions, Jellyfin returns the main one even if only another one matches.
            .SelectMany(v => IsImage(v) ? [v] : v.GetAllVersions())
            .Where(v => IsImage(v) && DiscType.IsDvd(v.Path))
            .DistinctBy(v => v.Id)
            .Select(v => new Disc(v, FindFilm(v, user)));

    public Disc? Find(Guid id, User user)
    {
        if (library.GetItemById<Video>(id, user) is not { } item)
        {
            return null;
        }

        return IsImage(item)
            ? DiscType.IsDvd(item.Path) ? new Disc(item, FindFilm(item, user)) : null
            : All(user).FirstOrDefault(d => d.Ids.Contains(id));
    }

    /// <summary>Describes the film's own file to the player, or returns null if the film is on the disc.</summary>
    public async Task<JsonObject?> DescribeFilmAsync(Disc disc, User user, CancellationToken cancellation)
    {
        if (disc.Film is not { } film)
        {
            return null;
        }

        var starts = chapters.GetChapters(film.Id).Select(c => TimeSpan.FromTicks(c.StartPositionTicks).TotalSeconds).ToArray();
        var length = TimeSpan.FromTicks(film.RunTimeTicks ?? 0).TotalSeconds;
        var titles = await RunningTime.TitlesAsync(disc.Image.Path, cancellation).ConfigureAwait(false);
        var (numbers, whole) = MatchFilm(titles, length, starts.Length);
        logger.LogInformation("The film of {Disc} is title {Titles}, played from {Film}", disc.Image.Path, string.Join(", ", numbers), film.Path);
        var stopped = new[] { film.Id, disc.ShownId }.Distinct()
            .Select(id => library.GetItemById(id)).OfType<BaseItem>()
            .Max(i => userData.GetUserData(user, i)?.PlaybackPositionTicks ?? 0);
        return new JsonObject
        {
            ["itemId"] = disc.ShownId.ToString("N"),
            ["sourceId"] = film.Id.ToString("N"),
            ["titles"] = new JsonArray([.. numbers.Select(n => JsonValue.Create(n))]),
            ["whole"] = whole,
            ["chapters"] = new JsonArray([.. starts.Select(s => JsonValue.Create(s))]),
            ["resume"] = TimeSpan.FromTicks(stopped).TotalSeconds,
            ["streams"] = new JsonArray([.. film.GetMediaStreams().Where(s => s.Type is MediaStreamType.Audio or MediaStreamType.Subtitle).Select(s => new JsonObject
            {
                ["index"] = s.Index,
                ["audio"] = s.Type == MediaStreamType.Audio,
                ["lang"] = s.Language
            })])
        };
    }

    /// <summary>
    /// Finds the disc's film. A complete disc has a title as long as the file. On a menu-only disc the film was
    /// blanked, which leaves a very short title that still has the film's chapters.
    /// </summary>
    internal static (int[] Titles, bool Whole) MatchFilm(IReadOnlyList<DiscTitle> titles, double length, int chapterCount)
    {
        int[] Pick(Func<DiscTitle, bool> test) => [.. titles.Where(test).Select(t => t.Number)];
        var found = Pick(t => length > 0 && Math.Abs(t.Seconds - length) <= Math.Max(3, length * 0.02));
        if (found.Length > 0)
        {
            return (found, true);
        }

        // MakeMKV can drop a very short last chapter, so the counts may differ by one.
        var blanked = titles.Where(t => t.Seconds < length / 4).ToList();
        found = Pick(t => blanked.Contains(t) && t.Chapters > 2 && Math.Abs(t.Chapters - chapterCount) <= 1);
        if (found.Length == 0 && blanked.Count > 0)
        {
            // The chapters were lost too. Most discs put the film first, and a blanked one lasts only seconds.
            found = [blanked[0] is { Number: 1, Seconds: < 15 } ? 1 : blanked.MaxBy(t => t.Chapters)!.Number];
        }

        return (found, false);
    }

    private static bool IsImage(Video item) => item.VideoType is VideoType.Iso or VideoType.Dvd or VideoType.BluRay;

    private Video? FindFilm(Video image, User user)
    {
        bool Usable(Video? v) => v is not null && v.Id != image.Id && !IsImage(v) && v.ExtraType is null && v.IsVisible(user);
        try
        {
            var versions = image.GetAllVersions().Where(Usable).ToList();
            if (versions.Count > 0)
            {
                return versions.Find(v => v.PrimaryVersionId is null) ?? versions[0];
            }

            // Not set up as versions of one movie. In a folder of its own, the only other movie is the film.
            if (Path.GetDirectoryName(image.Path) is not { } folder || library.GetVirtualFolders().Any(l => l.Locations.Any(p => string.Equals(Path.TrimEndingDirectorySeparator(p), folder, StringComparison.OrdinalIgnoreCase))))
            {
                return null;
            }

            var files = Directory.EnumerateFiles(folder).Select(f => library.FindByPath(f, false)).OfType<Video>().Where(Usable).Take(2).ToList();
            return files.Count == 1 ? files[0] : null;
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            logger.LogDebug(e, "Couldn't look for a film next to {Path}", image.Path);
            return null;
        }
    }
}
