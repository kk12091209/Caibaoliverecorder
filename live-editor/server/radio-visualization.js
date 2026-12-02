// The audio-derived waveform is the clock for every output frame. Geometry
// and avatar colors are rendered once and held as secondary filter inputs.
const still = 'nullsrc=s=208x208:r=15,trim=end_frame=1';
const radius = 'hypot(X-104,Y-104)';
const angle = '(atan2(Y-104,X-104)+PI)*80/(2*PI)';
const background = [16, 33, 63];

function avatarChannel(channel) {
  const disk = (x,y,r) => `lte(hypot(X-${x},Y-${y}),${r})`;
  const face = disk(104,96,15);
  const shoulders = 'lte(pow((X-104)/29,2)+pow((Y-133)/20,2),1)';
  const silhouette = [156,214,237][channel];
  const circle = [42,78,122][channel];
  const border = [111,184,218][channel];
  return `if(lte(${radius},49),if(${face}+${shoulders},${silhouette},${circle}),if(lte(${radius},51),${border},${background[channel]}))`;
}

function radioFilterGraph(avatar) {
  const filters = [
    // 80 sample columns × 20 stereo samples at 24 kHz = 15 frames per second.
    // Both channels contribute independently, including opposite-phase stereo.
    '[0:a:0]aresample=24000,aformat=channel_layouts=stereo,' +
      'showwaves=s=80x82:n=20:mode=cline:scale=sqrt:draw=full:colors=white|white,' +
      'setpts=PTS-STARTPTS,format=gbrp[wave]',
    // remap reads native 16-bit coordinates. An out-of-bounds sample leaves
    // the area between radial bars and the area outside the ring transparent to addition.
    `${still},format=gray16le,geq=lum='if(between(${radius},60,100)*lt(mod(${angle},1),0.74),mod(floor(${angle}),80),65535)'[x]`,
    `${still},format=gray16le,geq=lum='clip(40-(${radius}-60),0,81)'[y]`,
    '[wave][x][y]remap=fill=black,format=gbrp,' +
      "lutrgb=r='val*0.36':g='val*0.73':b='val*0.72'[ring]",
    `${still},format=gbrp,geq=r='${avatarChannel(0)}':g='${avatarChannel(1)}':b='${avatarChannel(2)}'[avatar]`,
    '[ring][avatar]blend=all_mode=addition,format=yuv420p[tile]',
  ];
  if (avatar) {
    filters.push('[1:v:0]scale=98:98:flags=area,format=rgba[photo]',
      '[tile][photo]overlay=x=(W-w)/2:y=(H-h)/2:eof_action=repeat[portrait]');
  }
  filters.push((avatar ? '[portrait]' : '[tile]') +
    'pad=360:640:(ow-iw)/2:(oh-ih)/2:color=0x10213f,scale=720:1280:flags=bilinear,setsar=1[video]');
  return filters.join(';');
}

export function radioVideoArguments({avatar=false}={}) {
  return ['-filter_complex_threads','1','-filter_complex',radioFilterGraph(avatar),
    '-map','[video]','-map','0:a:0',
    '-c:v','libx264','-preset','veryfast','-tune','zerolatency','-threads:v','1',
    '-crf','24','-g','30','-pix_fmt','yuv420p','-c:a','copy',
    // The normalizer treats an AVC sequence end as a route change. Only the
    // incoming stream should decide whether a finished read or a failure is reported.
    '-flvflags','no_duration_filesize+no_sequence_end','-flush_packets','1','-f','flv','pipe:1'];
}
