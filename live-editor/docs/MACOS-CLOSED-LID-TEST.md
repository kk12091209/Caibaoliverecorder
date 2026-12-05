# Mac 合盖守播验收

首轮设备为 M5 MacBook Air、macOS 27.0.1。每个试验使用独立数据目录，结束后保留日志和测试录像。

## 候选版本

从 0.4.12-r6 对应的源码构建。Mac 的「录制与休眠」包含限时合盖守播。选择 2、4、8 小时或自定义时长，通过系统后台辅助程序授权后开始。也可以从菜单栏结束并恢复正常睡眠。

正式打开功能需要 Developer ID 签名。构建参数 `MACOS_SIGN_IDENTITY` 启用随包系统辅助程序。应用与服务互验签名，后者只接受当前控制台用户的守播请求。LaunchDaemon 维护 60 秒心跳时限和独立恢复记录。用户原先启用的全局禁止睡眠保持有效。缺少证书时生成的临时签名包可运行录制和监听，纯电池合盖通过单独的 15 分钟辅助程序试验。

待播房间继续使用 B 站开播推送。守播期间的兜底查房以 30 秒为目标，多房间错开。一台设备同一时刻只发送一条增强查房请求。检测到唤醒、网络恢复或监听重连后尽快补查。长连接健康受网络和平台影响，记录每次首批媒体和首个视频数据写入时间。

## 本机限时试验

在开盖时准备两个观察任务。以下命令中的 `app`、`out` 和 `pilot` 指已生成的候选应用、已有取证目录和限时辅助程序目录。每次使用新的子目录。

```bash
/usr/bin/python3 -B live-editor/scripts/macos_closed_lid_qa.py watch "$app" "$out/room" --room 1852631778 --seconds 1000
/usr/bin/python3 -B live-editor/scripts/macos_closed_lid_qa.py fixture "$app" "$out/fixture" --trigger push --after-lid --standby-seconds 90
```

1. 等待真实房间监听数为 1，以及模拟房间显示 `Fixture is in standby`。
2. 本机管理员授权启动限时试验。先核对开盖时 `status` 能读出原设置，随后确认试验已经生效。电脑放在通风的桌面上。
3. 拔电合盖。首轮保持约 2 分钟，验证连续运行及合盖期间模拟开播、写入和结束。通过后可将待播参数改为 600 秒复测。真实房间若恰好开播，同步核对它的录像。
4. 开盖后结束限时保护并读回原设置。退出候选包前核对本机试验的后台与录像已收尾。

```bash
/bin/bash "$pilot/macos-closed-lid-pilot.sh" status
# 初次准备时在开盖状态验证恢复路径
sudo /bin/bash "$pilot/macos-closed-lid-pilot.sh" verify-recovery
sudo /bin/bash "$pilot/macos-closed-lid-pilot.sh" start
# 开盖并完成取证后结束本次试验
sudo /bin/bash "$pilot/macos-closed-lid-pilot.sh" stop
/bin/bash "$pilot/macos-closed-lid-pilot.sh" status
```

系统级辅助程序使用固定位置和单次试验标记。15 分钟到期后恢复原休眠行为。进程崩溃时 launchd 重新启动恢复服务。试验后执行 `stop` 清理这次临时的服务配置和辅助程序文件。只有在开盖且管理员在场时才故障注入，先记录初始休眠值，再终止试验服务并核对 launchd 是否恢复原休眠值。

## 结果口径

- 连续性按 `samples.ndjson` 中的物理合盖、实际供电及采样间隔，配合同一时段的 `pmset -g log` 核对。
- 模拟录像需在合盖中写入。首轮用 `--trigger push` 检查实时开播事件，再用 `--trigger probe` 检查漏推送后的查房补救。报告触发方式、唯一取流次数、可解码音视频和实际媒体时长。候选核心只在初始化 WBI 参数时访问公开站点，模拟房间及媒体均来自回环。
- 真实 B 站试验单独记录监听状态、平台开播时间、收到开播消息、开始取流和首个视频写入。若直播尚未发生，保留等待状态。
- 正式签名后另验 XPC 注册和撤权、主应用失联、服务重启、升级和卸载。再完成合盖后拔电、长时耗电及低电温控。只有这些值来自实测时，才纳入对外支持范围。
