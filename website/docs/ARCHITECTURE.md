# 网站模块与边界

网站是一个独立的 React / Vite 应用，下载 API 是独立 Node.js 服务。网站与录包机共用仓库，各自管理依赖和发布流程。

```text
website/
├── src/
│   ├── main.tsx                 浏览器入口与全局样式加载
│   ├── app/                     工具入口分流、官网路由和按需加载
│   ├── features/
│   │   ├── catalog/             首页、关于、产品页、产品目录和安装包入口
│   │   ├── downloader/          解析、选择、预览、浏览器下载与 iOS 保存
│   │   ├── teleprompter/        文稿、播放、相机、录制和导出
│   │   ├── fitness/             图谱容器、网页主题与手势适配
│   │   └── plugins/             浏览器插件列表、详情与源码弹窗
│   ├── shared/                  通用 UI 与跨产品只读元数据
│   └── assets/                  原有图片资源
├── server/downloader/
│   ├── api.mjs                  HTTP 接口组合入口
│   ├── http/                    匿名会话、请求归属、限流
│   ├── platforms/               B 站/抖音解析、源数据规范化
│   ├── infrastructure/          网络地址校验、请求、浏览器、缓存
│   ├── jobs/                    有界队列、任务状态、文件生命周期
│   └── media/                   图片转换、音视频合并与工具定位
├── public/                      保持原 URL 的 Worker、安装脚本和公开清单
├── scripts/                     开发/服务启动、打包与录包机发布同步
├── deploy/                      容器、Caddy、定时同步与环境模板
└── tests/                       按产品分组，另有 releases/ 与 architecture/
```

## 产品与样式

- `shared/data/products.ts` 提供有序产品清单。每项定义标识、名称和角色姿势，有 `home` 的项目出现在首页，有 `appPath` 的项目使用在线工具路由。展示顺序与角色姿势编号相互独立。
- 新增产品时，在 `features/catalog/data/works.ts` 补齐详情，在 `lib/tool-search.ts` 添加搜索词。新增在线工具时在 `app/App.tsx` 注册延迟加载组件。`Record<ProductSlug, …>` 和 `Record<ToolSlug, …>` 在编译时检查遗漏。
- 详情、图片和工具实现留在各自模块。直接打开在线工具时，首页图片、安装包清单和其他工具无需随之加载。产品模块不导入其他产品内部实现，浏览器代码禁止直接导入服务端或 Node 内置模块。
- `src/styles.css` 和 `shared/ui/studio/pages.css` 只组织加载次序。通用变量位于 `shared/styles/tokens.css`，导航、页脚、响应式和产品交互分别维护。保留原有层叠顺序，局部样式留在产品内。

## 模块分工

| 模块 | 组合入口 | 可独立维护的部分 |
| --- | --- | --- |
| 下载助手 | `MediaDownloader.tsx`、`useMediaDownloader.ts` | 表单、预览、图集、历史、传输状态，以及媒体会话、下载计划、传输与离开保护 |
| 下载服务 | `api.mjs`、`jobs/manager.mjs` | 任务查询、排队、取消与回收由管理器协调，输出规划、图像、视频与归档在各自的模块内 |
| 口播助手 | `Teleprompter.tsx` | 控件与弹窗在 `components`，编辑、预览、播放、采集与录制控制在 `hooks`，工作区及分段规则在 `model` |
| 健身助手 | `Fitness.tsx` | 网站负责导航和手势适配，图谱在同源 iframe 内维护绘制、命中区域和详情页层级 |

## 健身助手的构建

`fitness/src/build.py` 从同一套数据、模板、动作脚本和素材生成离线文件，或用 `--web-source` 提供带版本号的结构化输入。网站的 `scripts/import-fitness.mjs` 和 `scripts/lib/fitness-build.mjs` 直接消费后者。官网可从没有离线页面的检出目录构建。

网页脚本、样式、缩略图和大图分别按内容命名。只改动作数据不会让原图地址失效。离线 HTML、`src/features/fitness/fitness.html` 及 `public/assets/fitness-generated/` 可重新生成。统计清单随源文件提交，便于类型检查和发现失效数据。详细命令见 [健身助手说明](../../fitness/README.md)。

## 手机返回

- `shared/mobile/back.ts` 维护历史与返回层级。产品通过 `useBackLayer` 声明当前深度和返回动作。弹窗优先处理，随后才切换路由。
- `swipe.ts` 识别手势，`surfaces.ts` 决定移动的界面，`snapshots.ts` 保留返回预览。优先识别已打开的原生对话框。自定义层用 `data-back-surface` 标记，交互区域用 `data-no-back` 保护，临时元素用 `data-skip-snapshot` 排除。
- 健身助手通过 `useSwipeFrame` 注册自己的同源页面，由页面决定哪些位置可滑动返回。模型旋转、体型滑杆、滚动列表和多层弹窗各自处理手势。通用代码不查询具体工具的内部类名。

