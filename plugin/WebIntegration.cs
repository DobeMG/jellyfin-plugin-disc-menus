using System.Text;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.DiscMenus;

/// <summary>
/// Adds the plugin's script to Jellyfin's web page as it is sent, so Play can open a disc's menu.
/// Jellyfin's own files are never changed, and removing the plugin removes the script.
/// </summary>
public class WebIntegration(ILogger<WebIntegration> logger) : IStartupFilter
{
    private const string Tag = "<script defer src=\"../DiscMenus/embed.js\"></script>";

    public Action<IApplicationBuilder> Configure(Action<IApplicationBuilder> next) => app =>
    {
        app.Use(AddScriptAsync);
        next(app);
    };

    private async Task AddScriptAsync(HttpContext context, RequestDelegate next)
    {
        var path = context.Request.Path.Value ?? string.Empty;
        if (!HttpMethods.IsGet(context.Request.Method)
            || !(path.EndsWith("/web/", StringComparison.OrdinalIgnoreCase) || path.EndsWith("/web/index.html", StringComparison.OrdinalIgnoreCase)))
        {
            await next(context).ConfigureAwait(false);
            return;
        }

        // Ask for the whole page as plain text, so it can be edited.
        var headers = context.Request.Headers;
        headers.Remove("Accept-Encoding");
        headers.Remove("If-None-Match");
        headers.Remove("If-Modified-Since");
        headers.Remove("Range");

        var original = context.Response.Body;
        using var buffer = new MemoryStream();
        context.Response.Body = buffer;
        try
        {
            await next(context).ConfigureAwait(false);
        }
        finally
        {
            context.Response.Body = original;
        }

        var content = buffer.ToArray();
        if (context.Response.StatusCode == StatusCodes.Status200OK
            && context.Response.ContentType?.StartsWith("text/html", StringComparison.OrdinalIgnoreCase) == true
            && !context.Response.HasStarted)
        {
            var html = Encoding.UTF8.GetString(content);
            var end = html.LastIndexOf("</body>", StringComparison.OrdinalIgnoreCase);
            if (end >= 0)
            {
                content = Encoding.UTF8.GetBytes(html.Insert(end, Tag));
                context.Response.ContentLength = content.Length;
                context.Response.Headers.Remove("ETag");
                context.Response.Headers.Remove("Last-Modified");
                context.Response.Headers.CacheControl = "no-cache";
            }
            else
            {
                logger.LogWarning("Couldn't connect disc menus to Jellyfin's Play button: the web page has an unexpected layout");
            }
        }

        if (content.Length > 0)
        {
            await original.WriteAsync(content, context.RequestAborted).ConfigureAwait(false);
        }
    }
}
