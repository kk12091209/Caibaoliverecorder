import { readFile } from 'node:fs/promises'
import { createReadStream, createWriteStream } from 'node:fs'
import path from 'node:path'
import { once } from 'node:events'
import { Zip, ZipPassThrough } from 'fflate'

const pvtMetadata = Buffer.from(
  '<?xml version="1.0" encoding="UTF-8"?>' +
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">' +
    '<plist version="1.0"><dict><key>PFVideoComplementMetadataVersionKey</key><string>1</string></dict></plist>',
)
const livePhotoGuide = new URL('../media/live-photo-guide.jpg', import.meta.url)

export async function archive(files, target, signal) {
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
