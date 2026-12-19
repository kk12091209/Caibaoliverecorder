using System;
using System.Collections.ObjectModel;
using System.Reflection;
using BililiveRecorder.Core;
using BililiveRecorder.Core.Config.V3;
using BililiveRecorder.Web.Api;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Xunit;

namespace BililiveRecorder.Web.Tests;

public sealed class RoomRecoveryTests
{
    // Observe the command the real controller sends without starting a room monitor.
    public interface IWatchdogRoom : IRoom, IRecordingRecoveryRoom { }

    public class Calls : DispatchProxy
    {
        public ReadOnlyObservableCollection<IRoom>? Rooms { get; set; }
        public string? Command { get; private set; }
        public Guid? Target { get; private set; }

        protected override object? Invoke(MethodInfo? method, object?[]? args)
        {
            switch (method!.Name)
            {
                case "get_Rooms": return this.Rooms;
                case "get_RoomConfig": return new RoomConfig { RoomId = 42, AutoRecord = true };
                case "get_Stats": return new RoomStats();
                case nameof(IRoom.StopRecord):
                case nameof(IRecordingRecoveryRoom.StopForRecordingRecovery):
                    Assert.Null(this.Command);
                    this.Command = method.Name;
                    this.Target = (Guid?)args![0];
                    return null;
                default: return method.ReturnType.IsValueType ? Activator.CreateInstance(method.ReturnType) : null;
            }
        }
    }

    [Theory]
    [InlineData("", false, "StopRecord")]
    [InlineData("?expectedTaskId=ID", true, "StopRecord")]
    [InlineData("?expectedTaskId=ID&recover=1", true, "StopForRecordingRecovery")]
    [InlineData("?recover=1", false, null)]
    [InlineData("?expectedTaskId=&recover=1", false, null)]
    [InlineData("?expectedTaskId=ID&recover=", true, null)]
    [InlineData("?expectedTaskId=ID&recover=0", true, null)]
    [InlineData("?expectedTaskId=ID&recover=1&recover=1", true, null)]
    [InlineData("?expectedTaskId=ID&expectedTaskId=ID&recover=1", true, null)]
    public void OnlyAnExplicitSingleTaskRecoveryRequestCanBridgeChat(string query, bool hasTask, string? expected)
    {
        var room = DispatchProxy.Create<IWatchdogRoom, Calls>();
        var recorder = DispatchProxy.Create<IRecorder, Calls>();
        ((Calls)recorder).Rooms = new ReadOnlyObservableCollection<IRoom>(new ObservableCollection<IRoom> { room });
        var context = new DefaultHttpContext();
        Guid? id = hasTask ? Guid.NewGuid() : null;
        context.Request.QueryString = new QueryString(query.Replace("ID", id.ToString()));
        var controller = new RoomController(recorder) { ControllerContext = new ControllerContext { HttpContext = context } };
        var result = controller.StopRecording(42, id);
        if (expected == null) Assert.IsType<BadRequestResult>(result.Result);
        else Assert.NotNull(result.Value);
        Assert.Equal(expected, ((Calls)room).Command);
        Assert.Equal(expected == null ? null : id, ((Calls)room).Target);
    }
}
