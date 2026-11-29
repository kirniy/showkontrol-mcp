import test from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import {mkdtemp, writeFile, readFile, rm} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import {
 inspectShow,
 readShowSnapshot,
 readShowPart,
 editShowPart,
 openShowTransaction,
 replacePartChecksum
} from './xml-copy.js';
import {parseTimeline, moveAudioLaneXml} from './timeline.js';
import {parseSetlist, editShowSetlistCopy} from './setlist.js';
import {copyCueGraphsInShow} from './batch-graphs.js';
import {composeShowCopy} from './compose-show.js';
import {validateShow} from './validate-show.js';
import {renderRpp} from './rpp.js';

const md5Of = buf => createHash('md5').update(buf).digest('hex');
const makePart = (name, content, extraAttrs = '') => {
 const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
 return `<part name="${name}"${extraAttrs} md5="${md5Of(buf)}">${buf.toString('base64')}</part>`;
};

// Safe ASCII identifier generator for XML names/labels
const safeIdent = (minLength = 1, maxLength = 12) =>
 fc.stringMatching(new RegExp(`^[A-Za-z][A-Za-z0-9_-]{${minLength - 1},${maxLength - 1}}$`));

// ============================================================================
// Property (a): XML byte-preservation & MD5 integrity
// Arbitrary edits to part P leave all parts Q != P byte-identical (both raw
// wrapper substring and decoded bytes) and all MD5 checksums valid, even when
// <part> carries adversarial attributes containing `md5="..."`.
// ============================================================================
test('property (a): XML byte-preservation & MD5 integrity across editShowPart and ShowTransaction', async t => {
 const baseDir = await mkdtemp(path.join(os.tmpdir(), 'sk-prop-xml-'));
 t.after(() => rm(baseDir, {recursive: true, force: true}));

 const partSpecArb = fc.record({
  untouchedXml: fc.array(
   fc.record({
    name: safeIdent(2, 10).map(s => `content/${s}.sktl`),
    payload: fc.stringMatching(/^[A-Za-z0-9 _.-]{1,40}$/)
   }),
   {minLength: 1, maxLength: 4}
  ),
  untouchedBin: fc.uint8Array({minLength: 1, maxLength: 128}),
  targetBefore: fc.stringMatching(/^[A-Za-z0-9_-]{3,20}$/),
  targetAfter: fc.stringMatching(/^[A-Za-z0-9_-]{3,20}$/),
  decoyMd5: fc.stringMatching(/^[0-9a-f]{32}$/),
  useTx: fc.boolean()
 }).filter(spec => {
  const names = spec.untouchedXml.map(u => u.name.toLowerCase());
  return new Set(names).size === names.length && !names.includes('content/target.sktl');
 });

 await fc.assert(
  fc.asyncProperty(partSpecArb, async spec => {
   const dir = await mkdtemp(path.join(baseDir, 'case-'));
   try {
    const src = path.join(dir, 'in.skshow');
    const dst = path.join(dir, 'out.skshow');
    const decoyAttr = ` note=" md5='${spec.decoyMd5}'"`;
    const targetXml = `<sktimeline version="1" name="Target"><layers><layer name="${spec.targetBefore}"/></layers></sktimeline>`;
    const targetPart = makePart('content/Target.sktl', targetXml, decoyAttr);
    const otherParts = spec.untouchedXml.map(u => makePart(u.name, `<sktimeline version="1" name="${u.payload}"/>`));
    const binPart = makePart('media/blob.bin', Buffer.from(spec.untouchedBin));
    const comment = `<!-- keep-me ${spec.decoyMd5} -->`;
    const wrapper = `<skshow>${comment}${otherParts.join('')}${targetPart}${binPart}</skshow>`;
    await writeFile(src, wrapper);

    const beforeSnap = await readShowSnapshot({file: src});
    const newTargetXml = `<sktimeline version="1" name="Target"><layers><layer name="${spec.targetAfter}"/></layers></sktimeline>`;

    if (spec.useTx) {
     const tx = await openShowTransaction({source: src, sha256: beforeSnap.sha256});
     tx.setPartText('content/Target.sktl', newTargetXml);
     await tx.commit({destination: dst});
    } else {
     await editShowPart({
      source: src,
      destination: dst,
      sha256: beforeSnap.sha256,
      name: 'content/Target.sktl',
      edits: [{find: `name="${spec.targetBefore}"`, replace: `name="${spec.targetAfter}"`}]
     });
    }

    const outRaw = await readFile(dst, 'utf8');
    const afterSnap = await readShowSnapshot({file: dst});

    // All parts have valid MD5 checksums.
    assert.equal(afterSnap.parts.every(p => p.valid), true);
    assert.equal(afterSnap.parts.length, beforeSnap.parts.length);
    // Edited part has exact new XML content.
    assert.equal((await readShowPart({file: dst, name: 'content/Target.sktl'})).text, newTargetXml);
    // Adversarial attribute containing `md5='...'` and comment survived verbatim!
    assert.ok(outRaw.includes(decoyAttr));
    assert.ok(outRaw.includes(comment));
    // Every untouched part Q != P is byte-identical in decoded bytes AND raw wrapper substring!
    for (const rawOther of [...otherParts, binPart]) {
     assert.ok(outRaw.includes(rawOther), 'Untouched part raw XML changed');
    }
    for (const oldPart of beforeSnap.parts) {
     if (oldPart.name === 'content/Target.sktl') continue;
     const nextPart = afterSnap.parts.find(p => p.name === oldPart.name);
     assert.ok(nextPart);
     assert.equal(nextPart.md5, oldPart.md5);
     assert.equal(nextPart.bytes.equals(oldPart.bytes), true);
    }
    // Source file untouched on disk.
    assert.equal(await readFile(src, 'utf8'), wrapper);
   } finally {
    await rm(dir, {recursive: true, force: true});
   }
  }),
  {numRuns: 25}
 );
});

