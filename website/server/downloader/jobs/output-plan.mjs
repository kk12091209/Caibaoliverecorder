const filenameSegments = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
export function fileStem(input, maxBytes = Infinity) {
  const clean = String(input)
    .toWellFormed()
    .normalize('NFC')
    .replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, '_')
  let name = ''
  for (const { segment } of filenameSegments.segment(clean)) {
    if (
      name.length + segment.length > 90 ||
      (maxBytes !== Infinity && Buffer.byteLength(name + segment) > maxBytes)
    )
      break
    name += segment
  }
  return name.replace(/[. ]+$/g, '') || '作品'
}
export function videoName(result, asset) {
  return `${fileStem(result.title)}${asset.type === 'livePhoto' ? `_${String(asset.index).padStart(3, '0')}_实况` : result.assets.length > 1 ? `_P${asset.index}_${fileStem(asset.title)}` : ''}.mp4`
}
// The title occurs twice in a nested PVT path. Leave room for both
// extensions, separators and the original gallery number on extraction.
function pvtTitle(result) {
  return fileStem(result.title, 88).replace(/^[. ]+/, '') || '作品'
}
export function pvtStem(result, index) {
  return `${pvtTitle(result)}_${String(index).padStart(3, '0')}_实况`
}
export function archiveName(result, outputs, missing = 0) {
  if (missing) return `${pvtTitle(result)}_部分成功_${missing}项未完成.zip`
  if (outputs.some((output) => output.pvt)) {
    const count = new Set(outputs.map(({ index }) => index)).size
    // Files names a multi-entry extraction folder after the ZIP. A .pvt
    // suffix here would turn that parent folder into a second Live Photo.
    if (count === 1) return `${pvtStem(result, outputs[0].index)}.zip`
    return `${pvtTitle(result)}_已选${count}项.zip`
  }
  return `${fileStem(result.title)}_已选${outputs.length}项.zip`
}
export function plannedOutputs(result, indices, delivery, options) {
  if (!options || typeof options !== 'object' || Array.isArray(options))
    throw new Error('保存选项无效。')
  const { liveMode = 'video', imageFormat = 'auto', acceptStill = false } = options
  if (!['video', 'photo', 'both', 'pair', 'pvt'].includes(liveMode))
    throw new Error('不支持的实况保存方式。')
  const paired = liveMode === 'pair' || liveMode === 'pvt'
  if (paired && (result.kind !== 'images' || !['file', 'stream'].includes(delivery)))
    throw new Error('实况配对文件仅支持下载图集到文件。')
  if (!['auto', 'original', 'gif', 'mp4'].includes(imageFormat))
    throw new Error('不支持的图片格式。')
  if (typeof acceptStill !== 'boolean') throw new Error('请确认是否保存静态图片。')
  const outputs = indices.flatMap((index) => {
    const asset = result.assets.find((a) => a.index === index)
    if (asset.unavailable) throw new Error(`第 ${index} 项暂无可用资源，请重新解析或取消选择。`)
    if (['unknown', 'missing'].includes(asset.motionStatus) && !acceptStill)
      throw new Error(`第 ${index} 项未获取到动态片段，请确认是否只保存静态图片。`)
    if (asset.type === 'image') return [{ index, imageFormat }]
    if (asset.type !== 'livePhoto') return [{ index }]
    if (liveMode !== 'video' && (asset.photoUnavailable || !asset.photoUrls?.length))
      throw new Error(`第 ${index} 项未获取到实况照片，请选择只保存视频。`)
    if (paired) {
      const flags = liveMode === 'pvt' ? { paired: true, pvt: true } : { paired: true }
      return [
        { index, role: 'photo', imageFormat: 'original', ...flags },
        { index, role: 'motion', ...flags },
      ]
    }
    return [
      ...(liveMode === 'video' ? [] : [{ index, role: 'photo', imageFormat }]),
      ...(liveMode === 'photo' ? [] : [{ index, role: 'motion' }]),
    ]
  })
  if (outputs.length > 500) throw new Error('每次最多保存 500 个文件，请分批下载。')
  return outputs
}
export function streamAttachment(result, outputs) {
  if (outputs.length > 1) return { name: archiveName(result, outputs), type: 'application/zip' }
  // Wait for image processing to determine the real file type.
  if (outputs[0].imageFormat) return null
  const asset = result.assets.find((a) => a.index === outputs[0].index)
  return { name: videoName(result, asset), type: 'video/mp4' }
}
