# 0.34.0 wave 2b: reconcile remote branches inside finalize

**Date:** 2026-10-28

**Status:** Being built on `feat/0-34-0-reconcile-in-finalize`, on top of
wave 2a-i (`85ce3ff`). Round 1, an independent review by GPT-6.1 Sol at
xhigh, found two blocking and three should-fix problems in the first draft
(`01104a1`); `6586c64` resolved them. Round 2, at the same level, confirmed
all five resolved and agreed with the recommendations on owner questions A
and B. It found one blocking problem, one should-fix, and one nit, which
`501c62c` resolved. Round 3, at the same level, confirmed all three
resolved. It found one should-fix, in the recovery fallback that `501c62c`
added, which `6201e18` resolved (see "Changes since review round 3"). Round
4, at the same level, confirmed every earlier finding resolved, found one
nit (R4-1: the round-2 summary still promised a merge request ref GitLab
"keeps"), and judged the design sufficiently complete to build. The round-2
summary now uses the conditional route wording and the exact fetched-commit
check. Building it, build review round 1 (the same reviewer and level) found
three should-fix problems and one nit, which `48554a5` and `339b0c6`
resolved. Build review round 2 confirmed them resolved and found two
should-fix problems and one nit; "Changes since build review round 2"
records their resolutions. Build review round 3 confirmed S4 and P3
resolved. It found two more should-fix problems in S3's area, working out
which GitLab endpoint the target remote names, and one nit. That area had
now failed twice, so the convergence check replaced the approach with a
strict identity that refuses anything unusual; "Changes since build review
round 3" records it. Build review round 4 confirmed every earlier finding
resolved and found one nit: an empty pin listing was confirmed by a count
of commits. "Changes since build review round 4" records its resolution.

**Scope:** #22 item 2 (finalize builds and records the final remote-branch
reconciliation) and #25 items 2 to 5: an open merge request that lost a
branch it needs, pin pruning in `loop close-equivalent`, per-receipt records
that expire with their pins, and pin retention from `archiveRetention`. #25
item 1 (sidecar write ordering) is out of scope; it moves to the #21
state-store design in 0.35.0.

**Upstream baseline inspected:** `main` at `7062734` (0.33.0); the 0.34.0
release plan at `b829bd4`; the owner's planning notes on #22 and #25 from
2026-10-28; wave 2a-i on `feat/0-34-0-finish-outcomes` at `665571e`; and wave
1A on `fix/0-34-0-remote-prune-holds` at `76c46d3`.

**Lands:** on `feat/0-34-0-reconcile-in-finalize`, after 2a-i and 1A, and
before 2c (`feat/0-34-0-target-sync`). 2a-i, 2b, and 2c all change
`scripts/lib/loop-lease-finalize.ts`; 1A and 2b both depend on
`scripts/lib/remote-branch-prune.ts`.

**Origin:** Simple Changes Ship run `run-mvsvam55-72acb980`. Written by Claude
Opus 5.5 at xhigh effort (agent `d2b-reconcile-design`).

Paths are relative to `skills/simple-changes/` unless they start with a
repository-level folder such as `tooling/` or `docs/`. GitLab merge requests
are written `!12`, as GitLab does.

## Changes since build review round 4

| Finding | Resolution | Where |
|---|---|---|
| R4-N1, nit: an empty pin listing was confirmed by `rev-list --count --max-count=1 --glob=<prefix>*`, which counts commits. A blob ref under a run's prefix made it print `0` at exit 0, so a lost `for-each-ref` answer removed the run's old record while the ref remained. The comment that such a ref makes Git fail was wrong | The confirmation now asks `rev-parse --glob=<prefix>* --simple-changes-answer-end=<fresh UUID>`. It prints each matching ref's object ID, whatever the object's type and whether this clone has it, then the end flag. An answer counts only when it ends with exactly that flag after nothing but object IDs; otherwise it is asked once more and then refused. The sweep found no other absence check in the prune and pin code: `refsUnderPinPrefix` is the only one, and pin expiry, record pruning, and the live-pin check all go through it. The `cat-file -e <head>^{commit}` checks mean to ask for a commit, so they keep that type | "#25 items 3 to 5" (Records), tests 17c and 17d |

## Changes since build review round 3

| Finding | Resolution | Where |
|---|---|---|
| R3-S1, should-fix: with gitlab.com first and a self-managed mirror second in `remote.origin.url`, finalize read the mirror. The listing kept the last value, but Git fetches from the first. The mirror had deleted `release/1`, which gitlab.com kept, and cleanup read complete | The target remote needs exactly one `url` value, counted in the whole configuration listing. Several refuse whatever their order: Git fetches from the first and pushes to every one, and an empty value resets the list, so no single endpoint stands for the remote. The URL used is the one `git remote get-url` names, with `url.<base>.insteadOf` applied, read as one whole line. `ls-remote --get-url` is not used, because it prints an unknown name back as a URL. `pushurl` is never read, because nothing here pushes | "Step by step" Phase A, "Identity of the target remote" below, "Failure modes", tests 23e and 23j |
| R3-S2, should-fix: `https://gitlab.example.com:8443/group/project.git` lost its port, so every call named `gitlab.example.com` and read the default port's GitLab, whose matching project and head bound as complete | Only three URL shapes name an endpoint, and none carries a port other than the default. Anything else refuses as `provider-unavailable` before any call, naming the shape and never repeating the URL | "Identity of the target remote", "Failure modes", tests 23f, 23g, 23i, and 23j |
| R3-P1, nit: a finalize that closed the run printed, for each deletion proposal, `loop guard`, the deletion, `loop verify`, and "finalize again". Each needs the lease the close had removed, and the guard exited 5 | A closed run prints its proposals as facts, then one paragraph that leads to a fresh Reconcile run and its refreshed proposals. The sweep of every closing path found two more such steps, both in the cleanup report: the external-deletion note's `loop finalize --decisions`, and "fetch the branch and finalize again" for a head this clone lacks. Both keep their wording on a run left open, and say what a closed run leaves possible. `loop end`, `close-equivalent`, post-cleanup recovery, and the untouched-run close print only what expired. The closed run's `remoteReconciliation.next` was already lifecycle-aware; for a remote that names no endpoint it now gives no command, and the manual path | "Recovery instructions follow the lifecycle", tests 2b and 4b |

### Identity of the target remote

This replaces modelling Git URL features with one strict rule, which fails
toward keeping. The target remote is the remote the target ref tracks, or
else the only remote with a URL that names GitLab, as before. Its identity,
host plus project path, comes from the one URL Git fetches it from, and only
these shapes have one:

| Shape | Accepted | Refused |
|---|---|---|
| `https://HOST/GROUP/PROJECT[.git]` | no port, or port 443 written out | another port; any user info, credentials included |
| `git@HOST:GROUP/PROJECT[.git]` (scp-like) | user `git` | no user, another user, or credentials |
| `ssh://git@HOST/GROUP/PROJECT[.git]` | no port, or port 22 | another port; no user, another user, or credentials |
| Anything else | | another scheme (`http`, `git`, `file`, and so on), a remote helper's `name::address`, a local path |

`HOST` must be a plain DNS host name, which is lowercased. The path needs a
group and a project, as segments of letters, digits, `_`, `.`, and `-`,
with an optional `.git` at the end. A query, a fragment, a trailing slash,
percent-encoding, or a single segment refuses. Refusals name the shape, such
as "an https URL with port 8443", and end with one fixed sentence. The next
step reads that sentence to give the manual path rather than a retry that
would refuse the same way.

The same identity is used for every automatic step:

- every `glab api --hostname HOST` call, on `projects/<project>`;
- the pages: the fetcher now records `hostname`, and under the locks the
  pages must name exactly the identity's host and project before anything
  is built. So supplied pages from another host, pages without a host, and
  a remote changed since the fetch build nothing (`build-refused`);
- the recovery command on a closed run, which names no host at all when
  the remote has no identity, so that none is filled in by hand.

The receipt binding is the project of the URL Git fetches from. For a
remote with an identity, that is the identity's project. A remote without
one, such as one with a port, credentials, or a second URL, still binds that
URL's path, so a receipt recorded by hand keeps the manual path open:
`loop reconcile-remote-branches --receipt`, then `loop finalize
--no-remote-fetch`. A remote with one URL and no rewrite binds exactly as
0.33.0 did. Otherwise 0.34.0 binds the first, rewritten URL where 0.33.0
read the last raw value, which can only refuse a receipt 0.33.0 accepted,
never accept one it refused.

Receipts keep their 0.33.0 shape, which names a project path and no host
("Compatibility": no receipt schema changes). So the host is checked where
it is known: on every automatic read, and on the pages under the locks. A
receipt recorded by hand still binds only its project, as in 0.33.0, and
must be built from pages fetched with the target's own host.

Everything else is unchanged from `cf3d4aa`.

## Changes since build review round 2

| Finding | Resolution | Where |
|---|---|---|
| S3, should-fix: automatic reads could use another repository's GitLab host. A gitlab.com target passed no `--hostname`, so `glab api` took its host from the checkout it ran in or from `GITLAB_HOST`. Finalize run with `--repo` from a self-managed GitLab's checkout read that GitLab, whose matching project path and target head let its evidence bind | Every call names its host, gitlab.com included: `glab api --hostname H --include ENDPOINT`, and the endpoint names the project. Finalize and `--fetch` take both from the target remote's one URL, read as whole answers: the target's full name, and the configuration as one self-checking listing. They run glab in the target's own checkout, without the variables that select a host, an API host, a project, or another checkout (`GITLAB_HOST`, `GL_HOST`, `GITLAB_URI`, `GITLAB_API_HOST`, `GITLAB_REPO`, `REMOTE_ALIAS`, `GIT_REMOTE_URL_VAR`, and Git's redirecting variables). When the remote, its host, or its project cannot be named exactly, no call is made and the failure is `provider-unavailable`: two GitLab remotes for a target that tracks neither, a URL without a host, or an answer lost twice. The standalone fetcher requires `--hostname`, and the closed-run recovery command always names it. The sweep found no other `glab` call; the fetcher is the only one | "Step by step" Phase A, "Recovery instructions follow the lifecycle", "Reading one response", "Redaction, GET only, and the standalone command", "Failure modes", "Implementation map", "Docs and guidance", tests 23a to 23d |
| S4, should-fix: a lost pin listing let an audit record go while its pin remained. A `for-each-ref` that answered empty at exit 0 read as "no pin of this run", so the run's records were removed with no error | Pin listings are whole answers (`lib/git-complete.ts`). A listing cut inside a line is asked once more and then refused. An empty one counts only when Git's own count of the commits that refs under that prefix name (`rev-list --count --max-count=1 --glob=<prefix>*`, a number that ends with its line break) is 0; otherwise it is asked once more and then refused. Build review round 4 (R4-N1) replaced that count, which counts no blob or tree ref, with a question that carries its own end. A refusal keeps the records and is reported. Records stay while any ref remains under the run's pin prefix, a pin of this module's shape or not. The sweep: pin expiry removes only listed pins, by exact value, so a short listing keeps pins; the live-pin check that decides pinning and the report's last-head state get the same whole answer; the recorder's Git proofs are exit codes or fail closed; 1A's upstream read was already whole; and the read of the target remote that binds a receipt now shares S3's whole read | "#25 items 3 to 5" (Records), "Failure modes", test 17a |
| P3, nit: `loop end` closing an untouched Ship run returned before expiry, so old pins and records stayed and went unreported | That close prunes too. "Callers" now lists every closing path and the transitions that are not closes, each closing path has a test, and every closing command's text reports what expired | "#25 items 3 to 5" (Callers), tests 17 and 17b |

Everything else is unchanged from `339b0c6`. The approach is unchanged too:
S3 needs the host named and resolved strictly, S4 needs the pin listing
read whole, and P3 needs one more call.

## Changes since review round 3

| Finding | Resolution | Where |
|---|---|---|
| R3-1, should-fix: the recovery fallback could promise an expired ref or the wrong revision. It named `refs/merge-requests/IID/head` whenever the receipt recorded a merge request from the branch at the last head X. GitLab deletes that ref 14 days after the merge request merges or closes. A record at X can also be history, marked `observedFinally: false`, while the ref now holds a later head Y | The report picks a merge request for X only from that merge request's final observation in this run, at exactly X. A record marked `observedFinally: false` never qualifies. A merge request that was open in that observation is named as a likely route. One that was merged or closed is named as a possible route whose availability is unknown, because finalize never reads the ref. Every route, including the `source` and branchless recoveries, tells the agent to fetch the ref and restore the branch only if the fetched commit is exactly the expected head. No note says GitLab "keeps" or "pins" a merge request ref. A probe against the pinned 0.33.0 builder confirmed both record shapes. GitLab's documentation confirms the 14 days. Test 30b gains expired-ref and changed-head cases | "Provider deletion stays a guarded step" item 3, "Report" (the branchless note, the last-head table, "Merge request head refs are routes to check", and the recovery per relation), "Pins", invariant 14, "Failure modes", "Implementation map", the risk table, "Docs and guidance", test 30b |

This also replaces "which GitLab keeps" in the resolution of R2-2 below.
Round 4 (R4-1) found that phrase still in the R2-2 row, so the row now uses
the same conditional route wording and fetched-commit check; the rest of that
table is kept as `501c62c` wrote it. The reviewer's build note is now
under "Notes for the builder" in "Implementation map". Everything else is
unchanged from `501c62c`, including the round-1 and round-2 resolutions, the
ten recorded decisions, and owner questions A and B. The approach is
unchanged too: R3-1 needs only a stricter selection, honest wording, and a
check of the fetched commit.

## Changes since review round 2

