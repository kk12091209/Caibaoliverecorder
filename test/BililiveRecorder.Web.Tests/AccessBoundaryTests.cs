using System;
using System.IO;
using System.Threading.Tasks;
using BililiveRecorder.Core.Config.V3;
using BililiveRecorder.Web;
using BililiveRecorder.Web.Api;
using BililiveRecorder.Web.Models;
using BililiveRecorder.Web.Models.Rest;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.FileProviders;
using Newtonsoft.Json;
using Xunit;

public class AccessBoundaryTests
{
    [Theory]
    [InlineData(null, 204)]
    [InlineData("http://127.0.0.1:8000", 204)]
    [InlineData("http://127.0.0.1:8001", 403)]
    [InlineData("https://malicious.example", 403)]
    [InlineData("null", 403)]
    public async Task OnlySameOriginOrNativeClientsReachAuthenticatedHandler(string origin, int expected)
    {
        var context = new DefaultHttpContext();
        context.Request.Scheme = "http"; context.Request.Host = new HostString("127.0.0.1", 8000);
        if (origin != null) context.Request.Headers["Origin"] = origin;
        await new SameOriginMiddleware(ctx => { ctx.Response.StatusCode = 204; return Task.CompletedTask; }).InvokeAsync(context);
        Assert.Equal(expected, context.Response.StatusCode);
    }

    [Fact]
    public async Task MissingCredentialsNeverExposeHandler()
    {
        var root = Path.Combine(Path.GetTempPath(), Guid.NewGuid().ToString()); Directory.CreateDirectory(root);
        try {
            File.WriteAllText(Path.Combine(root, "401.html"), "unauthorized");
            using var provider = new PhysicalFileProvider(root); var files = new CompositeFileProvider(provider);
            using var services = new ServiceCollection().BuildServiceProvider();
            var context = new DefaultHttpContext { RequestServices = services };
            await new BasicAuthMiddleware(_ => throw new Exception("data exposed"), files).InvokeAsync(context);
            Assert.Equal(401, context.Response.StatusCode);
        } finally { Directory.Delete(root, true); }
    }

    [Fact]
    public void ConfigWritesPreserveSecretsWithoutReturningThem()
    {
        var config = new GlobalConfig();
        JsonConvert.DeserializeObject<SetGlobalConfig>("{\"optionalCookie\":{\"hasValue\":true,\"value\":\"SECRET_COOKIE\"}}")?.ApplyTo(config);
        config.Cookie = "SECRET_COOKIE"; config.WebHookUrls = "https://example.com/?token=SECRET_HOOK";
        var output = JsonConvert.SerializeObject(GlobalConfigDto.FromConfig(config));
        Assert.DoesNotContain("SECRET", output); Assert.DoesNotContain("OptionalCookie", output); Assert.DoesNotContain("OptionalWebHook", output);
        new SetGlobalConfig().ApplyTo(config); Assert.Equal("SECRET_COOKIE", config.Cookie);
        Assert.NotNull(typeof(SetGlobalConfig).GetProperty("OptionalCookie"));
    }

    [Fact]
    public void FileNameTemplateKeepsExplicitContextAndAllowsAnOmittedContext()
    {
        var controller = new MiscController();
        var output = controller.GenerateFileName(new GenerateFileNameInput
        {
            Template = "{{ roomId }}-{{ json.label }}.flv",
            Context = new FileNameTemplateContextDto { RoomId = 123, Json = "{\"label\":\"test\"}" },
        }).Value;
        Assert.Contains("123-test", output.RelativePath);
        var defaultOutput = controller.GenerateFileName(new GenerateFileNameInput { Template = "fixture.flv" }).Value;
        Assert.Contains("fixture", defaultOutput.RelativePath);
    }

    [Fact]
    public async Task TheInternalWebUiStillRewritesScriptsAndKeepsTheRouteAsync()
    {
        var root = Path.Combine(Path.GetTempPath(), Guid.NewGuid().ToString());
        Directory.CreateDirectory(Path.Combine(root, "ui"));
        try
        {
            File.WriteAllText(Path.Combine(root, "ui", "index.html"),
                "<!doctype html><html><head><script type=\"module\" src=\"/ui/app.js\"></script><link rel=\"stylesheet\" href=\"/ui/app.css\"></head><body><main></main></body></html>");
            File.WriteAllText(Path.Combine(root, ".webui_injection.js"), "window.fixtureLoaded = true;");
            using var provider = new PhysicalFileProvider(root,
                Microsoft.Extensions.FileProviders.Physical.ExclusionFilters.None);
            using var responseBody = new MemoryStream();
            var http = new DefaultHttpContext();
            http.Request.Path = "/ui/room";
            http.Response.Body = responseBody;
            var controller = new DynamicHtmlController(new CompositeFileProvider(provider))
            {
                ControllerContext = new ControllerContext { HttpContext = http },
            };
            await controller.GetWebUIAsync();
            Assert.Equal(200, http.Response.StatusCode);
            var html = System.Text.Encoding.UTF8.GetString(responseBody.ToArray());
            Assert.Contains("<template id=\"delayed-init\">", html);
            Assert.Contains("src=\"/ui/app.js\"", html);
            Assert.Contains("href=\"/ui/app.css\"", html);
            Assert.Contains("data-href=\"/room\"", html);
            Assert.Contains("fixtureLoaded", html);
        }
        finally { Directory.Delete(root, true); }
    }
    [Fact]
    public void FileBrowserHidesConfigurationBackupsLogsAndLinksButKeepsMedia()
    {
        var root = Path.Combine(Path.GetTempPath(), Guid.NewGuid().ToString()); Directory.CreateDirectory(root);
        try {
            foreach (var name in new[] { "config.json", "config.backup.json", "config.abc123.json", "custom-config.yml", "log.txt", "record.flv", "record.xml" }) File.WriteAllText(Path.Combine(root, name), "sentinel");
            using var provider = new RecordingFileProvider(root);
            foreach (var name in new[] { "config.json", "config.backup.json", "config.abc123.json", "custom-config.yml", "log.txt" }) Assert.False(provider.GetFileInfo(name).Exists);
            Assert.True(provider.GetFileInfo("record.flv").Exists); Assert.True(provider.GetFileInfo("record.xml").Exists);
            Assert.Equal(2, System.Linq.Enumerable.Count(provider.GetDirectoryContents("/")));
            if (!OperatingSystem.IsWindows()) { File.CreateSymbolicLink(Path.Combine(root, "linked.flv"), Path.Combine(root, "config.json")); Assert.False(provider.GetFileInfo("linked.flv").Exists); }
        } finally { Directory.Delete(root, true); }
    }
}
