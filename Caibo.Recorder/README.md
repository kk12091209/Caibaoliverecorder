# 菜播录制核心

桌面应用以 [Caibo.sln](../Caibo.sln) 为 .NET 开发入口。Windows 使用 WinForms 和 WebView2，macOS 使用 Swift 和 WebKit。两端共用 [工作台](../live-editor/README.md) 和本目录的 [B 站录制进程](Caibo.Recorder.csproj)。抖音和小红书在工作台的多平台管理器中使用自己的录制模块。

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
- 桌面入口复用本仓库定制的 BililiveRecorder.Core、Flv、启动逻辑和指定的 REST 控制器。新增独立 Web 控制器不会自动进入桌面应用。使用原有 `BililiveRecorder.Cli` 文件名，以兼容桌面启动、进程识别、修复和升级。
- 桌面进程只允许绑定本机地址，不提供静态网页、文件浏览、GraphQL、Swagger 或命令行工具箱。发布前检查目标架构、必需文件和旧组件残留。
- [完整 CLI](../BililiveRecorder.Cli/BililiveRecorder.Cli.csproj) 仍可单独构建。使用 `dotnet build BililiveRecorder.Cli/BililiveRecorder.Cli.csproj` 和 `dotnet test test/BililiveRecorder.Web.Tests` 验证独立工具、Web、GraphQL 等兼容功能。完整 CLI 与桌面进程应使用不同输出目录。

## 历史与源码

旧 WPF 客户端、WebUI 前端构建工具和容器入口保留在[拆分前的源码](https://github.com/kk12091209/Caibaoliverecorder/tree/e4dac0c69c7e14c85d3ed3c63fac425f69981025)中。需要复现时请用独立检出目录及该版本固定的子模块。当前工作台和源码包只需初始化测试夹具。

上游代码及修改沿用仓库 [GPL v3](../LICENSE)。参见[来源和第三方许可](../THIRD_PARTY_NOTICES.md)。现有安装包、应用内完整更新、修复和回退方式保持不变。