test('property (a2): replacePartChecksum never corrupts unrelated attributes containing md5="..."', () => {
 fc.assert(
  fc.property(
   fc.stringMatching(/^[0-9a-f]{32}$/),
   fc.stringMatching(/^[0-9a-f]{32}$/),
   fc.stringMatching(/^[0-9a-f]{32}$/),
   safeIdent(2, 10),
   (oldMd5, newMd5, decoyMd5, partName) => {
    const attrs = ` name="${partName}" data-note=" md5='${decoyMd5}' md5=&quot;${decoyMd5}&quot;" md5="${oldMd5}"`;
    const updated = replacePartChecksum(attrs, newMd5, partName);
    assert.ok(updated.includes(`data-note=" md5='${decoyMd5}' md5=&quot;${decoyMd5}&quot;"`));
    assert.ok(updated.includes(`md5="${newMd5}"`));
   }
  ),
  {numRuns: 100}
 );
});

// ============================================================================
// Property (b): Graph ID remapping disjointness & graph-ref validity
// across .skf / .sktl / .sksc / .skpr
// ============================================================================
test('property (b): graph ID remapping produces disjoint IDs across .skf/.sktl/.sksc/.skpr and valid wires', async t => {
 const baseDir = await mkdtemp(path.join(os.tmpdir(), 'sk-prop-graph-'));
 t.after(() => rm(baseDir, {recursive: true, force: true}));

 const graphCaseArb = fc.record({
  patchIds: fc.uniqueArray(fc.integer({min: 1, max: 500}), {minLength: 1, maxLength: 4}),
  sceneIds: fc.uniqueArray(fc.integer({min: 501, max: 1000}), {minLength: 1, maxLength: 3}),
  programIds: fc.uniqueArray(fc.integer({min: 1001, max: 1500}), {minLength: 1, maxLength: 3}),
  donorIds: fc.uniqueArray(fc.integer({min: 1, max: 300}), {minLength: 3, maxLength: 3}),
  copyCount: fc.integer({min: 1, max: 4})
 });

 await fc.assert(
  fc.asyncProperty(graphCaseArb, async cfg => {
   const dir = await mkdtemp(path.join(baseDir, 'g-'));
   try {
    const src = path.join(dir, 'show.skshow');
    const donor = path.join(dir, 'donor.skshow');
    const dst = path.join(dir, 'out.skshow');

    const patchNodes = cfg.patchIds.map((id, idx) =>
     idx === 0
      ? `<node id="n${id}" type="router"><settings><setting key="router.name">MainBus</setting></settings></node>`
      : `<node id="n${id}" type="action"><settings/></node>`
    ).join('');
    const patchXml = `<showkontrol version="2"><graph>${patchNodes}</graph><appSettings/></showkontrol>`;
    const sceneXml = `<scene><graph>${cfg.sceneIds.map(id => `<node id="n${id}" type="action"/>`).join('')}</graph></scene>`;
    const progXml = `<skprogram version="1"><item start="0" name="Item" notes=""><graph>${cfg.programIds.map(id => `<node id="n${id}" type="action"/>`).join('')}</graph></item></skprogram>`;
    const targetCues = Array.from({length: cfg.copyCount}, (_, i) => `<cue id="tc${i}" layer="0" startMs="${i * 100}" lenMs="50" label="T${i}"/>`).join('');
    const trackXml = `<sktimeline version="1" name="Track"><layers><layer name="L"/></layers>${targetCues}</sktimeline>`;

    const [d0, d1, d2] = cfg.donorIds.map(n => `n${n}`);
    const donorXml = `<sktimeline version="1" name="Donor"><layers><layer name="L"/></layers><cue id="dc" layer="0" startMs="0" lenMs="50" label="D"><graph><node id="${d0}" type="groupin"><settings/></node><node id="${d1}" type="trigger"><settings><setting key="trigger.path">cue.active</setting></settings></node><node id="${d2}" type="action"><settings><setting key="route.router_target">MainBus</setting></settings></node><connection fromNode="${d0}" fromPin="0" toNode="${d1}" toPin="0"/><connection fromNode="${d1}" fromPin="0" toNode="${d2}" toPin="0"/></graph></cue></sktimeline>`;

    await writeFile(src, `<skshow>${makePart('patch.skf', patchXml)}${makePart('content/Track.sktl', trackXml)}${makePart('content/Scene.sksc', sceneXml)}${makePart('content/Program.skpr', progXml)}</skshow>`);
    await writeFile(donor, `<skshow>${makePart('content/Donor.sktl', donorXml)}</skshow>`);

    const srcInfo = await inspectShow({file: src});
    const donorInfo = await inspectShow({file: donor});
    const copies = Array.from({length: cfg.copyCount}, (_, i) => ({
     name: 'content/Track.sktl',
     sourceName: 'content/Donor.sktl',
     sourceCueId: 'dc',
     targetCueId: `tc${i}`,
     template: donor,
     templateSha256: donorInfo.sha256
    }));

    const res = await copyCueGraphsInShow({source: src, destination: dst, sha256: srcInfo.sha256, copies});

    const preExisting = new Set([
     ...cfg.patchIds.map(n => `n${n}`),
     ...cfg.sceneIds.map(n => `n${n}`),
     ...cfg.programIds.map(n => `n${n}`)
    ]);
    const allNew = [];
    for (const c of res.copies) {
     const mapped = Object.values(c.idMap);
     assert.equal(mapped.length, 3);
     for (const id of mapped) {
      assert.equal(preExisting.has(id), false, `Allocated ID ${id} collided with existing show ID`);
      allNew.push(id);
     }
    }
    // Pairwise disjoint across all copies in the batch!
    assert.equal(new Set(allNew).size, allNew.length);

    // Full show validation must report zero structural errors.
    const validation = await validateShow({file: dst});
    const errors = validation.diagnostics.filter(d => d.severity === 'error');
    assert.deepEqual(errors, []);
   } finally {
    await rm(dir, {recursive: true, force: true});
   }
  }),
  {numRuns: 20}
 );
});

