using System.IO;

namespace BililiveRecorder.Flv
{
    public interface ISpaceCheckedFlvWriterTargetProvider : IFlvWriterTargetProvider
    {
        void CheckBeforeAppend(long bytes);
    }

    public interface IFlvWriterTargetProvider
    {
        (Stream stream, object? state) CreateOutputStream();

        Stream CreateAccompanyingTextLogStream();
    }
}
