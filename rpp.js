// REAPER text project generator. ShowKontrol documents marker, cue, and media import.
// This format does not represent ShowKontrol cue action graphs.
import {writeFile, stat, open} from 'node:fs/promises';
import {constants} from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';

const AUDIO_SOURCES = {'.wav': 'WAVE', '.wave': 'WAVE', '.mp3': 'MP3', '.flac': 'FLAC'};
const VIDEO_EXTENSIONS = new Set(['.mp4', '.mov', '.m4v', '.mkv', '.avi', '.webm', '.mpg', '.mpeg', '.wmv', '.ts', '.mts', '.m2ts', '.ogv', '.flv', '.3gp']);
const PREFLIGHT_CONCURRENCY = 4;
const FADE_EPSILON = 1e-9;

function label(s) {
 if (/[\r\n\0"`]/.test(s)) throw Error('Names cannot contain quotes, backticks, line breaks, or NUL');
 return `"${s}"`;
}
export function renderRpp({markers = [], tracks = [], mediaTracks = [], projectName}) {
 if (!Array.isArray(markers) || !Array.isArray(tracks) || !Array.isArray(mediaTracks) || (!markers.length && !tracks.length && !mediaTracks.length)) throw Error('Provide at least one marker or track');
 const names = new Set();
 if (projectName) label(projectName);
 const lines=['<REAPER_PROJECT 0.1 "7.0" 0'];
 for (const [i,m] of markers.entries()) {
  if (!Number.isFinite(m.seconds) || m.seconds < 0) throw Error('Marker seconds must be non-negative and finite');
  if (typeof m.name !== 'string' || !m.name.trim()) throw Error('Marker name is required');
  const name=label(m.name);
  const key=`${m.seconds}\0${m.name}`; if(names.has(key))throw Error('Duplicate marker time and name'); names.add(key);
  lines.push(`  MARKER ${i+1} ${m.seconds} ${name} 0`);
 }
 for (const track of tracks) {
  if (!track.name || !Array.isArray(track.cues) || !track.cues.length) throw Error('Each track needs a name and at least one cue');
  lines.push('  <TRACK', `    NAME ${label(track.name)}`);
  for (const cue of track.cues) {
   if (!Number.isFinite(cue.seconds) || cue.seconds < 0 || !Number.isFinite(cue.duration) || cue.duration <= 0) throw Error('Cue seconds must be non-negative and duration must be positive');
   if (!cue.name || /[\r\n\0]/.test(cue.name)) throw Error('Cue name is required and must be one line');
   label(cue.name);
   lines.push('    <ITEM', `      POSITION ${cue.seconds}`, `      LENGTH ${cue.duration}`, `      NAME ${label(cue.name)}`, '      <NOTES', `        |${cue.name}`, '      >', '    >');
  }
  lines.push('  >');
 }
 for (const track of mediaTracks) {
  if (typeof track.name !== 'string' || !track.name.trim() || !['audio','video'].includes(track.kind) || !Array.isArray(track.items) || !track.items.length) throw Error('Each media track needs a name, kind, and at least one item');
  lines.push('  <TRACK', `    NAME ${label(track.name)}`);
  if (track.nativeColor !== undefined) {
   if (!Number.isInteger(track.nativeColor) || track.nativeColor < 0 || track.nativeColor > 0x1ffffff) throw Error('Track nativeColor must be an integer from 0 to 33554431');
   lines.push(`    PEAKCOL ${track.nativeColor}`);
  }
  for (const item of track.items) {
   if (!Number.isFinite(item.seconds) || item.seconds < 0 || !Number.isFinite(item.duration) || item.duration <= 0) throw Error('Media item seconds must be non-negative and duration must be positive');
   if (typeof item.file !== 'string' || !item.file.trim()) throw Error('Media item file path is required');
   const offset = item.sourceOffset ?? 0, fadeIn = item.fadeIn ?? 0, fadeOut = item.fadeOut ?? 0, volume = item.takeVolume ?? 1;
   if (![offset,fadeIn,fadeOut,volume].every(n=>Number.isFinite(n) && n>=0)) throw Error('Media offset, fade durations and take volume must be non-negative finite numbers');
   if (fadeIn > item.duration || fadeOut > item.duration || fadeIn + fadeOut > item.duration + FADE_EPSILON * Math.max(1, item.duration)) throw Error('Fade durations must not exceed item duration');
   const ext = path.extname(item.file).toLowerCase();
   let sourceType;
   if (track.kind === 'video') {
    if (!VIDEO_EXTENSIONS.has(ext)) throw Error('Video source must be a supported video format (MP4, MOV, M4V, MKV, AVI, WebM, MPG, WMV, TS, OGV, FLV, or 3GP)');
    sourceType = 'VIDEO';
   } else {
    sourceType = AUDIO_SOURCES[ext];
    if (!sourceType) throw Error('Audio source must be WAV, MP3, or FLAC');
   }
   const takeName=item.name ?? path.basename(item.file);
   if(typeof takeName!=='string'||!takeName.trim())throw Error('Media item name cannot be empty');
   lines.push('    <ITEM', `      POSITION ${item.seconds}`, `      LENGTH ${item.duration}`, '      LOOP 0', `      FADEIN 0 ${fadeIn} 0 1 0 0`, `      FADEOUT 0 ${fadeOut} 0 1 0 0`, `      NAME ${label(takeName)}`, `      VOLPAN 1 0 ${volume} -1`, `      SOFFS ${offset}`, '      PLAYRATE 1 1 0 -1 0 0.0025', `      <SOURCE ${sourceType}`, `        FILE ${label(item.file)}`, '      >', '    >');
  }
  lines.push('  >');
 }
 lines.push('>',''); return lines.join('\n');
}
export async function writeRpp({file, markers = [], tracks = [], mediaTracks = [], projectName}) {
 if (!path.isAbsolute(file) || path.extname(file).toLowerCase()!=='.rpp') throw Error('Use an absolute path ending in .rpp');
 const text=renderRpp({markers,tracks,mediaTracks,projectName});
 await writeFile(file,text,{encoding:'utf8',flag:'wx'});
 const warnings=[];
 if(projectName!==undefined)warnings.push('projectName is not written to the generated REAPER project.');
 if(mediaTracks.some(track=>track.items.some(item=>item.takeVolume!==undefined&&item.takeVolume!==1)))warnings.push('Non-default take volume was not preserved as a clip volume field in one ShowKontrol R27 import test; verify level in the app.');
 return {file,markers:markers.length,tracks:tracks.length,mediaTracks:mediaTracks.length,bytes:Buffer.byteLength(text),...(warnings.length?{warnings}:{}),note:'Import this file in the Cue Editor; it does not contain cue action graphs. One R27 test imported generated WAV and cue items; playback, take volume, other media formats, and action graphs remain unverified.'};
}

// Probe only the descriptor opened and checked here. Allowing only the `fd` protocol stops a playlist or
// manifest from making ffprobe open another file; nested `fd:` URLs other than the bare one are refused.
const PROBE_ARGS = ['-v','error','-protocol_whitelist','fd','-show_entries','format=duration','-of','default=noprint_wrappers=1:nokey=1','-fd','3','-i','fd:'];
const MAX_PROBE_OUTPUT = 16384;
const FD_UNSUPPORTED = /^(?:Failed to set value '3' for option 'fd'|Unrecognized option 'fd'|fd:: Protocol not found)/m;
function probeDuration(fd, timeout) {
 return new Promise(resolve => {
  let child, settled = false;
  const out = [], err = [];
  let outBytes = 0, errBytes = 0;
  const done = result => { if (!settled) { settled = true; clearTimeout(timer); resolve(result); } };
  // Stop the whole process group, so a wrapper script cannot keep running or hold the pipes open.
  const stop = reason => {
   try { if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL'); else child.kill('SIGKILL'); } catch { child.kill('SIGKILL'); }
   child.stdout.destroy(); child.stderr.destroy();
   done({status:'unknown',reason});
  };
  const timer = setTimeout(() => stop('timeout'), timeout);
  try { child = spawn('ffprobe', PROBE_ARGS, {stdio:['ignore','pipe','pipe',fd], detached:process.platform !== 'win32', windowsHide:true}); }
  catch { return done({status:'unknown',reason:'ffprobe_failed'}); }
  child.on('error', error => done(error.code === 'ENOENT' ? {status:'unavailable'} : {status:'unknown',reason:'ffprobe_failed'}));
  child.stdout.on('data', chunk => { outBytes += chunk.length; if (outBytes > MAX_PROBE_OUTPUT) stop('output_too_large'); else out.push(chunk); });
  child.stderr.on('data', chunk => { if (errBytes < MAX_PROBE_OUTPUT) err.push(chunk.subarray(0, MAX_PROBE_OUTPUT - errBytes)); errBytes += chunk.length; });
  child.on('close', code => {
   if (code !== 0) return done({status:'unknown',reason:FD_UNSUPPORTED.test(Buffer.concat(err).toString('utf8')) ? 'fd_input_unsupported' : 'ffprobe_failed'});
   const value = Buffer.concat(out).toString('utf8').trim();
   const duration = Number(value);
   if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(value) || !Number.isFinite(duration) || duration < 0) return done({status:'unknown',reason:'no_duration'});
   done({status:'known',seconds:duration});
  });
 });
}

export async function preflightRppMedia({file, mediaTracks, probeDurations = false}) {
 if (typeof probeDurations !== 'boolean') throw Error('probeDurations must be a boolean');
 if (typeof file !== 'string' || file.length > 4096 || file.includes('\0') || !path.isAbsolute(file) || path.extname(file).toLowerCase() !== '.rpp') throw Error('Use an absolute path ending in .rpp, at most 4096 characters');
 if (!Array.isArray(mediaTracks) || !mediaTracks.length || mediaTracks.length > 100) throw Error('Provide 1 to 100 media tracks');
 let count = 0;
 for (const track of mediaTracks) {
  if (!track || !Array.isArray(track.items)) throw Error('Each media track needs an items array');
  count += track.items.length;
  if (count > 500) throw Error('At most 500 media items are supported');
  if (typeof track.name !== 'string' || track.name.length > 4096) throw Error('Track name must be at most 4096 characters');
  for (const item of track.items) {
   if (!item || typeof item.file !== 'string' || item.file.length > 4096 || (item.name !== undefined && (typeof item.name !== 'string' || item.name.length > 4096))) throw Error('Media item file and name must be strings of at most 4096 characters');
  }
 }
 renderRpp({mediaTracks});

 // Collect items in exact output order; open and verify every path with bounded concurrency,
 // deduplicating only the ffprobe duration probe by opened (dev, ino) identity.
 const entries = [];
 const baseDir = path.dirname(file);
 for (const [trackIndex, track] of mediaTracks.entries()) {
  for (const [itemIndex, item] of track.items.entries()) {
   // Do not normalize `..`: the filesystem must traverse any preceding symlink first.
   const checkedPath = path.isAbsolute(item.file) ? item.file : baseDir + path.sep + item.file;
   entries.push({trackIndex, itemIndex, item, checkedPath, status: null, errorCode: undefined, duration: {status: probeDurations ? 'not_checked' : 'disabled'}, durationPromise: null});
  }
 }

 const deadline = performance.now() + 5000;
 let ffprobeUnavailable = false;
 const durationPromises = new Map();
 let nextEntry = 0;
 const checkEntry = async entry => {
  let handle, identity;
  try {
   const info = await stat(entry.checkedPath, {bigint: true}); // Follows symlinks, including their errors.
   if (!info.isFile()) {
    entry.status = 'not_regular_file';
   } else {
    // O_NONBLOCK: a FIFO swapped in after stat must not block the open; fstat below rejects it.
    handle = await open(entry.checkedPath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const opened = await handle.stat({bigint: true});
    if (opened.isFile() && opened.dev === info.dev && opened.ino === info.ino) {
     entry.status = 'readable';
     identity = `${opened.dev}:${opened.ino}`;
    } else {
     entry.status = 'changed_during_check';
    }
   }
  } catch (error) {
   entry.errorCode = typeof error.code === 'string' ? error.code : 'UNKNOWN';
   entry.status = entry.errorCode === 'ENOENT' || entry.errorCode === 'ENOTDIR' ? 'not_found_at_checked_path' : 'check_failed';
  }
  try {
   if (probeDurations && entry.status === 'readable') {
    // The same file reached by several paths is probed once; concurrent aliases share the in-flight probe without holding an fd or worker slot.
    if (durationPromises.has(identity)) {
     entry.durationPromise = durationPromises.get(identity);
    } else if (ffprobeUnavailable) {
     entry.duration = {status: 'unavailable'};
    } else {
     const remaining = Math.floor(deadline - performance.now());
     if (remaining > 0) {
      let resolveShared;
      const shared = new Promise(resolve => { resolveShared = resolve; });
      durationPromises.set(identity, shared);
      entry.durationPromise = shared;
      const probed = await probeDuration(handle.fd, remaining);
      if (probed.status === 'unavailable') ffprobeUnavailable = true;
      resolveShared(probed);
     }
    }
   }
  } finally {
   await handle?.close();
  }
 };
 await Promise.all(Array.from({length: Math.min(PREFLIGHT_CONCURRENCY, entries.length)}, async () => {
  while (nextEntry < entries.length) await checkEntry(entries[nextEntry++]);
 }));

 const findings = [];
 for (const {trackIndex, itemIndex, item, checkedPath, status, errorCode, duration: baseDuration, durationPromise} of entries) {
  const duration = durationPromise ? {...await durationPromise} : {...baseDuration};
  if (duration.status === 'known') duration.exceedsSource = (item.sourceOffset ?? 0) + item.duration > duration.seconds;
  findings.push({trackIndex, itemIndex, file: item.file, checkedPath, status, ...(errorCode ? {errorCode} : {}), duration});
 }

 return {file,findings,limitations:['Only the exact absolute path or path relative to the intended RPP directory was checked on this computer. ShowKontrol may search additional locations.','Readable means the file opened for reading at the time of the call; this can change. Symlinks are followed.','Duration is optional and depends on ffprobe reading the opened file through a descriptor (ffprobe with the fd protocol). ffprobe may open no other file, so a playlist or manifest that names other media reports an unknown duration. Unknown or unavailable duration does not indicate whether the item fits. Media format, codec, and import into ShowKontrol are not verified.']};
}
