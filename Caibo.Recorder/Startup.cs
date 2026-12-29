using Microsoft.AspNetCore.Builder;
using Microsoft.Extensions.DependencyInjection;

namespace BililiveRecorder.Web
{
    // The workbench owns the UI, file access and preview. This host only serves
    // authenticated loopback requests from its parent process.
    public sealed class Startup
    {
        public void ConfigureServices(IServiceCollection services)
        {
            services.AddRouting(options =>
            {
                options.LowercaseUrls = true;
                options.LowercaseQueryStrings = true;
            });
            services.AddMvcCore().AddNewtonsoftJson();
        }

        public void Configure(IApplicationBuilder app)
        {
            app.UseMiddleware<SameOriginMiddleware>();
            app.UseMiddleware<BasicAuthMiddleware>();
            app.UseRouting();
            app.UseEndpoints(endpoints => endpoints.MapControllers());
        }
    }
}
