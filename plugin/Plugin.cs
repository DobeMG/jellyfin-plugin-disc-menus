using MediaBrowser.Common.Configuration;
using MediaBrowser.Common.Plugins;
using MediaBrowser.Controller;
using MediaBrowser.Controller.Plugins;
using MediaBrowser.Model.Plugins;
using MediaBrowser.Model.Serialization;
using Microsoft.AspNetCore.Hosting;
using Microsoft.Extensions.DependencyInjection;

namespace Jellyfin.Plugin.DiscMenus;

public class PluginConfiguration : BasePluginConfiguration
{
}

public class Plugin : BasePlugin<PluginConfiguration>, IHasWebPages
{
    public Plugin(IApplicationPaths paths, IXmlSerializer serializer)
        : base(paths, serializer)
    {
        Instance = this;
    }

    public static Plugin? Instance { get; private set; }

    public override string Name => "Disc Menus";

    public override Guid Id => Guid.Parse("7c1f6a52-3e0b-4f0e-9d0a-5b8a1d2c4e61");

    public IEnumerable<PluginPageInfo> GetPages() =>
    [
        new PluginPageInfo
        {
            Name = Name,
            EmbeddedResourcePath = "Jellyfin.Plugin.DiscMenus.Web.dashboard.html",
            EnableInMainMenu = true,
            MenuIcon = "album"
        }
    ];
}

public class ServiceRegistrator : IPluginServiceRegistrator
{
    public void RegisterServices(IServiceCollection services, IServerApplicationHost host)
    {
        services.AddSingleton<SessionManager>();
        services.AddSingleton<DiscLibrary>();
        services.AddSingleton<IStartupFilter, WebIntegration>();
    }
}
