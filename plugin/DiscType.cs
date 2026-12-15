using System.Collections.Concurrent;
using System.Text;

namespace Jellyfin.Plugin.DiscMenus;

/// <summary>Tells DVD images from Blu-ray and other images by looking for a VIDEO_TS folder.</summary>
public static class DiscType
{
    private const int Sector = 2048;

    // A dual-layer DVD holds about 8.5 GB.
    private const long LargestDvd = 9_000_000_000;
    private static readonly ConcurrentDictionary<string, (DateTime Modified, bool Dvd)> _known = new(StringComparer.Ordinal);

    public static bool IsDvd(string path)
    {
        try
        {
            if (Directory.Exists(path))
            {
                return Directory.Exists(Path.Combine(path, "VIDEO_TS")) || File.Exists(Path.Combine(path, "VIDEO_TS.IFO"));
            }

            var modified = File.GetLastWriteTimeUtc(path);
            if (_known.TryGetValue(path, out var known) && known.Modified == modified)
            {
                return known.Dvd;
            }

            var dvd = HasVideoFolder(path);
            _known[path] = (modified, dvd);
            return dvd;
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            // Unreadable right now, for example a sleeping drive. Opening it explains the problem.
            return true;
        }
    }

    private static bool HasVideoFolder(string path)
    {
        using var file = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        var volume = new byte[Sector];
        file.Position = 16 * Sector;
        if (file.ReadAtLeast(volume, Sector, false) < Sector || volume[0] != 1 || Encoding.ASCII.GetString(volume, 1, 5) != "CD001")
        {
            // No ISO 9660 index. Blu-ray images are like this, and so are a few unusual DVD images.
            return file.Length <= LargestDvd;
        }

        // The root folder's record sits at byte 156: its start sector at +2 and its size at +10.
        long start = BitConverter.ToUInt32(volume, 158);
        var size = (int)Math.Min(BitConverter.ToUInt32(volume, 166), 64 * Sector);
        var folder = new byte[size];
        file.Position = start * Sector;
        size = file.ReadAtLeast(folder, size, false);
        for (var at = 0; at + 33 < size;)
        {
            int length = folder[at];
            if (length == 0)
            {
                at = ((at / Sector) + 1) * Sector; // Records don't cross sectors.
                continue;
            }

            var name = Math.Min(folder[at + 32], size - at - 33);
            if (Encoding.ASCII.GetString(folder, at + 33, name).Equals("VIDEO_TS", StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }

            at += length;
        }

        return false;
    }
}