// ============================================================================
// Property (c): Lane & Set reorder invertibility
// move(i -> j) followed by move(j -> i) restores exact order, clip counts,
// active set, and original XML bytes.
// ============================================================================
test('property (c1): audio lane move(i->j) then move(j->i) is invertible and preserves clip counts', () => {
 const laneCaseArb = fc.array(
  fc.record({
   name: safeIdent(2, 10),
   follow: fc.boolean(),
   clipCount: fc.integer({min: 0, max: 3})
  }),
  {minLength: 2, maxLength: 6}
 ).filter(arr => new Set(arr.map(x => x.name)).size === arr.length && arr.every(x => x.name !== 'Audio 1'))
  .chain(extra => {
   const total = extra.length + 1; // +1 for locked lane 0 ("Audio 1")
   return fc.record({
    extra: fc.constant(extra),
    i: fc.integer({min: 1, max: total - 1}),
    j: fc.integer({min: 1, max: total - 1})
   }).filter(({i, j}) => i !== j);
  });

 fc.assert(
  fc.property(laneCaseArb, ({extra, i, j}) => {
   const lanes = [{name: 'Audio 1', follow: false, clipCount: 1}, ...extra];
   const laneXml = lanes.map((l, idx) => {
    const clips = Array.from({length: l.clipCount}, (_, c) =>
     `<clip name="C${idx}_${c}" file="/a/${idx}_${c}.wav" wave="" grid="" pps="315" offsetMs="0" trimStartMs="0" trimEndMs="1000" fadeInMs="0" fadeOutMs="0"/>`
    ).join('');
    return clips ? `<audio name="${l.name}" follow="${l.follow ? '1' : '0'}">${clips}</audio>` : `<audio name="${l.name}" follow="${l.follow ? '1' : '0'}"/>`;
   }).join('\n  ');
   const xml = `<sktimeline version="1" name="Song"><layers><layer name="L"/></layers>\n  ${laneXml}\n</sktimeline>`;
   const before = parseTimeline(xml);

   const moved = moveAudioLaneXml(xml, {audioIndex: i, laneName: lanes[i].name, toIndex: j});
   const afterFirst = parseTimeline(moved.modified);
   // Total clip count preserved and moved lane kept its exact clip count!
   assert.equal(afterFirst.audioClips.length, before.audioClips.length);
   assert.equal(afterFirst.audio[j].name, lanes[i].name);
   assert.equal(
    afterFirst.audioClips.filter(c => c.audioIndex === j).length,
    lanes[i].clipCount
   );

   const restored = moveAudioLaneXml(moved.modified, {audioIndex: j, laneName: lanes[i].name, toIndex: i});
   assert.equal(restored.modified, xml);
   assert.deepEqual(parseTimeline(restored.modified), before);
  }),
  {numRuns: 60}
 );
});