## 验收

`npm run check` 包含依赖边界、产品入口、合成媒体、接口、健身构建与类型检查。`tests/contracts/downloader.test.mjs` 将本地 HTTP 往返得到的 JSON 交给 TypeScript 检查，覆盖约定的请求与响应。构建完成后执行 `npm run check:browser` 检查鼠标、键盘、触屏、四个入口的返回位置和男女健身模型。测试不触发真实录制、安装或发布。

## 下载链路

```text
浏览器界面 → /api/downloader → 会话/归属校验 → 平台解析
                                        → 下载任务 → 媒体处理/临时文件
浏览器下载 ← /stream 或 /files ← 经校验的下载响应
```

普通下载尽早返回附件响应，继续使用原生浏览器下载列表；成品复用直接返回文件地址。任务在接管瞬间完成时，下载 Worker 保留重定向后的附件响应头与流，不把整个文件读成 Blob。预览等待对应媒体完成；iOS 相册保存可先打开已完成的首批，继续准备其余文件。系统分享期间固定本组文件，轮询只更新后续组；每次分享仍由用户点击触发。服务端保留匿名会话隔离、SSRF 防护、任务/容量限制、取消和清理规则。临时文件不上传到安装包存储桶。

`public/downloader-transfer-worker.js` 和 `public/downloader-range-transfer.mjs` 是受浏览器缓存约束的稳定入口，不能随目录归类改 URL 或无计划改变消息协议。

## 媒体资源与取消

`infrastructure/cache.mjs` 提供有界阶段队列、共享在途请求和阶段计时。下载任务最多接纳 10 个，公开服务同一访客最多同时处理 2 个；接纳不等于同时启动 10 组媒体进程。当前单进程上限如下，不能按用户数直接增加编码进程：

| 阶段 | 上限与约束 |
| --- | --- |
| 视频源下载 | 4 个阶段任务；单源可使用有界 Range 并行 |
| 边合并边传输 | 2 个码流复制进程，同时占用视频下载阶段；与本地媒体队列分开 |
| 本地合并、探测、ZIP | 共用 1 个槽位 |
| 视频源信息解析 | 2 个任务 |
| 图片读取与转换 | 整条流程最多 4 个，Sharp 转换串行；排队请求尚不读取原图 |

同一公开作品/图片的在途请求合并，最后一个等待者取消时才停止共享请求。完整成品仅在同一访客、相同来源和选择范围内短时复用。Range 重试只保留强校验标识一致的已完成分段；源变化时丢弃旧分段。相册后续文件失败可保留已验证的成品，其余临时文件照常清理。

取消先终止上游，再等待进程及管道退出，之后释放槽位、删除工作目录；无进展媒体进程有超时和强制退出兜底。服务收到退出信号后停止接收新任务，给已有传输最多 15 秒收尾，再取消剩余工作。`timings` 仅记录阶段排队/执行和首个成品耗时，不包含认证信息或源地址。

口播助手的 `recording-export-client.ts` 为音画分离或 ZIP 单独创建 Worker，结束及取消均终止 Worker。处理沿用编码包复制；原始录制留在页面，失败后仍可保存。视频、音频各自完成即可下载，ZIP 由用户按需生成。

## 录制策略

`server/recording-policy.mjs` 和桌面端都读取仓库根目录的 `shared/recording-policy.mjs`。网站独立归档把该文件放在与 `server/` 同级的 `shared/`，部署时保持这个相对位置。网站侧的策略测试随 `npm test` 一起执行。管理服务部署见 [部署说明](../DEPLOYMENT.md)。

## 发布同步

`scripts/sync-releases.mjs` 从 `deploy/products.json` 获取录包机仓库和附件规则，验证文件及签名后发布安装包目录。相关实现独立于网页和下载 API。只有录包机注册二进制分发，在线工具不产生桌面安装包。

保持 `scripts/` 入口与 `deploy/` 相对路径兼容，使打包后可以脱离整个 monorepo 运行。部署归档不含其他产品依赖或录包机源码。生产清单、密钥、缓存和持久数据位于版本目录外。

## 历史代码

整理前的组件和样式可通过网站的 Git 历史查看。不参与运行但仍由原有测试覆盖的 `features/catalog/lib/carousel-gesture.ts` 暂时保留。
