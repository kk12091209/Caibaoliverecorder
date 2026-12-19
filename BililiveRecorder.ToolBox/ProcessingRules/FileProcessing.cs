using System.Collections.Generic;
using System.IO;
using System.Threading;
using System.Threading.Tasks;
using BililiveRecorder.Flv.Grouping;
using BililiveRecorder.Flv.Pipeline;
using BililiveRecorder.Flv.Pipeline.Actions;
using BililiveRecorder.Flv.Pipeline.Rules;
using BililiveRecorder.Flv.Writer;
using Microsoft.Extensions.DependencyInjection;
using Serilog;

namespace BililiveRecorder.ToolBox.ProcessingRules
{
    // One instance per command. Analyze and Fix own their readers and
    // writers, including their different keyframe and output policies.
    internal sealed class FileProcessing
    {
        private readonly FfmpegDetectionRule detection = new FfmpegDetectionRule();
        public StatsRule Stats { get; } = new StatsRule();
        public List<ProcessingComment> Comments { get; } = new List<ProcessingComment>();
        public bool FfmpegDetected => detection.LavfEncoderDetected && detection.EndTagDetected;

        public Task Run(TagGroupReader reader, FlvProcessingContextWriter writer,
            ProcessingPipelineSettings? settings, FileStream? input, ProgressCallback? progress,
            ILogger logger, string commentTemplate, CancellationToken cancellationToken)
        {
            var context = new FlvProcessingContext();
            var session = new Dictionary<object, object?>();
            var pipeline = new ProcessingPipelineBuilder()
                .ConfigureServices(services => services.AddSingleton(settings ?? new ProcessingPipelineSettings()))
                .AddRule(Stats)
                .AddRule(detection)
                .AddDefaultRules()
                .AddRemoveFillerDataRule()
                .Build();

            return Task.Run(async () =>
            {
                var count = 0;
                while (!cancellationToken.IsCancellationRequested)
                {
                    var group = await reader.ReadGroupAsync(cancellationToken).ConfigureAwait(false);
                    if (group is null)
                        break;
                    context.Reset(group, session);
                    pipeline(context);
                    if (context.Comments.Count > 0)
                    {
                        Comments.AddRange(context.Comments);
                        logger.Debug(commentTemplate, context.Comments);
                    }

                    try
                    {
                        await writer.WriteAsync(context).ConfigureAwait(false);
                    }
                    finally
                    {
                        foreach (var action in context.Actions)
                            if (action is PipelineDataAction dataAction)
                                foreach (var tag in dataAction.Tags)
                                    tag.BinaryData?.Dispose();
                    }

                    if (count++ % 10 == 0 && input is not null && progress is not null)
                        await progress((double)input.Position / input.Length);
                }
            });
        }
    }
}
