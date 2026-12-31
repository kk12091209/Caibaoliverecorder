# 历史录制核心与迁移验证

0.5.2 测试版在两端使用[独立录制进程](../live-editor/server/bili-capture-worker.js)。此项目保留用于旧数据、既有进程接管和历史配置对照。Windows 桌面壳仍使用 WinForms 与 WebView2。macOS 使用 Swift 与 WebKit。

## 从源码开始

在仓库根目录使用 .NET 8 SDK。测试夹具固定在 `test/data`。日常修改界面只需安装 `live-editor` 中的前端依赖。

```sh
git submodule update --init -- test/data
dotnet build Caibo.sln -c Release
dotnet test Caibo.sln -c Release -f net8.0
```

运行整套桌面应用还需要 Node、FFmpeg 和平台工具。参见 [Mac 构建](../live-editor/docs/MACOS.md) 和 [Windows 发布](../live-editor/docs/RELEASE.md)。单独验证本机录制核心时，请使用新目录，避免旧 DLL 混入。以下示例适用于 Apple Silicon。Windows 将两个 `osx-arm64` 参数和校验目标换成 `win-x64`。

```sh
dotnet publish Caibo.Recorder/Caibo.Recorder.csproj -c Release -r osx-arm64 -p:RuntimeIdentifiers=osx-arm64 --self-contained true -o .tools/desktop-core
node live-editor/scripts/verify-desktop-core.mjs .tools/desktop-core osx-arm64
```

## 运行边界

- 工作台负责界面、文件访问、预览、剪辑、导出和更新。B 站适配器启动本机子进程，通过鉴权的 REST 接口管理房间、配置、凭据和诊断，接收录制事件。它保留 `run` 和用于合成流回放的 `portable` 命令。
- 历史桌面入口复用本仓库定制的 BililiveRecorder.Core、Flv、启动逻辑和指定的 REST 控制器。新增独立 Web 控制器不会自动进入桌面应用。使用原有 `BililiveRecorder.Cli` 文件名，以兼容桌面启动、进程识别、修复和升级。
- 桌面进程只允许绑定本机地址，不提供静态网页、文件浏览、GraphQL、Swagger 或命令行工具箱。发布前检查目标架构、必需文件和旧组件残留。
- [完整 CLI](../BililiveRecorder.Cli/BililiveRecorder.Cli.csproj) 仍可单独构建。使用 `dotnet build BililiveRecorder.Cli/BililiveRecorder.Cli.csproj` 和 `dotnet test test/BililiveRecorder.Web.Tests` 验证独立工具、Web、GraphQL 等兼容功能。完整 CLI 与桌面进程应使用不同输出目录。

## 配置兼容

[工作台转换器](../live-editor/server/bilibili-legacy-config.js) 在确认无活跃写入者后备份并转换 V1、V2，校验房间与自动开关，再应用用户明确保存的停止状态。旧明文 Cookie 和外部回调留在私有原始备份中。此项目的 `--caibo-convert-config` 仅供离线比较历史映射。

已有 V3 配置可以直接使用。未知版本、备份不一致或转换失败时保留原件。独立 CLI 仍可单独构建。旧版对照应使用独立的开发目录，停止整个录制任务后再切换应用。

## 历史与源码

旧 WPF 客户端、WebUI 前端构建工具和容器入口保留在[拆分前的源码](https://github.com/kk12091209/Caibaoliverecorder/tree/e4dac0c69c7e14c85d3ed3c63fac425f69981025)中。需要复现时请用独立检出目录及该版本固定的子模块。当前工作台和源码包只需初始化测试夹具。

上游代码及修改沿用仓库 [GPL v3](../LICENSE)。参见[来源和第三方许可](../THIRD_PARTY_NOTICES.md)。现有安装包、应用内完整更新、修复和回退方式保持不变。
