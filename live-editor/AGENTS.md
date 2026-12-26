# 录包机发布前提醒

## 2027 年 1 月 10 日后清理新年开场

从 **2027 年 1 月 11 日** 起，下一次做录包机版本更新或打包时，请先完成这项一次性清理。日期按用户的本地时间计算。运行时已自动停播，源码和安装包里的动画仍需在这次更新时移除。

- 搜索 `REMOVE_AFTER_2027_01_10`，删除 `src/components/NewYearGreeting.vue`、`src/use-new-year-greeting.js`、`shared/new-year-2027.js`、`server/new-year-2027.js`、`src/assets/new-year-2027/greeting.webp`、对应的临时测试和源码打包清单条目。
- 移除 `server/settings-routes.js` 的新年首次打开接口，移除 `src/App.vue` 的临时导入、首次播放逻辑、弹窗与包子图片的 `v-on="replayEvents"`。包子仅保留静态图片，单击、双击均不响应。无需修改用户现有设置。
- **长期保留** `newYear2027` 主题、调色盘的「2027新年」、`new-year-theme.css`、顶部烟花、`bao.png` 和新联系方式。不要删除整个素材目录。
- 重新构建并验证旧主题不被覆盖，已选新年主题重启仍生效。确认无弹窗、无双击触发及动画请求，成品清单不含 `greeting.webp`。完成后移除 Vite 构建提醒、发布指南中的对应提示及本节。
