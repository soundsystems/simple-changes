# 0.34.0 wave 2b: reconcile remote branches inside finalize

**Date:** 2026-10-28

**Status:** Design for review. No code yet. It must pass an independent
review by GPT-6.1 Sol at xhigh before anyone builds 2b, because it touches
deletion safety.

**Scope:** #22 item 2 (finalize builds and records the final remote-branch
reconciliation) and #25 items 2 to 5: an open merge request whose branch is
gone, pin pruning in `loop close-equivalent`, per-receipt records that expire
with their pins, and pin retention from `archiveRetention`. #25 item 1
(sidecar write ordering) is out of scope; it moves to the #21 state-store
design in 0.35.0.

**Upstream baseline inspected:** `main` at `7062734` (0.33.0), the 0.34.0
release plan at `b829bd4`, and the owner's planning notes on #22 and #25 from
2026-10-28.

**Lands:** on `feat/0-34-0-reconcile-in-finalize`, after 2a
(`feat/0-34-0-finish-and-decide`) and before 2c (`feat/0-34-0-target-sync`).
All three change `scripts/lib/loop-lease-finalize.ts`. The 2a branch had no
commits when this was written, so 2a is described from the release plan and
the #22 planning note.

**Origin:** Simple Changes Ship run `run-mvsvam55-72acb980`. Written by Claude
Opus 5.5 at xhigh effort (agent `d2b-reconcile-design`).

Paths are relative to `skills/simple-changes/` unless they start with a
repository-level folder such as `tooling/` or `docs/`.

## Outcome

- A GitLab Ship, Integrate, Reconcile, or Resume run no longer needs a
  separate agent step to record its final remote-branch reconciliation.
  `loop finalize` reads a fresh final snapshot from GitLab with read-only
  calls, builds the receipt with the existing builder, checks it with the
  same validator and Git proofs as `loop reconcile-remote-branches`, and
  records it before it decides whether the run closes.
- Finalize records evidence only. It never deletes, creates, restores, or
  moves a provider branch, never fetches into local refs, and never writes a
  decision for anyone. Deleting a provider branch stays the guarded step:
  `loop guard`, one exact deletion, `loop verify`.
- When finalize cannot get complete evidence, it records nothing new, keeps
  the run's existing evidence, and says in plain words what failed and what
  to run next. Unknown evidence never reads as clean.
- A branch deleted while its merge request is still open is recorded and
  reported instead of stopping the build. Every closing path, including
  `loop close-equivalent`, removes expired pins, and the per-receipt records
  expire with them, both after the policy's `archiveRetention.days`.

## Why

