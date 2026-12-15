using System.Globalization;
using System.Text.Json.Nodes;

namespace Jellyfin.Plugin.DiscMenus;

/// <summary>
/// The subtitles of one running title stream. The menu engine reads them out with the video, a little
/// ahead of the viewer, and the player fetches the ones it needs.
/// </summary>
public sealed class SubtitleFeed(string key)
{
    private const int Limit = 4000;
    private readonly Queue<(int Number, int Stream, string At, string Data, string Palette)> _items = new();
    private string _palette = string.Empty;
    private int _last;

    public string Key { get; } = key;

    /// <summary>Takes one line of engine output; anything that isn't a subtitle is ignored.</summary>
    public void Read(string? line)
    {
        if (line is null || !line.StartsWith('@'))
        {
            return;
        }

        var parts = line.Split(' ');
        lock (_items)
        {
            if (parts is ["@clut", var palette])
            {
                _palette = palette;
            }
            else if (parts is ["@spu", var stream, var at, var data] && int.TryParse(stream, NumberStyles.None, CultureInfo.InvariantCulture, out var number))
            {
                _items.Enqueue((++_last, number, at, data, _palette));
                if (_items.Count > Limit)
                {
                    _items.Dequeue();
                }
            }
        }
    }

    public JsonObject After(int number, int stream)
    {
        lock (_items)
        {
            var list = new JsonArray();
            foreach (var item in _items)
            {
                if (item.Number > number && item.Stream == stream)
                {
                    list.Add(new JsonObject { ["at"] = double.Parse(item.At, CultureInfo.InvariantCulture), ["data"] = item.Data, ["palette"] = item.Palette });
                }
            }

            return new JsonObject { ["last"] = _last, ["items"] = list };
        }
    }
}
