using System.IO;
using BililiveRecorder.Flv;
using Microsoft.IO;

// Compiled into both assemblies so each consumer owns its pool and lifetime.
namespace BililiveRecorder
{
    internal sealed class RecyclableMemoryStreamProvider : IMemoryStreamProvider
    {
        private readonly RecyclableMemoryStreamManager manager;

        public RecyclableMemoryStreamProvider()
        {
            const int K = 1024;
            const int M = K * K;
            this.manager = new RecyclableMemoryStreamManager(32 * K, 64 * K, 64 * K * 32)
            {
                MaximumFreeSmallPoolBytes = 32 * M,
                MaximumFreeLargePoolBytes = 64 * K * 32,
            };
        }

        public MemoryStream CreateMemoryStream(string tag) => this.manager.GetStream(tag);
    }
}