The 2026-10-22 scan (#22) found 177 finalization receipts blocked on a missing
remote-branch reconciliation receipt, the most common blocker. In 0.33.0 the
agent has to do four things after its last provider change and before
finalize: run the GitLab fetcher, run `remote-inventory build` with the
opening receipt, delete any proposals the guarded way and repeat both, then
run `loop reconcile-remote-branches`. Every one of those steps is
deterministic, and every one can be forgotten. When one is, finalize
relinquishes with "Cannot end a GitLab integration loop before recording a
complete remote-branch reconciliation receipt." That message names no next
command, so a resumed controller often finalizes into the same blocker.

The evidence is a read-only listing, and all the checks already live in the
deterministic layer. Finalize can gather and check it itself.

## Current flow (0.33.0)

### Opening inventory at `loop start`

1. The agent runs the reference fetcher,
   `scripts/adapters/gitlab-remote-inventory.ts`
   (`fetchGitLabRemoteInventory`), which writes a pages file.
2. `remote-inventory build --pages <file>` (`runRemoteInventoryCommand` in
   `scripts/simple-changes.ts`, then `buildRemoteInventory` and `buildOpening`
   in `scripts/lib/remote-inventory.ts`) turns the pages into an opening
   receipt. Every branch is preserved.
3. `loop start --opening-remote-inventory <file>` checks it with
   `openingRemoteInventoryForStart` in `scripts/lib/loop-lease-start.ts`
   (`validateOpeningRemoteInventory`, then the project from
   `gitLabProjectForTargetRef`, the target branch, and the opening target
   revision) and stores it as `lease.openingRemoteInventory`. It is required
   whenever `targetUsesGitLab(inventory)`.

A run without it is a legacy run and close-only: `automaticFinalizationCleanup`
skips, `assertCurrentRemoteBranchReconciliation` reports
`MISSING_OPENING_REMOTE_INVENTORY_BLOCKER`, and
`recordRemoteBranchReconciliation` refuses. 2b does not change that.

### The GitLab fetcher

`scripts/adapters/gitlab-remote-inventory.ts` is the only code that talks to
GitLab for the inventory; nothing in `scripts/lib/` calls a provider.

- `glabGet` runs `glab api [--hostname H] <endpoint>` with `spawnSync` and an
  argument array. There is no timeout. On a failure, glab's stderr goes into
  the error message as is.
- `fetchPages` asks for 100 rows a page, up to `PAGE_LIMIT` (1000) pages. A
  page with fewer than 100 rows is taken as the last.
- `readSnapshot` lists every branch, then every merge request with
  `state=all&scope=all`, oldest first. `normalizeBranch` keeps name, head,
  and protection. `normalizeMergeRequest` maps `locked` to open, and
  merge requests from forks are left out of `proposals`. `openProposalTargets`
  lists every open merge request on the raw page, forks included, with its
  target branch.
- `stableSnapshot` reads the whole listing until two consecutive reads
  normalize identically, and refuses after four.
- Raw pages are saved only with `--raw-dir`. Each page's `responseDigest` is
  the SHA-256 of its bytes. The result is checked against
  `remote-inventory-pages.schema.json`.

Gaps that matter once nobody watches the fetch:

1. No per-call timeout or overall deadline.
2. The end of a listing is inferred from page length alone. A server that
   returns fewer rows than asked on a page that is not the last would end the
   listing early, and two such reads would agree.
3. A deleted branch and a branch the listing skipped look the same.
4. glab's stderr reaches messages and receipts unredacted.

### Building the final receipt

`buildFinal` in `scripts/lib/remote-inventory.ts`:

- checks the opening with `validateOpeningRemoteInventory` and that provider,
  project, and target branch match;
- for each opening branch that is gone, calls `deletedEntry`:
  - an MR still open in the final snapshot refuses the whole build;
  - `mergedProof` records `deleted-merged`, from a final merged MR at the
    exact opening head, or from the one MR open at that head that later
    merged at another head (adding `mergedHeadAncestry`);
  - a `--decisions` entry records an audited deletion
    (`target-contains-head`, `provider-diff-empty`, or a `supersession`);
  - anything else is a deletion outside the run (`externalDeletion`);
- for each opening branch still there: a protection change refuses, a moved
  head is noted, and a decision for it goes through
  `presentDecisionProposal`, which either proposes the deletion or refuses;
- preserves every branch that arrived as ambiguous;
- refuses, in `assertOpenProposalsAccounted`, an open MR whose source branch
  is in neither inventory;
- validates the result with `splitRemoteBranchReconciliationInput` and
  `validateRemoteBranchReconciliation`, and checks it begins from the exact
  opening;
- lists `deletionProposals` and `heldBranches` (`mergedHeadProposals`,
  `deletionBlockers`). Holds come from `remoteBranchHolds` in
  `scripts/lib/remote-branch-prune.ts` (checked out in a worktree, an
  unreleased claim, a claim's resume target, the upstream of a live branch,
  the fork point of a live branch) and from open MR targets. A shallow clone,
  unreadable local state, or pages without open targets hold every merged
  head.

The builder also refuses a branch or proposal listed twice, a broken cursor
chain, and a missing target. It deletes nothing and calls no provider.

### Recording: `loop reconcile-remote-branches`

`recordRemoteBranchReconciliation` in `scripts/lib/loop-lease-remote.ts`
validates the receipt, then, under the state lock:

- requires the owned lease, an active controller, and opening evidence;
- requires `verificationAgainst(lease, inventory).ok`, the strict manifest
  check;
- binds provider `gitlab`, the project, the target branch, and
  `currentTargetRevision(lease)`, the local resolution of `lease.targetRef`;
- requires the receipt's initial phase to equal the opening digest;
- runs the Git proofs: `assertRemoteBranchAncestry`,
  `assertRemoteBranchSupersession`, and `assertTargetContainsDeletedHeads`;
- pins superseded heads and the last heads of external deletions
  (`pinExternallyDeletedHeads`);
- writes the sidecars: ancestry, supersession, and open targets, each one
  file per run and replaced; external deletions, one immutable file per
  receipt digest;
- writes the lease with the receipt and `withMutationEvidence`.

### Finalize and `loop end`

`finalizeLoop` holds the state lock and the worktree-coordination lock for its
whole body. Inside:

1. `finalizeUnmutatedRun` closes an untouched Ship run without any receipt.
   `isUnmutatedScopelessRun` counts a recorded reconciliation as touching the
   run.
2. Otherwise `finalizeOwnedLoop` runs automatic cleanup, takes a fresh
   inventory, and calls `finalizationDecision`.
3. `loopCompletionBlockers` calls `assertCurrentRemoteBranchReconciliation`.
   For a GitLab target in `REMOTE_RECONCILIATION_MODES` it requires a receipt
   whose sidecars re-join and whose project, branch, and target revision are
   current, and it re-runs the ancestry and supersession checks. A missing or
   stale receipt becomes a blocker, and the run relinquishes.
4. `remoteBranchesField` calls `remoteBranchCleanupReport` only when a
   receipt exists. It lists `pending` (finished by a merged MR at the final
   head, or contained in the target by ancestry or patch equivalence),
   `held`, `deletedExternally`, `errors`, and whether open MR targets are
   `recorded` or `unknown`. Any pending entry, external deletion, or error
   makes `cleanupStatus` pending without blocking the close.
5. On a closed run, `pruneExpiredExternalDeletionPins` removes other runs'
   external-deletion pins older than a fixed 14 days, by exact old value.

`endLoop` applies the same blockers, does no pruning, and also accepts the
untouched Ship run without a receipt.

### Deletion, held branches, and decisions

Only the agent deletes a provider branch: `loop guard`, one exact provider
deletion of that branch, `loop verify`, then fresh pages, a new build, and
`loop reconcile-remote-branches`. A `--decisions` file
(`remote-inventory-decisions.schema.json`) names, per branch, an
`obsoleteProof` or a user-approved `supersession` plus evidence. The builder
never makes that judgment, and the recording step checks every proof with Git.
A decision for a branch still present approves deleting it. It is refused
when the branch is the target, protected, moved during the run, has an open MR
from or into it, or is held by a live worktree or claim.

### `loop close-equivalent`

`closeLoopTargetEquivalent` in `scripts/lib/loop-lease-recovery.ts` requires a
complete final receipt bound to the current target
(`assertTargetEquivalentRemoteReconciliation`), runs automatic cleanup, writes
`close-equivalent.json`, and removes the lease. It never prunes pins. Recording
a receipt needs an active controller, so a relinquished GitLab run without a
current receipt must be resumed before it can be closed this way.

### Where runs get stuck

- No receipt at all: the agent never ran the steps.
- A stale receipt: recorded before the target moved, for example before one
  more merge and fetch.
- A build that cannot succeed: a branch deleted while its MR is still open
  (GitLab can leave such an MR open), or an open MR whose branch is in
  neither inventory. Only a manual workaround remains.
- A legacy run without opening evidence. That stays close-only.

## Proposed flow

### What finalize does automatically, and what it never does

| Finalize does, for an eligible run | Finalize never does |
|---|---|
| Reads one stable final snapshot of every branch and every open, merged, and closed MR with read-only `glab api` GET calls, with a time limit | Delete, create, restore, or move a provider branch, MR, or ref |
| Confirms with a direct read that each opening branch missing from the listing is really gone | Treat absence, an MR setting, a branch name, or a deletion proposal as proof |
| Builds the final receipt over the lease's exact opening inventory | Run `git fetch` or move `lease.targetRef` or any remote-tracking ref |
| Validates it with the runtime's own validator and runs the same Git proofs as `loop reconcile-remote-branches` | Write a decision or supersession for anyone, or carry one onto a branch that is present again |
| Pins the last heads of branches deleted outside the run and records the receipt, its sidecars, and the lease | Replace recorded evidence with weaker evidence (a failed, partial, or older snapshot) |
| Reports deletion proposals, held branches, and what is pending, and names the guarded deletion as the next step | Hold the loop locks during a network call |
| Says why it could not record, and what to run next | Ask the user anything, or infer permission to write to the provider |

A run is eligible when its target remote is GitLab, its mode is in
`REMOTE_RECONCILIATION_MODES`, it has opening evidence, its controller is
active and owned by the caller, it is not an untouched Ship run
(`isUnmutatedScopelessRun`), and finalize was not given `--awaiting-user` or
`--no-remote-fetch`.

### Step by step

**Phase A: the CLI layer, before any lock.** A new helper in
`scripts/simple-changes.ts`, called by the `finalize` handler before
`finalizeLoop`:

1. Read the lease without a lock and decide eligibility. When the run is not
   eligible, skip and remember why.
2. Get pages. With `--final-remote-pages <file>`, read that file; no
   provider call is made. Otherwise call the adapter in-process with:
   - the project from `gitLabProjectForTargetRef(primaryCheckout,
     lease.targetRef)`, the same function that binds the receipt;
   - the host from the target remote URL, passed as `--hostname` when it is
     not `gitlab.com`;
   - the target branch from `targetBranchForRef`;
   - `confirmAbsent`: every branch name in the opening inventory.
3. Compare the snapshot's target head with `currentTargetRevision(lease)`.
   When they differ, the pages are not used: finalize does not move local
   refs, so the receipt could never bind. The failure is recorded as
   `target-mismatch`.
4. Pass the pages, or the failure, with their source (`fetched` or
   `supplied`) and any `--decisions` file to `finalizeLoop` as a new option,
   `remoteInventory`.

The core library still never calls a provider. The adapter runs in the CLI
layer, and only its result enters `scripts/lib/`.

**Phase B: the core, under the state and coordination locks.** A new
function, `reconcileRemoteBranchesAtFinalize`, in
`scripts/lib/loop-lease-remote.ts`, called from `finalizeOwnedLoop`:

1. Check eligibility again on the locked lease.
2. Run after automatic cleanup and after 2a's outcome step, on a fresh
   inventory. Compute the verification finalize uses to decide closure (the
   `shipmentFinalizationVerification` result `finalizationDecision`
   computes). If it is not ok, skip: the run cannot close anyway, and nothing
   is recorded over a broken manifest.
3. Build with `buildRemoteInventory(pages, { opening:
   lease.openingRemoteInventory, decisions, resolveHolds,
   requireAbsenceChecks: source === "fetched" })`. `resolveHolds` reads
   worktrees and claims from the inventory taken under the coordination lock.
4. Apply the refresh rule below: a newer recorded receipt is kept without
   building, and a built receipt equal to the recorded one is not written.
5. Otherwise record through the under-lock body of
   `recordRemoteBranchReconciliation`, moved into a shared
   `recordReconciliationUnderLock(lease, inventory, receiptInput,
   verification)`. The binding, opening digest, ancestry,
   supersession, target-contains-head, pin, and sidecar steps are the same
   code. The one difference: it takes finalize's closure verification
   instead of the strict manifest check (see open question 8).
6. Return the updated lease and a `remoteReconciliation` report. Evidence
   problems never throw; they become the report's `failure`. When no current
   receipt remains, `assertCurrentRemoteBranchReconciliation` still produces
   the blocker, now with the specific reason and next command.
7. `finalizationDecision` then runs on the updated lease.

Phase A's network calls finish before the locks are taken. The time between
the snapshot and the locked record is covered by the target binding, the
newer-snapshot rule below, and the threat model, which puts a deliberate race
between check and action out of scope.

### Refresh rule

- **No receipt:** build and record.
- **A receipt already recorded:** still build. A receipt recorded earlier can
  predate later deletions while the target stays put, and the only staleness
  check in `assertCurrentRemoteBranchReconciliation` is the target revision.
  Then:
  - if the new ledger equals the recorded one, keep it and write nothing
    (`unchanged`). Equal means the same branches, heads, protection,
    proposals, classifications, dispositions, proofs, open MR targets, and
    target revision, ignoring evidence text, `observedAt`, and page digests,
    which change whenever a comment lands;
  - if the recorded receipt's `observedAt` is later than the snapshot's,
    keep it (`kept-newer`): a newer observation is never replaced by an
    older one;
  - otherwise record the new receipt.
- **Fetch, build, or record failed:**
  - with a current receipt, keep it (`kept-after-failure`). Closing is not
    blocked, but `cleanupStatus` is pending and the report says why;
  - without one, the existing blocker stands, with the reason and the next
    command.

Re-recording identical content would add a new immutable external-deletion
record each time; the `unchanged` rule prevents that.

### Decisions

- `loop finalize --decisions <file>` takes the same file and rules as
  `remote-inventory build`. A file replaces carry-forward, so it must name
  every decision.
- Without a file, decisions carry forward from the receipt the lease already
  holds, current or stale:
  - an entry recorded as `deleted-proven-obsolete` with `obsoleteProof`
    `target-contains-head` or `provider-diff-empty` carries its proof and
    evidence;
  - an entry with a supersession carries it from the supersession sidecar,
    re-joined with `validateRemoteBranchSupersessionRecord`;
  - only for branches still absent from the fresh snapshot. A branch present
    again is never carried, so a carried decision never becomes approval to
    delete;
  - not when the fresh provider records already prove the deletion through a
    merged MR (the builder refuses that as redundant);
  - if a needed sidecar cannot be re-joined, no automatic receipt is
    recorded, and the report asks for the decisions file.
- Recording re-checks every carried proof with Git against the current
  target, as the command does.
- A branch this run deleted under a decision it never recorded, with no file
  given, is treated as deleted outside the run. That fails toward keeping:
  the head is pinned, cleanup stays pending, and the branch never counts as
  delivered or obsolete. The note says so: "No merged merge request, recorded
  decision, or approval in this run proves this deletion, so it is treated as
  deleted outside this run. If this run deleted it under a decisions file,
  pass that file to `loop finalize --decisions`."

### Provider deletion stays a guarded step

I checked whether finalize could delete `merged-proposal-head` proposals
itself as safely as the guarded step. It cannot yet:

1. **Finalize must always be able to finish.** It runs before every reply,
   including pauses. Provider writes need push authorization
   (`gitPushAuthorization`) and may meet harness permission prompts, so a
   write could stall or fail the one command that must always release or
   relinquish. The deterministic layer also refuses to infer remote-write
   permission.
2. **No compare-and-swap.** GitLab's branch deletion API takes no expected
   head. A cooperating agent's late push between the snapshot and the
   deletion would be removed from GitLab. The guarded step has the same gap,
   but as one explicit act right after `loop guard`. A compare-and-swap
   deletion, such as `git push --force-with-lease=<branch>:<head> <remote>
   :<branch>` (to be verified against GitLab), would close it, but that is a
   separate command design.
3. **Squash and rebase merges.** `merged-proposal-head` proves GitLab merged
   that head, not that the target contains it. Deleting the branch leaves
   only `refs/merge-requests/<iid>/head`. That is recoverable, but removing
   the last branch ref deserves an explicit step.
4. **No dogfooding.** 0.34.0 ships under 0.33.0, so this release could not
   exercise an automatic deletion on its own branches.

So finalize reports the proposals and names the guarded steps. An agent that
wants them deleted in the same run uses the new `loop reconcile-remote-branches
--fetch` (below) before finalize, deletes each proposal the guarded way, and
then finalizes, which refreshes and records the final receipt. Otherwise the
branches stay pending, and the next run's final build proposes them again.

### Flags and output

- `loop finalize` gains:
  - `--decisions <file>`;
  - `--final-remote-pages <file>`: use these pages and make no provider call;
  - `--no-remote-fetch`: 0.33.0 behavior, no automatic reconciliation.
  Passing both of the last two is a usage error. On a run that is not
  eligible, supplied pages are ignored with a note.
- `loop reconcile-remote-branches --fetch [--decisions <file>]`
  (recommended, open question 5): runs Phase A and Phase B without
  finalizing and prints the build summary, including `deletionProposals` and
  `heldBranches`. `--fetch` and `--receipt` are mutually exclusive.
- The finalization receipt gains `remoteReconciliation`:

  ```json
  {
    "source": "fetched | supplied | none",
    "result": "recorded | unchanged | kept-newer | kept-after-failure | skipped | failed",
    "skippedBecause": "not-gitlab | mode | legacy | untouched | paused | opted-out | manifest",
    "observedAt": "<snapshot time>",
    "receiptDigest": "<digest of the receipt the lease now holds>",
    "failure": { "kind": "<kind>", "detail": "<redacted>", "next": "<command>" },
    "summary": {
      "deletionProposals": [],
      "heldBranches": [],
      "movedBranches": [],
      "arrivedBranches": [],
      "externallyDeletedBranches": [],
      "branchlessProposals": []
    }
  }
  ```

  Fields appear only when they apply. Failure kinds:
  `provider-unavailable`, `incomplete-listing`, `target-mismatch`,
  `build-refused`, `record-refused`, and `carry-forward-incomplete`.
- `remoteBranches` gains `deletedWithOpenProposal` and
  `branchlessProposals` (#25 item 2, below).
- The finalize result, not the receipt, gains `expiredExternalDeletionRecords`
  next to `expiredExternalDeletionPins`.

## Fetcher changes

`scripts/adapters/gitlab-remote-inventory.ts`:

1. **Bounded and non-interactive.** Each `glab api` call gets a 30-second
   timeout (the `REMOTE_GIT_TIMEOUT_MS` precedent) and the whole fetch a
   180-second deadline, checked between calls. stdin is ignored, so nothing
   can wait for a person. A timeout is a failure, never a short page.
2. **The end of a listing comes from GitLab.** Call `glab api --include` and
   read the status line and pagination headers. A probe on 2026-10-28 showed
   `X-Page`, `X-Next-Page`, `X-Per-Page`, and `X-Total` on listings. Rules:
   - `X-Page` must equal the page asked for;
   - only the last page has an empty `X-Next-Page`;
   - a short page with a next page, a missing header, or an unparsable
     response refuses.

   `responseDigest` stays the SHA-256 of the body bytes only, and `--raw-dir`
   saves the body, so the digest still matches the saved file.
3. **Absence checks.** After the stable read, the fetcher confirms each name
   it must confirm with `GET projects/<project>/repository/branches/<name>`,
   the name passed through `encodeURIComponent` in an argument array. The
   names are the open-MR source branches missing from the listing, always,
   plus the names in `confirmAbsent` missing from the listing. The probe
   showed `HTTP/2.0 404 Not Found` and exit 1 for a missing branch.
   - Exactly 404 adds `{ name, status: 404, responseDigest }` to a new
     optional `absenceChecks` list in the pages.
   - 200 refuses: "the listing skipped branch X; fetch again".
   - Anything else refuses.

   `absenceChecks` appears only when it is not empty, so ordinary pages stay
   readable by a 0.33.0 builder.
4. **Redaction.** glab's stderr passes through `redactSecrets` before any
   message, receipt, or report.
5. **GET only.** The argument array is fixed to `glab api [--hostname H]
   --include <endpoint>`. Tests assert that no `-X`, `--method`, `-f`, `-F`,
   or `--input` ever appears.
6. The standalone command gains `--opening-remote-inventory <file>` to
   confirm the opening branches the same way.

`remote-inventory-pages.schema.json` gains the optional `absenceChecks`. The
builder checks that every named branch is absent from the branch pages and
named once.

## #25 item 2: open merge requests whose branch is gone

Two shapes stop a 0.33.0 build:

- **Deleted with an open MR:** an opening branch deleted during the run
  while an MR on it is still open in the final snapshot (`deletedEntry`
  refuses);
- **Branchless MR:** an open MR whose source branch is in neither inventory:
  it arrived and went during the run, or was deleted before the opening
  (`assertOpenProposalsAccounted` refuses, at the final build or already at
  the opening build, so a stale MR like that also prevents `loop start`).

A branch deleted with no open MR is 0.33.0's external deletion and is
unchanged.

**Builder.**

- In `deletedEntry`, an open final MR with a decision still refuses: a
  decision can never approve deleting a branch with an open MR. An open
  final MR without a decision now gives the external-deletion shape
  (classification `ambiguous`, disposition `deleted-proven-obsolete`, a null
  `obsoleteProof`, `externalDeletion.lastHeadRevision` set to the opening
  head), keeping the MR records in `proposals`. It is accepted only when the
  pages carry an absence check for that branch; without one it refuses as
  today. A merged MR at the opening head alongside an MR still open gives the
  same shape: never `deleted-merged` while any MR is open.
- `assertOpenProposalsAccounted` accepts an open MR whose source branch is in
  neither inventory only with an absence check for that branch, and lists it
  in `summary.branchlessProposals` as `{ objectId, sourceBranch,
  headRevision }`. It is not a ledger entry, since there is no branch;
  coverage counts are unchanged. The opening build follows the same rule.
- With `requireAbsenceChecks` (finalize's own fetch), every opening branch
  missing from the final listing needs an absence check, including
  `deleted-merged` ones. A skipped listing item then cannot pose as a
  deletion and make a remaining branch read as clean.
- `presentDecisionProposal` is unchanged; it already refuses whatever a later
  build would refuse.

**Validator.** `validateExternalDeletion` accepts open final proposals only
when the new per-receipt record names each of them with a confirmed absence.
Without the record, it refuses as today.

**New sidecar.** `remote-branch-branchless-proposals/<run-id>/<receipt
digest>.json`, immutable per receipt like the external-deletion record and
written before the lease in the same order, with a new schema
`remote-branch-branchless-proposals.schema.json`:

```json
{
  "schemaVersion": 1,
  "runId": "<run>",
  "receiptDigest": "<64 hex>",
  "proposals": [
    {
      "objectId": "12",
      "sourceBranch": "feature/x",
      "headRevision": "<sha or null>",
      "inLedger": true,
      "absence": { "status": 404, "responseDigest": "<64 hex>", "observedAt": "<time>" }
    }
  ]
}
```

`validateRecordedRemoteBranchReconciliation` re-joins it by receipt digest,
and the cleanup report reads it.

**Report.**

- `remoteBranches.deletedWithOpenProposal[]`: `{ name, lastHeadRevision,
  openProposals, pinRef, pinExpiresAt?, note }`. These entries move out of
  `deletedExternally`, so nothing is listed twice. Note: "This branch was
  deleted outside this run while merge request !12 was still open, so the
  merge request cannot merge. Its last head is pinned at ... until ...;
  restore the branch from that ref, or close the merge request."
- `remoteBranches.branchlessProposals[]`: `{ objectId, sourceBranch,
  headRevision, note }`. Note: "Merge request !12 is open, but its source
  branch feature/x no longer exists. GitLab keeps its head at
  refs/merge-requests/12/head. Restore the branch or close the merge
  request."
- Both make `cleanupStatus` pending, and neither blocks closing, as with
  external deletions. A stale MR that predates the run counts too, the same
  way a merged branch left over from before the run counts as pending today.

**Pins.** A branch deleted with an open MR is pinned by
`pinExternallyDeletedHeads`, which already handles the external-deletion
shape. A branchless MR has nothing local to pin; its note points at the MR
head ref.

**Why this is safe.** Absence never drives a deletion. The record claims no
delivery, merge, or obsolescence. A decision still cannot approve deleting a
branch with an open MR. A direct read confirms the absence, so a listing that
skipped an item cannot pose as a deletion. An agent that deletes a branch with
an open MR by mistake no longer blocks its run, but the mistake is pinned,
reported loudly, and keeps cleanup pending. That trade is the owner's
decision on #25.

## #25 items 3 to 5: pins and records expire together

A shared `pruneExpiredRemoteBranchEvidence(repositoryPath, commonGitDirectory,
currentRunId, retention, now)` in `scripts/lib/loop-lease-remote.ts` replaces
the direct calls to `pruneExpiredExternalDeletionPins`.

**Retention (item 5).** `archiveRetentionPolicy(policy).days`: default 14,
range 1 to 3650, with fallbacks reported as notes exactly as archive pruning
reports them. `maxTotalBytes` does not apply; pins and records are tiny.
`pinExpiresAt` in the report uses the same value, so the date shown matches
the date pruning will use under the current policy.
`EXTERNAL_DELETION_PIN_RETENTION_DAYS` stays as the default.

**Pins.** The rule is unchanged except for the retention: another run's pin of
exactly the shape this module makes, older than the retention by the time in
its name, removed by exact old value.

**Records (item 4).** For each run folder under
`remote-branch-external-deletions/` and `remote-branch-branchless-proposals/`,
remove a file only when all of these hold:

- the run ID matches `RUN_ID_PATTERN`, is not the run being closed, and is
  not the run of the lease file present now (read under the state lock, which
  every caller holds). A relinquished run keeps its lease, so its records
  stay;
- no pin of that run remains under `refs/simple-changes/external/<run-id>/`.
  A listing that fails keeps everything;
- the file is a regular file named `<64 hex>.json` (checked with `lstat`; no
  symbolic link) and its modification time is older than the retention.

Then remove the run folder only if it is now empty, with a plain `rmdir`.
Anything unexpected (another name, a link, a subfolder, an unreadable time)
is kept and reported in `errors`.

The modification time is a fair age: Simple Changes' state files are trusted
under `SECURITY.md`, and it only decides when a redundant audit copy expires.
For a run that finalize closed, the history event `finalization-<digest>.json`
embeds the lease and so the receipt. Runs closed by `close-equivalent` or
`loop end` keep no lease copy, so their record goes with their pins, which is
the expiry the owner asked for.

**Callers (item 3).**

- Finalize's closed paths, completed and closed-without-mutation, as today.
- `closeLoopTargetEquivalent`, after a fresh close and not on the idempotent
  replay of an earlier one.
- Recommended, open question 6: `endLoop` and `recoverPostCleanupLoop`.

Results go into the command's result only, never into an already persisted
receipt. A failure is a note and never undoes a close.

## Deletion-safety invariants

From "Remote-branch reconciliation gate" in
`references/cleanup-and-completion.md`:

| # | Invariant | How 2b keeps it |
|---|---|---|
| 1 | Provider cleanup is the run's job; an MR's remove-source-branch setting is never proof | Unchanged. Finalize reads the branch listing; a setting is never read as proof. |
| 2 | Required only when the selected target remote is GitLab | Eligibility uses `targetUsesGitLab`, the same predicate. |
| 3 | A complete opening inventory is stored before any provider mutation; a run without it is close-only | Unchanged. No automatic reconciliation for a legacy run. |
| 4 | One ledger over both inventories, each branch exactly once | Same builder; the validator checks uniqueness and counts. A branchless MR is not a branch, so it is no ledger entry. |
| 5 | Preserve the target, protected branches, open-MR branches, moved and arrived branches, and anything ambiguous | Same builder and validator. A branch deleted with an open MR is recorded as deleted by someone else and claims nothing. |
| 6 | Delete a merged-MR branch only at the exact recorded head, with no open MR from or into it, unprotected, with provider proof | Finalize deletes nothing. Proposals use the same `mergedHeadDeletionCandidate` and holds. |
| 7 | Closed or no-MR branches stay unless Git proves the target contains the head or the provider diff is empty; supersession only with the user's approval for that branch | Finalize writes no decision. A carried decision applies only to a branch still absent, and recording re-checks it with Git. |
| 8 | `loop guard` before and `loop verify` after each deletion; never batch | Unchanged; finalize makes no deletion. |
| 9 | A fresh final inventory after the last provider mutation; new or moved branches stay preserved; remaining branches preserved and deleted ones absent | Finalize is the last step, and it refreshes on every eligible run. Absence is confirmed by a direct read. |
| 10 | Bind the complete receipt to the final target, starting from the exact opening | Same binding code, re-run under the lock. A target mismatch records nothing. |
| 11 | Complete cursor chains and response digests for every page and proposal state | Same builder and validator. The end of each listing now also comes from GitLab's headers. |
| 12 | The builder calls no provider and refuses duplicates, broken chains, a missing target, and protection changes | Unchanged. The open-MR refusal now yields a recorded disposition, only with a confirmed absence. |
| 13 | Holds keep a branch from being proposed; a shallow clone or unreadable state holds all | Unchanged. `resolveHolds` reads under the coordination lock. |
| 14 | External deletions never count as delivered, merged, or obsolete, are pinned, stay pending, and never block closing | Unchanged. The same holds for deletions with an open MR. Pin retention follows policy. |
| 15 | The report keeps pending and held apart, never deletes contained branches automatically, and never reads unknown evidence as clean | Unchanged. A failed refresh also keeps cleanup pending. |
| 16 | `loop end` refuses a missing, unsafe, or stale receipt, except an untouched Ship run | Unchanged. Finalize never records for an untouched run, so it stays untouched. |
| 17 | Never recreate a deleted branch to make the ledger fit | Finalize creates no provider object. |
| new | Automatic evidence is never weaker than manual evidence | Same builder, validator, Git proofs, pins, and sidecars; the one relaxation is the manifest gate (open question 8). |
| new | No lock is held during network calls | Phase A runs before `finalizeLoop` takes its locks. |

## Failure modes

| Failure | What finalize does | Outcome |
|---|---|---|
| GitLab unreachable, network timeout, or the 180-second deadline passes | No pages. Failure `provider-unavailable`, redacted. | With a current receipt: kept; the run can still close, with cleanup pending. Without: relinquishes with the reason and next command. |
| `glab` missing or not signed in for the host | Same, with "install or sign in to `glab` for HOST yourself; Simple Changes never handles credentials". | Same. |
| A page that is short with a next page, a missing header, a truncated body, or bad JSON | The fetcher refuses: `incomplete-listing`. | Same. |
| The listing shifts while paging | Up to four reads; a duplicate branch, MR, or open target refuses the build. | Same. |
| An absence check returns 200 or an unexpected status | Refuses: `incomplete-listing`. | Same. |
| GitLab's target head differs from the local `lease.targetRef` | Pages unused: `target-mismatch`. Next: fetch the target, check the shipment outcome still matches, finalize again. | Same. |
| A branch moved or arrived during the run | Preserved as ambiguous; reported with `movedDuringRun` when finished. | Normal. |
| An open MR on a branch | `preserved-open-proposal`; never reportable. | Normal. |
| A branch deleted with its MR still open, or a branchless open MR | Recorded with a confirmed absence; reported as pending. | Never blocks closing; cleanup pending. |
| A shallow clone | A plain receipt records. Holds and patch audits fail closed into `errors`. A carried `target-contains-head` that Git cannot prove is refused. | Closes with cleanup pending, or relinquishes when no current receipt can be recorded. |
| A decision refused (for example, a present branch held by a claim) | `build-refused`, with the builder's own message. | Kept, or relinquishes. |
| A Git proof fails while recording (missing head, target lacks it) | `record-refused`, with the recorder's own message. Pins already made stay and expire. | Kept, or relinquishes. |
| The supersession sidecar cannot be re-joined for carry-forward | `carry-forward-incomplete`: "record the reconciliation with your decisions file". | Kept, or relinquishes. |
| Unexpected error inside Phase B | Caught by `relinquishAfterFinalizationError`, as any finalize error is. | Relinquishes. |

The next command in each failure tells the controller to resume with
`loop start --mode resume` before finalizing again, because a relinquished run
needs an active controller. 2a decides the wording and the order among
blockers; 2b supplies the pairs of reason and next command.

## Compatibility

- **0.33.0 state read by 0.34.0.** No lease, receipt, or existing sidecar
  schema changes. 0.33.0 receipts never contain the new shapes, so the
  0.34.0 validator reads them exactly as before. A run started by 0.33.0 with
  opening evidence gets automatic reconciliation when 0.34.0 finalizes it.
- **New state in new places only.** The branchless-proposals sidecar is a new
  folder that older runtimes never open. `absenceChecks` is a new optional
  pages key and appears only when needed. The finalization receipt's new
  fields go into immutable history, which no runtime reads back strictly.
  There are no policy keys and nothing new in the lease.
- **0.33.0 resuming or ending a run that 0.34.0 relinquished.** It reads the
  lease (same schema). A plain receipt validates as before. A receipt with a
  deletion that had an open MR fails 0.33.0's `validateExternalDeletion`
  ("an open proposal branch cannot be deleted"), so 0.33.0's `loop end` and
  finalize refuse it: stricter, never looser. Branchless MRs are not in the
  receipt, so 0.33.0 accepts the receipt without knowing about them. No
  deletion and no claim depends on them, and the 0.33.0 builder could never
  have produced that receipt, so nothing gets looser. Runtimes before 0.33.0
  already refuse any receipt with an external deletion.
- **A run 0.34.0 closed** has no lease left to resume.
- **Pages across versions.** A 0.33.0 builder refuses pages carrying
  `absenceChecks` (closed schema), and a 0.34.0 builder accepts 0.33.0 pages.
  Use the fetcher from the same runtime as the builder. The 0.34.0 release
  run uses the installed 0.33.0 for both.
- **Retention across versions.** 0.33.0 prunes pins after a fixed 14 days and
  never prunes records. With mixed runtimes, the shorter of 14 days and the
  policy wins for pins. Records of a run that is still live are never pruned
  by any version.
- **Flags.** A 0.33.0 CLI refuses the new finalize flags as unknown options,
  which fails before anything runs.

## Interplay

### 2a: auto-recorded outcome and the next command

- **Order inside `finalizeOwnedLoop`:** absent-retained and primary
  reconciliation, then automatic cleanup, then 2a's outcome step, then 2b's
  reconciliation, then the decision, then 2a's next-command choice. The
  outcome comes first because it decides `scopedCompletion`, and with it the
  closure verification 2b uses. Neither step moves the target ref.
- **One options object.** `finalizeLoop` gains `remoteInventory` from 2b and
  whatever 2a adds. They stay separate keys.
- **Held units.** 2a never auto-records for held units, and 2b does not
  change hold protection: a held unit's claim and checkout hold its pushed
  branch by name, so it is reported `held`, never pending.
- **Next command.** 2b's blockers come as reason and next command pairs
  keyed by failure kind. They should rank after delivery and outcome
  blockers, because the receipt binds the final target.
- **Scan.** 2a's rebuilt #22 scan should count `remoteReconciliation.result`
  and split the 177 by whether the run had opening evidence. Legacy runs are
  not expected to improve.

### 2c: fast-forward the local target

2c fast-forwards the local target branch, for example `main`, to
`lease.targetRef`, for example `origin/main`. That does not change
`currentTargetRevision`, so it cannot invalidate a receipt. The constraint
for 2c: finalize must not fetch or otherwise move `lease.targetRef`. If 2c
ever does, it has to happen before Phase A's target comparison, which it
cannot from inside the lock, so the recommendation is that 2c never fetches
in finalize. 2b re-checks the binding under the lock either way.

### The opening inventory at `loop start`

Unchanged. 2b depends on it: without opening evidence nothing is recorded
automatically. `loop start` could fetch its own opening inventory with the
same helper; open question 7 recommends a follow-up instead of growing 2b.

### `loop close-equivalent`

When a relinquishing finalize records a receipt that binds, a later
`close-equivalent` on that run finds a current receipt, as long as the target
has not moved since. That removes one resume cycle from that recovery path.

## Implementation map

- `scripts/adapters/gitlab-remote-inventory.ts`: timeouts and deadline,
  `--include` parsing, absence checks with a `confirmAbsent` option,
  redaction, the fixed GET argument array, and the standalone
  `--opening-remote-inventory` flag.
- `scripts/lib/remote-inventory.ts`: the `absenceChecks` type and checks in
  `readSnapshot`; the open-MR path in `deletedEntry`; branchless MRs in
  `assertOpenProposalsAccounted` and in the summary; the
  `requireAbsenceChecks` option; `branchlessProposals` in the build output,
  split off before validation like `openProposalTargets`.
- `scripts/lib/remote-branch-reconciliation.ts`:
  `splitRemoteBranchReconciliationInput` splits `branchlessProposals`;
  `validateExternalDeletion` takes the new record; a new
  `branchlessProposalsForReceipt`.
- `scripts/lib/loop-lease-remote.ts`: `recordReconciliationUnderLock`,
  extracted from `recordRemoteBranchReconciliation`; the new sidecar write and
  re-join; `reconcileRemoteBranchesAtFinalize` with the refresh rule,
  carry-forward, and ledger equality; `pruneExpiredRemoteBranchEvidence`.
- `scripts/lib/loop-lease-core.ts`: the new sidecar folder constant in
  `ReceiptSidecarDirectory`, and a clearer
  `MISSING_REMOTE_RECONCILIATION_BLOCKER` that names a next command.
- `scripts/lib/loop-lease-finalize.ts`: the `remoteInventory` option, the
  call in `finalizeOwnedLoop` (keep using the lease it returns), the
  `remoteReconciliation` receipt field, the new pending inputs in
  `finalizationDecision`, and pruning through the shared helper with policy
  retention.
- `scripts/lib/remote-branch-prune.ts`: the `deletedWithOpenProposal` and
  `branchlessProposals` lists, and retention as a parameter for
  `pinExpiresAt`.
- `scripts/lib/loop-lease-recovery.ts`: pruning in
  `closeLoopTargetEquivalent`, and in `recoverPostCleanupLoop` if open
  question 6 is accepted.
- `scripts/simple-changes.ts`: Phase A, the new finalize flags,
  `reconcile-remote-branches --fetch`, usage text, and rendering.
- `evals/schemas/`: `absenceChecks` in `remote-inventory-pages.schema.json`;
  the new `remote-branch-branchless-proposals.schema.json`, registered in
  `scripts/lib/schema.ts`.

## Test plan

**Fixtures.** Extend the fake `glab` script in
`tooling/simple-changes/tests/remote-inventory.test.ts`. It already serves
pages by endpoint and logs calls. Add:

- a status line and `X-Page` and `X-Next-Page` headers under `--include`;
- 404 for a branch read;
- failure modes chosen per test: exit 1 with "401 Unauthorized" and a
  token-shaped string, sleeping past the timeout, truncated JSON, a short
  page with a next page, a full last page, missing headers, 200 for an
  absence check, and a listing that changes between reads.

Keep the in-process `get` injection for unit tests. Finalize tests use
`createTestRepository` with a GitLab target remote, opening evidence recorded
at `loop start`, then either `--final-remote-pages` or the fake `glab` on
`PATH`.

**Cases.**

1. A merged MR whose branch GitLab deleted: finalize records `deleted-merged`
   and closes with cleanup complete. The call log has GETs only.
2. A merged MR whose branch survived: recorded, reported pending with
   `merged-proposal-head`, closes. No deletion is attempted.
3. A current manual receipt with decisions, nothing changed: `unchanged`, and
   no new sidecar file appears.
4. A manual receipt, then a guarded deletion (simulated pages), target
   unchanged: a new receipt with the carried decision, re-checked with Git.
5. A fetch failure without a receipt: relinquishes with the specific blocker
   and next command. No pin, no sidecar, and no receipt change.
6. A fetch failure with a current receipt: closes, keeps the receipt,
   cleanup pending, `kept-after-failure`.
7. A target mismatch: nothing recorded, and the blocker names the fetch.
8. A listing that never settles, and an incomplete page: nothing recorded.
9. An untouched Ship run: closes without mutation, the call log is empty, and
   `firstMutationAt` stays null.
10. A legacy run without opening evidence: no call, the existing close-only
    blocker.
11. `--awaiting-user` and `--no-remote-fetch`: no call.
12. A newer receipt recorded between Phase A and the lock: `kept-newer`.
13. A shallow clone: a plain receipt records with report errors; a carried
    `target-contains-head` proof is refused.
14. #25 item 2: a deletion with an open MR is recorded, pinned, and reported
    under `deletedWithOpenProposal`; the same with a decision refuses; an
    absence read of 200 refuses; pages without an absence check refuse as in
    0.33.0.
15. A branchless open MR at opening: the opening build succeeds, `loop start`
    accepts it, and the final build lists it, writes the sidecar, and reports
    it pending.
16. Pruning: with `archiveRetention.days: 3`, finalize and `close-equivalent`
    remove other runs' pins older than 3 days and keep younger ones. Records
    go only when the run is not live, no pin remains, and the file is old
    enough. A link, an unexpected name, and a live relinquished run's records
    are kept and reported.
17. An invalid `archiveRetention.days`: 14 days and a note.
18. Redaction: a token-shaped string in glab's stderr never reaches the
    blocker, receipt, or output.
19. Branch names with `/`, `%`, `..`, spaces, and non-ASCII characters: the
    absence-check endpoint is encoded and passed as one argument.
20. Locks during the fetch: the fake `glab` checks that the state lock folder
    does not exist while it runs.
21. The time limit: a fake `glab` that sleeps makes finalize relinquish
    within the deadline plus a margin.
22. A self-managed host: `--hostname` comes from the target remote.
23. `loop reconcile-remote-branches --fetch`, if accepted: it records and
    prints proposals, and a later finalize reports `unchanged`.
24. Compatibility: a test fixture copy of the 0.33.0 lease schema validates
    every lease 0.34.0 writes in these tests. The reviewer also runs the
    pinned 0.33.0 runtime once against a relinquished 0.34.0 run, both with
    and without a deletion that had an open MR.

## Risk grading against `SECURITY.md`

| Risk | Threat-model class | Mitigation | Residual |
|---|---|---|---|
| A partial listing reads as complete, so a remaining branch reads as deleted and clean | In scope: unreliable tools | GitLab's next-page header, two matching reads, a direct read per absent branch, the branchless-MR cross-check | Low |
| A deletion the run approved but never recorded is reported as external | In scope: truthful reporting | Carry-forward, `--decisions`, honest wording; fails toward keeping | Low; issue-level |
| Finalize hangs on the network and the run never relinquishes | In scope: unreliable tools | Per-call timeout, overall deadline, no lock held, no stdin | Low |
| Credentials leak into receipts | In scope: redaction | `redactSecrets` on all glab output | Low |
| A provider-supplied branch name changes the request | In scope: untrusted text | `encodeURIComponent`, argument arrays, fixed GET shape | Low |
| An untouched run starts to look touched | In scope: truthful closing | Untouched runs never fetch or record | None |
| A target-current receipt predates later deletions | In scope: leaving a mess | Refresh on every eligible finalize | Low. `loop end` still accepts such a receipt, as in 0.33.0. |
| Pins or records expire too early | In scope: losing work | Policy retention, live runs kept, pins first, the history copy | Low. A hostile policy is out of scope. |
| A deletion with an open MR no longer stops the run | In scope: agents' mistakes | Pinned, loud note, pending; the owner's decision | Accepted |
| Older runtimes read new state less strictly | In scope: older runtimes | New state only in new files; older runtimes refuse the new receipt shape | Low |
| The provider forges pages | Out of scope: the provider is trusted | n/a | Nit |
| A process races between the snapshot and the record | Out of scope: deliberate race | Binding re-checked under the lock; newer snapshot wins | Nit |
| Automatic deletion | Not proposed | Deletion stays guarded | n/a |

## Docs and guidance

- `references/cleanup-and-completion.md`:
  - the gate's steps 7 and 8 and "Build the receipts from provider pages":
    finalize does this; pass `--decisions` when you deleted under one; use
    `reconcile-remote-branches --fetch` to delete proposals in the same run;
  - "Branches deleted outside the run": the open-MR shape, branchless MRs,
    and retention from policy;
  - "Complete and finalize": the new report lists.
- `references/providers/gitlab.md`: the fetcher's header rule, absence
  checks, time limits, and in-process use.
- `references/recovery.md`: `close-equivalent` prunes expired pins and
  records.
- `README.md` Security model, "Git and `glab` with the user's existing
  credentials": `loop finalize` and `reconcile-remote-branches --fetch` make
  read-only `glab api` GET calls. Opt out with `--no-remote-fetch` or
  `--final-remote-pages`. Enforced by the adapter's fixed argument array and
  its tests.
- `SKILL.md`: no change; it has 102 bytes left, and step 10 stays true.
- The changelogs and a guidance-34 entry in `scripts/lib/guidance-updates.ts`,
  coordinated with the other 0.34.0 waves.

## Deferred

- #25 item 1, sidecar write ordering: #21 in 0.35.0.
- Expiry for superseded pins and for the per-run ancestry, supersession, and
  open-target sidecars: #21.
- A guarded compare-and-swap deletion command (open question 1).
- `loop start` fetching its own opening inventory (open question 7).
- A `loop guard` timestamp that would let `loop end` refuse a receipt older
  than the last provider mutation.
- The 0.34.0 release run itself uses the installed 0.33.0, so its final
  reconciliation is still recorded by hand, as wave 0's was.

## Open questions for the owner

1. **Keep provider deletion out of finalize in 0.34.0?** Recommended: yes.
   Track a guarded compare-and-swap deletion command for 0.35.0 or later.
2. **Refresh on every eligible finalize, or only when the receipt is missing
   or stale?** Recommended: every time, writing nothing when the ledger is
   unchanged. A receipt can be target-current and still predate deletions.
3. **Skip the fetch when finalize pauses with `--awaiting-user`?**
   Recommended: skip. A paused run relinquishes anyway, and the question
   usually precedes provider changes.
4. **Treat open MRs whose branch is in neither inventory, including ones that
   predate the run, under item 2, accepted only with a confirmed absence and
   reported as pending?** Recommended: yes. Otherwise one stale MR keeps
   `loop start` and the final build failing.
5. **Add `loop reconcile-remote-branches --fetch` in 2b?** Recommended: yes.
   It is the same helper, and it keeps "delete merged branches in the same
   run" to one extra command.
6. **Prune pins and records in `loop end` and `loop recover-post-cleanup`
   too?** Recommended: yes, for one rule on every closing path.
7. **Let `loop start` fetch its own opening inventory?** Recommended: not in
   2b. File a follow-up that uses the same helper.
8. **Record under finalize's closure verification instead of the strict
   manifest check `loop reconcile-remote-branches` uses?** Recommended:
   closure verification. The receipt is provider evidence. The violations
   closure tolerates (unregistered late arrivals off the target and primary
   branches, an unchanged preserved primary) do not touch it, and holds are
   read fresh either way. With the strict check, every scoped completion
   with a late arrival would relinquish for want of a receipt.
9. **Time limits of 30 seconds per call and 180 seconds overall, as fixed
   constants?** Recommended: yes. A policy key would make older CLIs refuse
   the policy.
10. **Age records by file modification time?** Recommended: yes. State files
    are trusted, the copy is redundant once its run has ended, and parsing
    history would miss runs closed by `loop end`.
