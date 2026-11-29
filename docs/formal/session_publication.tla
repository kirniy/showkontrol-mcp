------------------------ MODULE session_publication ------------------------
(*
 * Formal TLA+ model of showkontrol-mcp's session publication protocol
 * (session-publication.js):
 *   - Owner-recorded staging wrappers (.showkontrol-session-staging-<token>)
 *   - Atomic no-replace rename mode (renamex_np RENAME_EXCL / renameat2 RENAME_NOREPLACE)
 *   - Fallback claim-and-rename mode (mkdir claim + claim.json + rename)
 *   - Heartbeat liveness updates vs STALE_AFTER_MS expiry
 *   - Stale staging discovery & tomb-rename cleanup with inode re-verification
 *   - Crash interleavings at every intermediate step
 *)
EXTENDS Naturals, FiniteSets, Sequences

CONSTANTS
  Writers,          \* Finite set of writer process IDs, e.g. {"w1", "w2"}
  HeartbeatPeriod,  \* e.g. 1 tick
  StaleAfter,       \* e.g. 3 ticks (> HeartbeatPeriod)
  AtomicMode,       \* BOOLEAN: TRUE = atomic no-replace rename, FALSE = claim+rename
  MaxTime           \* Bound on discrete clock for finite-state TLC / BFS checking

VARIABLES
  clock,            \* Discrete time in 0..MaxTime
  nextInode,        \* Monotonic inode allocator
  \* Per-writer control state:
  \*   "idle" | "dir_made" | "owner_written" | "staged" |
  \*   "claim_recording" | "claimed_dir" | "claim_recorded" | "ours_verified" |
  \*   "published" | "done" | "failed" | "crashed"
  wState,
  wDirIno,          \* Inode of writer's staging wrapper (0 if none)
  wOwnerMtime,      \* Last heartbeat/write timestamp of owner.json
  wOwnerWritten,    \* TRUE iff owner.json currently exists in wrapper
  wClaimState,      \* "none" | "claiming" | "claimed"
  wClaimIno,        \* Recorded inode in claim.json (0 if none)
  wRemovedAs,       \* TRUE iff moved to .removing-<rand> tomb by cleaner
  wWrapperExists,   \* TRUE iff staging directory still exists on disk
  \* Destination directory state:
  \*   destKind \in {"absent", "empty_claim", "published"}
  destKind,
  destIno,          \* Current inode at destination (0 if absent)
  destOwner,        \* Writer that published destination ("none" until published)
  \* Ghost history variables recording the first published session identity:
  firstPublishedOwner,
  firstPublishedIno,
  \* Cleaner state (models verify -> tomb rename -> rmdir claim -> remove wrapper):
  cTarget,          \* Writer currently selected by cleaner ("none" or in Writers)
  cVerifiedIno,     \* Wrapper inode captured by assess()
  cClaimIno,        \* Empty claim inode captured by assess() (0 if none)
  cPhase            \* "idle" | "verified" | "tombed"

vars == <<clock, nextInode, wState, wDirIno, wOwnerMtime, wOwnerWritten,
          wClaimState, wClaimIno, wRemovedAs, wWrapperExists,
          destKind, destIno, destOwner, firstPublishedOwner, firstPublishedIno,
          cTarget, cVerifiedIno, cClaimIno, cPhase>>

IsAlive(w) == wState[w] \notin {"idle", "done", "failed", "crashed"}
IsStale(w) ==
  /\ wWrapperExists[w]
  /\ wOwnerWritten[w]
  /\ ~IsAlive(w)
  /\ (clock - wOwnerMtime[w]) >= StaleAfter

Init ==
  /\ clock = 0
  /\ nextInode = 1
  /\ wState = [w \in Writers |-> "idle"]
  /\ wDirIno = [w \in Writers |-> 0]
  /\ wOwnerMtime = [w \in Writers |-> 0]
  /\ wOwnerWritten = [w \in Writers |-> FALSE]
  /\ wClaimState = [w \in Writers |-> "none"]
  /\ wClaimIno = [w \in Writers |-> 0]
  /\ wRemovedAs = [w \in Writers |-> FALSE]
  /\ wWrapperExists = [w \in Writers |-> FALSE]
  /\ destKind = "absent"
  /\ destIno = 0
  /\ destOwner = "none"
  /\ firstPublishedOwner = "none"
  /\ firstPublishedIno = 0
  /\ cTarget = "none"
  /\ cVerifiedIno = 0
  /\ cClaimIno = 0
  /\ cPhase = "idle"

\* --- Writer actions --------------------------------------------------------

