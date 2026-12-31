// Run after the installers for the requested release have been uploaded and verified.
// Publish this file last, together with the release becoming public.
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isPrerelease, newerRelease, packageName, publicationTag } from '../server/updates.js';
import { isDeepStrictEqual } from 'node:util';
import { validDelta } from '../server/update-delta.js';
import { readSignedManifest } from '../server/update-trust.js';

function requireChecks(report, keys, platform) {
  for (const key of keys) {
    if (report?.[key] !== 'passed') throw new Error(`${platform} check did not pass: ${key}`);
  }
}

function requireTestRun(tests, name) {
  if (!Number.isSafeInteger(tests?.passed) || tests.passed < 1 || tests.failed !== 0 ||
      (tests.cancelled !== undefined && tests.cancelled !== 0)) {
    throw new Error(`Mac ${name} tests did not pass.`);
  }
}

const reportNames = ['windows-build.json', 'macos-build.json'];
function uploadedReport(release, name) {
  const matches = release.assets.filter(asset => asset.name === name);
  const asset = matches[0];
  if (matches.length !== 1 || asset.state !== 'uploaded' || !Number.isSafeInteger(asset.size) ||
      asset.size < 1 || !/^sha256:[a-f0-9]{64}$/.test(asset.digest)) throw new Error(`Missing uploaded native report: ${name}`);
  return {size:asset.size,sha256:asset.digest.slice(7)};
}

// Only include patches whose target, size and hash the native build report
// AND the uploaded release agree on. Full packages remain mandatory.
export function withDeltas(release,report,platform,full) {
  const {deltas,version,buildRevision:revision,buildId}=report;
  if(deltas===undefined)return full;
  if(!buildId||!Array.isArray(deltas)||!deltas.length||deltas.length>8)
    throw new Error('Invalid delta inventory.');
  const seen=new Set();
  for(const item of deltas){
    if(!validDelta(item,platform,buildId,full)||seen.has(item.from))
      throw new Error('Invalid or duplicated delta.');
    const [base,build]=item.from.split('-r');
    if(!newerRelease({version,revision,buildId},{version:base,revision:Number(build),buildId:item.from}))
      throw new Error('Delta must target a newer build.');
    seen.add(item.from);
    const uploaded=uploadedReport(release,item.name);
    if(uploaded.size!==item.size||uploaded.sha256!==item.sha256)
      throw new Error('Uploaded delta differs from native report.');
  }
  return {...full,deltas};
}

function requireFullMacAcceptance(mac, sourceRevision) {
  const run = mac.fullRegression;
  if (run?.sourceRevision !== sourceRevision || run.coreProject !== 'BililiveRecorder.Core.UnitTests' ||
      !Number.isSafeInteger(run.editorFiles) || run.editorFiles < 1 ||
      !/^[a-f0-9]{64}$/.test(run.editorLogSha256) || !/^[a-f0-9]{64}$/.test(run.coreTrxSha256))
    throw new Error('Missing full Mac release test run.');
}

function requireFullAcceptance(windows, mac, version, revision) {
  requireFullMacAcceptance(mac,windows.sourceRevision);
  if (windows.recorderEngine!==undefined || mac.recorderEngine!==undefined) {
    if (windows.recorderEngine!=='caibo' || mac.recorderEngine!=='caibo')
      throw new Error('Recording engine mismatch between desktop reports.');
    requireChecks(windows,['packagedCapture'],'Windows');
    requireChecks(mac.localChecks,['packagedCapture'],'Mac');
  }
  const old = windows.previousUpgrade;
  if (!old || !Number.isSafeInteger(old.buildRevision) || old.buildRevision < 1 ||
      !Number.isSafeInteger(old.changedFiles) || old.changedFiles < 1 ||
      !Number.isSafeInteger(old.verifiedFiles) || old.verifiedFiles < old.changedFiles ||
      !newerRelease({version,revision,buildId:windows.buildId},{version:old.version,revision:old.buildRevision})) {
    throw new Error('Missing verified previous Windows upgrade.');
  }
}

