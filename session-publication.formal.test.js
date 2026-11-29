import test from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import {mkdtemp, mkdir, writeFile, readFile, readlink, readdir, lstat, utimes, rm, symlink} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {randomBytes} from 'node:crypto';
import {
 STALE_AFTER_MS,
 STAGING_PREFIX,
 createStaging,
 publishStaged,
 publicationMode,
 findSessionStaging,
 removeStaleSessionStaging,
 setNoReplaceRenameForTests,
 setBeforeRemovalForTests
} from './session-publication.js';

// ============================================================================
// Part 1: Exhaustive bounded BFS model checker for session_publication.tla
// Verifies all reachable interleavings of 2 concurrent writers + cleaner +
// crashes at every step, in both atomicNoReplace and claim_rename modes.
// ============================================================================

function runBfsModelCheck({atomicMode, externalAttacker = false, maxTime = 4, staleAfter = 2}) {
 const initial = {
  clock: 0,
  nextInode: 1,
  // Each writer: {state, dirIno, ownerMtime, ownerWritten, claimState, claimIno, removedAs, wrapperExists, everPublished}
  writers: [
   {state: 'idle', dirIno: 0, ownerMtime: 0, ownerWritten: false, claimState: 'none', claimIno: 0, removedAs: false, wrapperExists: false, everPublished: false},
   {state: 'idle', dirIno: 0, ownerMtime: 0, ownerWritten: false, claimState: 'none', claimIno: 0, removedAs: false, wrapperExists: false, everPublished: false}
  ],
  dest: {kind: 'absent', ino: 0, owner: -1, payload: null}, // kind: 'absent' | 'empty_claim' | 'external_empty' | 'published'
  cleaner: {phase: 'idle', target: -1, verifiedIno: 0, claimIno: 0}
 };

 const isAlive = w => !['idle', 'done', 'failed', 'crashed'].includes(w.state);
 const isStale = (s, w) => w.wrapperExists && w.ownerWritten && !isAlive(w) && (s.clock - w.ownerMtime) >= staleAfter;

 const checkInvariants = (prev, next, action) => {
  // Inv 1: At most one writer ever succeeds in publishing.
  const pubCount = next.writers.filter(w => w.everPublished).length;
  if (pubCount > 1) return `SinglePublisher violated (${pubCount} publishers) via ${action}`;

  // Inv 2: Once published, destination is never deleted, overwritten, or changed in payload/inode.
  if (prev && prev.dest.kind === 'published') {
   if (next.dest.kind !== 'published' || next.dest.ino !== prev.dest.ino || next.dest.owner !== prev.dest.owner || next.dest.payload !== prev.dest.payload) {
    return `PublishedMonotonic violated via ${action}: ${JSON.stringify(prev.dest)} -> ${JSON.stringify(next.dest)}`;
   }
  }

  // Inv 3: A live writer's staging wrapper is never removed or tombed by the cleaner.
  for (let i = 0; i < next.writers.length; i++) {
   const w = next.writers[i];
   if (isAlive(w) && (!w.wrapperExists || w.removedAs)) {
    return `LiveStagingPreserved violated for writer ${i} via ${action}`;
   }
  }

  // Inv 4: Cleaner never selects a live or non-stale writer.
  if (next.cleaner.phase !== 'idle') {
   const tw = next.writers[next.cleaner.target];
   if (isAlive(tw) || (next.clock - tw.ownerMtime) < staleAfter) {
    return `CleanerOnlyTargetsStale violated for writer ${next.cleaner.target} via ${action}`;
   }
  }

  // Inv 5: External empty directory is never overwritten by a writer (holds in atomicMode; counterexample in claim_rename with external attacker!).
  if (prev && prev.dest.kind === 'external_empty' && next.dest.kind === 'published') {
   return `ExternalEmptyOverwritten via ${action}`;
  }

  return null;
 };

 const clone = s => ({
  clock: s.clock,
  nextInode: s.nextInode,
  writers: s.writers.map(w => ({...w})),
  dest: {...s.dest},
  cleaner: {...s.cleaner}
 });

 const encode = s => JSON.stringify([
  s.clock,
  s.writers.map(w => [w.state, w.dirIno > 0 ? 1 : 0, w.ownerMtime, w.ownerWritten ? 1 : 0, w.claimState, w.claimIno === s.dest.ino && w.claimIno > 0 ? 1 : (w.claimIno > 0 ? 2 : 0), w.removedAs ? 1 : 0, w.wrapperExists ? 1 : 0, w.everPublished ? 1 : 0]),
  [s.dest.kind, s.dest.owner, s.dest.payload],
  [s.cleaner.phase, s.cleaner.target, s.cleaner.verifiedIno > 0 && s.cleaner.target >= 0 && s.cleaner.verifiedIno === s.writers[s.cleaner.target].dirIno ? 1 : 0, s.cleaner.claimIno > 0 && s.cleaner.claimIno === s.dest.ino ? 1 : 0]
 ]);

 const successors = s => {
  const out = [];
  const push = (action, mutator) => {
   const n = clone(s);
   mutator(n);
   out.push({action, state: n});
  };

  if (s.clock < maxTime) push(`Tick(${s.clock + 1})`, n => { n.clock++; });

  for (let i = 0; i < s.writers.length; i++) {
   const w = s.writers[i];
   if (w.state === 'idle') {
    push(`W${i}:CreateStagingDir`, n => {
     n.writers[i].state = 'dir_made';
     n.writers[i].dirIno = n.nextInode++;
     n.writers[i].wrapperExists = true;
    });
   } else if (w.state === 'dir_made') {
    push(`W${i}:WriteOwnerAndStage`, n => {
     n.writers[i].state = 'staged';
     n.writers[i].ownerWritten = true;
     n.writers[i].ownerMtime = n.clock;
    });
   }
   if (isAlive(w) && w.ownerWritten && w.wrapperExists && w.ownerMtime < s.clock) {
    push(`W${i}:Heartbeat`, n => { n.writers[i].ownerMtime = n.clock; });
   }
   if (atomicMode && w.state === 'staged') {
    push(`W${i}:PublishAtomic`, n => {
     if (n.dest.kind === 'absent') {
      n.dest = {kind: 'published', ino: n.nextInode++, owner: i, payload: `session-${i}`};
      n.writers[i].state = 'published';
      n.writers[i].everPublished = true;
     } else {
      n.writers[i].state = 'failed';
     }
    });
   }
   if (!atomicMode && w.state === 'staged') {
    push(`W${i}:RecordClaiming`, n => {
     n.writers[i].state = 'claim_recording';
     n.writers[i].claimState = 'claiming';
    });
   }
   if (!atomicMode && w.state === 'claim_recording') {
    push(`W${i}:MkdirClaim`, n => {
     if (n.dest.kind === 'absent') {
      const ino = n.nextInode++;
      n.dest = {kind: 'empty_claim', ino, owner: -1, payload: null};
      n.writers[i].claimIno = ino;
      n.writers[i].state = 'claimed_dir';
     } else {
      n.writers[i].state = 'failed';
     }
    });
   }
   if (!atomicMode && w.state === 'claimed_dir') {
    push(`W${i}:RecordClaimed`, n => {
     n.writers[i].claimState = 'claimed';
     n.writers[i].state = 'claim_recorded';
    });
   }
   if (!atomicMode && w.state === 'claim_recorded') {
    // Step 1 of publishDirectory: check ours()
    push(`W${i}:CheckClaimOurs`, n => {
     if (n.dest.kind === 'empty_claim' && n.dest.ino === n.writers[i].claimIno) {
      n.writers[i].state = 'ours_verified';
     } else {
      n.writers[i].state = 'failed';
     }
    });
   }
   if (!atomicMode && w.state === 'ours_verified') {
    // Step 2 of publishDirectory: POSIX rename(stage, target) — replaces ANY empty directory!
    push(`W${i}:PosixRenameOverTarget`, n => {
     if (n.dest.kind === 'absent' || n.dest.kind === 'empty_claim' || n.dest.kind === 'external_empty') {
      n.dest = {kind: 'published', ino: n.nextInode++, owner: i, payload: `session-${i}`};
      n.writers[i].state = 'published';
      n.writers[i].everPublished = true;
      n.writers[i].claimState = 'none';
      n.writers[i].claimIno = 0;
     } else {
      n.writers[i].state = 'failed';
     }
    });
   }
   if (w.state === 'published' || w.state === 'failed') {
    push(`W${i}:Release`, n => {
     n.writers[i].state = 'done';
     n.writers[i].ownerWritten = false;
     n.writers[i].wrapperExists = false;
     n.writers[i].claimState = 'none';
     n.writers[i].claimIno = 0;
    });
   }
   if (isAlive(w)) {
    push(`W${i}:Crash`, n => { n.writers[i].state = 'crashed'; });
   }
  }

  // Cleaner transitions
  if (s.cleaner.phase === 'idle') {
   for (let i = 0; i < s.writers.length; i++) {
    if (isStale(s, s.writers[i])) {
     push(`Cleaner:Verify(W${i})`, n => {
      const tw = n.writers[i];
      n.cleaner = {
       phase: 'verified',
       target: i,
       verifiedIno: tw.dirIno,
       claimIno: tw.claimState === 'claimed' && n.dest.kind === 'empty_claim' && n.dest.ino === tw.claimIno ? tw.claimIno : 0
      };
     });
    }
   }
  } else if (s.cleaner.phase === 'verified') {
   const i = s.cleaner.target;
   push(`Cleaner:TombAndCheck(W${i})`, n => {
    const tw = n.writers[i];
    if (tw.wrapperExists && tw.dirIno === n.cleaner.verifiedIno) {
     tw.removedAs = true;
     n.cleaner.phase = 'tombed';
    } else {
     n.cleaner = {phase: 'idle', target: -1, verifiedIno: 0, claimIno: 0};
    }
   });
  } else if (s.cleaner.phase === 'tombed') {
   const i = s.cleaner.target;
   push(`Cleaner:RemoveClaimAndWrapper(W${i})`, n => {
    if (n.cleaner.claimIno !== 0 && n.dest.kind === 'empty_claim' && n.dest.ino === n.cleaner.claimIno) {
     n.dest = {kind: 'absent', ino: 0, owner: -1, payload: null};
    }
    n.writers[i].ownerWritten = false;
    n.writers[i].wrapperExists = false;
    n.writers[i].claimState = 'none';
    n.writers[i].claimIno = 0;
    n.cleaner = {phase: 'idle', target: -1, verifiedIno: 0, claimIno: 0};
   });
  }

  // Optional adversarial external process replacing an empty claim with its own empty dir
  if (externalAttacker && s.dest.kind === 'empty_claim') {
   push('External:SwapEmptyDir', n => {
    n.dest = {kind: 'external_empty', ino: n.nextInode++, owner: -1, payload: null};
   });
  }

  return out;
 };

 const visited = new Set([encode(initial)]);
 const queue = [{state: initial, trace: []}];
 let explored = 0, transitions = 0;

 while (queue.length) {
  const {state, trace} = queue.shift();
  explored++;
  for (const {action, state: next} of successors(state)) {
   transitions++;
   const violation = checkInvariants(state, next, action);
   if (violation) {
    return {ok: false, violation, trace: [...trace, action], explored, transitions};
   }
   const key = encode(next);
   if (!visited.has(key)) {
    visited.add(key);
    queue.push({state: next, trace: [...trace, action]});
   }
  }
 }
 return {ok: true, explored, transitions};
}

