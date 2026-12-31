"""Collect runtime dependency notices without copying caches or user data."""
import shutil, sys, urllib.request
from pathlib import Path
out=Path(sys.argv[1]);root=Path(sys.argv[2]);downloads=root/'.tools/downloads'
files={
 'FFmpeg-COPYING.GPLv3':'https://raw.githubusercontent.com/FFmpeg/FFmpeg/n9.0.2/COPYING.GPLv3',
 'FFmpeg-LICENSE.md':'https://raw.githubusercontent.com/FFmpeg/FFmpeg/n9.0.2/LICENSE.md',
 'ffmpeg-versions.txt':'https://ffmpeg.martin-riedl.de/download/macos/arm64/1789931890_9.0.2/versions.txt'}
for name,url in files.items():
 file=downloads/name
 if not file.exists():
  with urllib.request.urlopen(url,timeout=60) as r:file.write_bytes(r.read())
 shutil.copy2(file,out/name)
shutil.copy2(root/'live-editor/desktop-macos/FFmpeg-SOURCES.md',out/'FFmpeg-SOURCES.md')
shutil.copytree(root/'live-editor/desktop-macos/ffmpeg-licenses',out/'ffmpeg-dependencies')
