# 菜包宇宙网站

官网、菜包下载助手、菜包口播助手、菜包健身助手与浏览器插件的完整源码。页面地址、视觉样式和操作方式保持现有设计。

在线使用：[caibao.media](https://caibao.media)。普通用户无需构建网站；录包机安装包仍在仓库的 [Releases](https://github.com/kk12091209/Caibaoliverecorder/releases/latest)。

## 本地开发

需要 Node.js 22.18+（CI 使用 24.12.0）、npm 和 Python 3（建议 3.12 或以上）。本目录与 `../fitness`、`../shared` 保持相对位置。

```sh
cd website
npm ci
npm run dev
```

默认打开 `http://127.0.0.1:5173`。官网、健身助手、口播助手和插件页面可用。口播助手使用浏览器摄像头/麦克风，录制内容留在本机；相机权限需要 HTTPS 或 localhost。

下载助手需要同时启动本地 API：

```sh
npm run dev:downloader
```

打开 `http://127.0.0.1:17970/tools/downloader`。默认只监听本机。需要系统安装 FFmpeg / FFprobe 和 Chrome / Chromium；可通过 `FFMPEG_PATH`、`FFPROBE_PATH`、`DOWNLOADER_CHROME` 指定可执行文件。录包机开发环境已经准备好的 `.tools/runtime/ffmpeg/` 也可复用，不依赖仓库目录名称。macOS 可以使用本目录的启动/停止 `.command` 文件。

纯页面开发不需要云账号、存储桶密钥或生产服务器权限。测试使用合成媒体和模拟上游响应，不读取真实录像或登录 Cookie。

## 常用命令

| 命令 | 用途 |
| --- | --- |
| `npm run dev` | Vite 前端开发 |
| `npm run dev:downloader` | 前端与下载 API 一起启动 |
| `npm test` | 全部单元、HTTP 流、媒体及模块边界测试 |
| `npm run build` | TypeScript 检查与生产构建 |
| `npm run check` | 格式、测试、构建和网页资源核对 |
| `npm run check:browser` | 构建后使用本地 Chrome 测试页面和触控 |
| `npm run fitness:build` / `fitness:check` | 生成或核对官网图谱资源 |
| `npm run fitness:offline` / `fitness:offline:check` | 生成或核对独立 HTML 和器材总览 |
| `npm run format` | 统一 TypeScript / 服务端源码格式 |
| `npm run runtime:sync` | 从主锁文件生成下载服务与发布同步服务的最小依赖锁文件 |
| `npm run package:deploy` | 生成独立部署归档，不连接线上服务器 |
| `npm run sync:check` | 只读核对 GitHub 录包机发布，需联网 |

部署见 [DEPLOYMENT.md](DEPLOYMENT.md)，目录边界见 [ARCHITECTURE.md](docs/ARCHITECTURE.md)，下载行为见 [DOWNLOADER.md](DOWNLOADER.md)。

`deploy/services/` 为两个后台进程分别锁定依赖：下载服务只安装图片处理、ZIP 与浏览器解析所需包；安装包同步服务只安装 COS SDK。React、口播编码等浏览器依赖不进入后台镜像。更新主依赖后运行 `npm run runtime:sync`，再运行检查；不要单独升级服务锁文件。

## 源码与线上版本

这是网站的开发源码，提交到 GitHub 不会自动替换生产服务。下载助手当前开发版支持抖音实况的照片与视频分开保存、动图原件与转码、缺件重试和短期任务恢复。选择“iPhone 实况”会下载包含 .pvt 实况文件和一张“保存说明.jpg”的 ZIP。在 iPhone“文件”中解压，保留同目录的说明图，打开实况，点顶部文件名旁的箭头，选「保存到“照片”」。旧包没有保存选项时，可将普通 JPG 放在实况旁边再重新打开。另保留分开的 JPG 和 MOV 供其他导入工具使用。详见 [下载助手说明](DOWNLOADER.md)。`20261023-lean-web` 性能版基于 `20261022-1510-native-download` 的业务源码，仅回移工具入口按需加载和下载服务依赖精简；未附带实况功能。后续发布需独立测试和部署，不能把“源码已公开”当作“全部功能已上线”。

`public/releases/catalog.json` 是公开安装包信息的本地回退快照。生产清单由同步服务独立更新，网站构建不覆盖它。`public/plugins/` 是用户直接安装的脚本，URL、元信息和第三方声明需保持兼容。

## 许可与公开范围

本目录原创代码沿用仓库的 [GNU GPL v3](LICENSE)。第三方代码和依赖保留各自许可，见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。产品图片、标识和名称用于展示本项目，不代表对其中第三方内容另行授予权利。

源码不包含环境文件、生产凭据、下载缓存、真实录像、用户数据、部署备份或退役业务数据。`deploy/` 提供配置模板；部署者需要填自己的域名和账号。