test('property (c2): setlist move_set(i->j) then move_set(j->i) is invertible and preserves active set', async t => {
 const baseDir = await mkdtemp(path.join(os.tmpdir(), 'sk-prop-setlist-'));
 t.after(() => rm(baseDir, {recursive: true, force: true}));

 const setCaseArb = fc.uniqueArray(safeIdent(2, 10), {minLength: 2, maxLength: 6})
  .chain(setNames => fc.record({
   setNames: fc.constant(setNames),
   active: fc.integer({min: 0, max: setNames.length - 1}),
   i: fc.integer({min: 0, max: setNames.length - 1}),
   j: fc.integer({min: 0, max: setNames.length - 1}),
   trackCounts: fc.array(fc.integer({min: 0, max: 3}), {minLength: setNames.length, maxLength: setNames.length})
  }).filter(({i, j}) => i !== j));

 await fc.assert(
  fc.asyncProperty(setCaseArb, async ({setNames, active, i, j, trackCounts}) => {
   const dir = await mkdtemp(path.join(baseDir, 's-'));
   try {
    const s0 = path.join(dir, 's0.skshow');
    const s1 = path.join(dir, 's1.skshow');
    const s2 = path.join(dir, 's2.skshow');
    const setsXml = setNames.map((name, idx) => {
     const entries = Array.from({length: trackCounts[idx]}, (_, k) => `<entry track="T_${idx}_${k}"/>`).join('');
     return `<set name="${name}">${entries}</set>`;
    }).join('\n  ');
    const setlistXml = `<sksetlist version="2" active="${active}">\n  ${setsXml}\n</sksetlist>`;
    await writeFile(s0, `<skshow>${makePart('content/Set.skls', setlistXml)}</skshow>`);

    const info0 = await inspectShow({file: s0});
    const r1 = await editShowSetlistCopy({source: s0, destination: s1, sha256: info0.sha256, name: 'content/Set.skls', operation: 'move_set', setName: setNames[i], toIndex: j});
    const midXml = (await readShowPart({file: s1, name: 'content/Set.skls'})).text;
    const midSets = parseSetlist(midXml);
    assert.equal(midSets[j].name, setNames[i]);
    assert.equal(midSets[r1.move.active.after].name, setNames[active]);

    const r2 = await editShowSetlistCopy({source: s1, destination: s2, sha256: r1.sha256, name: 'content/Set.skls', operation: 'move_set', setName: setNames[i], toIndex: i});
    const finalXml = (await readShowPart({file: s2, name: 'content/Set.skls'})).text;
    assert.equal(r2.move.active.after, active);
    assert.equal(finalXml, setlistXml);
   } finally {
    await rm(dir, {recursive: true, force: true});
   }
  }),
  {numRuns: 25}
 );
});

