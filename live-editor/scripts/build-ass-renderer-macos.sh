#!/bin/bash
# Optional Apple silicon ASS renderer. Build from verified source archives
# into an empty destination. Leave the stock FFmpeg and FFprobe intact.
set -euo pipefail
umask 077
scripts=$(cd "$(dirname "$0")" && pwd -P)
tools=$(cd "$scripts/../../.tools" && pwd -P)
src="$tools/media-sources"
base="$tools/runtime/ffmpeg/ffmpeg"
target="${1:-$tools/ass-9.0.2-v3}"
[[ "$target" = /* ]] || { echo "Renderer destination must be absolute" >&2; exit 1; }
[[ $(uname -s) == Darwin && $(uname -m) == arm64 && -x "$base" ]]
if [[ -e "$target" || -L "$target" ]]; then
  echo "Local renderer already exists at $target" >&2
  exit 1
fi
command -v pkg-config >/dev/null
cd "$src"
shasum -a 256 -c - <<'HASHES'
2e11c6f90993cdb79fff84d3f90044d28316b310e75b3e030cfc9a54f2c9d384  ../runtime/ffmpeg/ffmpeg
ee80a25a5621df84498cef46917be87eab3b4f01951e85c2c7cbe5c94914ee70  ffmpeg.source.tar
0cfddd004b09be7bfcfa2d68e0b8cf1afad011bc531325915cf56d92848b789b  x264.source.tar
caab4b993dd7be6187c55623b789ed75dddefea6e65938af134637c732fe094a  libass.source.tar
2357ed966c6ced7bfa720b0640c0231065af01158fbea215093ffa15aed44371  harfbuzz.source.tar
a7aca0e532a276ea8d85bd31149f0a74c33d19c8d287116ef8f5f8357b4f1f80  freetype.source.tar
1b1cde5b235d40479e91be2f0e88a309e3214c8ab470ec8a2744d82a5a9ea05c  fribidi.source.tar
HASHES

# pkg-config escapes non-ASCII include paths in FFmpeg's configure checks.
tmp=$(mktemp -d /private/tmp/caibo-ass.XXXXXXXX)
trap 'rm -rf -- "$tmp"' EXIT
mkdir -p "$tmp"/{tmp,lib/pkgconfig,include}
cd "$tmp"
export TMPDIR="$tmp/tmp" CLANG_MODULE_CACHE_PATH="$tmp/modules"
export PKG_CONFIG_PATH=
export PKG_CONFIG_LIBDIR="$tmp/lib/pkgconfig"
export MACOSX_DEPLOYMENT_TARGET=14.0
export CFLAGS="-O3 -fno-fast-math -ffp-contract=off"
export CXXFLAGS="$CFLAGS"
for part in libass freetype harfbuzz fribidi ffmpeg x264;do
  tar xf "$src/$part.source.tar"
done
(
 cd x264-master
 patch -p1 < "$scripts/x264-mp4.patch"
 ./configure --prefix="$tmp" --enable-static --disable-cli --disable-opencl --bit-depth=8 --chroma-format=420
 make -j5
 make install
)
(
 cd fribidi-1.0.16
 ./configure --prefix="$tmp" --disable-shared --enable-static
 make -j4
 make install
)
(
 cd freetype-2.13.0
 ./configure --prefix="$tmp" --disable-shared --enable-static --without-harfbuzz --without-png --without-brotli --without-bzip2 --with-zlib=yes
 make -j4
 make install
)
(
 cd harfbuzz-14.4.0/src
 clang++ -std=c++17 $CXXFLAGS -fno-exceptions -fno-rtti -DHAVE_CORETEXT -DHAVE_PTHREAD -c harfbuzz.cc -o "$tmp/tmp/hb.o"
 ar rcs "$tmp/lib/libharfbuzz.a" "$tmp/tmp/hb.o"
 mkdir -p "$tmp/include/harfbuzz"
 cp hb*.h "$tmp/include/harfbuzz/"
 cat > "$tmp/lib/pkgconfig/harfbuzz.pc" <<PC
Name: harfbuzz
Description: HarfBuzz text shaping
Version: 14.4.0
Libs: -L$tmp/lib -lharfbuzz -lc++ -framework CoreFoundation -framework CoreGraphics -framework CoreText
Cflags: -I$tmp/include/harfbuzz
PC
)
cd libass-0.17.5
./configure --prefix="$tmp" --disable-shared --enable-static --disable-fontconfig
make -j6
make install

cd "$tmp/ffmpeg-9.0.2"
patch -p1 < "$scripts/ass-mask.patch"
./configure --prefix="$tmp" --pkg-config-flags=--static --disable-doc --disable-debug --disable-ffplay --disable-ffprobe \
 --disable-network --disable-autodetect --disable-everything --disable-avdevice \
 --enable-gpl --enable-libx264 --enable-static --disable-shared --enable-videotoolbox --enable-pthreads --enable-libass --enable-zlib --enable-iconv \
 --enable-ffmpeg --enable-demuxer=flv,rawvideo,image2 --enable-protocol=file,pipe \
 --enable-decoder=h264,aac,rawvideo,png --enable-encoder=libx264,h264_videotoolbox,aac,rawvideo,wrapped_avframe \
 --enable-parser=h264,aac,png --enable-bsf=aac_adtstoasc,extract_extradata \
 --enable-muxer=mp4,segment,streamhash,framehash,null,rawvideo \
 --enable-filter=ass,fps,split,select,interleave,format,trim,tpad,metadata,settb,setpts,null,aresample,scale,movie,hstack,crop,overlay,colorchannelmixer,loop,setsar,geq,pad \
 --extra-cflags="-O3 -fno-fast-math -ffp-contract=off"
grep -q '^#define CONFIG_H264_VIDEOTOOLBOX_ENCODER 1' config_components.h
grep -q '^#define CONFIG_ASS_FILTER 1' config_components.h
grep -q '^#define CONFIG_LIBX264_ENCODER 1' config_components.h
make -j6 ffmpeg

# Mixed opacity, edge clipping and odd chroma boundaries. Require every
# decoded component to match before exposing the helper to the local editor.
cat > check.ass <<'ASS'
[Script Info]
ScriptType: v4.00+
PlayResX: 320
PlayResY: 180
[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Helvetica,31,&H5055AACC,&H00FFFFFF,&H80111111,&H80000000,0,0,0,0,100,100,0,0,1,1.5,0,7,0,0,0,1
[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,0:00:02.00,Default,,0,0,0,,{\move(-37,7,221,143)\clip(3,11,307,175)}弹幕 ABC 123
ASS
"$base" -v error -f lavfi -i testsrc2=s=320x180:r=30:d=2 -pix_fmt yuv420p -f rawvideo sample.yuv
compare_frames() {
  "$1" -v error -xerror -f rawvideo -video_size 320x180 -framerate 30 -pixel_format yuv420p \
    -i sample.yuv -vf fps=60,ass=check.ass -pix_fmt yuv420p -c:v rawvideo -f framehash -hash sha256 -
}
compare_frames "$base" > original.frames
compare_frames ./ffmpeg > optimized.frames
cmp original.frames optimized.frames

# Verify the exact YUV output of an animated transparent icon over subtitles.
"$base" -v error -f lavfi -i 'testsrc=size=64x64:rate=1,format=rgba,colorchannelmixer=aa=0.75' -frames:v 1 -c:v png -y gift.png
cat > gift.filter <<'GRAPH'
fps=60,ass=check.ass[base];movie=gift.png:dec_threads=1,split=2[a][b];[a]scale=32:32,format=yuva420p[a1];[b]scale=32:32,format=rgba,colorchannelmixer=aa=0.5,format=yuva420p[b1];[a1][b1]hstack=inputs=2:shortest=1,loop=loop=119:size=1:start=0,settb=expr=1/60,setpts=N,crop=w=32:h=32:x='if(lt(t,1),0,32)':y=0:exact=1[icon];[base][icon]overlay=x=120:y='if(lt(t,1),48,75)':eof_action=repeat:enable='gte(t,0.2)*lt(t,1.8)'
GRAPH
compare_gifts() {
  "$1" -v error -xerror -f rawvideo -video_size 320x180 -framerate 30 -pixel_format yuv420p \
    -i sample.yuv -filter_threads 2 -/filter:v gift.filter -frames:v 120 -pix_fmt yuv420p -c:v rawvideo -f framehash -hash sha256 -
}
compare_gifts "$base" > original-gift.frames
compare_gifts ./ffmpeg > optimized-gift.frames
cmp original-gift.frames optimized-gift.frames

# The helper must emit the measured High@3.2 configuration, including its
# picture-order fields. The application also compares against the actual
# hardware output on every assisted segment before accepting it.
./ffmpeg -v error -xerror -f rawvideo -video_size 320x180 -framerate 30 -pixel_format yuv420p \
  -i sample.yuv -vf 'scale=720:1280,setsar=1,fps=60' -frames:v 120 -an -c:v libx264 \
  -preset veryfast -crf 15 -threads 3 -bf 0 -g 120 -pix_fmt yuv420p -profile:v high -level:v 3.2 \
  -x264-params 'stitchable=1:scenecut=0:ref=1:weightp=0:psy=0:8x8dct=1:cabac=1:chroma-qp-offset=0' \
  -video_track_timescale 60000 -movie_timescale 60000 match.mp4
digest=$("$tools/runtime/ffmpeg/ffprobe" -v error -select_streams v:0 -show_entries stream=extradata_hash \
  -show_data_hash sha256 -of default=nw=1:nk=1 match.mp4)
[[ "$digest" == SHA256:0d28cfc7065c4bc5a666ce7cb22a4e42ba4f4e312ab9c2fc6918e0ece142c32a ]] || exit 1
"$base" -v error -xerror -i match.mp4 -map 0:v:0 -f null -
mkdir "$target"
install -m 700 ffmpeg "$target/pending"
mv "$target/pending" "$target/ffmpeg"
echo "ASS renderer verified at $target/ffmpeg"
