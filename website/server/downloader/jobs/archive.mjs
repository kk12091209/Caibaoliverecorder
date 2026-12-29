import { readFile, stat } from 'node:fs/promises'
import { createReadStream, createWriteStream } from 'node:fs'
import path from 'node:path'
import { once } from 'node:events'
import { Zip, ZipPassThrough } from 'fflate'
import { sizeLimitError } from '../infrastructure/limits.mjs'
import { archiveName } from './output-plan.mjs'

const pvtMetadata = Buffer.from(
  '<?xml version="1.0" encoding="UTF-8"?>' +
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">' +
    '<plist version="1.0"><dict><key>PFVideoComplementMetadataVersionKey</key><string>1</string></dict></plist>',
)
const livePhotoGuide = new URL('../media/live-photo-guide.jpg', import.meta.url)

export async function prepareArchive(
  { media, maxJobBytes, maxFileBytes },
  { job, stage, dir, signal },
  failedIndices,
) {
  const partial = failedIndices.length > 0
  if (partial) {
    // Keep unpaired components private. Even one successful file must
    // stay in a ZIP once the native browser has accepted ZIP headers.
    if (!job.allowPartial || !job.files.length) return null
  } else if (job.files.length < 2 || job.album || job.parts) return null

  job.phase = partial ? '正在打包可用文件' : '正在打包所选文件'
  const target = path.join(dir, 'selected.zip')
  await stage('archive', media, () => archive(job.files, target, signal, failedIndices))
  const bytes = (await stat(target)).size
  if (bytes > maxJobBytes) throw sizeLimitError(maxJobBytes, '打包文件')
  if (bytes > maxFileBytes) throw sizeLimitError(maxFileBytes, '打包文件')
  return {
    name: archiveName(job.session.result, job.outputs, failedIndices.length),
    path: target,
    type: 'application/zip',
    bytes,
  }
}

export async function archive(files, target, signal, failedIndices = []) {
  const out = createWriteStream(target)
  let failure
  out.on('error', (error) => {
    failure = error
  })
  const zip = new Zip((error, data, final) => {
    if (error) {
      failure = error
      out.destroy(error)
      return
    }
    out.write(data)
    if (final) out.end()
  })
  try {
    // Native ZIP headers are sent before source retrieval. Put the missing
    // indices first in the archive too, without error details or source URLs.
    if (failedIndices.length) {
      const notice = new ZipPassThrough('未完成项目.txt')
      zip.add(notice)
      notice.push(
        Buffer.from(
          `只有部分文件下载成功。\r\n未完整保存的项目为第 ${failedIndices.join('、')} 项。\r\n` +
            '请返回菜包下载助手补下未完成项，或选择补齐并下载完整 ZIP。\r\n',
        ),
        true,
      )
    }
    for (const file of files) {
      signal.throwIfAborted()
      const folder = file.pvt ? `${path.parse(file.name).name}.pvt/` : ''
      const entry = new ZipPassThrough(folder + file.name)
      zip.add(entry)
      for await (const chunk of createReadStream(file.path)) {
        signal.throwIfAborted()
        if (failure) throw failure
        entry.push(chunk)
        if (out.writableNeedDrain) await once(out, 'drain')
      }
      entry.push(new Uint8Array(), true)
      // Only complete pairs reach the archive. Keep the sidecar inside the ZIP
      // so job progress, retries and direct file links refer to media only.
      if (file.pvt && file.role === 'motion') {
        const plist = new ZipPassThrough(folder + 'metadata.plist')
        zip.add(plist)
        plist.push(pvtMetadata, true)
      }
    }
    // On some iPhones, Files offers Save to Photos only after an ordinary
    // image is present alongside the .pvt. Keep one guide outside every pair.
    if (files.some((file) => file.pvt)) {
      const bytes = await readFile(livePhotoGuide, { signal })
      if (failure) throw failure
      const guide = new ZipPassThrough('保存说明.jpg')
      zip.add(guide)
      guide.push(bytes, true)
    }
    const finished = once(out, 'finish')
    zip.end()
    await finished
    if (failure) throw failure
  } catch (error) {
    zip.terminate()
    out.destroy()
    throw error
  }
}