// ============================================================================
// Property (d): .rpp generation escaping, fade bounds & video extension checks
// ============================================================================
test('property (d): renderRpp enforces fadeIn + fadeOut <= duration, escaping, and video extensions', () => {
 const safeName = fc.stringMatching(/^[A-Za-z0-9 _.-]{1,24}$/).filter(s => s.trim().length > 0);
 const audioExt = fc.constantFrom('.wav', '.wave', '.mp3', '.flac', '.WAV', '.MP3');
 const videoExt = fc.constantFrom('.mp4', '.mov', '.m4v', '.mkv', '.avi', '.webm', '.MP4');
 const badVideoExt = fc.constantFrom('.m3u8', '.txt', '.sh', '.wav', '.exe', '.json', '');

 // Valid media items always render cleanly with no unescaped quotes/NUL/broken lines
 fc.assert(
  fc.property(
   fc.constantFrom('audio', 'video'),
   safeName,
   safeName,
   fc.double({min: 0, max: 3600, noNaN: true}),
   fc.double({min: 0.01, max: 600, noNaN: true}),
   fc.double({min: 0, max: 1, noNaN: true}),
   fc.double({min: 0, max: 1, noNaN: true}),
   audioExt,
   videoExt,
   (kind, trackName, baseName, seconds, duration, f1, f2, aExt, vExt) => {
    const ext = kind === 'audio' ? aExt : vExt;
    // Scale f1, f2 so fadeIn + fadeOut <= duration
    const sum = f1 + f2;
    const scale = sum > 1 ? 1 / sum : 1;
    const fadeIn = duration * f1 * scale * 0.999999;
    const fadeOut = duration * f2 * scale * 0.999999;
    const out = renderRpp({
     mediaTracks: [{
      name: trackName,
      kind,
      items: [{file: `${baseName}${ext}`, seconds, duration, fadeIn, fadeOut}]
     }]
    });
    assert.equal(out.includes('\0'), false);
    assert.ok(out.startsWith('<REAPER_PROJECT 0.1 "7.0" 0\n'));
    assert.ok(out.endsWith('>\n'));
    // Every NAME / FILE line must have balanced double quotes and no inner quotes or newlines.
    for (const line of out.split('\n')) {
     const m = line.match(/^\s*(?:NAME|FILE)\s+(.*)$/);
     if (m) {
      assert.match(m[1], /^"[^"\r\n\0`]+"$/);
     }
    }
   }
  ),
  {numRuns: 100}
 );

 // Whenever fadeIn + fadeOut > duration, renderRpp MUST reject!
 fc.assert(
  fc.property(
   fc.double({min: 0.1, max: 100, noNaN: true}),
   fc.double({min: 0.51, max: 0.99, noNaN: true}),
   fc.double({min: 0.51, max: 0.99, noNaN: true}),
   (duration, r1, r2) => {
    const fadeIn = duration * r1;
    const fadeOut = duration * r2;
    fc.pre(fadeIn <= duration && fadeOut <= duration && fadeIn + fadeOut > duration);
    assert.throws(
     () => renderRpp({mediaTracks: [{name: 'Audio', kind: 'audio', items: [{file: 'a.wav', seconds: 0, duration, fadeIn, fadeOut}]}]}),
     /Fade durations/
    );
   }
  ),
  {numRuns: 100}
 );

 // Forbidden characters (", `, \r, \n, \0) in names MUST always be rejected!
 fc.assert(
  fc.property(
   fc.constantFrom('"', '`', '\r', '\n', '\0'),
   safeName,
   (badChar, prefix) => {
    assert.throws(
     () => renderRpp({markers: [{seconds: 0, name: `${prefix}${badChar}x`}]}),
     /Names cannot contain/
    );
   }
  ),
  {numRuns: 50}
 );

 // Disallowed video extensions MUST always be rejected!
 fc.assert(
  fc.property(safeName, badVideoExt, (baseName, ext) => {
   assert.throws(
    () => renderRpp({mediaTracks: [{name: 'Video', kind: 'video', items: [{file: `${baseName}${ext}`, seconds: 0, duration: 1}]}]}),
    /Video source/
   );
  }),
  {numRuns: 50}
 );
});

// ============================================================================
// Property (e): composeShowCopy rejects duplicate laneName collisions
// ============================================================================
test('property (e): composeShowCopy rejects duplicate audioLanes laneName instead of routing to first lane', async t => {
 const baseDir = await mkdtemp(path.join(os.tmpdir(), 'sk-prop-lane-dup-'));
 t.after(() => rm(baseDir, {recursive: true, force: true}));
 const src = path.join(baseDir, 'in.skshow');
 const xml = `<skshow>${makePart('content/A.sktl', '<sktimeline version="1" name="A"><layers><layer name="L"/></layers><audio name="Audio 1" follow="0"/></sktimeline>')}${makePart('patch.skf', '<showkontrol version="2"><graph/><appSettings/></showkontrol>')}</skshow>`;
 await writeFile(src, xml);
 const info = await inspectShow({file: src});
 const clip = {name: 'Tone', file: '/tone.wav', wave: '', grid: '', pps: '315', offsetMs: '0', trimStartMs: '0', trimEndMs: '1000', fadeInMs: '0', fadeOutMs: '0'};

 await fc.assert(
  fc.asyncProperty(safeIdent(2, 10).filter(n => n !== 'Audio 1'), async dupName => {
   const dst = path.join(baseDir, `out-${dupName}.skshow`);
   await assert.rejects(
    composeShowCopy({
     source: src,
     destination: dst,
     sha256: info.sha256,
     existingPartName: 'content/A.sktl',
     audioLanes: [{laneName: dupName, follow: false}, {laneName: dupName, follow: true}],
     audioClips: [{laneName: dupName, clip}]
    }),
    /Duplicate audio lane name/
   );
   await assert.rejects(readFile(dst), {code: 'ENOENT'});
  }),
  {numRuns: 15}
 );
});
