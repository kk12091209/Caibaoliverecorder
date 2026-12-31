# 菜播·录包机 0.5.2 测试版 1

- B 站录制改用独立进程。工作台重启时会尝试接回正在进行的录像，减少重复拉流。下播消息先到时会短暂等候同一场的尾包，减少片尾缺失。 断流前的数据延迟到达时，核对音视频时钟，减少弹幕错位。
- 优化旧录制配置迁移，转换前在本机备份原件，保留房间和录制开关。Windows 与 Mac 安装包不再附带旧录制运行库。
- 优化抖音录像的弹幕画面复用。摄像头布局变化时只重画受影响的片段，工作台会显示未命中缓存的原因。
- Mac 自动修复会核对版本、更新渠道和构建号。

## 参与测试

请等当前录像、导出和投稿任务结束后再更新。更新完成后，可以试试开播监控、停止录制、重开工作台，以及用旧素材导出弹幕版。需要回到 0.5.1 时，请先正常停录并彻底退出测试版，保留原有数据目录。

支持 Windows 10 / 11 x64 和 macOS 14 及以上 Apple Silicon。Mac 使用临时签名，未经 Apple 公证。欢迎反馈设备、平台和复现步骤，请勿公开 Cookie、登录信息或含隐私的配置备份。

[完整对应源码](https://github.com/kk12091209/Caibaoliverecorder/releases/download/v0.5.2-beta.1/Caibo-0.5.2-complete-source.zip) · [媒体组件源码](https://github.com/kk12091209/Caibaoliverecorder/releases/download/v0.5.2-beta.1/Caibo-0.5.2-FFmpeg-upstream-sources.tar.gz)
