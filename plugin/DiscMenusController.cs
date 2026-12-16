using System.Text.Json.Nodes;
using Jellyfin.Data.Enums;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Library;
using MediaBrowser.Model.Entities;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Server.Kestrel.Core.Features;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.DiscMenus;

/// <summary>
/// The disc menu API. It only describes clips, buttons and titles, so any client can draw it.
/// Media URLs carry an unguessable session ID because video elements can't send an auth header.
/// </summary>
[ApiController]
[Route("DiscMenus")]
public class DiscMenusController(SessionManager sessions, ILibraryManager library, IUserManager users, IUserDataManager userData, DiscLibrary discs, ILogger<DiscMenusController> logger) : ControllerBase
{
    [HttpGet]
    [AllowAnonymous]
    public ActionResult Page() => Resource("player.html", "text/html; charset=utf-8");

    [HttpGet("player.js")]
    [AllowAnonymous]
    public ActionResult Script() => Resource("player.js", "text/javascript; charset=utf-8");

    [HttpGet("embed.js")]
    [AllowAnonymous]
    public ActionResult Embed() => Resource("embed.js", "text/javascript; charset=utf-8");

    [HttpGet("player.css")]
    [AllowAnonymous]
    public ActionResult Style() => Resource("player.css", "text/css; charset=utf-8");

    [HttpGet("Discs")]
    [Authorize]
    public ActionResult Discs()
    {
        var user = users.GetUserById(UserId());
        if (user is null)
        {
            return Forbid();
        }

        var list = new JsonArray();
        foreach (var disc in discs.All(user).DistinctBy(d => d.ShownId).OrderBy(d => d.Image.SortName, StringComparer.CurrentCultureIgnoreCase))
        {
            var item = library.GetItemById<Video>(disc.ShownId, user) ?? disc.Image;
            list.Add(new JsonObject
            {
                ["id"] = item.Id.ToString("N"),
                ["ids"] = new JsonArray([.. disc.Ids.Select(i => JsonValue.Create(i.ToString("N")))]),
                ["name"] = item.Name,
                ["year"] = item.ProductionYear,
                ["image"] = item.HasImage(ImageType.Primary)
            });
        }

        return Json(list);
    }

    [HttpPost("Sessions")]
    [Authorize]
    public async Task<ActionResult> Open([FromQuery] Guid itemId, [FromQuery] string? language)
    {
        var user = users.GetUserById(UserId());
        var item = user is null ? null : library.GetItemById<Video>(itemId, user);
        if (item is null)
        {
            return NotFound();
        }

        if (discs.Find(itemId, user!) is not { } disc)
        {
            return Failed("This isn't a DVD image. Blu-ray menus aren't supported yet.");
        }

        var lang = language is { Length: 2 } && language.All(char.IsAsciiLetterLower) ? language : "en";
        try
        {
            var session = await sessions.OpenAsync(disc.Image.Path, lang, UserId()).ConfigureAwait(false);
            var file = await DescribeFilmAsync(disc, user!).ConfigureAwait(false);
            session.Film = file is not null ? 0 : await RunningTime.FilmAsync(disc.Image, logger, HttpContext.RequestAborted).ConfigureAwait(false);
            var stopped = session.Film > 0 ? userData.GetUserData(user!, disc.Image)?.PlaybackPositionTicks ?? 0 : 0;
            return Json(new JsonObject
            {
                ["session"] = session.Id,
                ["name"] = item.Name,
                ["film"] = session.Film,
                ["resume"] = file is not null ? (double)file["resume"]! : TimeSpan.FromTicks(stopped).TotalSeconds,
                ["file"] = file,
                ["state"] = session.State!.DeepClone()
            });
        }
        catch (DiscException e)
        {
            return Failed(e.Message);
        }
    }

    [HttpPost("Sessions/{id}/Activate")]
    [Authorize]
    public Task<ActionResult> Activate(string id, [FromQuery] int menu, [FromQuery] int button) => Send(id, $"activate {menu} {button}");

    [HttpPost("Sessions/{id}/Finish")]
    [Authorize]
    public Task<ActionResult> Finish(string id) => Send(id, "finish");

    /// <summary>Goes straight to the film; the player then starts it at the saved place.</summary>
    [HttpPost("Sessions/{id}/Film")]
    [Authorize]
    public Task<ActionResult> Film(string id) => Send(id, $"part {sessions.Get(id)?.Film ?? 0} 1");

    [HttpPost("Sessions/{id}/Menu")]
    [Authorize]
    public Task<ActionResult> Menu(string id, [FromQuery] double at = 0)
        => Send(id, $"menu root {(int)(Math.Clamp(double.IsFinite(at) ? at : 0, 0, 100000) * 1000)}");

    [HttpDelete("Sessions/{id}")]
    [Authorize]
    public ActionResult Close(string id)
    {
        if (sessions.Get(id)?.UserId != UserId())
        {
            return NotFound();
        }

        sessions.Close(id);
        return NoContent();
    }