function macBetaManifest(release,mac,notes,preview) {
  const {version,buildRevision:revision,buildId,releaseRevision:sourceRevision}=mac;
  const identity={version,revision,buildId,channel:'beta'};
  if(preview||release.prerelease!==true||!buildId||release.tag_name!==publicationTag(identity))
    throw new Error('Single-platform releases are supported only for a Mac preview.');
  if(!/^[a-f0-9]{40}$/.test(sourceRevision)||mac.applicationSourceRevision!==sourceRevision||release.target_commitish!==sourceRevision)
    throw new Error('Builds and release must use the same source revision.');
  if(release.assets.some(asset=>asset.name==='windows-build.json'||asset.name.startsWith('BiliLiveEditor-')))
    throw new Error('Mac-only preview contains a Windows build.');
  requireFullMacAcceptance(mac,sourceRevision);
  requireTestRun(mac.nodeTests,'editor');
  requireTestRun(mac.coreTests,'recorder');
  if(mac.nodeTests.sourceRevision!==sourceRevision||mac.coreTests.sourceRevision!==sourceRevision)
    throw new Error('Mac tests must use the release source revision.');
  requireChecks(mac.localChecks,['dmgManifest','zipManifest','nativeWindowStartupShutdown','signatureVerification','runtimeEntitlements','packagedSourceAudit','betaPowerTestBundle'],'Mac');
  requireNotes(notes);
  const name=packageName(version,'darwin-arm64'),{size,sha256}=uploadedReport(release,name);
  const verified=mac.assets?.[name];
  if(size>512*1024*1024||verified?.bytes!==size||verified?.sha256!==sha256)
    throw new Error('Installer differs from the native build report: darwin-arm64');
  return {schema:1,...identity,sourceRevision,notes,platforms:{'darwin-arm64':withDeltas(release,mac,'darwin-arm64',{name,size,sha256})},
    reports:{'macos-build.json':uploadedReport(release,'macos-build.json')}};
}

function requireNotes(notes) {
  if(!Array.isArray(notes)||!notes.length||notes.length>12||notes.some(note=>typeof note!=='string'||note.length>500))
    throw new Error('Provide concise update notes.');
}

export function createUpdateManifest(release, windows, mac, notes, preview, previewRelease) {
  if(windows===null)return macBetaManifest(release,mac,notes,preview);
  const version=windows.version,revision=windows.buildRevision??1;
  const build=windows.buildId===undefined?{}:{buildId:windows.buildId,channel:release.prerelease?'beta':'stable'};
  const tag=publicationTag({version,revision,...build});
  if(release.prerelease!==isPrerelease(tag.slice(1)))throw new Error('GitHub prerelease flag must match the application version.');
  if(mac.version!==version||(mac.buildRevision??1)!==revision||mac.buildId!==windows.buildId||release.tag_name!==tag)throw new Error('Platform versions and build numbers must match.');
  if(!/^[a-f0-9]{40}$/.test(windows.sourceRevision)||mac.applicationSourceRevision!==windows.sourceRevision||mac.releaseRevision!==windows.sourceRevision||release.target_commitish!==windows.sourceRevision)throw new Error('Builds and release must use the same source revision.');
  requireChecks(windows,['nodeTests','coreTests','coreLifecycle','portableZip','portable7z','installerUpgradeUninstall','nativeDesktopUI'],'Windows');
  // Older Windows reports predate per-installer receipts. Only an unchanged
  // promotion can reuse the package already identified in its signed preview.
  const legacyPromotion=!!preview && windows.assets===undefined && windows.packagedRecoveryReplay===undefined;
  if(!legacyPromotion)requireChecks(windows,['packagedRecoveryReplay'],'Windows');
  if(!preview || preview.reports)requireFullAcceptance(windows,mac,version,revision);
  requireTestRun(mac.nodeTests,'editor');
  requireTestRun(mac.coreTests,'recorder');
  const legacyMacTests=legacyPromotion && mac.coreTests.sourceRevision===undefined;
  if(mac.nodeTests.sourceRevision!==windows.sourceRevision ||
     (!legacyMacTests && mac.coreTests.sourceRevision!==windows.sourceRevision))
    throw new Error('Mac tests must use the release source revision.');
  requireChecks(mac.localChecks,['dmgManifest','zipManifest','nativeWindowStartupShutdown','signatureVerification','runtimeEntitlements','packagedSourceAudit'],'Mac');
  requireNotes(notes);
  const platforms={};
  for(const platform of ['win32-x64','darwin-arm64']){
    const name=packageName(version,platform),assets=release.assets.filter(asset=>asset.name===name);
    if(assets.length!==1||assets[0].state!=='uploaded'||!/^sha256:[a-f0-9]{64}$/.test(assets[0].digest)||!Number.isSafeInteger(assets[0].size)||assets[0].size<=0||assets[0].size>512*1024*1024)throw new Error(`Installer is not ready: ${platform}`);
    const asset=assets[0], report=platform==='win32-x64'?windows:mac;
    if(platform!=='win32-x64'||!legacyPromotion){
      const verified=report.assets?.[name];
      if(verified?.bytes!==asset.size||verified.sha256!==asset.digest.slice(7))
        throw new Error(`Installer differs from the native build report: ${name}`);
    }
    platforms[platform]=withDeltas(release,report,platform,{name,size:asset.size,sha256:asset.digest.slice(7)});
  }
  // Keep the legacy wire field so installed 0.1.6 updaters accept this release.
  const reports=Object.fromEntries(reportNames.map(name=>[name,uploadedReport(release,name)]));
  const manifest={schema:1,version,revision,...build,sourceRevision:windows.sourceRevision,notes,platforms,reports};
  if(preview)verifyPromotion(preview,manifest,previewRelease);
  return manifest;
}