test('formal BFS model check: atomicNoReplace mode preserves all safety invariants across all reachable states (even with external swaps)', () => {
 const res = runBfsModelCheck({atomicMode: true, externalAttacker: true, maxTime: 4, staleAfter: 2});
 assert.equal(res.ok, true, `Counterexample found: ${res.violation}\nTrace: ${res.trace?.join(' -> ')}`);
 assert.ok(res.explored > 100, `Expected substantial state space, explored ${res.explored}`);
});

test('formal BFS model check: claim_rename mode preserves all invariants among tool writers, crashes, and stale cleaners', () => {
 const res = runBfsModelCheck({atomicMode: false, externalAttacker: false, maxTime: 3, staleAfter: 2});
 assert.equal(res.ok, true, `Counterexample found: ${res.violation}\nTrace: ${res.trace?.join(' -> ')}`);
 assert.ok(res.explored > 500, `Expected substantial state space, explored ${res.explored}`);
});

test('formal BFS model check: claim_rename mode produces minimal counterexample when external process swaps empty claim before POSIX rename(2)', () => {
 const res = runBfsModelCheck({atomicMode: false, externalAttacker: true, maxTime: 2, staleAfter: 2});
 assert.equal(res.ok, false);
 assert.match(res.violation, /ExternalEmptyOverwritten/);
 // Minimal trace proves the exact TOCTOU window documented in session-publication.js:102-103:
 // CheckClaimOurs -> External:SwapEmptyDir -> PosixRenameOverTarget
 assert.ok(res.trace.includes('External:SwapEmptyDir'));
 assert.equal(res.trace.at(-1).endsWith(':PosixRenameOverTarget'), true);
});

