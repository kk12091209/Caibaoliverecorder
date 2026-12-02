using System;
using System.IO;
using BililiveRecorder.Flv;

namespace BililiveRecorder.Core.Recording
{
    internal interface IFlvProcessingContextWriterFactory
    {
        IFlvProcessingContextWriter CreateWriter(IFlvWriterTargetProvider targetProvider, Func<IOException, bool> stopOnOutputError);
    }
}
