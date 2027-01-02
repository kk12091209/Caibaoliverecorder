# 菜包健身助手 · 综合训练版

[在电脑上预览手机效果](手机预览.html)　·　[交互演示](index.html)　·　[器材总览](器材总览.html)　·　[动作库](index.html#families)　·　[徒手动作](index.html#free)　·　[收录明细与来源](器械覆盖对照.md)

离线演示和菜包宇宙共用这里的源码与素材。首次使用时先按下方说明生成离线文件，再打开 `index.html`。人体、器材图、说明与动作演示可离线使用。将 `器材总览.html` 与 `index.html` 放在同一目录即可从总览跳转。外部资料和 B 站视频需要联网。

## 动作与器械直达

分享地址固定使用动作和器械的英文 ID。更新中文名称时保留已有 ID，避免已保存的训练计划失效。

- [高位绳索下压](https://caibao.media/tools/fitness#action=pressdown) 直接进入动作详情。[宽距俯卧撑](https://caibao.media/tools/fitness#action=wide) 不需要器械。
- [龙门架](https://caibao.media/tools/fitness#gear=cable) 打开可训练部位或动作列表。只有一个动作的器械会直接显示教学。
- [在单滑轮拉力器上练下压](https://caibao.media/tools/fitness#action=pressdown&gear=cablecolumn) 保留指定器械的示意图和调节提示。无效链接会提示重新选择。

在动作详情点「复制动作链接」。在器械页面或放大的器械图下方点「复制器械链接」。离线页面复制的也是正式站链接。

网站构建时会在 `/fitness-links/` 生成三份 UTF-8 CSV。选用 [动作库](https://caibao.media/fitness-links/actions.csv)、[器械库](https://caibao.media/fitness-links/equipment.csv) 或 [动作与器械对照](https://caibao.media/fitness-links/pairs.csv) 导入 Notion，把「查看动作」或「查看器械」列设为 URL。训练量、完成状态和个人记录留在自己的 Notion 工作区。

## 两种构建目标

以下命令均在仓库根目录运行。日常使用已处理的 `figure.bin`、`relief.bin`，不需要重新生成模型。

| 目标 | 构建 | 校验 |
| --- | --- | --- |
| 离线单文件及器材总览 | `python3 -B fitness/src/build.py` | `python3 -B fitness/src/build.py --check` |
| 官网资源 | `npm --prefix website run fitness:build` | `npm --prefix website run fitness:check` |

离线目标只用 Python 3 标准库。官网还需在 `website` 运行一次 `npm ci`。开发和构建命令会自动生成官网资源，独立 HTML 可以缺席。调整素材或脚本后，开发服务器运行期间可手动执行 `fitness:build` 再刷新页面。

- [共享构建](src/build.py)从 [数据与校验](src/library_build.py) 读取内容。离线版将图片内联，官网版提供带版本号的结构化数据、模板、运行代码和图片相对路径。
- [官网构建](../website/scripts/lib/fitness-build.mjs)按文件内容给 JS、CSS、器材缩略图和大图生成独立 URL。修改手势逻辑会更新脚本，未变的图片沿用原地址。提交源码和 [统计清单](../website/src/shared/data/fitness-stats.generated.ts)，离线 HTML 和网站生成目录可随时重建。
- 网页的 [接入层](../website/src/features/fitness/gesture-bridge.js)传入网址片段并监听层级变化。图谱提供 `canSwipe`、`depth`、`back`，页面保留自身导航与渲染状态。运动边界与点选继续共用同一套像素数据。
- 若要重新处理网格，在仓库根目录运行 `python3 -B fitness/src/mesh.py model-inputs --relief`。这个命令会重新生成两个二进制模型文件，随后重新构建、核对形体与各肌群的点选。

## 手机操作

1. 左右拖动人物查看正面和背面。直接点肌群，或打开「肌群名称」后点对应的文字。
2. 在浮窗里上下滑动浏览，点顶部「器械训练」或「徒手训练」切换。列表中向左划可以看徒手，向右划可以回到器械。两个标签分别记住自己的滚动位置。
3. 轻点顶部短横条，或拖动短横条调整高度。点项目查看用法、三步图解和连续演示。在器材大图中先关大图，再回到动作页。
4. 点「返回」回上一层。点浮窗外部或右上角关闭按钮，回到人物重新选部位。桌面宽屏保留人物和训练面板并排浏览。

## 三种查找方式

- **按肌群**。18 个部位均有器械和徒手入口，辅助参与和有氧另列。肩胛俯卧撑通过胸部索引，前锯肌以胸侧区域示意。四向髋屈髋通过大腿前侧索引，标注股直肌参与。两者均为简化位置示意。
- **按器材**。点击「器械图鉴」，可以按部位、器材类型筛选或搜索。试试[腿屈伸／腿弯举机](index.html#gear=legswap)、[高拉／低划一体机](index.html#gear=pullrow)、[四向髋训练机](index.html#gear=multihip)。需要换向时，教学页可以直接选择训练模式。28 份组合教学可查看搭配器材，23 个已有动作也用于其他机型，并显示对应机型的调整提示。
- **按动作**。点击「动作库」查看 16 组常用练法，或直接搜索全部 332 份教学。支持简繁常用词，例如「俯卧撑」「俯臥撐」「伏地挺身」。[俯卧撑变式](index.html#family=0)按基础、进阶、挑战分组，可单独筛出 21 个徒手动作，或查看需训练凳、支架的 3 个动作。

## 收录口径

110 种器材及用具包含 99 种力量和功能训练器材、11 种有氧器材。332 份教学包含 221 份力量及功能训练、11 份有氧、100 份徒手。只需要地面或墙面的动作列为徒手。用到凳子、单杠、吊环、支架的动作列为器械训练。跨部位、跨器材和跨变式组的重复入口按教学编号去重。

难度分组用于粗略比较。人体与动作图为简化演示，器材图片为 AI 外观示意。不同机型的换挡、限位与使用方式以现场铭牌为准。B 站链接按公开标题、作者、时长和分集核对，未逐条播放。62 条相近教学标记为「同部位训练参考」，靠墙抬脚尖单独标记为「动作参考」。外部视频可能调整或下架。

## 维护

- 运行 `python3 src/build.py` 生成两份 HTML。构建检查全部肌群、器材、动作组、组合关系、替代机型、三步说明、关联动作和 BV 与分集的唯一性。
- [catalog.json](src/catalog.json) 中的 `primary` 标明目标部位，`secondary` 标明辅助部位，`cardioAreas` 标明有氧参与部位，`combinations` 表示同时使用的两件器材。单个机型的 `alternatives` 保存共享教学的机型专用提示，`modes` 提供可切换的工作模式。
- [浮窗逻辑](src/sheet.js)和[动作库](src/families.js)沿用主交互的导航状态。[连接逻辑](src/connections.js)按需绘制可视区域附近的长列表预览，器材放大时才解码较大的 WebP 图片。
- 新动作见 [俯卧撑和上身](src/pushset.json)、[腹部与核心](src/midset.json)、[下肢](src/legset.json)、[组合器械及其他机型](src/stationsplus.json)和[杠铃](src/barbell.json)。同名的 `-videos.json` 和 `-motion.js` 保存视频索引和图解。
- 人体沿用 [MakeHuman hm08](https://github.com/makehumancommunity/makehuman/tree/master/makehuman/data) 与[资产许可说明](https://static.makehumancommunity.org/about/license.html)。[器材图](src/equipment/)由内置 imagegen 生成，[提示词文件](src/器材图片提示词.json)留存最近两批共 68 件的生成说明。
