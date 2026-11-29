#!/usr/bin/env node
// Reproducible benchmark for showkontrol-mcp hardening (BEFORE vs AFTER).
// Usage:
//   node scripts/bench-hardening.mjs
//   node scripts/bench-hardening.mjs --json
import {mkdtemp, mkdir, rm, writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import {inspectShow} from '../xml-copy.js';
import {addShowTimelineCuesCopy} from '../batch-cues.js';
import {composeShowCopy} from '../compose-show.js';
import {validateShow} from '../validate-show.js';
import {preflightRppMedia} from '../rpp.js';

const part = (name, text) =>
 `<part name="${name}" md5="${createHash('md5').update(text).digest('hex')}">${Buffer.from(text).toString('base64')}</part>`;

const donorGraph =
 '<graph>' +
 '<node id="n1" type="groupin"><settings/></node>' +
 '<node id="n2" type="trigger"><settings><setting key="trigger.path">cue.active</setting><setting key="trigger.on">State On</setting></settings></node>' +
 '<node id="n3" type="action"><settings><setting key="action.category">Application</setting><setting key="route.router_target">Router_0</setting></settings></node>' +
 '<connection fromNode="n1" fromPin="0" toNode="n2" toPin="0"/>' +
 '<connection fromNode="n2" fromPin="0" toNode="n3" toPin="0"/>' +
 '</graph>';

function buildPatch(routerCount = 20) {
 const nodes = [];
 for (let i = 0; i < routerCount; i++) {
  nodes.push(`<node id="n${1000 + i}" type="router"><settings><setting key="router.name">Router_${i}</setting></settings></node>`);
 }
 return `<showkontrol version="2"><graph>${nodes.join('')}</graph><appSettings/></showkontrol>`;
}

function buildRealisticShow({fillerBytes = 2 * 1024 * 1024, routerCount = 20} = {}) {
 const emptyTimeline = '<sktimeline version="1" name="Empty"><titles/><layers><layer name="Layer 1"/></layers><audio name="Audio 1" follow="0"/></sktimeline>';
 const mainTimeline = '<sktimeline version="1" name="Main"><titles/><layers><layer name="Layer 1"/><layer name="Lights"/></layers><audio name="Audio 1" follow="0"/></sktimeline>';
 const setlist = '<sksetlist version="2" active="0"><set name="Main Set"><entry track="Main"/></set></sksetlist>';
 const filler = 'A'.repeat(fillerBytes);
 return `<skshow>${part('content/Empty.sktl', emptyTimeline)}${part('content/Main.sktl', mainTimeline)}${part('content/Setlist.skls', setlist)}${part('patch.skf', buildPatch(routerCount))}${part('media/filler.bin', filler)}</skshow>`;
}

function buildLargeValidationShow({timelineCount = 15, cuesPerTimeline = 40, routerCount = 20} = {}) {
 let nextNode = 2000;
 const parts = [part('patch.skf', buildPatch(routerCount))];
 const setEntries = [];
 for (let t = 0; t < timelineCount; t++) {
  const cues = [];
  for (let c = 0; c < cuesPerTimeline; c++) {
   const withGraph = c % 5 === 0;
   if (withGraph) {
    const a = `n${nextNode++}`, b = `n${nextNode++}`, d = `n${nextNode++}`;
    const r = `Router_${(t * cuesPerTimeline + c) % routerCount}`;
    cues.push(
     `<cue id="c_${t}_${c}" layer="${c % 2}" startMs="${c * 1000}" lenMs="500" label="Cue ${c}">` +
     `<graph>` +
     `<node id="${a}" type="groupin"><settings/></node>` +
     `<node id="${b}" type="trigger"><settings><setting key="trigger.path">cue.active</setting></settings></node>` +
     `<node id="${d}" type="action"><settings><setting key="route.router_target">${r}</setting></settings></node>` +
     `<connection fromNode="${a}" fromPin="0" toNode="${b}" toPin="0"/>` +
     `<connection fromNode="${b}" fromPin="0" toNode="${d}" toPin="0"/>` +
     `</graph></cue>`
    );
   } else {
    cues.push(`<cue id="c_${t}_${c}" layer="${c % 2}" startMs="${c * 1000}" lenMs="500" label="Cue ${c}"/>`);
   }
  }
  const trackName = `Track_${t}`;
  setEntries.push(`<entry track="${trackName}"/>`);
  const tl = `<sktimeline version="1" name="${trackName}"><layers><layer name="L0"/><layer name="L1"/></layers>${cues.join('')}</sktimeline>`;
  parts.push(part(`content/Track_${t}.sktl`, tl));
 }
 parts.push(part('content/Setlist.skls', `<sksetlist version="2" active="0"><set name="Full">${setEntries.join('')}</set></sksetlist>`));
 return `<skshow>${parts.join('')}</skshow>`;
}

async function bench(label, fn, runs = 3) {
 const samples = [];
 for (let i = 0; i < runs; i++) {
  const t0 = performance.now();
  await fn(i);
  samples.push(performance.now() - t0);
 }
 samples.sort((a, b) => a - b);
 const medianMs = samples[Math.floor(samples.length / 2)];
 return {label, runs, minMs: Number(samples[0].toFixed(2)), medianMs: Number(medianMs.toFixed(2)), maxMs: Number(samples.at(-1).toFixed(2))};
}

async function main() {
 const dir = await mkdtemp(path.join(os.tmpdir(), 'sk-bench-hardening-'));
 const results = {};
 try {
  // 1. batch-cues (60 cues on ~2.7MB show)
  const showFile = path.join(dir, 'show.skshow');
  await writeFile(showFile, buildRealisticShow());
  const showInfo = await inspectShow({file: showFile});
  const cues60 = Array.from({length: 60}, (_, i) => ({
   name: 'content/Main.sktl', layer: i % 2, startMs: i * 1000, lengthMs: 500, label: `Cue ${i}`
  }));
  results.batchCues60 = await bench('addShowTimelineCuesCopy (60 cues, ~2.7MB show)', async run => {
   await addShowTimelineCuesCopy({
    source: showFile,
    destination: path.join(dir, `batch-${run}.skshow`),
    sha256: showInfo.sha256,
    cues: cues60
   });
  }, 3);

  // 2. compose-show (new track + 2 layer ops + 2 audio lanes + 4 clips + 25 donor-graph cues w/ settings + setlist)
  const donorFile = path.join(dir, 'donor.skshow');
  await writeFile(donorFile, `<skshow>${part('content/Donor.sktl', `<sktimeline version="1" name="Donor"><layers><layer name="Layer 1"/></layers><cue id="c1" layer="0" startMs="0" lenMs="40" label="Donor">${donorGraph}</cue></sktimeline>`)}</skshow>`);
  const donorInfo = await inspectShow({file: donorFile});
  const clipBase = {name: 'Stem', file: '/audio/stem.wav', wave: '', grid: '', pps: '315', offsetMs: '0', trimStartMs: '0', trimEndMs: '4000', fadeInMs: '0', fadeOutMs: '0'};
  const composedCues = Array.from({length: 25}, (_, i) => ({
   layer: i % 2, startMs: i * 1000, lengthMs: 250, label: `Composed ${i}`,
   settings: [{nodeId: 'n2', key: 'trigger.path', value: `cue.event.${i}`}]
  }));
  results.composeShow25 = await bench('composeShowCopy (track + layers + audio + 25 graph cues + settings + set)', async run => {
   await composeShowCopy({
    source: showFile,
    destination: path.join(dir, `compose-${run}.skshow`),
    sha256: showInfo.sha256,
    templateName: 'content/Empty.sktl',
    trackName: `Composed_${run}`,
    partName: `content/Composed_${run}.sktl`,
    layerOperations: [{operation: 'append', layerName: 'Layer 1', newName: 'FX'}, {operation: 'rename', layerName: 'FX', newName: 'Lights'}],
    audioLanes: [{laneName: 'Click', follow: true}, {laneName: 'Guide', follow: false}],
    audioClips: [
     {laneName: 'Click', clip: {...clipBase, name: 'Click 1'}},
     {laneName: 'Click', clip: {...clipBase, name: 'Click 2'}},
     {laneName: 'Guide', clip: {...clipBase, name: 'Guide 1'}},
     {laneName: 'Guide', clip: {...clipBase, name: 'Guide 2'}}
    ],
    donor: {file: donorFile, sha256: donorInfo.sha256, name: 'content/Donor.sktl', cueId: 'c1'},
    cues: composedCues,
    set: {name: 'content/Setlist.skls', setName: 'Main Set'}
   });
  }, 3);

  // 3. validateShow (15 timelines x 40 cues = 600 cues, 120 router targets, 20 routers)
  const valFile = path.join(dir, 'validate.skshow');
  await writeFile(valFile, buildLargeValidationShow({timelineCount: 15, cuesPerTimeline: 40, routerCount: 20}));
  results.validateShow600 = await bench('validateShow (15 timelines, 600 cues, 120 router targets)', async () => {
   const out = await validateShow({file: valFile});
   if (out.diagnostics.some(d => d.severity === 'error')) throw Error('Unexpected validation errors in benchmark fixture');
  }, 5);

  // 4. preflightRppMedia (16 distinct files, mock 40ms ffprobe)
  const rppDir = path.join(dir, 'rpp');
  const binDir = path.join(rppDir, 'bin');
  await mkdir(binDir, {recursive: true});
  await writeFile(path.join(binDir, 'ffprobe'), '#!/bin/sh\n/bin/sleep 0.04\nprintf "4.0\\n"\n', {mode: 0o755});
  const mediaItems = [];
  for (let i = 0; i < 16; i++) {
   const f = `track_${i}.wav`;
   await writeFile(path.join(rppDir, f), `wav-${i}`);
   mediaItems.push({file: f, seconds: i * 4, duration: 2});
  }
  const oldPath = process.env.PATH;
  process.env.PATH = binDir;
  try {
   results.preflightRpp16 = await bench('preflightRppMedia (16 files, 40ms probe each)', async () => {
    const out = await preflightRppMedia({
     file: path.join(rppDir, 'show.rpp'),
     mediaTracks: [{name: 'Stems', kind: 'audio', items: mediaItems}],
     probeDurations: true
    });
    if (out.findings.some(f => f.duration.status !== 'known')) throw Error('Unexpected probe failure');
   }, 3);
  } finally {
   process.env.PATH = oldPath;
  }

  if (process.argv.includes('--json')) {
   console.log(JSON.stringify(results, null, 2));
  } else {
   for (const r of Object.values(results)) {
    console.log(`${r.label}: median=${r.medianMs}ms (min=${r.minMs}ms, max=${r.maxMs}ms, n=${r.runs})`);
   }
  }
 } finally {
  await rm(dir, {recursive: true, force: true});
 }
}

main().catch(err => { console.error(err); process.exit(1); });
