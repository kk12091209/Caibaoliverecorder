using System;
using System.Threading.Tasks;
using BililiveRecorder.Core.Api.Danmaku;

namespace BililiveRecorder.Core.Danmaku
{
    internal interface IBasicDanmakuWriter : IDisposable
    {
        void Disable();
        (bool Created, long? CreatedUnixMs) EnableWithPath(string path, IRoom room);
        Task WriteAsync(DanmakuModel danmakuModel);
    }
}