CreateStagingDir(w) ==
  /\ wState[w] = "idle"
  /\ wState' = [wState EXCEPT ![w] = "dir_made"]
  /\ wDirIno' = [wDirIno EXCEPT ![w] = nextInode]
  /\ wWrapperExists' = [wWrapperExists EXCEPT ![w] = TRUE]
  /\ nextInode' = nextInode + 1
  /\ UNCHANGED <<clock, wOwnerMtime, wOwnerWritten, wClaimState, wClaimIno,
                 wRemovedAs, destKind, destIno, destOwner,
                 firstPublishedOwner, firstPublishedIno,
                 cTarget, cVerifiedIno, cClaimIno, cPhase>>

WriteOwnerAndStage(w) ==
  /\ wState[w] = "dir_made"
  /\ wState' = [wState EXCEPT ![w] = "staged"]
  /\ wOwnerWritten' = [wOwnerWritten EXCEPT ![w] = TRUE]
  /\ wOwnerMtime' = [wOwnerMtime EXCEPT ![w] = clock]
  /\ UNCHANGED <<clock, nextInode, wDirIno, wClaimState, wClaimIno,
                 wRemovedAs, wWrapperExists, destKind, destIno, destOwner,
                 firstPublishedOwner, firstPublishedIno,
                 cTarget, cVerifiedIno, cClaimIno, cPhase>>

Heartbeat(w) ==
  /\ IsAlive(w) /\ wOwnerWritten[w] /\ wWrapperExists[w]
  /\ wOwnerMtime[w] < clock
  /\ wOwnerMtime' = [wOwnerMtime EXCEPT ![w] = clock]
  /\ UNCHANGED <<clock, nextInode, wState, wDirIno, wOwnerWritten, wClaimState,
                 wClaimIno, wRemovedAs, wWrapperExists, destKind, destIno,
                 destOwner, firstPublishedOwner, firstPublishedIno,
                 cTarget, cVerifiedIno, cClaimIno, cPhase>>

\* Atomic no-replace rename (renamex_np RENAME_EXCL / renameat2 RENAME_NOREPLACE)
PublishAtomic(w) ==
  /\ AtomicMode
  /\ wState[w] = "staged"
  /\ IF destKind = "absent"
     THEN /\ destKind' = "published"
          /\ destIno' = nextInode
          /\ destOwner' = w
          /\ firstPublishedOwner' = IF firstPublishedOwner = "none" THEN w ELSE firstPublishedOwner
          /\ firstPublishedIno' = IF firstPublishedIno = 0 THEN nextInode ELSE firstPublishedIno
          /\ nextInode' = nextInode + 1
          /\ wState' = [wState EXCEPT ![w] = "published"]
     ELSE /\ wState' = [wState EXCEPT ![w] = "failed"]
          /\ UNCHANGED <<nextInode, destKind, destIno, destOwner, firstPublishedOwner, firstPublishedIno>>
  /\ UNCHANGED <<clock, wDirIno, wOwnerMtime, wOwnerWritten, wClaimState,
                 wClaimIno, wRemovedAs, wWrapperExists,
                 cTarget, cVerifiedIno, cClaimIno, cPhase>>

\* Fallback mode: record claiming -> mkdir claim -> record claimed -> check ours -> POSIX rename
RecordClaiming(w) ==
  /\ ~AtomicMode
  /\ wState[w] = "staged"
  /\ wState' = [wState EXCEPT ![w] = "claim_recording"]
  /\ wClaimState' = [wClaimState EXCEPT ![w] = "claiming"]
  /\ UNCHANGED <<clock, nextInode, wDirIno, wOwnerMtime, wOwnerWritten,
                 wClaimIno, wRemovedAs, wWrapperExists, destKind, destIno,
                 destOwner, firstPublishedOwner, firstPublishedIno,
                 cTarget, cVerifiedIno, cClaimIno, cPhase>>

MkdirClaim(w) ==
  /\ ~AtomicMode
  /\ wState[w] = "claim_recording"
  /\ IF destKind = "absent"
     THEN /\ destKind' = "empty_claim"
          /\ destIno' = nextInode
          /\ wClaimIno' = [wClaimIno EXCEPT ![w] = nextInode]
          /\ nextInode' = nextInode + 1
          /\ wState' = [wState EXCEPT ![w] = "claimed_dir"]
     ELSE /\ wState' = [wState EXCEPT ![w] = "failed"]
          /\ UNCHANGED <<nextInode, wClaimIno, destKind, destIno>>
  /\ UNCHANGED <<clock, wDirIno, wOwnerMtime, wOwnerWritten, wClaimState,
                 wRemovedAs, wWrapperExists, destOwner,
                 firstPublishedOwner, firstPublishedIno,
                 cTarget, cVerifiedIno, cClaimIno, cPhase>>

