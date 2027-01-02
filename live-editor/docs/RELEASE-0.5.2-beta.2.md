# 菜播·录包机 0.5.2 测试版 2

- 更新工作台。悬停可展开监控主播和录像素材，单击可固定。时间线保留声音波形和弹幕密度，两个标记点可以先后倒着选。
- 优化录制时的弹幕预处理。短时写入变慢时优先保护录像，确认原片和索引恢复、设备有余量后再追赶。停录后可以直接导出，也可在空闲时继续处理。
- Windows 在索引写入偏慢或积压时减少重复同步。Mac 减少临时分片的完整同步次数。直连直播流遇到慢写时可以暂存部分数据，减少接收停顿。
- 优化弹幕缓存复用和导出校验，改善 Mac 硬件编码偶发少帧时的分段恢复。

## 测试建议

请等录制、导出和投稿任务全部结束后再更新。建议先录一段直播，停录后直接导出纯净版和弹幕版。反馈时可以提供设备、磁盘类型、录制平台和脱敏的预处理、导出性能日志。请勿上传账号凭据或私人录像。

支持 Windows 10 / 11 x64 和 macOS 14 及以上 Apple Silicon。Mac 使用临时签名，未经 Apple 公证。测试版仅供已开启测试更新的用户试用，关闭测试开关不会自动降级。

[完整对应源码](https://github.com/kk12091209/Caibaoliverecorder/releases/download/v0.5.2-beta.2/Caibo-0.5.2-complete-source.zip) · [媒体组件源码](https://github.com/kk12091209/Caibaoliverecorder/releases/download/v0.5.2-beta.2/Caibo-0.5.2-FFmpeg-upstream-sources.tar.gz)
