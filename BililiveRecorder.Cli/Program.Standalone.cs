using System;
using System.CommandLine;
using System.CommandLine.Builder;
using System.CommandLine.Parsing;
using BililiveRecorder.Cli.Configure;
using BililiveRecorder.ToolBox;
using BililiveRecorder.Web;
using Microsoft.Extensions.DependencyInjection;
using Serilog;
using Serilog.Events;

namespace BililiveRecorder.Cli
{
    internal static partial class Program
    {
        static partial void AddStandaloneCommands(RootCommand root, CommandLineBuilder builder)
        {
            root.AddCommand(new ConfigureCommand());
            root.AddCommand(new ToolCommand());
            builder.AddMiddleware(async (context, next) =>
            {
                for (var command = context.ParseResult.CommandResult; command != null; command = command.Parent as CommandResult)
                {
                    if (command.Command is not ToolCommand) continue;
                    using var logger = BuildLogger(LogEventLevel.Fatal, LogEventLevel.Verbose);
                    Log.Logger = logger;
                    await next(context);
                    return;
                }
                await next(context);
            });
        }

        static partial void AddStandaloneWebServices(IServiceCollection services, SharedArguments args)
        {
            services.AddSingleton(new BililiveRecorderFileExplorerSettings(args.EnableFileBrowser));
            if (args.HttpOpenAccess || Environment.GetEnvironmentVariable("BREC_HTTP_OPEN_ACCESS") is not null)
                services.AddSingleton(new DisableOpenAccessWarningConfig());
        }
    }
}