RecordClaimed(w) ==
  /\ ~AtomicMode
  /\ wState[w] = "claimed_dir"
  /\ wClaimState' = [wClaimState EXCEPT ![w] = "claimed"]
  /\ wState' = [wState EXCEPT ![w] = "claim_recorded"]
  /\ UNCHANGED <<clock, nextInode, wDirIno, wOwnerMtime, wOwnerWritten,
                 wClaimIno, wRemovedAs, wWrapperExists, destKind, destIno,
                 destOwner, firstPublishedOwner, firstPublishedIno,
                 cTarget, cVerifiedIno, cClaimIno, cPhase>>

\* Split claim verification and POSIX rename(2) into two distinct atomic transitions
\* matching session-publication.js:111-112.
CheckClaimOurs(w) ==
  /\ ~AtomicMode
  /\ wState[w] = "claim_recorded"
  /\ IF destKind = "empty_claim" /\ destIno = wClaimIno[w]
     THEN wState' = [wState EXCEPT ![w] = "ours_verified"]
     ELSE wState' = [wState EXCEPT ![w] = "failed"]
  /\ UNCHANGED <<clock, nextInode, wDirIno, wOwnerMtime, wOwnerWritten,
                 wClaimState, wClaimIno, wRemovedAs, wWrapperExists,
                 destKind, destIno, destOwner, firstPublishedOwner, firstPublishedIno,
                 cTarget, cVerifiedIno, cClaimIno, cPhase>>

PosixRenameOverTarget(w) ==
  /\ ~AtomicMode
  /\ wState[w] = "ours_verified"
  /\ IF destKind \in {"absent", "empty_claim"}
     THEN /\ destKind' = "published"
          /\ destIno' = nextInode
          /\ destOwner' = w
          /\ firstPublishedOwner' = IF firstPublishedOwner = "none" THEN w ELSE firstPublishedOwner
          /\ firstPublishedIno' = IF firstPublishedIno = 0 THEN nextInode ELSE firstPublishedIno
          /\ nextInode' = nextInode + 1
          /\ wClaimState' = [wClaimState EXCEPT ![w] = "none"]
          /\ wClaimIno' = [wClaimIno EXCEPT ![w] = 0]
          /\ wState' = [wState EXCEPT ![w] = "published"]
     ELSE /\ wState' = [wState EXCEPT ![w] = "failed"]
          /\ UNCHANGED <<nextInode, wClaimState, wClaimIno, destKind, destIno, destOwner,
                         firstPublishedOwner, firstPublishedIno>>
  /\ UNCHANGED <<clock, wDirIno, wOwnerMtime, wOwnerWritten,
                 wRemovedAs, wWrapperExists,
                 cTarget, cVerifiedIno, cClaimIno, cPhase>>

\* Release removes contents first, owner.json last (removeWrapper)
ReleaseFinish(w) ==
  /\ wState[w] \in {"published", "failed"}
  /\ wState' = [wState EXCEPT ![w] = "done"]
  /\ wOwnerWritten' = [wOwnerWritten EXCEPT ![w] = FALSE]
  /\ wWrapperExists' = [wWrapperExists EXCEPT ![w] = FALSE]
  /\ wClaimState' = [wClaimState EXCEPT ![w] = "none"]
  /\ wClaimIno' = [wClaimIno EXCEPT ![w] = 0]
  /\ UNCHANGED <<clock, nextInode, wDirIno, wOwnerMtime, wRemovedAs,
                 destKind, destIno, destOwner, firstPublishedOwner, firstPublishedIno,
                 cTarget, cVerifiedIno, cClaimIno, cPhase>>

\* Crash may occur at any active step before release completes
Crash(w) ==
  /\ IsAlive(w)
  /\ wState' = [wState EXCEPT ![w] = "crashed"]
  /\ UNCHANGED <<clock, nextInode, wDirIno, wOwnerMtime, wOwnerWritten,
                 wClaimState, wClaimIno, wRemovedAs, wWrapperExists,
                 destKind, destIno, destOwner, firstPublishedOwner, firstPublishedIno,
                 cTarget, cVerifiedIno, cClaimIno, cPhase>>

\* --- Cleaner actions (findSessionStaging + removeStaleSessionStaging) ------

CleanerVerify(w) ==
  /\ cPhase = "idle"
  /\ IsStale(w)
  /\ cTarget' = w
  /\ cVerifiedIno' = wDirIno[w]
  /\ cClaimIno' = IF wClaimState[w] = "claimed" /\ destKind = "empty_claim" /\ destIno = wClaimIno[w]
                  THEN wClaimIno[w] ELSE 0
  /\ cPhase' = "verified"
  /\ UNCHANGED <<clock, nextInode, wState, wDirIno, wOwnerMtime, wOwnerWritten,
                 wClaimState, wClaimIno, wRemovedAs, wWrapperExists,
                 destKind, destIno, destOwner, firstPublishedOwner, firstPublishedIno>>