    [HttpGet("Sessions/{id}/Clips/{clip:int}.mp4")]
    [HttpGet("Sessions/{id}/Clips/{clip:int}.webm")]
    [AllowAnonymous]
    public async Task<ActionResult> Clip(string id, int clip)
    {
        var session = sessions.Get(id);
        if (session is null)
        {
            return NotFound();
        }

        try
        {
            for (var attempt = 0; attempt < 3; attempt++)
            {
                var (path, job) = await sessions.GetClipAsync(session, clip, WantsWebm, HttpContext.RequestAborted).ConfigureAwait(false);
                if (path is not null)
                {
                    return PhysicalFile(path, VideoType, true);
                }

                if (job is null)
                {
                    break;
                }

                var file = await job.OpenAsync(HttpContext.RequestAborted).ConfigureAwait(false);
                if (file is null)
                {
                    continue; // It finished while we waited, so use the finished file.
                }

                await using (file.ConfigureAwait(false))
                {
                    AllowSlowViewers();
                    Response.ContentType = VideoType;
                    Response.Headers.CacheControl = "no-store";
                    await job.FollowAsync(file, Response.Body, HttpContext.RequestAborted).ConfigureAwait(false);
                    return new EmptyResult();
                }
            }

            return NotFound();
        }
        catch (OperationCanceledException)
        {
            return new EmptyResult();
        }
        catch (DiscException e)
        {
            return Failed(e.Message);
        }
    }

    [HttpGet("Sessions/{id}/Overlays/{overlay:int}")]
    [AllowAnonymous]
    public ActionResult Overlay(string id, int overlay)
    {
        var session = sessions.Get(id);
        var path = session is null ? null : Path.Combine(session.Folder, $"spu{overlay}.bin");
        return path is not null && System.IO.File.Exists(path) ? PhysicalFile(path, "application/octet-stream") : NotFound();
    }

    /// <summary>Subtitles read so far for the title stream that was opened with the same key.</summary>
    [HttpGet("Sessions/{id}/Subtitles")]
    [AllowAnonymous]
    public ActionResult Subtitles(string id, [FromQuery] string key, [FromQuery] int stream, [FromQuery] int after = 0)
    {
        var session = sessions.Get(id);
        if (session is null)
        {
            return NotFound();
        }

        Response.Headers.CacheControl = "no-store";
        var feed = session.Subtitles;
        return Json(feed?.Key == key ? feed.After(after, stream) : new JsonObject { ["last"] = 0, ["items"] = new JsonArray() });
    }

    [HttpGet("Sessions/{id}/Title.mp4")]
    [HttpGet("Sessions/{id}/Title.webm")]
    [AllowAnonymous]
    public async Task<ActionResult> Title(string id, [FromQuery] double start = 0, [FromQuery] int audio = 0x80, [FromQuery] string key = "")
    {
        var session = sessions.Get(id);
        if (session?.State?["next"] is not JsonObject title)
        {
            return NotFound();
        }

        AllowSlowViewers();
        Response.ContentType = VideoType;
        Response.Headers.CacheControl = "no-store";
        await sessions.StreamTitleAsync(session, title, double.IsFinite(start) ? start : 0, Math.Clamp(audio, 0, 0x1ff), key, WantsWebm, Response.Body, HttpContext.RequestAborted).ConfigureAwait(false);
        return new EmptyResult();
    }

    private bool WantsWebm => Request.Path.Value!.EndsWith(".webm", StringComparison.OrdinalIgnoreCase);

    private string VideoType => WantsWebm ? "video/webm" : "video/mp4";

    private async Task<JsonObject?> DescribeFilmAsync(Disc disc, Jellyfin.Database.Implementations.Entities.User user)
    {
        try
        {
            return await discs.DescribeFilmAsync(disc, user, HttpContext.RequestAborted).ConfigureAwait(false);
        }
        catch (Exception e) when (RunningTime.IsReadError(e))
        {
            logger.LogWarning(e, "Couldn't match {Path} with its film", disc.Image.Path);
            return null;
        }
    }

    private async Task<ActionResult> Send(string id, string command)
    {
        var session = sessions.Get(id);
        if (session is null || session.UserId != UserId())
        {
            return NotFound();
        }

        try
        {
            var state = await session.SendAsync(command).ConfigureAwait(false);
            return Json(new JsonObject { ["state"] = state.DeepClone() });
        }
        catch (DiscException e)
        {
            return Failed(e.Message);
        }
    }

    /// <summary>A paused player stops reading; without this Kestrel would drop the connection as too slow.</summary>
    private void AllowSlowViewers()
    {
        if (HttpContext.Features.Get<IHttpMinResponseDataRateFeature>() is { } rate)
        {
            rate.MinDataRate = null;
        }
    }

    private Guid UserId() => Guid.TryParse(User.FindFirst("Jellyfin-UserId")?.Value, out var id) ? id : Guid.Empty;

    private ContentResult Json(JsonNode node) => Content(node.ToJsonString(), "application/json; charset=utf-8");

    private ContentResult Failed(string message)
    {
        var result = Json(new JsonObject { ["message"] = message });
        result.StatusCode = StatusCodes.Status422UnprocessableEntity;
        return result;
    }

    private FileStreamResult Resource(string name, string type)
    {
        Response.Headers.CacheControl = "no-cache";
        return File(GetType().Assembly.GetManifestResourceStream("Jellyfin.Plugin.DiscMenus.Web." + name)!, type);
    }
}
