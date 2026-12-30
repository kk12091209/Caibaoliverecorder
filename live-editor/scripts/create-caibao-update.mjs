import fs from 'node:fs/promises';
import { sign } from 'node:crypto';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';
import { UPDATE_KEY_ID, readSignedManifest } from '../server/update-trust.js';
import {createUpdateManifest,readJson,readReleaseReports} from './create-update-manifest.mjs';

export function verifyManifestForSigning(manifest,{release,windows,mac,preview,previewRelease},notes) {
  const expected=createUpdateManifest(release,windows,mac,notes,preview,previewRelease);
  if(!isDeepStrictEqual(manifest,expected))throw new Error('Update manifest differs from the verified release evidence.');
}

export function macBetaUpdateView(manifest) {
  const mac=manifest.platforms?.['darwin-arm64'], report=manifest.reports?.['macos-build.json'];
  if(manifest.channel!=='beta'||!manifest.buildId||!manifest.platforms?.['win32-x64']||!mac||!report)
    throw new Error('The Mac beta view requires a verified joint beta.');
  return {...manifest, platforms:{'darwin-arm64':mac}, reports:{'macos-build.json':report}};
}

function signUpdateManifest(manifest, privateKey) {
  const bytes = Buffer.from(JSON.stringify(manifest));
  const envelope = { schema: 1, keyId: UPDATE_KEY_ID, data: bytes.toString('base64'), signature: sign(null, bytes, privateKey).toString('base64') };
  readSignedManifest(envelope);
  return envelope;
}

if (import.meta.main ?? (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)) {
  const macView=process.argv[2]==='--mac-beta-view';
  const [input,output,...evidenceFiles]=process.argv.slice(macView?3:2);
  if(!input||!output||evidenceFiles.length>6||!process.env.CAIBAO_UPDATE_SIGNING_KEY_FILE)
    throw new Error('Usage: create-caibao-update.mjs [--mac-beta-view] manifest.json output.json [release.json windows-build.json macos-build.json notes.json [signed-preview.json [original-preview-release.json]]] with CAIBAO_UPDATE_SIGNING_KEY_FILE.');
  const here=path.dirname(input);
  const [releaseFile=path.join(here,'release.json'),windowsFile=path.join(here,'windows-build.json'),
    macFile=path.join(here,'macos-build.json'),notesFile=path.join(here,'notes.json'),previewFile,previewReleaseFile]=evidenceFiles;
  const [manifest,reports,notes]=await Promise.all([readJson(input),readReleaseReports(releaseFile,windowsFile,macFile,previewFile,previewReleaseFile),readJson(notesFile)]);
  verifyManifestForSigning(manifest,reports,notes);
  if(manifest.channel==='stable'){
    const {verifiedBases,checkStableDeltas}=await import('./stable-deltas.mjs');
    const history=await readJson(path.join(path.dirname(releaseFile),'stable-bases.json'));
    checkStableDeltas(manifest,verifiedBases(history,manifest.version));
  }
  const envelope = signUpdateManifest(macView?macBetaUpdateView(manifest):manifest, await fs.readFile(process.env.CAIBAO_UPDATE_SIGNING_KEY_FILE));
  await fs.writeFile(output, JSON.stringify(envelope, null, 2) + '\n', { flag: 'wx' });
  console.log(`Signed Caibao update ${manifest.version}`);
}