CleanerTombAndCheck(w) ==
  /\ cPhase = "verified" /\ cTarget = w
  /\ IF wWrapperExists[w] /\ wDirIno[w] = cVerifiedIno
     THEN /\ wRemovedAs' = [wRemovedAs EXCEPT ![w] = TRUE]
          /\ cPhase' = "tombed"
          /\ UNCHANGED <<cTarget, cVerifiedIno, cClaimIno>>
     ELSE /\ cPhase' = "idle"
          /\ cTarget' = "none"
          /\ cVerifiedIno' = 0
          /\ cClaimIno' = 0
          /\ UNCHANGED <<wRemovedAs>>
  /\ UNCHANGED <<clock, nextInode, wState, wDirIno, wOwnerMtime, wOwnerWritten,
                 wClaimState, wClaimIno, wWrapperExists,
                 destKind, destIno, destOwner, firstPublishedOwner, firstPublishedIno>>

CleanerRemoveClaimAndWrapper(w) ==
  /\ cPhase = "tombed" /\ cTarget = w
  /\ IF cClaimIno # 0 /\ destKind = "empty_claim" /\ destIno = cClaimIno
     THEN /\ destKind' = "absent"
          /\ destIno' = 0
     ELSE UNCHANGED <<destKind, destIno>>
  /\ wOwnerWritten' = [wOwnerWritten EXCEPT ![w] = FALSE]
  /\ wWrapperExists' = [wWrapperExists EXCEPT ![w] = FALSE]
  /\ wClaimState' = [wClaimState EXCEPT ![w] = "none"]
  /\ wClaimIno' = [wClaimIno EXCEPT ![w] = 0]
  /\ cPhase' = "idle"
  /\ cTarget' = "none"
  /\ cVerifiedIno' = 0
  /\ cClaimIno' = 0
  /\ UNCHANGED <<clock, nextInode, wState, wDirIno, wOwnerMtime, wRemovedAs,
                 destOwner, firstPublishedOwner, firstPublishedIno>>

Tick ==
  /\ clock < MaxTime
  /\ clock' = clock + 1
  /\ UNCHANGED <<nextInode, wState, wDirIno, wOwnerMtime, wOwnerWritten,
                 wClaimState, wClaimIno, wRemovedAs, wWrapperExists,
                 destKind, destIno, destOwner, firstPublishedOwner, firstPublishedIno,
                 cTarget, cVerifiedIno, cClaimIno, cPhase>>

Next ==
  \/ Tick
  \/ \E w \in Writers :
       \/ CreateStagingDir(w)
       \/ WriteOwnerAndStage(w)
       \/ Heartbeat(w)
       \/ PublishAtomic(w)
       \/ RecordClaiming(w)
       \/ MkdirClaim(w)
       \/ RecordClaimed(w)
       \/ CheckClaimOurs(w)
       \/ PosixRenameOverTarget(w)
       \/ ReleaseFinish(w)
       \/ Crash(w)
       \/ CleanerVerify(w)
       \/ CleanerTombAndCheck(w)
       \/ CleanerRemoveClaimAndWrapper(w)

Spec == Init /\ [][Next]_vars

\* --- Safety Invariants -----------------------------------------------------

\* 1. At most one writer ever succeeds in publishing to the destination.
SinglePublisher ==
  Cardinality({w \in Writers : wState[w] = "published" \/ (w = destOwner /\ destKind = "published")}) <= 1

\* 2. True publication monotonicity: once any session is published, its exact owner and inode
\*    persist forever and are never deleted or overwritten by any writer or cleaner.
PublishedMonotonic ==
  (firstPublishedOwner # "none") =>
    /\ destKind = "published"
    /\ destOwner = firstPublishedOwner
    /\ destIno = firstPublishedIno

\* 3. A live writer's staging wrapper is never removed by the cleaner.
LiveStagingPreserved ==
  \A w \in Writers : IsAlive(w) => (wWrapperExists[w] /\ ~wRemovedAs[w])

\* 4. Cleaner never selects a live or fresh (non-stale) writer.
CleanerOnlyTargetsStale ==
  (cPhase # "idle") => (~IsAlive(cTarget) /\ (clock - wOwnerMtime[cTarget]) >= StaleAfter)

\* 5. A published destination is never touched by the cleaner.
CleanerNeverDeletesPublished ==
  (destKind = "published") => (cClaimIno # destIno)

=============================================================================