// ============================================================================
// Part 2: Stateful fast-check verification driving REAL session-publication.js
// on disk under random interleavings of concurrent writers, simulated crashes,
// stale-clock shifts, and TOCTOU replacement hooks.
// ============================================================================

test('fast-check stateful model on real session-publication.js verifies mutual exclusion, live protection, and crash recovery', async t => {
 const baseDir = await mkdtemp(path.join(os.tmpdir(), 'sk-pub-formal-'));
 t.after(() => rm(baseDir, {recursive: true, force: true}));

 // Find a guaranteed non-existent PID once for foreign crashed-process simulations.
 let deadPid = 999999;
 while (deadPid > 1000) { try { process.kill(deadPid, 0); deadPid--; } catch (e) { if (e.code === 'ESRCH') break; deadPid--; } }
 // Include host/boot/pidNamespace fields required on Linux (matching hostIdentity() in session-publication.js).
 const linuxHostFields = {};
 if (process.platform === 'linux') {
  try { linuxHostFields.bootId = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim(); } catch {}
  try { linuxHostFields.pidNamespace = await readlink('/proc/self/ns/pid'); } catch {}
 }
 let staleCleanedCount = 0;
 let toctouRejectedCount = 0;

 await fc.assert(
  fc.asyncProperty(
   fc.array(
    fc.oneof(
     fc.record({op: fc.constant('create'), w: fc.integer({min: 0, max: 2})}),
     fc.record({op: fc.constant('publish'), w: fc.integer({min: 0, max: 2})}),
     fc.record({op: fc.constant('release'), w: fc.integer({min: 0, max: 2})}),
     fc.record({op: fc.constant('spawn_foreign_crashed'), withEmptyClaim: fc.boolean()}),
     fc.record({op: fc.constant('clean')}),
     fc.record({op: fc.constant('clean_with_toctou_swap')})
    ),
    {minLength: 6, maxLength: 18}
   ),
   async ops => {
    const runDir = await mkdtemp(path.join(baseDir, 'run-'));
    const targetName = 'ShowSession';
    const target = path.join(runDir, targetName);
    setNoReplaceRenameForTests(null); // Exercise fallback claim_rename path deterministically
    setBeforeRemovalForTests(null);
    const live = new Map(); // w -> staging handle
    let publishedWriter = null;
    let publishedIno = null;
    let publishedPayload = null;

    try {
     for (const step of ops) {
      if (step.op === 'create' && !live.has(step.w)) {
       const st = await createStaging(runDir, targetName);
       await writeFile(path.join(st.stage, 'session.skshow'), `payload-${step.w}`);
       live.set(step.w, st);
      } else if (step.op === 'publish' && live.has(step.w)) {
       const st = live.get(step.w);
       const mode = await publicationMode(st.dir, target);
       try {
        await publishStaged(st, target, mode);
        // Must NEVER overwrite an already-published session!
        assert.equal(publishedWriter, null, 'Second writer unexpectedly succeeded in publishing');
        publishedWriter = step.w;
        publishedPayload = `payload-${step.w}`;
        publishedIno = (await lstat(target)).ino;
       } catch (err) {
        assert.match(err.message, /already exists|changed during publication/i);
       }
      } else if (step.op === 'release' && live.has(step.w)) {
       const st = live.get(step.w);
       await st.release();
       live.delete(step.w);
      } else if (step.op === 'spawn_foreign_crashed') {
       // Create a realistic staging dir left by a dead foreign process (not in this process's `active` set)
       // with owner.json aged past STALE_AFTER_MS and optionally an empty claim directory at `target`.
       const token = randomBytes(16).toString('hex');
       const foreignDir = path.join(runDir, STAGING_PREFIX + token);
       await mkdir(foreignDir, {mode: 0o700});
       await mkdir(path.join(foreignDir, 'work'), {mode: 0o700});
       await mkdir(path.join(foreignDir, 'session'), {mode: 0o700});
       const info = await lstat(foreignDir);
       const ownerPath = path.join(foreignDir, 'owner.json');
       await writeFile(ownerPath, JSON.stringify({
        tool: 'showkontrol-mcp',
        record: 'session-staging',
        format: 1,
        token,
        ino: info.ino,
        destinationName: targetName,
        createdAt: new Date(Date.now() - STALE_AFTER_MS - 30_000).toISOString(),
        pid: deadPid,
        processToken: 'foreign-dead-token',
        uid: process.getuid?.() ?? null,
        host: os.hostname(),
        platform: process.platform,
        ...linuxHostFields
       }) + '\n', {mode: 0o600});
       if (step.withEmptyClaim && publishedWriter === null) {
        try {
         await mkdir(target);
         const claimInfo = await lstat(target);
         await writeFile(path.join(foreignDir, 'claim.json'), JSON.stringify({
          destinationName: targetName,
          state: 'claimed',
          ino: claimInfo.ino
         }) + '\n', {mode: 0o600});
        } catch (e) {
         if (e.code !== 'EEXIST') throw e;
        }
       }
       const oldTime = new Date(Date.now() - STALE_AFTER_MS - 10_000);
       await utimes(ownerPath, oldTime, oldTime);
      } else if (step.op === 'clean' || step.op === 'clean_with_toctou_swap') {
       const found = await findSessionStaging({directory: runDir});
       // Invariant: no live writer in `live` may ever be marked 'stale'!
       for (const st of live.values()) {
        const entry = found.entries.find(e => e.name === st.name);
        if (entry) assert.notEqual(entry.status, 'stale', `Live staging ${st.name} falsely classified as stale`);
       }
       const staleNames = found.entries.filter(e => e.status === 'stale').map(e => e.name);
       if (staleNames.length) {
        if (step.op === 'clean_with_toctou_swap') {
         const victim = path.join(runDir, 'innocent-target');
         await mkdir(victim, {recursive: true});
         await writeFile(path.join(victim, 'keep.txt'), 'sacred');
         let swapped = false;
         setBeforeRemovalForTests(async ({parent, name}) => {
          if (swapped) return;
          swapped = true;
          const p = path.join(parent, name);
          await rm(p, {recursive: true, force: true});
          await symlink(victim, p);
         });
         const res = await removeStaleSessionStaging({directory: runDir, names: [staleNames[0]]});
         setBeforeRemovalForTests(null);
         assert.equal(res.removed.length, 0);
         assert.equal(await readFile(path.join(victim, 'keep.txt'), 'utf8'), 'sacred');
         await rm(victim, {recursive: true, force: true});
         toctouRejectedCount++;
        } else {
         const res = await removeStaleSessionStaging({directory: runDir, names: staleNames});
         staleCleanedCount += res.removed.length;
        }
       }
      }

      // Check published destination monotonicity after EVERY step!
      if (publishedWriter !== null) {
       const st = await lstat(target);
       assert.equal(st.ino, publishedIno);
       assert.equal(await readFile(path.join(target, 'session.skshow'), 'utf8'), publishedPayload);
      }
      // Check every live writer's staging wrapper still exists on disk!
      for (const st of live.values()) {
       const info = await lstat(st.dir);
       assert.equal(info.isDirectory(), true);
      }
     }
    } finally {
     setBeforeRemovalForTests(null);
     setNoReplaceRenameForTests(undefined);
     for (const st of live.values()) {
      await st.release().catch(() => {});
     }
     await rm(runDir, {recursive: true, force: true});
    }
   }
  ),
  {numRuns: 30}
 );

 // Prove the stateful runs actually exercised stale cleanup and TOCTOU symlink-swap defense!
 assert.ok(staleCleanedCount > 0, 'Expected stateful runs to clean at least one stale foreign staging dir');
 assert.ok(toctouRejectedCount > 0, 'Expected stateful runs to exercise TOCTOU symlink-swap defense');
});