export function verifyPromotion(preview, stable, previewRelease) {
  if(preview.channel!=='beta'||stable.channel!=='stable'||!preview.buildId||preview.buildId!==stable.buildId||
    preview.version!==stable.version||preview.revision!==stable.revision||preview.sourceRevision!==stable.sourceRevision)
    throw new Error('The stable release must use the same tested build.');
  for(const platform of ['win32-x64','darwin-arm64']){
    const before=preview.platforms?.[platform],after=stable.platforms?.[platform];
    if(!before||!after||before.name!==after.name||before.size!==after.size||before.sha256!==after.sha256||!isDeepStrictEqual(before.deltas,after.deltas))
      throw new Error(`Promotion changed the tested installer: ${platform}`);
  }
  // Older signed manifests identified only the installers. Recover the exact
  // report receipts from the published preview with those same two installers.
  let reports=preview.reports;
  if(!reports){
    if(!previewRelease || previewRelease.draft!==false || previewRelease.prerelease!==true ||
       previewRelease.tag_name!==publicationTag(preview) || previewRelease.target_commitish!==preview.sourceRevision)
      throw new Error('Provide the published GitHub metadata for the original signed preview.');
    for(const original of Object.values(preview.platforms)){
      const asset=uploadedReport(previewRelease,original.name);
      if(asset.sha256!==original.sha256 || asset.size!==original.size)throw new Error('Wrong original preview release assets.');
    }
    reports=Object.fromEntries(reportNames.map(name=>[name,uploadedReport(previewRelease,name)]));
  }
  for(const name of reportNames){
    if(reports[name]?.size!==stable.reports[name].size || reports[name]?.sha256!==stable.reports[name].sha256)
      throw new Error(`Promotion changed the native build report: ${name}`);
  }
}
export async function readReleaseReports(releaseFile,windowsFile,macFile,previewFile,previewReleaseFile) {
  const [release,windowsBytes,macBytes,preview]=await Promise.all([
    readJson(releaseFile),windowsFile==='-'?null:fs.readFile(windowsFile),fs.readFile(macFile),
    previewFile?readJson(previewFile).then(envelope=>readSignedManifest(envelope)):undefined
  ]);
  const [windows,mac]=[windowsBytes,macBytes].map((bytes,index)=>{
    if(bytes===null)return null;
    const expected=uploadedReport(release,reportNames[index]);
    if(expected.size!==bytes.length || expected.sha256!==createHash('sha256').update(bytes).digest('hex'))
      throw new Error(`Local native report differs from the uploaded file: ${reportNames[index]}`);
    return parseJson(bytes);
  });
  const previewRelease=preview && !preview.reports
    ? await readJson(previewReleaseFile || path.join(path.dirname(previewFile),'qa','github-public.json'))
    : undefined;
  return {release,windows,mac,preview,previewRelease};
}

const parseJson=bytes=>JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/,''));
export async function readJson(file) {
  return parseJson(await fs.readFile(file));
}

if(import.meta.main ?? (process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)){
  const [releaseFile,windowsFile,macFile,notesFile,output,previewFile,previewReleaseFile]=process.argv.slice(2);
  if(!output)throw new Error('Usage: create-update-manifest.mjs release.json windows-build.json macos-build.json notes.json output.json [signed-preview.json [original-preview-release.json]]');
  const {release,windows,mac,preview,previewRelease}=await readReleaseReports(releaseFile,windowsFile,macFile,previewFile,previewReleaseFile);
  const manifest=createUpdateManifest(release,windows,mac,await readJson(notesFile),preview,previewRelease);
  await fs.writeFile(output,JSON.stringify(manifest,null,2)+'\n');
  console.log(`Created update manifest: ${manifest.version}`);
}
