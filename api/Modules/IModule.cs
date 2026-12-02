using System.Reflection;

namespace ClinicQ.Api.Modules;

/// One feature area (auth, org, patients, ...). Program.cs finds every IModule in the assembly, so adding a module is adding one file.
public interface IModule
{
    /// Register extra services (background jobs, HttpClients). Called before the app is built.
    void ConfigureServices(IServiceCollection services, IConfiguration cfg) { }
    /// Map the module's endpoints.
    void Map(WebApplication app);
}

public static class ModuleLoader
{
    public static List<IModule> Discover() => Assembly.GetExecutingAssembly().GetTypes()
        .Where(t => typeof(IModule).IsAssignableFrom(t) && t is { IsClass: true, IsAbstract: false })
        .OrderBy(t => t.Name).Select(t => (IModule)Activator.CreateInstance(t)!).ToList();
}
