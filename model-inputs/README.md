# 健身模型的构建输入

这里保留 MakeHuman hm08 的 `base.obj`、形体与肌肉变形目标。生成脚本和素材头部记录了来源及 CC0 说明，原始模型只参与开发，不直接发给浏览器。

日常改文案、动作或器材时使用已提交的 `fitness/src/figure.bin` 和 `fitness/src/relief.bin`。需要更改网格时，可以先在仓库根目录运行以下命令，在临时目录验证处理结果。

```sh
tmp="$(mktemp -d)"
cp fitness/src/mesh.py fitness/src/hair.py "$tmp/"
python3 -B "$tmp/mesh.py" model-inputs --relief
cmp "$tmp/figure.bin" fitness/src/figure.bin
cmp "$tmp/relief.bin" fitness/src/relief.bin
```

有意改变网格时，按 [构建说明](../fitness/README.md) 生成正式输入文件，在男女模型的最小、中间、最大体型下核对正反面轮廓、肌群点击和拖动行为。