| Finding | Resolution | Where |
|---|---|---|
| R2-1, blocking: matching counts could hide an open MR dropped by the fork filter. A missing `source_project_id` made a same-project MR read as a fork, so a present branch it needed was proposed for deletion and a deleted one recorded as `deleted-merged` | Each read first gets the project's own ID. Then the fetcher checks every raw row before any filter, count, or normalization. A merge request needs a positive integer `iid` and a known `state`. Its `target_project_id` must equal the project's ID, and its `source_project_id` must be a positive integer or an explicit `null` (GitLab's mark for a deleted source project). A missing or invalid field refuses the whole fetch at once (`incomplete-listing`) and names the merge request and the field. Supported nulls are handled separately: a deleted source project is set aside for its own reason, and a null `sha` never proves a head. Each set-aside row is named in the pages, so the builder's per-page check becomes an equality. A sweep applies the same rule to every raw field that a safety decision reads. A probe against the pinned 0.33.0 code reproduced the finding and found four more silent paths. The F2 count rules stay. New fixtures keep the totals and open counts matching while a field is missing, with the source branch present and with it deleted. | Gap 5 under "The GitLab fetcher", "Raw rows are checked before anything filters them", "Pages file additions and the builder's re-checks", "Open merge request count", "Stable reads", "Builder" under "#25 item 2", "Compatibility", "Failure modes", invariant 11, the risk table, tests 8 and 29 |
| R2-2, should-fix: the report promised a pin that may not exist | For `deletedWithOpenProposal`, the report checks pins live, through one helper it shares with `deletedExternally`. `pinRef` is null without a live pin, and `pinExpiresAt` appears only with a pin. The note says whether the last head is pinned, in this clone but unpinned, not in this clone, or could not be checked. Recovery depends on the relation. A `source` dependent's recovery names its merge request's own head Y and `refs/merge-requests/IID/head` only as a route to check: likely while the merge request is open, and of unknown availability once it merges or closes. The agent fetches that ref and restores the branch only if the fetched commit is exactly Y. A `target` dependent is restored from the deleted branch's own last head, never from the dependent merge request's head. | "Report", "Pins", "What finalize does automatically", invariant 14, "Failure modes", the risk table, "Implementation map", "Docs and guidance", test 30 |
| R2-3, nit: test 26 applied the missing-record refusal to the target-only receipt | Test 26 is split in three. A missing required record for a branchless or `source` entry refuses. A target-only external deletion without its optional record stays valid and pending. A record that exists but does not re-join refuses for every shape. Rule 3, the report's missing-evidence rule, and the compatibility table now say the same. | "Validator" rule 3, "Report", "How each runtime reads these receipts", tests 26a to 26c |

Everything else is unchanged from `6586c64`, including the five round-1
resolutions, the ten recorded decisions, and owner questions A and B. The
approach is unchanged too. R2-1 needs a check where the fetcher reads raw
rows, R2-2 needs the report to check what exists, and R2-3 needs one test
split.

## Changes since review round 1

| Finding | Resolution | Where |
|---|---|---|
| F1, blocking: a branch deleted while an open MR still targets it could record as `deleted-merged` and leave cleanup complete | Before it accepts any merged or audited deletion, the builder checks each missing opening branch against the final snapshot's open MR targets, forks included. Such a branch is recorded as deleted with an open MR (relation `target`), with its last head pinned and its MR evidence kept, and reported as pending. The validator refuses a proven deletion of a branch that a recorded open target names. The report counts unknown targets plus any deletion as pending. A finalize test makes an open MR's target disappear. | "#25 item 2", "Validator", "Report", invariants 6, 9, and 15, test 15 |
| F2, blocking: the pagination checks still accepted detectably partial MR evidence | Each page is checked against `X-Page`, `X-Prev-Page`, `X-Next-Page`, and `X-Per-Page`, and each listing read against `X-Total` and `X-Total-Pages`. Raw rows are counted before fork filtering. A branch listing without totals refuses. A merge request listing without totals is accepted only when an independent open-MR count matches. Pages carry `rawItemCount` and `listing`, so the builder re-checks supplied pages. Fixtures include a valid-JSON terminal page that is incomplete. | "Fetcher changes", test 8 |
| F3, should-fix: a branchless receipt read as clean under 0.33.0 | A branchless MR's source branch is now a ledger entry with no head in either inventory. 0.33.0's `assertObserved` refuses that entry; a probe against the pinned 0.33.0 code confirmed it. So 0.33.0's finalize relinquishes with cleanup pending, and its `loop end` refuses. The entry itself says a record is required, so in 0.34.0 a missing or mismatched record refuses at the gate and reports as pending. Mixed-runtime tests run the real 0.33.0 code. | "#25 item 2", "How each runtime reads these receipts", "Compatibility", tests 25 to 27 |
| F4, should-fix: present-branch decisions are not persisted | Chosen: the decisions file is required again at finalize. Carry-forward only refreshes deletions that a recorded receipt already proves. Test 4 becomes three tests. | "Decisions", tests 4a to 4c |
| F5, should-fix: recovery commands assumed the run was relinquished | `remoteReconciliation.next` is chosen after the lifecycle decision. A relinquished run is resumed. For a closed run, the next GitLab run or a fresh Reconcile run takes over, never a resume. Tests cover both outcomes of the same provider failure. | "Recovery instructions follow the lifecycle", "Failure modes", tests 5 to 7 |

Other changes in this revision:

- **Aligned with 2a-i.** The order inside `finalizeOwnedLoop`, the receipt's
  `outcomeRecording` and `nextStep` fields, and new blocker kinds with their
  `FINALIZATION_BLOCKER_PATTERNS`, `PRIORITY`, and `STEPS` entries in
  `scripts/lib/finalization-next-step.ts`.
- **Notes the dependency on 1A's holds.**
- **Records the ten open questions as decisions,** with the reviewer's
  conditions (see "Decisions recorded").

Everything else the reviewer accepted is kept.

## Outcome

- A GitLab Ship, Integrate, Reconcile, or Resume run no longer needs a
  separate agent step to record its final remote-branch reconciliation.
  `loop finalize` reads a fresh final snapshot from GitLab with read-only
  calls. It checks that the listing is complete against GitLab's own counts
  and builds the receipt with the existing builder. It checks the receipt with
  the same validator and Git proofs as `loop reconcile-remote-branches`, and
  records it before it decides whether the run closes.
- Finalize records evidence only. It never deletes, creates, restores, or
  moves a provider branch, never fetches into local refs, and never writes a
  decision for anyone. Deleting a provider branch stays the guarded step:
  `loop guard`, one exact deletion, `loop verify`.
- When finalize cannot get complete evidence, it records nothing new and keeps
  the run's existing evidence only if that evidence still validates. It says
  in plain words what failed, and the next step fits whether the run closed
  or stayed open. Unknown evidence never reads as clean.
- An open merge request that lost a branch it needs no longer stops the build.
  It is recorded, pinned where possible, and reported as pending. This covers
  a source branch deleted while the merge request is open, a target branch
  deleted while it is open, and a merge request whose source branch is in
  neither inventory. Every closing path, including `loop close-equivalent`,
  removes expired pins, and the per-receipt records expire with them, both
  after the policy's `archiveRetention.days`.

## Why

The 2026-10-22 scan (#22) found 177 finalization receipts blocked on a missing
remote-branch reconciliation receipt, the most common blocker. In 0.33.0, after
its last provider change and before finalize, the agent has to do four
things:

1. run the GitLab fetcher;
2. run `remote-inventory build` with the opening receipt;
3. delete any proposals the guarded way, then repeat steps 1 and 2;
4. run `loop reconcile-remote-branches`.

Every one of those steps is deterministic, and every one can be forgotten.
When one is, finalize relinquishes with "Cannot end a GitLab integration loop
before recording a complete remote-branch reconciliation receipt." That
message names no next command, so a resumed controller often finalizes into
the same blocker.

The evidence is a read-only listing, and all the checks already live in the
deterministic layer. Finalize can gather and check it itself.

## Current flow (0.33.0, with 2a-i)

### Opening inventory at `loop start`

1. The agent runs the reference fetcher,
   `scripts/adapters/gitlab-remote-inventory.ts`
   (`fetchGitLabRemoteInventory`), which writes a pages file.
2. `remote-inventory build --pages <file>` (`runRemoteInventoryCommand` in
   `scripts/simple-changes.ts`, then `buildRemoteInventory` and `buildOpening`
   in `scripts/lib/remote-inventory.ts`) turns the pages into an opening
   receipt. Every branch is preserved.
3. `loop start --opening-remote-inventory <file>` checks the receipt with
   `openingRemoteInventoryForStart` in `scripts/lib/loop-lease-start.ts`. It
   runs `validateOpeningRemoteInventory`, then checks the project from
   `gitLabProjectForTargetRef`, the target branch, and the opening target
   revision. It stores the receipt as `lease.openingRemoteInventory`, and it
   is required whenever `targetUsesGitLab(inventory)`.

A run without opening evidence is a legacy run and is close-only:
`automaticFinalizationCleanup` skips it, `assertCurrentRemoteBranchReconciliation` reports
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
  `state=all&scope=all`, oldest first.
  - `normalizeBranch` keeps the name, head, and protection.
  - `normalizeMergeRequest` maps `locked` to open.
  - Merge requests from forks are left out of `proposals`. The filter is
    `source_project_id === target_project_id`, run on raw rows before
    anything is normalized.
  - `openProposalTargets` lists every open merge request on the raw page,
    forks included, with its target branch.
- `stableSnapshot` reads the whole listing until two consecutive reads
  normalize identically, and refuses after four.
- Raw pages are saved only with `--raw-dir`. Each page's `responseDigest` is
  the SHA-256 of its bytes. The result is checked against
  `remote-inventory-pages.schema.json`.

Gaps that matter once nobody watches the fetch:

1. No per-call timeout or overall deadline.
2. The end of a listing is inferred from page length alone, and nothing
   compares the rows GitLab returned with the totals it advertises. A valid
   JSON page that is missing rows reads as complete, and two such reads
   agree.
3. A deleted branch and a branch the listing skipped look the same.
4. glab's stderr reaches messages and receipts unredacted.
5. Raw fields are trusted before they are checked (review finding R2-1). A
   probe on 2026-10-28 against the pinned 0.33.0 fetcher and builder showed
   five silent paths:
   - an open same-project merge request without `source_project_id` reads
     as a fork. It leaves `proposals` while the raw rows and the open
     targets still add up, so a present branch it comes from is proposed
     for deletion, and a deleted one records as `deleted-merged`;
   - a fork row whose `state` is missing or unknown silently leaves
     `openProposalTargets`. A state such as `constructor` counts here,
     because states are looked up on a plain object;
   - a same-project row without `sha` reads as a null head;
   - an `iid` of 1.5 becomes the object ID "1.5";
   - `target_project_id` is never compared with the project, so a row with
     99 for both project IDs reads as same-project.

### Building the final receipt

`buildFinal` in `scripts/lib/remote-inventory.ts`:

- checks the opening with `validateOpeningRemoteInventory` and that provider,
  project, and target branch match;
- for each opening branch that is gone, calls `deletedEntry`:
  - an MR from the branch still open in the final snapshot refuses the whole
    build;
  - `mergedProof` records `deleted-merged`. The proof is either a final merged
    MR at the exact opening head, or the one MR open at that head that later
    merged at another head (adding `mergedHeadAncestry`);
  - a `--decisions` entry records an audited deletion
    (`target-contains-head`, `provider-diff-empty`, or a `supersession`);
  - anything else is a deletion outside the run (`externalDeletion`);
- for each opening branch still there: a protection change refuses, and a
  moved head is noted. A decision for the branch goes through
  `presentDecisionProposal`, which either proposes the deletion or refuses;
- preserves every branch that arrived as ambiguous;
- refuses, in `assertOpenProposalsAccounted`, an open MR whose source branch
  is in neither inventory;
- validates the result with `splitRemoteBranchReconciliationInput` and
  `validateRemoteBranchReconciliation`, and checks that it begins from the
  exact opening;
- lists `deletionProposals` and `heldBranches` (from `mergedHeadProposals` and
  `deletionBlockers`). Holds come from two places:
  - `remoteBranchHolds` in `scripts/lib/remote-branch-prune.ts`: a branch
    checked out in a worktree, an unreleased claim, a claim's resume target,
    the upstream of a live branch, or the fork point of a live branch. 1A
    builds the live branches from the union of the worktree listing, the
    branch listing, and claims, holds the upstream Git itself resolves, and
    throws when the listings disagree;
  - open MR targets.

  A shallow clone, unreadable local state, or pages without open targets
  hold every merged head.

The builder also refuses a branch or proposal listed twice, a broken cursor
chain, and a missing target. It deletes nothing and calls no provider.

**Gap (review finding F1).** `deletedEntry` looks only at MRs *from* the
missing branch. `openProposalTargets` holds present branches only. So a branch
deleted while an open MR still targets it records as `deleted-merged` when its
own MR merged at its head. The cleanup report then skips it as finished, and
the run can report cleanup complete while an open MR depends on the missing
branch. A probe against the pinned 0.33.0 builder reproduced this. 2b fixes
it; see "#25 item 2".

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
- writes the sidecars. The ancestry, supersession, and open-targets sidecars
  are one file per run and are replaced. External deletions get one immutable
  file per receipt digest;
- writes the lease with the receipt and `withMutationEvidence`.

### Finalize and `loop end`

`finalizeLoop` holds the state lock and the worktree-coordination lock for its
whole body. Inside:

1. `finalizeUnmutatedRun` closes an untouched Ship run without any receipt.
   `isUnmutatedScopelessRun` counts a recorded reconciliation as touching the
   run.
2. Otherwise `finalizeOwnedLoop` runs, in 2a-i's order:
   1. `reconcileAbsentRetainedWorktrees`;
   2. `reconcilePrimarySynchronization`;
   3. the opening verification;
   4. `recordProvenShipmentOutcome`;
   5. `automaticFinalizationCleanup`;
   6. `captureInventory`, the final inventory;
   7. `finalizationDecision`, which writes the blockers, the lifecycle,
      `outcomeRecording`, and `nextStep`.
3. `loopCompletionBlockers` calls `assertCurrentRemoteBranchReconciliation`.
   For a GitLab target in `REMOTE_RECONCILIATION_MODES`, it requires a receipt
   that re-joins its sidecars and is current: its project, branch, and target
   revision match. It also re-runs the ancestry and supersession checks. A
   missing or stale receipt becomes a blocker, and the run relinquishes.
4. `remoteBranchesField` calls `remoteBranchCleanupReport` whenever a receipt
   exists, even when the gate failed. The report lists:
   - `pending`: finished by a merged MR at the final head, or contained in
     the target by ancestry or patch equivalence;
   - `held`;
   - `deletedExternally`;
   - `errors`;
   - whether open MR targets are `recorded` or `unknown`.

   Any pending entry, external deletion, or error makes `cleanupStatus`
   pending without blocking the close. Unknown targets alone do not.
5. 2a-i's `finalizationNextStep` picks one next step for a relinquished run
   from the blocker lines, by `PRIORITY`. Remote reconciliation comes last.
6. On a closed run, `pruneExpiredExternalDeletionPins` removes other runs'
   external-deletion pins older than a fixed 14 days, by exact old value.

`endLoop` applies the same blockers, does no pruning, reports no cleanup
status, and also accepts the untouched Ship run without a receipt.

### Deletion, held branches, and decisions

Only the agent deletes a provider branch:

1. `loop guard`;
2. one exact provider deletion of that branch;
3. `loop verify`;
4. fresh pages, a new build, and `loop reconcile-remote-branches`.

A `--decisions` file (`remote-inventory-decisions.schema.json`) names, per
branch, an `obsoleteProof` or a user-approved `supersession`, plus evidence.
The builder never makes that judgment, and the recording step checks every
proof with Git.

A decision for a branch still present approves deleting it. It is refused when
the branch is any of these:

- the target or protected;
- moved during the run;
- the source or target of an open MR;
- held by a live worktree or claim.

That approval is not persisted. `presentDecisionProposal` returns the proof
only in `summary.deletionProposals`. The recorded entry stays preserved, with
a null `obsoleteProof` and no sidecar. So the build after the deletion needs
the same decisions file again.

### `loop close-equivalent`

`closeLoopTargetEquivalent` in `scripts/lib/loop-lease-recovery.ts` needs
explicit user approval. It then:

1. calls `assertTargetEquivalentRemoteReconciliation`. That check confirms
   only that a complete final receipt exists for the current target revision.
   It runs no validator and re-joins no sidecar;
2. runs automatic cleanup;
3. writes `close-equivalent.json`, which carries no cleanup status;
4. removes the lease.

It never prunes pins. Recording a receipt needs an active controller, so a
relinquished GitLab run without a current receipt must be resumed before it
can be closed this way.

### Where runs get stuck

- No receipt at all: the agent never ran the steps.
- A stale receipt: recorded before the target moved, for example before one
  more merge and fetch.
- A build that cannot succeed. Either a branch was deleted while its MR was
  still open (GitLab can leave such an MR open), or an open MR's branch is in
  neither inventory. Only a manual workaround remains.
- A legacy run without opening evidence. That stays close-only.

## Proposed flow

### What finalize does automatically, and what it never does

Finalize does, for an eligible run:

- reads one stable final snapshot of every branch and every open, merged,
  and closed MR with read-only `glab api` GET calls, within a time limit;
- checks every raw row's fields before it filters, counts, or normalizes
  anything, and refuses a row it cannot read;
- checks every page and listing against GitLab's pagination headers and
  totals, and checks the open MR set against an independent count;
- confirms with a direct read that each needed branch missing from the
  listing is really gone;
- builds the final receipt over the lease's exact opening inventory;
- validates it with the runtime's own validator and runs the same Git proofs
  as `loop reconcile-remote-branches`;
- pins the last heads of branches deleted outside the run or deleted with an
  open MR when this clone has them. It never fetches a head to pin it, and
  the report never claims a pin it has not found. Then it records the
  receipt, its sidecars, and the lease;
- reports deletion proposals, held branches, and what is pending, and names
  the guarded deletion as the next step;
- says why it could not record, with a next step that fits whether the run
  closed or stayed open.

Finalize never:

- deletes, creates, restores, or moves a provider branch, MR, or ref;
- treats absence, an MR setting, a branch name, or a deletion proposal as
  proof;
- runs `git fetch` or moves `lease.targetRef` or any remote-tracking ref;
- writes a decision or supersession for anyone, or carries one onto a branch
  that is present again or that an open MR now needs;
- replaces evidence with weaker evidence (a failed, partial, or older
  snapshot), or keeps evidence that no longer validates;
- holds the loop locks during a network call;
- asks the user anything, or infers permission to write to the provider.

A run is eligible when all of these hold:

- its target remote is GitLab;
- its mode is in `REMOTE_RECONCILIATION_MODES`;
- it has opening evidence;
- its controller is active and owned by the caller;
- it is not an untouched Ship run (`isUnmutatedScopelessRun`);
- finalize was not given `--awaiting-user` or `--no-remote-fetch`.

### Step by step

**Phase A: the CLI layer, before any lock.** A new helper in
`scripts/simple-changes.ts`, `finalRemoteInventoryForFinalize`, runs in the
`finalize` handler before `finalizeLoop`:

1. Read the lease without a lock and decide eligibility. When the run is not
   eligible, skip and remember why.
2. Get pages. With `--final-remote-pages <file>`, read that file; no provider
   call is made. Otherwise call the adapter in-process with:
   - the target remote's identity from
     `gitLabRemoteForTargetRef(primaryCheckout, lease.targetRef)`: host and
     project from the one URL Git fetches the remote from, in a shape that
     "Identity of the target remote" accepts, read as whole answers.
     `gitLabProjectForTargetRef`, which binds the receipt, reads the same
     URL. Every call passes `--hostname`, gitlab.com included. When the
     remote has no identity, no call is made, and the failure is
     `provider-unavailable`, saying why (S3, R3-S1, R3-S2);
   - the target's primary checkout as glab's working directory, with the
     variables that select a host, a project, or another checkout removed;
   - the target branch from `targetBranchForRef`;
   - `confirmAbsent`: every branch name in the opening inventory.
3. Check the pages' shape against the pages schema, then compare the
   snapshot's target head with `currentTargetRevision(lease)`. A `--decisions`
   file or supplied pages that cannot be read or have the wrong shape become
   a `build-refused` failure, so finalize still runs and relinquishes (build
   review round 1, S1). When the heads differ, the pages are not used, because finalize does not move
   local refs and the receipt could never bind. The failure is recorded as
   `target-mismatch`.
4. Pass `finalizeLoop` a new `remoteInventory` option: the pages or the
   failure, their source (`fetched` or `supplied`), and any `--decisions`
   file.

The core library still never calls a provider. The adapter runs in the CLI
layer, and only its result enters `scripts/lib/`. The adapter throws a typed
`RemoteInventoryFetchError` (a `SimpleChangesError`) whose `kind` is
`provider-unavailable` or `incomplete-listing` and whose message is already
redacted.

**Phase B: the core, under the state and coordination locks.** A new
function, `reconcileRemoteBranchesAtFinalize(repositoryPath, lease,
finalInventory, remoteInventory, awaitingUser)`, lives in
`scripts/lib/loop-lease-remote.ts`. As 2a-i's builder asked, it is called in
`finalizeOwnedLoop` after automatic cleanup and after `captureInventory`
takes the final inventory, and before `finalizationDecision`:

1. Check eligibility again on the locked lease.
2. Compute the closure verification. To keep one computation,
   `closureVerification(lease, finalInventory)` is extracted from
   `finalizationDecision`. It covers the strict verification, verified
   delivery, held-only completion, `scopedCompletion`, and
   `shipmentFinalizationVerification`, and `finalizationDecision` calls it
   too. If it is not ok, skip (`manifest`): the run cannot close anyway, and
   nothing is recorded over a broken manifest. Recording changes neither
   worktrees nor the manifest, so the decision's own call returns the same
   answer.
3. If Phase A failed, stop here with that failure. Otherwise resolve the
   identity again and check the pages against it: pages that name another
   host or project, or no host, are `build-refused`, and a remote with no
   identity is `provider-unavailable`. Nothing is built from them (R3-S1).
4. Build with `buildRemoteInventory(pages, { opening:
   lease.openingRemoteInventory, decisions, resolveHolds,
   requireAbsenceChecks: true, requireListingChecks: true,
   requireOpenProposalTargets: true })`.
   - The three `require` options apply to fetched and supplied pages alike.
     Supplied pages must come from this runtime's fetcher, run with
     `--opening-remote-inventory`. When pages fail one of these requirements
     or the builder's listing re-checks, the failure is `incomplete-listing`.
     Every other builder refusal is `build-refused`.
   - `resolveHolds` calls 1A's `remoteBranchHolds` with the claims read from
     the coordination document and the final inventory, both under the
     coordination lock. When 1A's holds throw, the build withholds every
     proposal, as today.
   - `decisions` is the `--decisions` file, or the carry-forward set
     described in "Decisions".
5. Apply the refresh rule below.
6. Otherwise record through `recordReconciliationUnderLock(lease, inventory,
   receiptInput, verification)`, the under-lock body extracted from
   `recordRemoteBranchReconciliation`. Every check stays the same code except
   one: `verification` is finalize's closure verification instead of the
   strict manifest check (decision 8). The shared checks:
   - an active controller;
   - opening evidence;
   - provider `gitlab`;
   - the project, branch, and target revision binding;
   - the opening digest;
   - ancestry, supersession, and target-contains-head;
   - pins, sidecars, and the lease write with mutation evidence.

   Ownership stays with each caller: `requireOwnedLease` for the command, and
   `finalizeLoop`'s owner check for finalize.
7. Return the updated lease and an `attempt`. Evidence problems never throw;
   they become the attempt's `failure`. An error that is not a
   `SimpleChangesError` is a bug: it propagates to
   `relinquishAfterFinalizationError`.

`finalizationDecision` then runs on the updated lease with the attempt as a
new parameter. It resolves the attempt into the receipt's
`remoteReconciliation` field after the lifecycle is known (see "Recovery
instructions follow the lifecycle").

Phase A's network calls finish before the locks are taken. The time between
the snapshot and the locked record is covered by three things: the target
binding, the newer-snapshot rule below, and the threat model, which puts a
deliberate race between check and action out of scope.

### Refresh rule

Let R be the receipt the lease holds. R is *current* when the gate accepts
it: `remoteReconciliationCurrent(lease, inventory)` returns no reason. That
function is `assertCurrentRemoteBranchReconciliation` without the throw. It
covers the full sidecar re-join and validation, the binding, and the
ancestry and supersession checks.

- **No R:** build and record.
- **R present:** still build. A receipt can be target-current and still
  predate later deletions, because the gate's only staleness check is the
  target revision. Then:
  - if R is current and `sameReconciliation(R, built)` holds, keep R and
    write nothing (`unchanged`);
  - if R's `observedAt` is later than the snapshot's, never write. The result
    is `kept-newer` when R is current, and failure `stale-snapshot`
    otherwise. A newer observation is never replaced by an older one;
  - otherwise record the new receipt. A stale or no-longer-valid R is
    replaced, which is also how a missing sidecar heals.
- **What is reported:** the attempt's `summary`, and the build `--fetch`
  prints, only for `recorded` and `unchanged`, whose proposals rest on the
  evidence the lease keeps and the holds just resolved. A snapshot that is
  not kept (`kept-newer`, `stale-snapshot`, `record-refused`) proposes
  nothing (build review round 1, P1).
- **Fetch, build, or record failed:** write nothing more. In
  `finalizationDecision`, the gate judges R again, after any partial record
  attempt. R counts only if the gate accepts it: then the result is
  `kept-after-failure` and cleanup is pending. Otherwise the result is
  `failed`, the gate's blocker stands, and the attempt's reason is appended
  to it.

`sameReconciliation` compares a projection of both receipts and their
evidence:

- provider, project, target branch, and target revision;
- per branch, in order: name, both heads, protection, classification,
  disposition, `obsoleteProof`, and each proposal's `objectId`, state, head,
  `observedInitially`, and `observedFinally`;
- the split evidence: ancestry proofs, supersessions, external deletions,
  orphaned-proposal entries (branch, kind, last head, each MR and relation,
  absence status), and the open targets, sorted.

It ignores evidence text, `observedAt`, coverage pages and digests, and the
absence checks' response digests and times, all of which change whenever a
comment lands. Re-recording identical content would add a new immutable
external-deletion record each time; the `unchanged` rule prevents that.

### Decisions

- `loop finalize --decisions <file>` takes the same file and rules as
  `remote-inventory build`. A file replaces carry-forward, so it must name
  every decision.
- **A decision for a branch that is still present is not remembered.** The
  receipt keeps that branch preserved with a null `obsoleteProof`, and no
  sidecar records the approval. After the guarded deletion, the same
  decisions file must be passed again: to `loop finalize --decisions`, or to
  `loop reconcile-remote-branches --fetch --decisions`.
  - Why the file again, rather than persisted approvals (review finding F4),
    weighed against `SECURITY.md`:
    - *Fail toward keeping*: without the file, the deletion is recorded as
      unexplained. It is pinned and pending, and never counts as delivered or
      obsolete.
    - *Binds approval to an exact revision* and *refuses to infer
      remote-write permission*: a stored approval would be new standing
      authority over a provider branch. It would need its own binding
      (branch, head, target, run, approver), expiry, and write ordering,
      which is #25 item 1, deferred to #21.
    - The file is already the user-approved artifact the guarded step used.
  - The cost is one flag. To keep it from being forgotten:
    - `--fetch` prints "Pass the same `--decisions` file to `loop finalize`
      after deleting these branches; the receipt does not keep a decision
      for a branch that is still present." beside every `decision`-basis
      proposal;
    - the unexplained-deletion note names the flag (below).
- **Carry-forward refreshes proven deletions only.** Without a file,
  decisions carry forward from the receipt the lease already holds, current
  or stale, and only from entries it already records as proven deletions:
  - an entry recorded as `deleted-proven-obsolete` with `obsoleteProof`
    `target-contains-head` or `provider-diff-empty` carries its proof and
    evidence;
  - an entry with a supersession carries it from the supersession sidecar,
    re-joined with `validateRemoteBranchSupersessionRecord`. If that sidecar
    cannot be re-joined, nothing is recorded, and the failure is
    `carry-forward-incomplete`, which asks for the decisions file.

  A carried decision applies only to a branch still absent from the fresh
  snapshot. It is dropped in three cases:
  - the branch is present again, so a carried decision never becomes
    approval to delete;
  - fresh provider records already prove the deletion through a merged MR;
  - an open MR in the fresh snapshot now comes from or goes into the branch.
    The branch is then recorded as deleted with an open MR (below), and the
    entry's evidence says the recorded decision was not carried.

  A carried decision never refuses the build.
- An explicit decision for a deleted branch that an open MR still comes from
  or goes into refuses the build (`build-refused`): "the decision for X cannot
  record its deletion: merge request !N is open from or into it; remove the
  decision, and the branch is recorded as deleted with an open merge request
  and kept pending, or restore the branch."
- Recording re-checks every proof with Git against the current target, as the
  command does.
- A branch this run deleted under a decision it never recorded, with no file
  given, is treated as deleted outside the run. That fails toward keeping: the
  head is pinned, cleanup stays pending, and the branch never counts as
  delivered or obsolete. The note says so: "No merged merge request, recorded
  decision, or approval in this run proves this deletion, so it is treated as
  deleted outside this run. If this run deleted it under a decisions file,
  pass that file to `loop finalize --decisions`."

### Provider deletion stays a guarded step

I checked whether finalize could delete `merged-proposal-head` proposals
itself as safely as the guarded step. It cannot yet:

1. **Finalize must always be able to finish.** It runs before every reply,
   including pauses. Provider writes need push authorization
   (`gitPushAuthorization`) and may meet harness permission prompts. A write
   could stall or fail the one command that must always release or
   relinquish. The deterministic layer also refuses to infer remote-write
   permission.
2. **No compare-and-swap.** GitLab's branch deletion API takes no expected
   head, so a cooperating agent's late push between the snapshot and the
   deletion would be removed from GitLab. The guarded step has the same gap,
   but as one explicit act right after `loop guard`. A compare-and-swap
   deletion would close it, for example `git push
   --force-with-lease=<branch>:<head> <remote> :<branch>` (to be verified
   against GitLab), but that is a separate command design.
3. **Squash and rebase merges.** `merged-proposal-head` proves GitLab merged
   that head, not that the target contains it. Deleting the branch leaves
   only `refs/merge-requests/<iid>/head`. That is recoverable only until
   GitLab deletes that ref, 14 days after the merge, so removing the last
   branch ref deserves an explicit step.
4. **No dogfooding.** 0.34.0 ships under 0.33.0, so this release could not
   exercise an automatic deletion on its own branches.

So finalize reports the proposals and names the guarded steps. An agent that
wants them deleted in the same run does three things:

1. runs the new `loop reconcile-remote-branches --fetch` before finalize,
   passing the decisions file if it has one;
2. deletes each proposal the guarded way;
3. finalizes with the same decisions file, which refreshes and records the
   final receipt.

Otherwise the branches stay pending, and the next run's final build proposes
them again.

### Flags and output

- `loop finalize` gains three flags:
  - `--decisions <file>`;
  - `--final-remote-pages <file>`: use these pages and make no provider call;
  - `--no-remote-fetch`: 0.33.0 behavior, no automatic reconciliation.

  Passing both of the last two is a usage error. On a run that is not
  eligible, supplied pages are ignored with a note.
- `loop reconcile-remote-branches --fetch [--decisions <file>]` (decision 5)
  runs Phase A and Phase B without finalizing. It keeps the command's strict
  manifest check, applied before `unchanged` or `kept-newer` can reuse the
  recorded receipt, and prints the build summary, including
  `deletionProposals`, `heldBranches`, and the decisions-file reminder.
  `--fetch` and `--receipt` are mutually exclusive.
- The finalization receipt gains `remoteReconciliation`, next to 2a-i's
  `outcomeRecording` and `nextStep`:

  ```json
  {
    "source": "fetched | supplied | none",
    "result": "recorded | unchanged | kept-newer | kept-after-failure | skipped | failed",
    "skippedBecause": "not-gitlab | mode | legacy | untouched | paused | opted-out | manifest",
    "observedAt": "<snapshot time>",
    "receiptDigest": "<digest of the receipt the lease holds after this step>",
    "failure": { "kind": "<kind>", "detail": "<redacted, at most 500 characters>" },
    "next": { "summary": "<plain words>", "command": "<command or null>" },
    "summary": {
      "deletionProposals": [],
      "heldBranches": [],
      "movedBranches": [],
      "arrivedBranches": [],
      "externallyDeletedBranches": [],
      "deletedWithOpenProposal": [],
      "branchlessProposals": []
    }
  }
  ```

  Fields appear only when they apply; `next` appears only with `failure`.
  The failure kinds are:
  - `provider-unavailable`;
  - `incomplete-listing`;
  - `target-mismatch`;
  - `build-refused`;
  - `record-refused`;
  - `stale-snapshot`;
  - `carry-forward-incomplete`.
- `remoteBranches` gains `deletedWithOpenProposal` and `branchlessProposals`
  (#25 item 2, below).
- The finalize result, not the receipt, gains `expiredExternalDeletionRecords`
  next to `expiredExternalDeletionPins`.

### Recovery instructions follow the lifecycle

A failed refresh can end in either lifecycle: a run with a current receipt
and no other blocker closes, and any other run relinquishes. So the next step
is chosen only after `finalizationDecision` has decided the lifecycle (review
finding F5). `remoteReconciliationField(attempt, lifecycle, blockers, lease,
context)` runs inside `finalizationDecision`, after the lifecycle and before
the receipt is assembled. It resolves `result`: `kept-after-failure` when no
blocker is of a `remote-reconciliation-*` kind, and `failed` otherwise. It
then picks `next`:

- **Relinquished**, by failure kind. The run stays open, so the step leads
  back to finalize:
  - `provider-unavailable`, `incomplete-listing`: "Finalize could not read a
    complete listing from GitLab: DETAIL. Resume the run and finalize again
    once GitLab answers; finalize reads it itself." Command: `simple-changes
    loop start --mode resume --agent-id A --repo R`. When DETAIL is a target
    remote with no identity, a retry would refuse the same way, so the step
    is the manual path: "Resume the run, then give the target remote one
    supported URL and finalize again, or record the reconciliation yourself
    with `loop reconcile-remote-branches --receipt` and finalize with
    `--no-remote-fetch`." Command: resume.
  - `target-mismatch`: "GitLab's BRANCH is at X, but the run's target ref is
    at Y. Fetch the target, then resume the run and finalize again; finalize
    checks the shipment outcome against the new target." Command: `git -C
    PRIMARY fetch REMOTE`.
  - `build-refused`, `record-refused`, `stale-snapshot`: "MESSAGE Fix what it
    names, then resume the run and finalize again." Command: resume.
  - `carry-forward-incomplete`: "A recorded decision could not be carried
    forward. Resume the run and finalize again with `--decisions <file>`."
    Command: resume.
- **Closed** (only `kept-after-failure`). There is nothing to resume, so the
  step says what will refresh it: "The run closed. Finalize could not
  refresh the remote-branch reconciliation (DETAIL), so cleanup stays pending
  on the receipt recorded at TIME. Nothing needs resuming: the next Ship,
  Integrate, or Reconcile run on this repository records a fresh
  reconciliation when it finalizes. To check sooner, fetch an opening
  inventory and start a Reconcile run: `remote-inventory build`, then `loop
  start --mode reconcile --opening-remote-inventory <file>`." Command: `bun
  SKILL_DIR/scripts/adapters/gitlab-remote-inventory.ts --hostname H
  --project P --target-branch B --output <opening-pages.json>`, with the
  identity's host and project. When the target remote has no identity, the
  command is null, because a host filled in by hand could be another
  endpoint's. The summary then says that automatic reconciliation reads
  nothing for that remote until it has one supported URL, so each run
  records its reconciliation with `loop reconcile-remote-branches --receipt`
  and finalizes with `--no-remote-fetch`.
- **Deletion proposals on a closed run (R3-P1).** The text finalize prints
  lists each proposal as a fact. It then leads to a fresh Reconcile run:
  fetch and build an opening inventory, `loop start --mode reconcile
  --opening-remote-inventory <file>`, then `loop reconcile-remote-branches
  --fetch` for refreshed proposals. Only a branch that run proposes is
  deleted, at the head it names, with `loop guard`, that exact deletion, and
  `loop verify`, and then that run finalizes. A decision-basis proposal
  needs its decision again there. The cleanup report follows the same rule,
  because finalize builds it once the lifecycle is known. On a closed run,
  the external-deletion note says the run closed without the decisions
  file, instead of naming `loop finalize --decisions`. The error for a head
  this clone lacks says the next run's finalize checks it again, instead of
  "finalize again". No closing path names a step that needs the lease it
  removed.

On a relinquished run, 2a-i's `nextStep` comes from the blocker lines. When
finalize tried and failed, 2b appends one sentence to the gate's blocker
line, whether that line is `MISSING_REMOTE_RECONCILIATION_BLOCKER` or the
stale line. It also wraps a validation failure of the recorded receipt in a
stable prefix. Each gets a new kind in `finalization-next-step.ts`:

| Kind | Line it matches | Step |
|---|---|---|
| `remote-reconciliation-unreadable` | either gate line followed by "Finalize could not read a complete listing from GitLab" | resume, as above |
| `remote-reconciliation-target-moved` | either gate line followed by "Finalize did not use GitLab's listing because its" | fetch, as above |
| `remote-reconciliation-refused` | either gate line followed by "Finalize could not record the reconciliation" | resume, as above |
| `remote-reconciliation-decisions` | either gate line followed by "Finalize could not carry a recorded decision forward" | resume, as above |
| `remote-reconciliation-invalid` | "Cannot end the loop with a remote-branch reconciliation receipt that no longer validates:" | "The recorded receipt or one of its records no longer matches (DETAIL). Resume the run and finalize again; finalize reads GitLab and records the receipt and its records again." Command: resume |

- **Order.** The new patterns go in `FINALIZATION_BLOCKER_PATTERNS` before
  the two generic remote entries, because the first match wins, and the new
  kinds go in `PRIORITY` just before `remote-reconciliation-missing`.
- **Generic steps.** The generic `remote-reconciliation-missing` and `-stale`
  steps change to "Resume the run and finalize again; finalize reads GitLab
  and records the reconciliation itself (unless `--no-remote-fetch`)", with
  the resume command.
- **Older receipts.** Lines written by older runtimes still classify as
  before.

## Fetcher changes

All in `scripts/adapters/gitlab-remote-inventory.ts`.

### Bounded and non-interactive calls

- Each `glab api` call has a 30-second timeout (the `REMOTE_GIT_TIMEOUT_MS`
  precedent).
- The whole fetch, absence checks included, has a 180-second deadline,
  checked before every call.
- stdin is ignored, so nothing can wait for a person.
- A timeout or a passed deadline is `provider-unavailable`, never a short
  page.

### Reading one response

- **The call.** The argument array is fixed: `glab api --hostname H
  --include <endpoint>`. The host is always named, gitlab.com included, and
  the endpoint names the project, so glab never picks either from the
  checkout it runs in or from its environment (S3).
- **Parsing.** The output is a status line `HTTP/<version> <code> <reason>`,
  header lines, a blank line (CRLF or LF), then the body. Header names are
  compared without regard to case. A header that appears twice, or that
  cannot be parsed, fails the check.
- **Status.**
  - A project, listing, or count call needs exactly 200.
  - An absence call needs exactly 404, with a JSON body whose `message` is
    `404 Branch Not Found`. A probe on 2026-10-28 showed `HTTP/2.0 404 Not
    Found`, that body, and exit 1. `404 Project Not Found` or any other
    status fails.
  - glab exits non-zero for a 4xx or 5xx response. Exit 1 is accepted only
    for an absence call whose output parses as that 404.
- **Digest and saved bytes.** `responseDigest` stays the SHA-256 of the body
  bytes only, and `--raw-dir` saves the body, so the digest still matches the
  saved file.

### Raw rows are checked before anything filters them

This resolves review finding R2-1. Totals, raw-row counts, and the open count
show how many rows there are, not what each row is. So a row whose identity
cannot be read can leave `proposals` while every count still matches. 2b
therefore checks each raw row before any filter, count, or normalization
touches it. It requires the fields that each safety decision reads.

**The project's own ID.** Each read starts with `GET projects/<project>`.
The call needs status 200 and a JSON object whose `id` is a positive safe
integer; call it P. P belongs to the read's normalized content, so the two
matching reads must agree on it. It is written to `listing.projectId`. The
listing asks for merge requests into P, so every merge request row must name
P as its target project.

**Branch rows**, checked by `checkBranchRow`:

| Field | Accepted values | Decisions that read it |
|---|---|---|
| `name` | a non-empty string | the ledger key: the opening match, holds, open targets, absence checks |
| `commit.id` | 40 or 64 lowercase hexadecimal characters | exact-head proofs, moved branches, pins, the target binding |
| `protected` | a boolean | preserving protected branches |

0.33.0 already refuses most of these, through `normalizeBranch` and the pages
schema. 2b keeps those refusals and adds the field's name to each message.

**Merge request rows**, checked by `classifyMergeRequestRow(row, P)` on every
row, forks included, in this order:

| Field | Required on | Accepted values | Decisions that read it |
|---|---|---|---|
| `iid` | every row | a positive safe integer | `objectId`: duplicates, matching opening and final records, open targets, records |
| `state` | every row | `opened`, `locked`, `merged`, or `closed`, looked up with `Object.hasOwn` | open, merged, or closed; the open count |
| `target_project_id` | every row | exactly P | that the merge request goes into this project, so its target is one of this project's branches |
| `source_project_id` | every row | a positive safe integer, or `null` | whether the merge request comes from this project |
| `target_branch` | open rows, forks included | a non-empty string | open targets: holds, F1's dependents, absence checks |
| `source_branch` | same-project rows | a non-empty string | ledger matching, `source` dependents, branchless entries |
| `sha` | same-project rows | 40 or 64 lowercase hexadecimal characters, or `null` | exact-head proofs, deletion candidates, heads in records |

- **Required only where read.** Nothing reads a fork's `source_branch` or
  `sha`, or the `target_branch` of a closed or merged merge request. So none
  of those is required, and a fork row without them is not refused.
- **Missing differs from `null`.** A field is missing when its key is
  absent. `null` is a value, accepted only where the table lists it.
- **Refusal is immediate.** A row that fails a check refuses the whole fetch
  at once with `incomplete-listing`. The detail names the page, the merge
  request's IID or the branch name when it can be read, and the field. For
  example: "GitLab returned merge request !2 without `source_project_id`, so
  finalize cannot tell whether it comes from this project, and that decides
  whether a branch here is still needed." Nothing from that read is
  filtered, counted, or normalized. There is no retry: a listing that changes
  mid-read moves rows between pages, but it does not strip a field from one.

**What each merge request row is.** After its checks, a row is exactly one
of these:

- **Same-project:** `source_project_id` equals P. The row is normalized into
  `proposals`.
- **Fork:** `source_project_id` is a positive integer other than P. The row
  is set aside.
- **Source project deleted:** `source_project_id` is `null`. GitLab sets the
  field to null when it deletes the source project. P exists, because this
  read returned it, so the merge request cannot come from this project. The
  row is set aside with its own reason. GitLab's own reports describe this
  nulling, but its API documentation does not, so the builder of 2b checks
  GitLab's source to confirm it. If GitLab never nulls the field, `null`
  refuses like a missing field.

Every open row adds an open target, whatever its class. A `sha` of `null` on
a same-project row is recorded as a null head, as in 0.33.0. It never equals
any head, so it never proves a merge, a deletion, or a deletion candidate. An
open merge request with a null head still preserves its branch and still
counts as a dependent. No other field accepts `null`.

**Set-aside rows are named.** Each proposal page gains `setAside: [{
objectId, state, reason }]`. It holds one item for each row left out of
`proposals`, and `reason` is `fork` or `source-project-deleted`. So the
pages file names every row it leaves out of `proposals`, with the reason.

**The sweep.** The tables cover every raw field the fetcher reads. Nothing
else in a GitLab response reaches a decision. The headers, the absence
check's status and message, and the open count's `X-Total` have their own
checks elsewhere under "Fetcher changes". The names for absence checks come
only from rows that passed. Phase A's target comparison reads the target
branch's checked row.

### Checks for one page

For page p of a listing, with N = 100 asked for:

- `X-Page` equals p, `X-Per-Page` equals N, and `X-Prev-Page` is empty on
  page 1 and p − 1 otherwise.
- `X-Next-Page` is empty or p + 1. Empty marks the last page, and only the
  last page.
- The body is a JSON array with r raw rows, counted as GitLab returned them,
  before normalization and before merge requests from forks are set aside.
  r ≤ N.
- A page with a next page has exactly N rows.
- A last page after page 1 has at least one row; an empty one means the
  listing shrank while it was read.

### Checks for one listing read

GitLab documents `x-total` and `x-total-pages` and leaves them out "if a query
returns more than 10,000 records"
(<https://docs.gitlab.com/api/rest/#other-pagination-headers>).

- Within one read of one listing, `X-Total` and `X-Total-Pages` are either on
  every page or on none, and where present they have the same values on every
  page.
- When present, with T = `X-Total` and P = `X-Total-Pages`:
  - P = ⌈T / N⌉. An empty listing may report P as 0 or 1.
  - A page with a next page has p < P.
  - The last page has p = max(P, 1) and T = N × (p − 1) + r, so the raw rows
    of the whole read add up to T.

  The review's example now refuses: a last page that advertises `X-Total: 2`
  but returns one row.
- **Branches without totals refuse.** Without totals, a branch listing has
  nothing independent to check a short last page against, so it fails with
  `incomplete-listing`: "GitLab does not report a total for listings over
  10,000 items, so the branch listing cannot be checked for completeness."
- **Merge requests without totals.** A merge request listing without totals
  is accepted only when every other check passes and the open count below
  matches. Completeness matters for open MRs: they preserve branches, hold
  targets, and block deletions, and the count checks exactly those. A merged
  or closed MR left out can only remove evidence:
  - a missing merged record makes a deleted branch an external deletion,
    which is pending, and keeps a present branch from being proposed;
  - a missing closed record can only switch an audited deletion between
    `closed-unmerged` and `no-proposal`, and both still need a decision plus
    Git or provider proof.

  Either way the result fails toward keeping.

### Open merge request count

After each pass over the merge request listing, the fetcher makes two count
calls:

- `GET projects/<project>/merge_requests?state=opened&scope=all&per_page=1&page=1`;
- the same with `state=locked`.

Both need status 200 and `X-Total`. Their sum must equal the raw rows in
states `opened` and `locked` across the pass, forks included. Without
`X-Total` (more than 10,000 open MRs), the count refuses as
`incomplete-listing`.

The count checks how many rows are open, not whose they are. An open
same-project row misread as a fork still counts once, so the count cannot
catch R2-1. The raw row checks above catch it, and they run first, so every
row the count compares has a known state.

The builder of 2b must check against GitLab's documentation or source
whether `state=opened` already includes `locked`. If it does, the second
call is dropped. Either way, a mismatch only refuses, which fails toward
keeping.

### Stable reads

- One read is the project read, the branch listing, the merge request
  listing, and the count. Its normalized content includes P and the
  set-aside rows, so two matching reads agree on both.
- A read that fails any check above is unsettled. It counts as an attempt,
  but never as one of the two matching reads, because a listing changing
  mid-read can cause any of those failures.
- The fetcher makes at most `STABLE_READ_ATTEMPTS` (4) reads and needs two
  consecutive reads that pass every check and normalize identically.
  Otherwise it refuses with the last failure (`incomplete-listing`).
- Transport and status failures refuse at once (`provider-unavailable`): glab
  missing, a non-zero exit, a status other than the one required, a timeout,
  or the deadline.
- A raw row that fails its checks also refuses at once, as
  `incomplete-listing`.

### Absence checks

After the two matching reads, the fetcher confirms each name it must confirm
with `GET projects/<project>/repository/branches/<name>`. The names are:

- same-project open MR source branches missing from the branch listing;
- open MR target branches, from any project, missing from the listing;
- the names in `confirmAbsent` missing from the listing.

Each name must pass `git check-ref-format refs/heads/<name>`, run with an
argument array, before any call. Otherwise the fetch refuses. The name is
encoded with `encodeURIComponent`, and every `.` also becomes `%2E`, so no
path segment can be `.` or `..`. It is passed as one argument.

- The required 404 adds `{ name, status: 404, responseDigest, observedAt }` to
  a new optional `absenceChecks` list in the pages.
- 200 refuses: "the listing skipped branch X, or it was just created; fetch
  again".
- Anything else refuses.

### Pages file additions and the builder's re-checks

`remote-inventory-pages.schema.json` gains four optional fields:

- `rawItemCount` on every page;
- `setAside` on every proposal page: `[{ objectId, state, reason: "fork" |
  "source-project-deleted" }]`, with `state` normalized as for proposals;
- a top-level `listing`: `{ perPage: 100, projectId, branches: {
  advertisedTotal }, proposals: { advertisedTotal | null, openCount } }`;
- a top-level `absenceChecks`.

The 0.34.0 fetcher always writes `rawItemCount`, `setAside`, and `listing`,
and writes `absenceChecks` when it is not empty. Pages without them stay
readable by 0.34.0's `remote-inventory build`.

When `listing` is present, `readSnapshot` in the builder re-checks:

- cursors are page numbers: page i has `cursorIn` null for i = 1 and
  `String(i)` otherwise, and `cursorOut` is `String(i + 1)`, or null on the
  last page;
- `listing.projectId` is a positive integer;
- every page has `rawItemCount`, and every proposal page has `setAside` and
  `openProposalTargets`. A branch page's `rawItemCount` equals its branch
  count. A proposal page's equals its proposals plus its set-aside rows;
- each `objectId` appears once across every page's proposals and set-aside
  rows;
- on each proposal page, the open targets name exactly that page's open
  proposals and open set-aside rows, each once. Open includes `locked`,
  which the fetcher already normalizes to open;
- a page with a next page has exactly `perPage` raw rows. The last page has
  between 1 and `perPage`, except a single empty page;
- the branch raw rows add up to `branches.advertisedTotal`, which must not
  be null;
- the proposal raw rows add up to `proposals.advertisedTotal` when it is not
  null;
- the `openProposalTargets` add up to `proposals.openCount`;
- each `absenceChecks` name appears once and is absent from the branch
  pages.

These checks read what the fetcher wrote, not GitLab's raw rows. They prove
that no row was lost between the raw count and the normalized pages, and
that every row left out of `proposals` is named with its reason. Only the
fetcher's raw checks can prove that a set-aside row really comes from
another project or a deleted one. That is why R2-1 is fixed in the fetcher.
As before, supplied pages must come from this runtime's fetcher.

Finalize sets `requireListingChecks`, so supplied pages without `listing`
fail with `incomplete-listing`: "these pages do not carry the fetcher's
listing checks; fetch them with this runtime's fetcher". The manual build
accepts them, as 0.33.0 did.

### Redaction, GET only, and the standalone command

- glab's stderr, a failing status line, and any echoed body pass through
  `redactSecrets` (`scripts/lib/redact.ts`) before any message, receipt, or
  report.
- Tests assert that `-X`, `--method`, `-f`, `-F`, `--input`, and
  `--paginate` never appear in the argument array.
- The standalone command gains `--opening-remote-inventory <file>` to confirm
  the opening branches the same way, and requires `--hostname`: the host from
  the target remote URL, gitlab.com included, letters, digits, dots, and
  hyphens only. Its pages record that host as `hostname`. Finalize and
  `--fetch` use supplied pages only when it is the target remote's own host
  and the project is its own (R3-S1). For a remote with no identity, the
  fetcher cannot name the endpoint, so such pages are never used
  automatically.

## #25 item 2: open merge requests that lost a branch

### Three shapes

A branch an open MR needs can go missing in three ways:

- **Deleted, MR from it (`source`).** An opening branch was deleted during
  the run while an MR from it is still open in the final snapshot. 0.33.0's
  `deletedEntry` refuses.
- **Deleted, MR into it (`target`).** An opening branch was deleted during
  the run while an MR into it, from any project, is still open in the final
  snapshot. 0.33.0 records this as `deleted-merged` when the branch's own MR
  merged at its head, or as an external deletion otherwise (review finding
  F1).
- **Branchless MR.** A same-project open MR whose source branch is in neither
  inventory: it arrived and went during the run, or was deleted before the
  opening. 0.33.0's `assertOpenProposalsAccounted` refuses, at the final
  build or already at the opening build, so a stale MR like that also
  prevents `loop start`.

A branch deleted with no open MR from or into it is 0.33.0's external
deletion or merged deletion and is unchanged.

### Builder

- **`deletedEntry` first collects the open dependents** from the final
  snapshot, before it looks at any proof:
  - open final MRs from the branch (relation `source`);
  - `snapshot.openTargets` entries whose `targetBranch` is the branch
    (relation `target`).

  `requireOpenProposalTargets` (finalize and `--fetch`) refuses pages whose
  targets are unknown. The manual build with unknown targets keeps 0.33.0's
  result, and the report then counts it as pending (below).

  The `source` relation is only as good as the fetcher's split between
  same-project and set-aside rows. A row whose project IDs cannot be read
  therefore refuses the fetch; it never drops out of the dependents (see
  "Raw rows are checked before anything filters them").
- **With any dependent:**
  - an explicit decision refuses, as written in "Decisions". A carried
    decision is dropped;
  - a `source` relation needs an absence check for the branch. Without one
    the build refuses, as today. With `requireAbsenceChecks`, every missing
    opening branch needs one anyway;
  - `mergedProof` is never consulted: the branch is never `deleted-merged`
    while any MR from or into it is open;
  - the entry gets the external-deletion shape: classification `ambiguous`,
    disposition `deleted-proven-obsolete`, a null `obsoleteProof`, no final
    head, and `externalDeletion.lastHeadRevision` set to the opening head.
    It keeps every MR record of the branch in `proposals`, including a
    merged one at the exact head;
  - when an absence check exists, the entry also gets a new split key,
    `orphanedProposals: { kind: "deleted-branch", openProposals: [{
    objectId, relation, headRevision? }], absence }`;
  - its evidence says, for example: "Deleted while merge request !15 into it
    was still open. Merge request !12 merged its head, but the deletion is
    not recorded as proven while another open merge request depends on the
    branch."
- **Branchless MRs become a ledger entry.**
  `assertOpenProposalsAccounted` becomes `branchlessEntries`.
  - **At the opening build:** a same-project open MR whose source branch is
    not listed is accepted only with an absence check. It is left out of the
    opening ledger, as merged and closed MRs of long-gone branches already
    are, and is listed in `summary.branchlessProposals`. The opening
    receipt's shape is unchanged, so `loop start` and 0.33.0 read it as
    before.
  - **At the final build,** each such source branch, with an absence check,
    becomes one ledger entry appended after the arrived branches, sorted by
    name:
    - both heads null and `protected: false`;
    - classification `open-proposal`, disposition `preserved-open-proposal`,
      and a null `obsoleteProof`;
    - `proposals`: every final same-project MR from that branch name, each
      marked `observedInitially: false`, at least one of them open;
    - `orphanedProposals: { kind: "branchless", openProposals, absence }`;
    - evidence such as: "Open merge request !21 names source branch
      feature/x, which neither inventory lists; GitLab answered 404 for it
      at TIME. No branch exists to preserve or delete."

    The entries are appended before `ledgerNames` is computed, so their
    proposals count in the final proposal coverage: `coveragePages` counts
    every proposal whose source branch is in the ledger. They are excluded
    from the initial phase, because they are not observed initially.
    Neither branch count includes the entry. So the opening digest and the
    validator's counts hold.

    Without an absence check, the build still refuses, as today.
- **`requireAbsenceChecks`** (finalize's own build): every opening branch
  missing from the final listing needs an absence check, including
  `deleted-merged` ones. A skipped listing item then cannot pose as a
  deletion and make a remaining branch read as clean.
- **`presentDecisionProposal` is unchanged.** It already refuses whatever a
  later build would refuse, and holds keep a present branch that an open MR
  targets from being proposed.

### The orphaned-proposals record

The `orphanedProposals` keys are split out before validation, like
`externalDeletion`, so the embedded receipt keeps the 0.33.0 schema. The
recorder writes them to a new immutable file per receipt,
`remote-branch-orphaned-proposals/<run-id>/<receipt digest>.json`. It follows
the external-deletion record's rules: written before the lease, never
rewritten, and never read for another receipt. Its schema is the new
`remote-branch-orphaned-proposals.schema.json`:

```json
{
  "schemaVersion": 1,
  "runId": "<run>",
  "receiptDigest": "<64 hex>",
  "entries": [
    {
      "branch": "topic",
      "kind": "deleted-branch",
      "lastHeadRevision": "<opening head>",
      "openProposals": [
        { "objectId": "15", "relation": "target" },
        { "objectId": "12", "relation": "source", "headRevision": "<sha or null>" }
      ],
      "absence": { "status": 404, "responseDigest": "<64 hex>", "observedAt": "<time>" }
    },
    {
      "branch": "feature/x",
      "kind": "branchless",
      "lastHeadRevision": null,
      "openProposals": [
        { "objectId": "21", "relation": "source", "headRevision": "<sha or null>" }
      ],
      "absence": { "status": 404, "responseDigest": "<64 hex>", "observedAt": "<time>" }
    }
  ]
}
```

The entries are sorted by branch, and each branch is named once. A
`branchless` entry has only `source` relations and a null `lastHeadRevision`.
`orphanedProposalsForReceipt(value, runId, receipt)` re-joins the record
strictly, as `externalDeletionsForReceipt` does: another run or digest fails
closed.

### Validator

`validateRemoteBranchReconciliation` gains an optional context argument:
`{ orphanedProposals, openProposalTargets }`. When recording, both come from
the split input. At the gate, the orphaned-proposals record is read by digest
(strict), and the open targets come from their sidecar (lenient, as today).
The new rules:

1. **An entry with both heads null** (`isBranchlessShape`) is valid only with
   a `branchless` record entry. It must not be the target or protected. It
   must be classified `open-proposal`, `preserved-open-proposal`, with a null
   `obsoleteProof`. Every proposal must be marked `observedInitially: false`
   and observed finally. The record's `source` relations must equal exactly
   its open proposals, by `objectId` and head. Without the record it refuses:
   "a branch in neither inventory needs its orphaned-proposal record". 0.33.0
   refuses this entry too, at `assertObserved`.
2. **An external-deletion entry with an open final proposal from it** is
   valid only with a `deleted-branch` record entry whose `source` relations
   equal exactly those open proposals. It still needs its external-deletion
   record. This replaces the unconditional "an open proposal branch cannot be
   deleted" in `validateExternalDeletion`, which 0.33.0 keeps.
3. **A `target` relation** in a record entry must appear in the open targets
   when they are known. An external-deletion entry with only `target`
   relations is valid with or without a record entry, because its shape is
   already a plain external deletion and claims nothing. The record is
   optional, but its integrity is not. When a record file exists at the
   receipt's digest, it must re-join strictly and pass these rules for every
   entry, including target-only ones.
4. **A proven deletion that a known open target names** refuses: a
   `deleted-merged` entry, or a `deleted-proven-obsolete` entry with a proof
   or a supersession. The message: "an open merge request targets this
   deleted branch, so its deletion cannot be recorded as proven". This is the
   F1 rule. It also catches a hand-built receipt, and a receipt 0.33.0
   recorded with that gap.
5. **A record entry** for a branch outside the ledger, or for an entry of
   another shape, refuses.

`validateRecordedRemoteBranchReconciliation` reads the record and passes the
context. Its `needs` list, which explains a missing sidecar, gains "orphaned
proposal record" for shapes 1 and 2. `remoteReconciliationCurrent` wraps any
validation failure of the recorded receipt in "Cannot end the loop with a
remote-branch reconciliation receipt that no longer validates:".

### Report

`remoteBranchCleanupReport` gains an `orphaned` input and two lists.
`orphaned` takes one of three values:

- the record, re-joined for this receipt;
- `"missing"`, when no file exists at the receipt's digest;
- `{ failure }`, when a file exists but does not re-join.

The two lists:

- **`deletedWithOpenProposal[]`**: `{ name, lastHeadRevision, openProposals:
  [{ objectId, relation, headRevision? }], pinRef, pinExpiresAt?, note }`.
  - `headRevision` appears only on a `source` relation, and it is that merge
    request's own head (null when GitLab records none). A `target`
    relation's merge request comes from another branch, so its head says
    nothing about the deleted branch and is never shown as its head.
  - An external-deletion entry goes here, instead of `deletedExternally`, when
    the record names it, when the receipt shows an open MR from it, or when
    recorded open targets name it. Nothing is listed twice.
  - A proven deletion named by recorded open targets also goes here, with an
    error: that can only be a receipt recorded before 2b.
- **`branchlessProposals[]`**: `{ objectId, sourceBranch, headRevision, note
  }`, one per open MR of each branchless entry. `headRevision` comes from the
  merge request's final observation, which rule 1 requires. The note: "Merge
  request !21 is open, but its source branch feature/x no longer exists. It
  was open at Y when this run last read it, so GitLab likely still has that
  head at refs/merge-requests/21/head. Fetch that ref, and restore the branch
  only if the fetched commit is exactly Y. Or close the merge request." When
  the merge request records no head, everything after the first sentence
  becomes "GitLab records no head for it, so close it, or restore the branch
  from a clone that has its work."

**The last head is checked live, never assumed (review finding R2-2).** The
unchanged `pinExternallyDeletedHeads` pins a last head only when this clone
has the commit, and finalize never fetches one. So a shallow or freshly made
clone, or a branch pushed from another clone, leaves the head unpinned. That
state is supported. A pin can also be removed after recording. So the report
never infers a pin from a record, and it checks every pin when it reports.

`lastHeadKeep(repositoryPath, runId, head, retentionDays)`, a new helper in
`scripts/lib/remote-branch-prune.ts`, does this for `deletedWithOpenProposal`
and `deletedExternally` alike. `keepNote` and the live pin check that
`externallyDeletedItems` makes today move into it. It finds the newest live
pin of this run for the head (`liveExternalDeletionPin`), then returns one of
four states:

| State | `pinRef` | `pinExpiresAt` | Sentence in the note |
|---|---|---|---|
| Pinned | the live pin | the pin's time plus the policy retention | "Its last head this run observed, X, is pinned at REF until TIME." |
| In this clone, unpinned | null | absent | "Its last head this run observed, X, is in this clone, but nothing pins it, so Git may remove it; create a branch or tag at X now if the work is still needed." |
| Not in this clone | null | absent | "Its last head this run observed, X, is not in this clone, so nothing pins it." Then one route sentence for each merge request *from this branch* whose final observation in this run is at exactly X (see "Merge request head refs are routes to check" below). Without one: "No merge request from this branch was at that head when this run last read it; fetch it from a clone that has it if the work is still needed." |
| Unchecked: the pin listing failed | null | absent | "Whether a pin keeps its last head, X, could not be checked." `errors` gains "Whether a pin keeps the last head of NAME could not be checked: REASON." |

- **An unchecked pin keeps the item.** It stays listed, and it keeps cleanup
  pending through the error. In 0.33.0 a failed pin listing replaced the
  whole report with one error.
- **What "last head" means.** It is the opening head, the last head this run
  observed. A branch that moved before it was deleted may have had a later
  head, which only a `source` merge request's own head can show.

**Merge request head refs are routes to check, never kept copies (review
finding R3-1).** GitLab's `refs/merge-requests/IID/head` follows the merge
request's current head, so it moves when its source branch is pushed again.
GitLab also deletes it 14 days after the merge request merges or closes
([GitLab: check out merge requests through the head
ref](https://docs.gitlab.com/user/project/merge_requests/merge_request_troubleshooting/#check-out-merge-requests-locally-through-the-head-ref)).
Finalize never reads that ref, so a receipt can show only what the merge
request's head was when this run last read it. So the report names such a
ref only as a route, and never says GitLab keeps or pins it.

`lastHeadRoutes(proposals, head)`, a new pure helper beside `lastHeadKeep`,
picks the routes for a last head X. Both lists use it in the "Not in this
clone" state:

- **Only a final observation at exactly X qualifies.** The candidates are
  the entry's own `proposals`, which are merge requests from this branch. A
  record qualifies only when its `headRevision` is exactly X and it is not
  marked `observedFinally: false`. So the record is that merge request's
  final observation in this run, whether it is unchanged since the opening
  or marked `observedInitially: false`.
- **A record kept only as history never qualifies.** When a merge request
  changed during the run, the ledger keeps its opening record, marked
  `observedFinally: false`, and adds its final record (`mergedProposalRecords`
  in `scripts/lib/remote-inventory.ts`). A merge request open at X at the
  opening and at Y when the branch disappeared therefore has a record at X,
  while its head ref holds Y. That X record names no route. A `target`
  relation's merge request is never a candidate, because it comes from
  another branch.
- **Open in its final observation: a likely route.** "Merge request !IID from
  this branch was open at X when this run last read it, so GitLab likely
  still has that head at refs/merge-requests/IID/head. Fetch that ref, and
  restore the branch only if the fetched commit is exactly X."
- **Merged or closed in its final observation: a possible route, with
  unknown availability.** "Merge request !IID from this branch was STATE at X
  when this run last read it. GitLab deletes a merge request's head ref 14
  days after it merges or closes, and this run did not check whether
  refs/merge-requests/IID/head still exists. If it does, fetch it, and
  restore the branch only if the fetched commit is exactly X; otherwise
  fetch X from a clone that has it if the work is still needed." STATE is
  "merged" or "closed". The sentence is the same however long ago the merge
  request merged or closed, because the receipt records no such time. A
  closed merge request can also be reopened and pushed, which moves its ref.
- **Order.** Open routes come first, then merged or closed ones, each by
  ascending IID.
- **The check is not optional.** Each route names the exact expected head,
  so a ref that has moved cannot restore the wrong commit. Fetching the ref
  and restoring the branch are steps for the agent. Finalize and the report
  make neither, and make no call to read the ref.

The note for `deletedWithOpenProposal` has three parts, in order:

1. **One sentence per dependent.**
   - `source`: "This branch was deleted while merge request !12 from it was
     still open, so that merge request cannot merge."
   - `target`: "This branch was deleted while merge request !15 into it was
     still open, so that merge request has no target branch."
2. **The last-head sentence** from the table.
3. **The recovery, per relation.**
   - `source`, with a head Y: "To let !12 merge, restore the branch at its
     head Y. !12 was open at Y when this run last read it, so GitLab likely
     still has that head at refs/merge-requests/12/head. Fetch that ref, and
     restore the branch only if the fetched commit is exactly Y. Or close
     !12." Y comes from !12's final observation, because a `source`
     dependent is an open merge request in the final snapshot. That ref
     lives on GitLab, so this recovery can work even when nothing local is
     pinned. It is still a route to check, because the ref moves if the
     source branch is pushed again, and GitLab deletes it 14 days after !12
     merges or closes. When Y equals the last head X, the recovery says
     "restore the branch at that head" and names the ref and its check only
     once in the note.
   - `source`, when the merge request records no head: "!12 records no head,
     so restore the branch from its last head above, or close !12."
   - `target`: "To give !15 its target again, restore the branch from its
     last head above, or retarget or close !15." It never names !15's own
     head or merge request ref, because those belong to the branch !15 comes
     from.

**Missing or mismatched evidence is an error, never clean.**

- **A record that exists but does not re-join is an error for every shape.**
  That covers another run or digest, an invalid file, and entries that break
  rules 1 to 5. The gate refuses it (`remote-reconciliation-invalid`). The
  items are still listed, from the receipt's own proposals and the recorded
  open targets.
- **A missing record is an error only where one is required:** a branchless
  entry, or an external deletion with an open merge request from it. Such an
  item is still listed from the receipt's own proposals, and `errors` names
  the missing record.
- **A target-only external deletion needs no record** (rule 3). Without one,
  it is listed from the recorded open targets with no error. It is pending,
  like every item in the list.
- **Unknown targets plus a deletion is an error.** When the open targets are
  `unknown` and the receipt records any deletion, `errors` gains "Open merge
  request targets were not recorded, so no deleted branch can be confirmed
  free of an open merge request into it."
- Both new lists, like external deletions, make `cleanupStatus` pending, and
  neither blocks closing. `finalizationDecision`'s `cleanupPending` checks
  them. A stale MR that predates the run counts too, the same way a merged
  branch left over from before the run counts as pending today.

**Pins.** A deleted entry with dependents carries `externalDeletion`, so the
unchanged `pinExternallyDeletedHeads` treats it like any external deletion.
It pins the last head when this clone has that commit and no pin of this run
already keeps it. Otherwise it skips the head without stopping the record.
Finalize never fetches a head to pin it. The report checks each pin live
through `lastHeadKeep`, and names no pin it has not found. A branchless MR has
nothing local to pin; its note names GitLab's merge request head ref as a
likely route, with the check of the fetched commit.

### How each runtime reads these receipts

This is the refusal mechanism for review finding F3.

- **0.33.0 can still read the lease.** The 0.33.0 lease loader checks only
  `loop-lease.schema.json`, which takes the receipt schema by reference. That
  schema allows both heads null and these classifications, so 0.33.0 can
  still read, show, resume, and relinquish the run.
- **0.33.0's validator refuses the new shapes.** The semantic validator runs
  in every gate that can close a run as complete: finalize, through
  `loopCompletionBlockers`, then `assertCurrentRemoteBranchReconciliation`,
  then `validateRecordedRemoteBranchReconciliation`; `loop end`, through the
  same path; and recording. For an entry in neither inventory,
  `validateBranch` calls `assertObserved` ("the branch must appear in the
  initial or final inventory"). For an external deletion with an open MR
  from it, `validateExternalDeletion` refuses ("an open proposal branch
  cannot be deleted"). Both checks exist in 0.30.1 and 0.32.0 too.
- **A probe confirmed it.** On 2026-10-28, against `git archive 7062734`, the
  0.33.0 schema accepted a branchless entry, and the 0.33.0 validator refused
  it with exactly that message. The validator only got there after the
  pagination counts and coverage digests checked out.
- **A refused gate means a blocker, never clean.** When the gate refuses,
  finalize adds a blocker and relinquishes. `cleanupStatus` is pending,
  because the strict blockers that `finalizationDecision` recomputes are not
  empty.

| Receipt content | 0.33.0 `loop finalize` | 0.33.0 `loop end` | 0.33.0 `close-equivalent` | 0.34.0, record present | 0.34.0, record missing or mismatched |
|---|---|---|---|---|---|
| Plain (no new shape) | As before | As before | As before | As before | n/a |
| Branchless entry | Gate refuses; relinquishes; cleanup pending | Refuses | Closes: it checks only presence and the target, for every receipt, and records no cleanup status | `branchlessProposals`, pending | Gate refuses (`remote-reconciliation-invalid`). A finalize that can read GitLab records the receipt and its records again; otherwise it relinquishes. The report has an error, so pending |
| Deleted, open MR from it | Gate refuses; relinquishes; cleanup pending | Refuses | Closes, as above | `deletedWithOpenProposal`, pending | Same as the row above |
| Deleted, open MR into it | Valid external deletion; may close with cleanup pending under `deletedExternally` | Ends, reporting no cleanup, as for every 0.33.0 external deletion | Closes, as above | `deletedWithOpenProposal`, pending | Missing: still valid, because the record is optional here (rule 3). It is listed from the recorded open targets with no error, and pending. With unknown targets, it is listed under `deletedExternally` with the unknown-targets error, and pending. Mismatched (a file exists but does not re-join): the gate refuses (`remote-reconciliation-invalid`), as in the two rows above |
| Proven deletion named by an open target (0.33.0's gap) | Accepted; cleanup can read complete (the gap) | Accepted | Closes | Gate refuses (rule 4); the report lists it, pending; a refresh replaces it | Targets unknown: the report error makes it pending |

0.33.0 can no longer close a 0.34.0 run whose receipt holds a branchless or
`source` entry as complete. It needs `close-equivalent` with the user's
approval, or a 0.34.0 finalize. That is stricter, never looser.
`close-equivalent` in both runtimes stays a user-approved recovery that
checks only presence and the target, and reports nothing as clean.

### Why this is safe

- Absence never drives a deletion.
- The record claims no delivery, merge, or obsolescence.
- A decision still cannot approve or record the deletion of a branch with an
  open MR from or into it.
- A direct read confirms the absence, and GitLab's own counts confirm the
  listing, so a skipped item cannot pose as a deletion.
- An agent that deletes a branch an open MR needs, by mistake, no longer
  blocks its run, but the mistake is pinned, reported loudly, and keeps
  cleanup pending. That trade is the owner's decision on #25.
- Older runtimes refuse the shapes they cannot understand.

## #25 items 3 to 5: pins and records expire together

A shared `pruneExpiredRemoteBranchEvidence(repositoryPath, commonGitDirectory,
currentRunId, retention, now)` in `scripts/lib/loop-lease-remote.ts` replaces
the direct calls to `pruneExpiredExternalDeletionPins`.

**Retention (item 5).**

- The retention is `archiveRetentionPolicy(policy).days`: default 14, range 1
  to 3650. Fallbacks are reported as notes, exactly as archive pruning reports
  them.
- `maxTotalBytes` does not apply; pins and records are tiny.
- `pinExpiresAt` in the report uses the same value, so the date shown matches
  the date pruning will use under the current policy.
- `EXTERNAL_DELETION_PIN_RETENTION_DAYS` stays as the default.

**Pins.** The rule is unchanged except for the retention. A pin is removed
when it is another run's pin, of exactly the shape this module makes, older
than the retention by the time in its name. It is removed by exact old value.

**Records (item 4).** For each run folder under
`remote-branch-external-deletions/` and `remote-branch-orphaned-proposals/`,
remove a file only when all of these hold:

- the run ID matches `RUN_ID_PATTERN`, is not the run being closed, and is
  not the run of the lease file present now. The lease is read under the
  state lock, which every caller holds. A relinquished run keeps its lease, so
  its records stay;
- no ref of that run remains under `refs/simple-changes/external/<run-id>/`,
  a pin of this module's shape or not, whatever object it names, by a whole
  listing. Git gives no count of refs, so an empty listing counts only when
  `rev-parse --glob=<prefix>* --simple-changes-answer-end=<fresh UUID>`
  prints nothing before that end flag, which `rev-parse` prints back as it
  does any flag it does not know. An answer without the end flag, a
  listing that disagrees with it, or one cut inside a line is asked once
  more and then refused. A listing that fails or is refused keeps the run's
  records and is reported (build review round 2, S4; build review round 4,
  R4-N1);
- the file is a regular file named `<64 hex>.json` (checked with `lstat`; no
  symbolic link), and its modification time is older than the retention.

Then remove the run folder only if it is now empty, with a plain `rmdir`.
Anything unexpected (another name, a link, a subfolder, an unreadable time)
is kept and reported in `errors`.

The modification time is a fair age. Simple Changes' state files are trusted
under `SECURITY.md`, and the age only decides when a redundant audit copy
expires. For a run that finalize closed, the history event
`finalization-<digest>.json` embeds the lease and so the receipt. Runs closed
by `close-equivalent` or `loop end` keep no lease copy, so their records go
with their pins, which is the expiry the owner asked for.

**Callers (item 3, decision 6).** Every path that closes a run prunes after
it closes, and its text output reports what expired (build review round 2,
P3):

- Finalize's closed paths, completed and closed-without-mutation, as today.
- `closeLoopTargetEquivalent`, after a fresh close only. The idempotent
  replay of an earlier close (`priorTargetEquivalentClose`) returns the earlier
  result and prunes nothing again.
- `endLoop`, after both of its closes: the early close of an untouched Ship
  run (`closedWithoutMutation`) and the ordinary end.
- `recoverPostCleanupLoop`, after it closes. Its replay of a completed
  recovery returns the earlier result, as `close-equivalent`'s does.

A relinquished finalize is not a close. Neither are `loop replan` and `loop
archive-recorded`, which archive a lease for a fresh loop and say they ship
and clean nothing, or stale-lease recovery, which clears only the bookkeeping
of a run whose owner stopped. The fresh loop each leads to prunes when it
closes.

Results go into the command's result only, never into an already persisted
receipt. A failure is a note and never undoes a close.

## Deletion-safety invariants

From "Remote-branch reconciliation gate" in
`references/cleanup-and-completion.md`:

| # | Invariant | How 2b keeps it |
|---|---|---|
| 1 | Provider cleanup is the run's job; an MR's remove-source-branch setting is never proof | Unchanged. Finalize reads the branch listing and never reads a setting as proof. |
| 2 | Required only when the selected target remote is GitLab | Eligibility uses `targetUsesGitLab`, the same predicate. |
| 3 | A complete opening inventory is stored before any provider mutation; a run without it is close-only | Unchanged. No automatic reconciliation for a legacy run. |
| 4 | One ledger over both inventories, each branch exactly once | Same builder; the validator checks uniqueness and counts. A branchless MR's source branch is one entry with no head in either inventory, counted in proposal coverage and in neither branch count. |
| 5 | Preserve the target, protected branches, open-MR branches, moved and arrived branches, and anything ambiguous | Same builder and validator. A branch deleted while an open MR comes from or goes into it is recorded as deleted with an open MR and claims nothing. |
| 6 | Delete a merged-MR branch only at the exact recorded head, with no open MR from or into it, unprotected, with provider proof | Finalize deletes nothing. Proposals use the same `mergedHeadDeletionCandidate` and holds. New: a deletion is never recorded as proven while an open MR in the final snapshot comes from or goes into the branch (builder), and the validator refuses one a recorded open target names. This closes the base path's gap (F1). |
| 7 | Closed or no-MR branches stay unless Git proves the target contains the head or the provider diff is empty; supersession only with the user's approval for that branch | Finalize writes no decision. A present-branch decision needs its file again. A carried decision applies only to a branch still absent and still free of open MRs, and recording re-checks it with Git. |
| 8 | `loop guard` before and `loop verify` after each deletion; never batch | Unchanged; finalize makes no deletion. |
| 9 | A fresh final inventory after the last provider mutation; new or moved branches stay preserved; remaining branches preserved and deleted ones absent | Finalize is the last step, and it refreshes on every eligible run. Absence is confirmed by a direct read for every missing opening branch and every missing open-MR source or target. |
| 10 | Bind the complete receipt to the final target, starting from the exact opening | Same binding code, re-run under the lock. A target mismatch records nothing. |
| 11 | Complete cursor chains and response digests for every page and proposal state | Same builder and validator. Each listing's end and size now come from GitLab's headers and totals, checked against raw rows, plus an independent open-MR count, and the builder re-checks them. Every raw row's fields are checked against the project's own ID before any filter, and every set-aside row is named with its reason. So no row leaves `proposals` unnamed or as the wrong kind while the counts match (R2-1). |
| 12 | The builder calls no provider and refuses duplicates, broken chains, a missing target, and protection changes | Unchanged. The open-MR refusal now yields a recorded disposition, only with a confirmed absence. |
| 13 | Holds keep a branch from being proposed; a shallow clone or unreadable state holds all | Unchanged, with 1A's holds. `resolveHolds` reads under the coordination lock. |
| 14 | External deletions never count as delivered, merged, or obsolete, are pinned, stay pending, and never block closing | Unchanged. The same holds for deletions with an open MR. A head is pinned when this clone has it and is never fetched for a pin. The report checks every pin live before it names one, and says when a head is unpinned or missing from this clone (R2-2). It names a merge request head ref only from that merge request's final observation at exactly the head, never as kept, and always with a check of the fetched commit (R3-1). Pin retention follows policy. |
| 15 | The report keeps pending and held apart, never deletes contained branches automatically, and never reads unknown evidence as clean | Unchanged. A failed refresh keeps cleanup pending. A missing required record, or unknown open targets with any deletion, is an error, so pending. |
| 16 | `loop end` refuses a missing, unsafe, or stale receipt, except an untouched Ship run | Unchanged. Finalize never records for an untouched run, so it stays untouched. |
| 17 | Never recreate a deleted branch to make the ledger fit | Finalize creates no provider object. |
| new | Automatic evidence is never weaker than manual evidence | Same builder, validator, Git proofs, pins, and sidecars. Finalize additionally requires listing checks, absence checks, and open targets. The one relaxation is the manifest gate (decision 8). |
| new | Evidence kept after a failure still validates | A receipt kept after a failed attempt counts only if the gate accepts it. |
| new | No lock is held during network calls | Phase A runs before `finalizeLoop` takes its locks. |

## Failure modes

The outcome is "closes" only when nothing else blocks the run. The next step
follows "Recovery instructions follow the lifecycle".

| Failure | What finalize does | With a current receipt | Without one |
|---|---|---|---|
| GitLab unreachable, a call timeout, or the 180-second deadline | No pages. `provider-unavailable`, redacted. | Kept (`kept-after-failure`); closes with cleanup pending; next: the next GitLab run, or a Reconcile run now | `failed`; relinquishes; next: resume and finalize |
| `glab` missing or not signed in for the host | Same, with "install or sign in to `glab` for HOST yourself; Simple Changes never handles credentials". | Same | Same |
| The target remote has no identity: more than one `url` value, a URL of a shape not read (another scheme, port, or user, credentials, a remote helper, a local path, or a path that is not a group and project), two GitLab remotes for a target that tracks neither, or a Git answer about the remote lost twice | No call. `provider-unavailable`, naming the shape and never the URL (S3, R3-S1, R3-S2). | Kept; closes with cleanup pending; next: no command, the manual path | `failed`; relinquishes; next: resume, then a supported URL or the manual path |
| Pages that name another host or project, or no host: supplied pages from another GitLab, or a remote changed since the fetch | Checked under the locks before any build. `build-refused`, naming both hosts or projects. | Kept | Relinquishes |
| A page or listing check fails on every read: a short page with a next page, totals that disagree with the rows, a missing or repeated header, a truncated body, or bad JSON | `incomplete-listing` after four reads. | Same | Same |
| GitLab omits the branch total (over 10,000 branches) | `incomplete-listing`; nothing to check a short last page against. | Same | Same |
| The open MR count does not match the listing | `incomplete-listing` after four reads. | Same | Same |
| The listing shifts while paging | Up to four reads; a duplicate branch, MR, or open target refuses the build. | Same | Same |
| An absence check returns 200, an unexpected status, or another 404 body | `incomplete-listing`. | Same | Same |
| A raw row lacks a field a decision reads, or has an invalid value: a missing or foreign project ID, an unknown state, a non-integer IID, a missing head, or a project read without an ID | `incomplete-listing` at once, naming the merge request or branch and the field. Nothing from that read is used. | Same | Same |
| GitLab's target head differs from the local `lease.targetRef` | Pages unused: `target-mismatch`. | Kept; closes with cleanup pending; next: the next GitLab run | Relinquishes; next: fetch the target, then resume and finalize |
| A branch moved or arrived during the run | Preserved as ambiguous; reported with `movedDuringRun` when finished. | Normal | Normal |
| An open MR on a present branch | `preserved-open-proposal`; never reportable. | Normal | Normal |
| A branch deleted while an MR from or into it is open, or a branchless open MR | Recorded with a confirmed absence; reported as pending. The last head is pinned only when this clone has it, and the report says which of the four last-head states applies. | Never blocks closing | Never blocks closing |
| A merge request head ref is gone (GitLab deletes it 14 days after a merge or close) or holds a later head | Finalize never reads it. The report names it only from that merge request's final observation at exactly the expected head: as likely while open, as of unknown availability once merged or closed. Every route says to restore only if the fetched commit is exactly that head. | Never blocks closing | Never blocks closing |
| A shallow clone | A plain receipt records. Holds and patch audits fail closed into `errors`. A carried `target-contains-head` that Git cannot prove is refused. | Closes with cleanup pending | Relinquishes when no current receipt can be recorded |
| A decision refused (a present branch held by a claim, or a deleted branch an open MR needs) | `build-refused`, with the builder's own message. | Kept | Relinquishes |
| A Git proof fails while recording (missing head, target lacks it) | `record-refused`, with the recorder's own message. Pins already made stay and expire. | Kept, if it still validates | Relinquishes |
| The supersession sidecar cannot be re-joined for carry-forward | `carry-forward-incomplete`: "finalize again with your decisions file". | Kept | Relinquishes |
| The recorded receipt is newer than the snapshot | Nothing written. | `kept-newer` | `stale-snapshot`; relinquishes |
| The recorded receipt no longer validates (a missing required record, or a record that exists but does not re-join) and the refresh fails | Not kept. | n/a: not current | `remote-reconciliation-invalid`; relinquishes |
| Unexpected error inside Phase B | Caught by `relinquishAfterFinalizationError`, as any finalize error is. | Relinquishes | Relinquishes |

## Compatibility

- **0.33.0 state read by 0.34.0.**
  - No lease or embedded receipt schema changes, and no existing sidecar
    schema changes.
  - 0.33.0 receipts never contain the new shapes, and 0.34.0 validates them
    as before, with one exception: rule 4 refuses a proven deletion that a
    recorded open target names (0.33.0's F1 gap). That is stricter, and a
    0.34.0 finalize that can read GitLab replaces such a receipt.
  - A run started by 0.33.0 with opening evidence gets automatic
    reconciliation when 0.34.0 finalizes it.
  - That opening may have been fetched without the raw row checks, so it may
    lack a same-project merge request that 0.33.0 misread as a fork. The
    final build then sees that merge request only finally, marked
    `observedInitially: false`. Its branch is preserved while it is open,
    or recorded as deleted with an open MR. The opening digest is unchanged,
    because the initial phase still comes from the opening receipt.
- **New state goes in new places only.**
  - The orphaned-proposals record is a new folder that older runtimes never
    open.
  - `absenceChecks`, `hostname`, `listing`, `rawItemCount`, and `setAside`
    are new optional pages fields.
  - The finalization receipt's new fields go into immutable history, which no
    runtime reads back strictly.
  - There are no policy keys and nothing new in the lease schema.
- **0.33.0 resuming or ending a run that 0.34.0 relinquished.** See the table
  in "How each runtime reads these receipts":
  - a branchless entry or an MR from a deleted branch: 0.33.0's finalize
    relinquishes with cleanup pending, and its `loop end` refuses;
  - an MR into a deleted branch: 0.33.0 reads a plain external deletion and
    reports it pending;
  - runtimes before 0.33.0 already refuse every external deletion, and they
    refuse the branchless entry at the same `assertObserved` check.
- **A run 0.34.0 closed** has no lease left to resume.
- **Pages across versions.** A 0.33.0 builder refuses pages carrying the new
  fields (closed schema), and a 0.34.0 builder accepts 0.33.0 pages for
  manual builds. Finalize refuses them for lack of listing checks. Use the
  fetcher from the same runtime as the builder. The 0.34.0 release run uses
  the installed 0.33.0 for both.
- **Retention across versions.** 0.33.0 prunes pins after a fixed 14 days and
  never prunes records. With mixed runtimes, the shorter of 14 days and the
  policy wins for pins. No version prunes the records of a run that is still
  live.
- **Flags.** A 0.33.0 CLI refuses the new finalize flags as unknown options,
  which fails before anything runs.
- **Binding across versions.** A target remote with one URL and no
  `insteadOf` rewrite binds the same project in both runtimes. Otherwise
  0.34.0 binds the project of the first, rewritten URL, where 0.33.0 read the
  last raw value. That can only refuse a receipt 0.33.0 accepted, never
  accept one it refused. A 0.33.0 run on a remote with no identity, such as
  one with two URLs, gets no automatic reconciliation when 0.34.0 finalizes
  it: no call is made, and it relinquishes or closes with cleanup pending.

## Interplay

### 2a-i: auto-recorded outcome and the next step

- **Order inside `finalizeOwnedLoop`:**
  1. absent-retained and primary reconciliation;
  2. the opening verification;
  3. the outcome step;
  4. automatic cleanup;
  5. the final inventory;
  6. 2b's reconciliation;
  7. `finalizationDecision`, which resolves `remoteReconciliation` after the
     lifecycle, then `nextStep`.

  The outcome comes first because it decides `scopedCompletion`, and with it
  the closure verification 2b uses. Neither step moves the target ref.
- **One options object.** `finalizeLoop` gains `remoteInventory`; it stays a
  separate key from 2a-i's.
- **Held units.** 2a-i never auto-records for held units, and 2b does not
  change hold protection. A held unit's claim and checkout hold its pushed
  branch by name, so it is reported `held`, never pending.
- **Next step.** 2b adds five blocker kinds, with patterns, a `PRIORITY` place
  after every delivery and outcome kind, and `STEPS` (see "Recovery
  instructions follow the lifecycle"). The receipt binds the final target, so
  it comes last.
- **Scan.** 2a-i's `tooling/simple-changes/run-scan.ts` should count
  `remoteReconciliation.result` and the new kinds, and split the 177 by
  whether the run had opening evidence. Legacy runs are not expected to
  improve.

### 1A: remote branch holds

2b calls 1A's `remoteBranchHolds` unchanged and adds no hold logic of its own.
When 1A's holds throw on disagreeing listings, the build withholds every
proposal, and the report applies only the holds by name, so it reports more
as pending. 2b lands after 1A.

### 2c: fast-forward the local target

2c fast-forwards the local target branch, for example `main`, to
`lease.targetRef`, for example `origin/main`. That does not change
`currentTargetRevision`, so it cannot invalidate a receipt.

The constraint for 2c: finalize must not fetch or otherwise move
`lease.targetRef`. If 2c ever does, the fetch has to happen before Phase A's
target comparison, which it cannot from inside the lock. So the
recommendation is that 2c never fetches in finalize. 2b re-checks the binding
under the lock either way.

### The opening inventory at `loop start`

Unchanged, except that a branchless open MR with a confirmed absence no
longer stops the opening build. 2b depends on the opening inventory: without
it, nothing is recorded automatically. `loop start` could fetch its own
opening inventory with the same helper; decision 7 makes that a follow-up
instead of growing 2b.

### `loop close-equivalent`

When a relinquishing finalize records a receipt that binds, a later
`close-equivalent` on that run finds a current receipt, as long as the target
has not moved since. That removes one resume cycle from that recovery path.

## Implementation map

- `scripts/adapters/gitlab-remote-inventory.ts`:
  - calls: the response parser for `--include`, timeouts and the deadline,
    page and listing checks, the open count, and the stable-read attempt
    rules;
  - raw rows: the project read (`readProjectId`), `checkBranchRow`, and
    `classifyMergeRequestRow`, run before `openProposalTargets`, the fork
    split, and normalization; `PROPOSAL_STATES` looked up with
    `Object.hasOwn`;
  - absence checks: name validation and encoding;
  - output: `rawItemCount`, `setAside`, `listing` with `projectId`, and
    `absenceChecks`;
  - errors: `RemoteInventoryFetchError` kinds and redaction;
  - the fixed GET argument array, always with `--hostname`, glab's working
    directory and environment (`GLAB_SELECTION_VARIABLES`), and the
    standalone `--opening-remote-inventory` flag and required `--hostname`;
  - `hostname` in the pages (R3-S1).
- `scripts/lib/remote-inventory.ts`:
  - the new pages types and `readSnapshot` re-checks, including the
    set-aside accounting;
  - the `requireListingChecks`, `requireAbsenceChecks`, and
    `requireOpenProposalTargets` options;
  - open dependents in `deletedEntry`;
  - `branchlessEntries`, replacing `assertOpenProposalsAccounted`;
  - the `orphanedProposals` split key and the summary lists;
  - the carry-forward set builder;
  - `gitLabIdentityFromRemoteUrl`, the three shapes with their refusals, and
    `UNSUPPORTED_GITLAB_REMOTE`, the sentence every refusal ends with
    (R3-S1, R3-S2).
- `scripts/lib/remote-branch-reconciliation.ts`:
  - the `orphanedProposals` split in `splitRemoteBranchReconciliationInput`;
  - the validator's context argument, `isBranchlessShape`, and rules 1 to 5;
  - `orphanedProposalsForReceipt`.
- `scripts/lib/loop-lease-remote.ts`:
  - `recordReconciliationUnderLock` and `writeRemoteBranchOrphanedProposals`;
  - the record and open targets in
    `validateRecordedRemoteBranchReconciliation`;
  - `remoteReconciliationCurrent` and its wrapped message;
  - `reconcileRemoteBranchesAtFinalize`, `sameReconciliation`, and
    carry-forward;
  - `pagesIdentityFailure`, the locked check of the pages' host and
    project;
  - `pruneExpiredRemoteBranchEvidence`.
- `scripts/lib/loop-lease-core.ts`: `REMOTE_BRANCH_ORPHANED_PROPOSALS_DIRECTORY`
  in `ReceiptSidecarDirectory`, and the target remote's identity:
  `targetRemoteUrls` (every `url` value, from the whole configuration
  listing), `targetRemoteFetchUrl` (`git remote get-url` as one whole line),
  `gitLabRemoteForTargetRef` (exactly one URL, of a shape read), and
  `gitLabProjectForTargetRef` (the binding, from the same URL).
- `scripts/lib/git-complete.ts`: `refUnderPrefixExists`, the self-ending
  `rev-parse --glob` question that confirms an empty ref listing.
- `scripts/lib/loop-lease-finalize.ts`:
  - the `remoteInventory` option and the call in `finalizeOwnedLoop` (keep
    using the lease it returns);
  - `closureVerification`, extracted from `finalizationDecision`;
  - `remoteReconciliationField` after the lifecycle, and the appended blocker
    sentence;
  - the new lists in `cleanupPending`;
  - `closedRunRemoteNext` with the identity, and no command without one;
  - `runCloses` for the cleanup report (R3-P1);
  - pruning through the shared helper with policy retention in finalize and
    after both of `endLoop`'s closes.
- `scripts/lib/finalization-next-step.ts`: five kinds, their patterns,
  `PRIORITY` places, and `STEPS`, plus the reworded generic remote steps, and
  the manual-path step for a remote with no identity.
- `scripts/lib/remote-branch-prune.ts`:
  - the `orphaned` input with its three values, the two report lists, and
    the unknown-targets error;
  - `lastHeadKeep`, which takes over `keepNote` and the live pin check from
    `externallyDeletedItems`, serves both lists, and catches a failed pin
    listing per item;
  - `lastHeadRoutes`, which picks merge request head refs only from final
    observations at exactly the last head, and the route sentences with
    their check (R3-1);
  - the relation-specific notes;
  - retention as a parameter for `pinExpiresAt`;
  - the whole pin listing behind `listExternalDeletionPins` and
    `runPinsRemain`;
  - `runCloses`, which words the external-deletion note and the error for a
    head this clone lacks for a closed run (R3-P1).
- `scripts/lib/loop-lease-recovery.ts`: pruning in `closeLoopTargetEquivalent`
  on a fresh close and in `recoverPostCleanupLoop`.
- `scripts/simple-changes.ts`: Phase A (`finalRemoteInventoryForFinalize`),
  the new finalize flags, `reconcile-remote-branches --fetch`, usage text, and
  rendering, with a closed run's proposals leading to a fresh Reconcile run
  (R3-P1).
- `evals/schemas/`: the pages additions, and the new
  `remote-branch-orphaned-proposals.schema.json`, registered in
  `scripts/lib/schema.ts`.

### Notes for the builder

From the round-3 reviewer:

- **Apply the `closureVerification` extraction against the revised 2a-i
  implementation when it lands,** not against the 2a-i head this design
  inspected (`665571e`). "Step by step", Phase B step 2, lists what it must
  cover. `finalizationDecision` must keep calling the same function.
- **Preserve the shared recorder's remaining checks.**
  `recordReconciliationUnderLock` replaces only the strict manifest check
  with finalize's closure verification (decision 8). Every other check in
  the list under Phase B step 6 stays the same code for both callers.
- **Run the planned mixed-runtime CLI tests** (tests 25 and 26). Test 25
  runs the real 0.33.0 CLI from `git archive 7062734`, never a stand-in, and
  test 26 runs the 0.34.0 CLI on the same state.

## Test plan

**Fixtures.** Extend the fake `glab` script in
`tooling/simple-changes/tests/remote-inventory.test.ts`. It already serves
pages by endpoint and logs calls. Add:

- under `--include`, a status line and every pagination header (`X-Page`,
  `X-Per-Page`, `X-Prev-Page`, `X-Next-Page`, `X-Total`, `X-Total-Pages`),
  each overridable per test, and the two count endpoints;
- the project endpoint, answering `{"id": 7}` unless a test overrides it;
- raw rows built from per-test overrides: a key removed, set to `null`, or
  set to another type or value. The totals and the open count stay matching
  unless the test changes them too;
- fork rows (`source_project_id` 9) and rows whose source project was
  deleted (`source_project_id: null`);
- a 404 with `{"message":"404 Branch Not Found"}` for a branch read, and a
  404 with another message;
- failure modes chosen per test:
  - exit 1 with "401 Unauthorized" and a token-shaped string;
  - sleeping past the timeout;
  - truncated JSON;
  - a short page with a next page;
  - **a valid-JSON last page that is incomplete:** `X-Total: 2`, one row
    holding a merged MR, with the open MR on the same branch left out;
  - totals left out on branch pages, then on MR pages;
  - an open MR left out with totals left out;
  - a header repeated or missing;
  - `X-Page` mismatched;
  - 200 for an absence check;
  - a listing that changes between reads.

Keep the in-process `get` injection for unit tests. Finalize tests use
`createTestRepository` with a GitLab target remote and opening evidence
recorded at `loop start`, then either `--final-remote-pages` or the fake
`glab` on `PATH`.

**Cases.**

1. A merged MR whose branch GitLab deleted: finalize records `deleted-merged`
   and closes with cleanup complete. The call log has GETs only.
2. A merged MR whose branch survived: recorded, reported pending with
   `merged-proposal-head`, closes. No deletion is attempted.
   - 2b. **The printed steps of that close (R3-P1).** With a preserved branch
     whose head this clone lacks as well, the text lists the proposal as a
     fact and leads to a fresh Reconcile run. It never says "finalize
     again", the error names the next run's finalize, and the `loop guard`
     the old text named exits 5 because the lease is gone.
3. A current manual receipt, nothing changed: `unchanged`, and no new sidecar
   file appears.
4. Decisions:
   - 4a. A present branch is approved through `reconcile-remote-branches
     --fetch --decisions F`, deleted the guarded way (simulated pages), then
     `loop finalize --decisions F`. The receipt records
     `deleted-proven-obsolete` with the decision, re-checked with Git, and
     the run closes.
   - 4b. The same, but finalize without the file: the branch is recorded as
     deleted outside the run, pinned, and pending, and no decision is
     carried. The run closes, so the note says it closed without the file
     and names no `loop finalize` (R3-P1). On a run another blocker keeps
     open, the same note names `loop finalize --decisions`.
   - 4c. The deletion is already recorded with the file. Finalize without the
     file carries the proof: `unchanged`. With the target moved, the receipt
     is re-recorded with the carried proof re-checked by Git. Separately, a
     carried decision for a branch that an open MR now targets is dropped,
     and the branch is recorded as deleted with an open MR.
5. A fetch failure without a receipt: relinquishes; blocker kind
   `remote-reconciliation-unreadable`; `nextStep` and
   `remoteReconciliation.next` both resume. No pin, no sidecar, and no
   receipt change.
6. The same fetch failure (same fake `glab`) with a current receipt: closes;
   `kept-after-failure`; cleanup pending. `remoteReconciliation.next` names
   no resume (the next GitLab run, or a Reconcile run with the fetcher
   command), and there is no `nextStep`. With a second blocker (a dirty
   primary), the same failure relinquishes and `next` resumes.
7. A retained receipt that no longer validates (its external-deletion record
   removed) plus the same fetch failure: `failed`, `remote-reconciliation-invalid`,
   relinquishes. With GitLab reachable, finalize re-records and closes.
8. Listing checks: each fixture failure above records nothing and gives
   `incomplete-listing` after the stated reads. The incomplete last page and
   the omitted open MR never propose deleting their branch. MR totals left
   out with a matching open count are accepted. A fork's open MR counts in
   the raw rows and the open count, and is named under `setAside`. At the
   builder level: supplied pages whose `rawItemCount` or `listing` disagree
   refuse; supplied pages without `listing` are refused by finalize and
   accepted by `remote-inventory build`.
9. An untouched Ship run: closes without mutation, the call log is empty, and
   `firstMutationAt` stays null.
10. A legacy run without opening evidence: no call, the existing close-only
    blocker.
11. `--awaiting-user` and `--no-remote-fetch`: no call.
12. A newer receipt recorded between Phase A and the lock: `kept-newer`. A
    newer receipt that no longer validates gives `stale-snapshot`.
13. A shallow clone: a plain receipt records with report errors; a carried
    `target-contains-head` proof is refused.
14. #25 item 2, `source`: a deletion with an open MR from it is recorded,
    pinned, and reported under `deletedWithOpenProposal`. The same with an
    explicit decision refuses. An absence read of 200 refuses. Pages without
    an absence check refuse, as in 0.33.0.
15. **F1, an open MR's target disappears.** The opening has `main`, `topic`,
    and `sub`. `topic`'s MR merged at its exact head, and an open MR from
    `sub` targets `topic`; a fork variant opens it from a fork. `topic` is
    deleted during the run. Finalize records `topic` as deleted with an open
    MR (relation `target`), never `deleted-merged`. It pins the head,
    reports `deletedWithOpenProposal`, and the run closes with
    `cleanupStatus` pending. More checks:
    - the validator refuses a hand-made receipt with `topic` as
      `deleted-merged` when the open targets name it;
    - the report on such a receipt recorded by 0.33.0 is pending, with an
      error;
    - unknown targets plus any deletion is pending.
16. A branchless open MR at opening: the opening build succeeds and
    `loop start` accepts it. The final build adds the branchless entry,
    writes the record, and reports it pending.
17. Pruning: with `archiveRetention.days: 3`, finalize, `close-equivalent`,
    `loop end`, and `recover-post-cleanup` each remove other runs' pins older
    than 3 days and keep younger ones. So do finalize's and `loop end`'s
    closes of an untouched Ship run (P3).
    - Records go only when the run is not live, no pin remains, and the file
      is old enough.
    - A link, an unexpected name, and a live relinquished run's records are
      kept and reported.
    - A `close-equivalent` replay returns the first result and prunes nothing
      again.
    - 17a. **A pin listing lost or cut short (S4).** With a 3-day retention, a
      30-day-old record and a 1-day-old pin of the same run, the fake Git
      loses two, then four, `for-each-ref` answers, empty at exit 0 and cut
      after 20 bytes. The record and the pin stay, the pin expiry reports the
      refused answer, and four losses also report the kept records.
    - 17c. **A ref that names no commit (R4-N1).** A 30-day-old record and
      a blob, then a tree, ref at `refs/simple-changes/external/<run>/odd`;
      the fake Git loses two, then four, `for-each-ref` answers, empty at
      exit 0. The record and the ref stay, the pin expiry reports the
      refused answer, and four losses also report the kept records.
    - 17d. **The confirming question itself.** It finds a commit, tag,
      tree, blob, or missing-object ref under the prefix, and none once each
      is deleted. Its own answer lost once (empty, first line only, or cut
      after 20 bytes) is asked again; lost twice, it is refused.
    - 17b. **What an untouched close pruned (P3).** `loop end` and `loop
      finalize` on an untouched Ship run print the expired pin and record
      they removed.
18. An invalid `archiveRetention.days`: 14 days and a note.
19. Redaction: a token-shaped string in glab's stderr or a failing body never
    reaches the blocker, receipt, or output.
20. Branch names: names with `/`, `%`, and non-ASCII characters are encoded
    as one argument with `.` as `%2E`. A name Git rejects, such as one with
    a component starting with `.`, refuses before any call.
21. Locks during the fetch: the fake `glab` checks that the state lock folder
    does not exist while it runs.
22. The time limit: a fake `glab` that sleeps makes finalize relinquish (no
    receipt) or close with `kept-after-failure` (current receipt) within the
    deadline plus a margin.
23. A self-managed host: `--hostname` comes from the target remote.
    - 23a. **Another GitLab's checkout or `GITLAB_HOST` (S3).** The fake
      `glab` picks a host as glab does: the flag, then `GITLAB_HOST` or
      `GL_HOST`, then the current checkout's `origin`. A self-managed GitLab
      with the same project path and target head has already deleted the
      branch that gitlab.com still has. Finalize, run with `--repo` from that
      GitLab's checkout and again with `GITLAB_HOST` set, asks gitlab.com
      with `--hostname gitlab.com` on every call, from the target's checkout
      and without the variable, and reports the branch pending.
    - 23b. A target remote URL without a host refuses with no call.
    - 23c. Host and project come from the remote the target tracks, else the
      only GitLab remote; two GitLab remotes for a target that tracks
      neither, and a configuration answer lost twice, refuse.
    - 23d. The standalone fetcher refuses a missing or malformed
      `--hostname` with no call, passes the one given on every call, and
      records it as the pages' `hostname`.
    - 23e. **Two URLs (R3-S1).** gitlab.com first and a self-managed mirror
      second, then the other order. The mirror has deleted `release/1`,
      which gitlab.com keeps. Finalize makes no call, relinquishes with
      `provider-unavailable` naming "2 URLs", and both next steps give the
      manual path. At `cf3d4aa` the first order read the mirror and
      reported cleanup complete.
    - 23f. **A port (R3-S2).** `https://gitlab.example.com:8443/...`, with
      the default port's GitLab at the same project and head: no call, and
      `provider-unavailable` naming the port. At `cf3d4aa` it read the
      default port and reported cleanup complete.
    - 23g. **The manual path.** On that remote, a receipt recorded with
      `loop reconcile-remote-branches --receipt` binds. Finalize then makes
      no call and closes with `kept-after-failure`, and its `next` has no
      command and names `--no-remote-fetch`. With `--no-remote-fetch`, the
      same run closes with cleanup complete.
    - 23h. **Pages under the locks.** Pages from another host, without a
      host, or for another project refuse with nothing recorded; the
      matching pages record.
    - 23i. **`insteadOf`.** A rewrite to `git@gitlab.example.com:` makes
      every call name that host; a rewrite to a URL with port 8443 makes
      none.
    - 23j. **The shapes.** Each accepted shape, port 443 and 22 written out,
      a nested group, and a host in capitals resolve to the same identity.
      Port 2222 for ssh, port 8443, user info and credentials, another
      user, no user, `http`, `git`, a local path, a remote helper, a single
      segment, a query, a trailing slash, and a host that is not a DNS name
      each refuse with their shape, and no refusal prints a credential. A
      port and two URLs still bind the project of the URL Git fetches from.
24. `loop reconcile-remote-branches --fetch`: it records, prints proposals
    with the decisions reminder, and a later finalize reports `unchanged`.
25. **Mixed runtimes, under 0.33.0.**
    `tooling/simple-changes/tests/mixed-runtime.test.ts` extracts the 0.33.0
    skill with `git archive 7062734bd586fcf2e9396db357526be8918a49b4
    skills/simple-changes` into a temporary folder. That commit is in the
    history of every 0.34.0 branch, and the skill needs only Bun and Node
    built-ins. In a shallow clone without that commit, the test fails and
    names `git fetch --unshallow`; it never skips. The test runs the 0.33.0
    CLI against fixture repositories whose state 0.34.0 wrote, and asserts
    the actual outcome and `cleanupStatus`:
    - branchless and `source` receipts: 0.33.0 `loop finalize` relinquishes
      with the validator's refusal among the blockers and `cleanupStatus`
      pending, and `loop end` exits unsafe;
    - a `target` receipt: 0.33.0 closes with cleanup pending and the branch
      under `deletedExternally`;
    - a plain receipt behaves as before;
    - `close-equivalent` closes and writes no cleanup status.
26. **Mixed runtimes, under 0.34.0.** The same receipts read as pending, with
    the new lists. Then the orphaned-proposals record is changed, and the
    expectations split by shape:
    - 26a. **Required record missing or mismatched** (branchless and
      `source` receipts). The record is removed, or replaced by another
      receipt's record:
      - finalize with `--no-remote-fetch` relinquishes with
        `remote-reconciliation-invalid`;
      - `loop end` refuses;
      - the report lists an error, and `cleanupStatus` is pending;
      - finalize with a fetch records the record again and closes.
    - 26b. **Optional record missing** (the `target` receipt). The record is
      removed:
      - the receipt still validates (rule 3);
      - finalize with `--no-remote-fetch` closes when nothing else blocks,
        and lists the branch under `deletedWithOpenProposal` from the
        recorded open targets, with no record error. `cleanupStatus` is
        pending;
      - `loop end` accepts;
      - with the open-targets sidecar also removed, the branch is listed
        under `deletedExternally` with the unknown-targets error, and
        `cleanupStatus` stays pending.
    - 26c. **Existing record that does not re-join** (the `target` receipt).
      The file at the receipt's digest is replaced by another receipt's
      record, or keeps the right digest but names a `target` relation the
      open targets lack:
      - the gate refuses, so finalize with `--no-remote-fetch` relinquishes
        with `remote-reconciliation-invalid`;
      - `loop end` refuses;
      - finalize with a fetch records a fresh receipt and closes.
27. Schema compatibility: a fixture copy of the 0.33.0 lease schema validates
    every lease 0.34.0 writes in these tests.
28. `sameReconciliation`: a change only in a page digest, an absence digest,
    or `observedAt` gives `unchanged`. A changed relation, open target, or
    disposition records a new receipt.
29. **Raw rows (R2-1).** In every fixture here, `X-Total` equals the raw
    rows, and the open count equals the open rows and the open targets. So
    only the row checks can refuse.
    - 29a. **Present source branch.** The opening has `main` and `topic` at
      H, and !1 merged from `topic` at H. In the final listing, `topic` is
      still at H, and !2 is open from `topic` into `main`, but its row lacks
      `source_project_id`. Totals 2, two rows, open count 1, one open
      target. 0.33.0 proposes deleting `topic`, as the reviewer's probe
      and the gap 5 probe showed. In 2b the fetch refuses at once with
      `incomplete-listing`, naming !2 and `source_project_id`. The call log
      shows one read, not four. Finalize records nothing and lists no
      deletion proposal; `reconcile-remote-branches --fetch` does the same.
    - 29b. **Deleted source branch.** The same, but `topic` is deleted
      during the run, and its absence check answers 404. 0.33.0 records
      `deleted-merged`. 2b refuses as in 29a. Without a receipt, the run
      relinquishes with `remote-reconciliation-unreadable`. With a current
      receipt, the result is `kept-after-failure` and cleanup stays
      pending. `topic` is never recorded as `deleted-merged`.
    - 29c. **Other project IDs.** 29a and 29b again, with
      `target_project_id` removed. Then `source_project_id` as `"7"`, `0`,
      and `7.5`. Then `target_project_id` as `null` and as 99, the second
      also with `source_project_id` 99. Each refuses.
    - 29d. **The rest of the sweep.** One fixture per remaining field, each
      refused at once with the field named:
      - `iid` missing, `"2"`, `1.5`, or `0`;
      - `state` missing, `"constructor"`, or `"reopened"`, on a
        same-project row and on a fork row;
      - `target_branch` missing on an open fork row;
      - `source_branch` missing on a same-project row;
      - `sha` missing, or a number, on a same-project row;
      - a branch row without `commit.id`, with a 39-character head, or with
        `protected` as a string;
      - a project read without `id`.
    - 29e. **Supported nulls.**
      - An open MR from a branch named `topic` into `sub`, with
        `source_project_id: null`. It is set aside as
        `source-project-deleted`, its target counts, and `sub` is held. A
        present `topic` with !1 merged at its head is still proposed,
        because that MR does not come from this project.
      - `sha: null` on a merged same-project MR never proves a deletion. A
        present branch is not proposed, and a deleted one is recorded as
        deleted outside the run and stays pending.
      - A fork row without `source_branch` or `sha` is accepted.
    - 29f. **Builder accounting on supplied pages.** Under finalize, each of
      these refuses with `incomplete-listing`:
      - a dropped row (raw count 2, one proposal, nothing set aside);
      - a row in both `proposals` and `setAside`;
      - an open set-aside row missing from the open targets;
      - an open target that names no row;
      - `listing` present while a proposal page lacks `setAside`;
      - `listing.projectId` missing.
30. **Last heads and pins in the report (R2-2, R3-1).** Use the `source` and
    `target` fixtures of tests 14 and 15.
    - 30a. **Pinned.** This clone has the last head when the receipt is
      recorded. `pinRef` names the live pin, and `pinExpiresAt` is the pin's
      time plus the policy retention. The note names both.
    - 30b. **Not in this clone.** The last head was never in this clone: it
      was pushed from another clone, then deleted. Recording succeeds and
      makes no pin. `pinRef` is null, there is no `pinExpiresAt`, and the
      note says the head is not in this clone.
      - **`source`.** The recovery names !12's final head Y and
        `refs/merge-requests/12/head` as a likely route, and says to restore
        the branch only if the fetched commit is exactly Y. When Y equals X,
        the ref and its check appear once in the note.
      - **`target`, own merge request merged at X.** In test 15's fixture,
        `topic`'s !1 merged at exactly X, unchanged since the opening. The
        note names `refs/merge-requests/1/head` as a possible route of
        unknown availability. It says GitLab deletes the ref 14 days after a
        merge or close, that this run did not check it, and to restore only
        if the fetched commit is exactly X. A closed !3 at X gives the same
        sentence with "closed".
      - **Expired ref (R3-1).** The same fixture, in the reviewer's case:
        `topic` outlived !1's merge by more than 14 days, so !1's row
        carries `merged_at` 30 days before the run, and GitLab would no
        longer have `refs/merge-requests/1/head`. `topic` is then deleted
        during the run while !15 targets it. The note matches the previous
        case word for word, because the receipt records no merge time. It
        never says GitLab keeps or has the ref. Finalize makes no request
        for the ref: the fake `glab` call log has GETs for the listing and
        the absence checks only.
      - **Changed head (R3-1).** At the opening, `topic` is at X and !1 is
        open from it at X. `topic` then moves to Y, so !1's head is Y, and
        `topic` is deleted while !1 is still open. The receipt holds !1 at X
        marked `observedFinally: false` and !1 at Y marked
        `observedInitially: false`, as a probe of the pinned 0.33.0
        builder shows. The last-head sentence names no route for X and
        says no merge request from this branch was at that head when this
        run last read it. The `source` recovery names Y and
        `refs/merge-requests/1/head`, with the check against Y. No sentence
        pairs that ref with X. In a variant, !1 merges at Y instead, and !15
        from `sub` targets `topic`. Then the note never names
        `refs/merge-requests/1/head` at all.
      - **No merge request at X.** Without a qualifying record, the note
        says no merge request from this branch was at that head when this
        run last read it.
      - **`lastHeadRoutes` unit cases.** An unchanged record at X qualifies,
        and so does one marked `observedInitially: false`. One marked
        `observedFinally: false` at X never does, and neither does a record
        at another head. Open routes come before merged or closed ones, each
        by ascending IID.
      - **Branchless.** In test 16's fixture, the note names !21's head and
        `refs/merge-requests/21/head` as a likely route, with the check
        against that head. With a null head, it names no ref.
      - The `target` note never names !15's head or ref.
      - **No note promises a merge request ref.** In every case of tests 16
        and 30, no note says GitLab keeps or pins one. Every note that names
        one also names the exact expected head and the check.
    - 30c. **Pin removed after recording** (`git update-ref -d`, with the
      object kept). The next report has `pinRef` null and no expiry, and the
      note says the head is in this clone but unpinned.
    - 30d. **A pin listing that fails,** injected through the report's Git
      runner. The item stays listed with `pinRef` null, no expiry, the
      unchecked sentence, and an error. `cleanupStatus` is pending.
    - 30e. **`deletedExternally`.** It now uses the same helper, so 30a to
      30d hold for it too, and its expiry uses the policy retention.

## Risk grading against `SECURITY.md`

| Risk | Threat-model class | Mitigation | Residual |
|---|---|---|---|
| A partial listing reads as complete, so a remaining branch reads as deleted and clean, or a branch with an omitted open MR is proposed | In scope: unreliable tools | Page headers, totals checked against raw rows, an independent open count, two matching reads, a direct read per absent branch, and the builder's re-checks | Low |
| A same-project open MR misread as a fork hides the branch it needs while every count matches | In scope: unreliable tools | Raw identity fields checked against the project's own ID before any filter; refusal at once; set-aside rows named and accounted by the builder | Low |
| A deleted branch that an open MR still targets reads as finished | In scope: truthful reporting, agents' mistakes | The dependents check before any proof, validator rule 4, and the report's pending rules | Low |
| The report names a pin or a recovery ref that does not exist, or a ref that holds another revision | In scope: truthful reporting | Live pin check per item, `pinRef` null and no expiry without a pin, recovery by relation, never the dependent MR's head for a `target`. A merge request head ref only from that MR's final observation at exactly the head: likely while open, availability unknown once merged or closed, never "kept". Every route says to restore only if the fetched commit is exactly that head | Low |
| A deletion the run approved but never recorded is reported as external | In scope: truthful reporting | The decisions file is required again, with reminders, carry-forward for proven deletions, and honest wording; fails toward keeping | Low; issue-level |
| Finalize hangs on the network and the run never relinquishes | In scope: unreliable tools | Per-call timeout, overall deadline, no lock held, no stdin | Low |
| A recovery instruction names a command that cannot work | In scope: hide Git, not its safety | `next` is chosen after the lifecycle decision, and a closed run's printed proposals and report notes name only a fresh Reconcile run or the next run | Low |
| Automatic reconciliation reads another endpoint than the one the target remote names: another URL of the same remote, another port, or a host glab chooses | In scope: unreliable tools, misread state | One identity from the one URL Git fetches from; only three shapes; refusal before any call; pages checked against it under the locks | Low. Receipts name no host, so a receipt recorded by hand binds only its project, as in 0.33.0 |
| Credentials leak into receipts | In scope: redaction | `redactSecrets` on all glab output | Low |
| A provider-supplied branch name changes the request | In scope: untrusted text | Git's name rules, encoding with `.` as `%2E`, argument arrays, fixed GET shape | Low |
| An untouched run starts to look touched | In scope: truthful closing | Untouched runs never fetch or record | None |
| A target-current receipt predates later deletions | In scope: leaving a mess | Refresh on every eligible finalize | Low. `loop end` still accepts such a receipt, as in 0.33.0. |
| Kept evidence no longer matches its records | In scope: misread state | The gate judges any kept receipt again | Low |
| Pins or records expire too early | In scope: losing work | Policy retention, live runs kept, pins first, the history copy | Low. A hostile policy is out of scope. |
| A deletion with an open MR no longer stops the run | In scope: agents' mistakes | Pinned, a loud note, pending; the owner's decision | Accepted |
| Older runtimes read new state less strictly | In scope: older runtimes | New state only in new files; shapes older validators refuse; mixed-runtime tests | Low. 0.33.0 `close-equivalent` checks only presence, for every receipt, and reports no cleanup status. |
| Projects with over 10,000 branches lose automatic and manual reconciliation | In scope: leaving a mess | The refusal says why; remaining owner question A | Medium for such projects |
| The provider forges pages | Out of scope: the provider is trusted | n/a | Nit |
| A process races between the snapshot and the record | Out of scope: deliberate race | Binding re-checked under the lock; newer snapshot wins | Nit |
| Automatic deletion | Not proposed | Deletion stays guarded | n/a |

## Docs and guidance

- `references/cleanup-and-completion.md`:
  - the gate's steps 7 and 8 and "Build the receipts from provider pages":
    - finalize does this;
    - pass `--decisions` again after deleting a present branch under one;
    - use `reconcile-remote-branches --fetch` to delete proposals in the same
      run;
    - the pages file's `listing`, `rawItemCount`, and `absenceChecks`;
  - "Branches deleted outside the run": deletions with an open MR from or
    into the branch, branchless MRs, and retention from policy, with records
    kept while a whole pin listing shows a ref under the run's prefix. Also the
    four last-head states: a head is pinned only when this clone has it, and
    recovery depends on the relation. A merge request head ref is only a
    route: GitLab moves it with the merge request's head and deletes it 14
    days after a merge or close. So fetch it (`git fetch <remote>
    refs/merge-requests/<iid>/head`) and restore the branch only if `git
    rev-parse FETCH_HEAD` prints exactly the head the note names;
  - "Complete and finalize": the new report lists, `remoteReconciliation`,
    and how the next step differs for closed and relinquished runs;
  - which remotes finalize reads, and that a run finalize closed deletes its
    remaining proposals from a fresh Reconcile run.
- `references/providers/gitlab.md`: the fetcher's header and totals rules,
  the project read and raw row checks, set-aside rows, the open count,
  absence checks, time limits, the 10,000-item limit, and in-process use.
  Every call names its host, the standalone fetcher requires `--hostname`
  and records it in the pages, and a run's fetch takes host and project
  from the target remote and runs glab in its checkout without the
  host-selecting variables. The three URL shapes automatic reconciliation
  reads, that the remote needs exactly one `url` (a `pushurl` does not
  matter for reads), and the manual path for every other remote.
  Also that merge request head refs follow the merge request's head and are
  deleted 14 days after a merge or close, so the fetcher never reads them
  and the report never promises one.
- `references/recovery.md`: `close-equivalent`, `loop end`, and
  `recover-post-cleanup` prune expired pins and records.
- `README.md`, Security model, "Git and `glab` with the user's existing
  credentials":
  - `loop finalize` and `reconcile-remote-branches --fetch` make read-only
    `glab api` GET calls, each naming the target remote's host;
  - opt out with `--no-remote-fetch` or `--final-remote-pages`;
  - this is enforced by the adapter's fixed argument array and its tests.
- `SKILL.md`: no change; it has 102 bytes left, and step 10 stays true.
- The changelogs and a guidance-34 entry in `scripts/lib/guidance-updates.ts`,
  coordinated with the other 0.34.0 waves.

## Deferred

- #25 item 1, sidecar write ordering: #21 in 0.35.0. Until then, the gate
  judging any kept receipt again is the backstop.
- Expiry for superseded pins and for the per-run ancestry, supersession, and
  open-target sidecars: #21.
- A guarded compare-and-swap deletion command (decision 1).
- `loop start` fetching its own opening inventory (decision 7).
- A `loop guard` timestamp that would let `loop end` refuse a receipt older
  than the last provider mutation.
- A complete listing for projects over 10,000 branches (owner question A).
- Reporting open MRs whose target is in neither inventory. They predate the
  run and make no deletion claim.
- Semantic validation in `close-equivalent`, which checks only presence and
  the target in every version.
- The 0.34.0 release run itself uses the installed 0.33.0, so its final
  reconciliation is still recorded by hand, as wave 0's was.

## Decisions recorded

The reviewer agreed with all ten recommendations from the first draft. They
are recorded as decisions, with the reviewer's conditions; the owner may
still override any of them.

1. **Provider deletion stays out of finalize in 0.34.0.** Track a guarded
   compare-and-swap deletion command for 0.35.0 or later.
2. **Refresh on every eligible finalize, writing nothing when the ledger is
   unchanged.** Conditions:
   - semantic equality includes the orphaned-proposal records and open
     targets (`sameReconciliation`);
   - a receipt kept after a failed attempt counts only if the gate accepts it
     ("Refresh rule").
3. **Skip the fetch when finalize pauses with `--awaiting-user`.**
4. **Treat open MRs whose branch is gone under item 2, including ones that
   predate the run,** accepted only with a confirmed absence and reported as
   pending. Conditions: F3 is resolved (a ledger entry 0.33.0 refuses, and
   a missing record means refused or pending), and missing-branch handling
   covers open MR targets as F1 asks.
5. **Add `loop reconcile-remote-branches --fetch` in 2b.** Conditions: F2 is
   resolved, and the decisions file is required again at finalize (F4).
6. **Prune pins and records in `loop end` and `loop recover-post-cleanup`
   too.** Conditions: tests for both callers named in the review, finalize
   and `close-equivalent`, and an idempotent replay (test 17).
7. **`loop start` does not fetch its own opening inventory in 2b.** File a
   follow-up that uses the same helper.
8. **Record under finalize's closure verification.** Condition: every other
   check stays the same code: ownership in each caller, an active
   controller, opening evidence, provider, project, branch, and revision
   binding, the opening digest, ancestry, supersession, target-contains-head,
   pins, and sidecars.
9. **Time limits of 30 seconds per call and 180 seconds overall,** as fixed
   constants, because a policy key would make older CLIs refuse the policy.
10. **Age records by file modification time.**

## Remaining questions for the owner

The round-2 reviewer agreed with both recommendations. They stay here
because they are the owner's to confirm.

A. **Refuse automatic and manual reconciliation when GitLab omits the branch
   total (projects over 10,000 branches)?** Recommended: yes for 0.34.0, with
   a follow-up for a listing GitLab reports completely at that size. Without
   totals, a short last branch page cannot be told from a complete one.
   0.33.0 accepted such listings unchecked. Keeping that for the standalone
   fetcher only would leave the manual path weaker than the automatic one.

B. **The decisions file again, rather than persisted approvals, for a
   present-branch decision (F4)?** Chosen above for the reasons given in
   "Decisions". Persisted approvals would belong in the #21 store. No action
   is needed unless the owner prefers otherwise.
