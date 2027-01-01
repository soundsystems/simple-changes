# Inventory and concurrency

Contents:

- Integration-controller lease and concurrent authors
- Bounded lock waits
- New agents during an active loop
- Agent work directories
- Parallel agents
- Ready work blocked by another shipping controller
- Ready-work receipts
- Shipment holds
- Status across repositories
- Owner claims and safe pauses
- Exact overrides
- Opening-worktree dispositions
- Exact retained exclusions

Capture the opening inventory before mutation:

- canonical primary and current checkout;
- common Git directory and target ref;
- local and remote branches with revision IDs;
- all worktrees, including dirty state and branch/detached identity;
- existing stashes without applying or modifying them;
- staged, unstaged, untracked, renamed, deleted, conflicted, and symlink paths;
- open proposals and provider capabilities when available;
- policy sources and a stable baseline digest.

Inventory hashes changed regular files in bounded chunks and records special
files without reading FIFOs, sockets, or devices.

Shared state (review ledger, loop lease, coordination, holds, work-directory
bindings) lives under the common Git directory, and every command verifies
Git's answer for it before taking a lock or writing there. A command refuses
with exit code 4, writes nothing, and prints a bounded `Diagnostics:` line (Git
executable, working directory, repository, Git's raw answers) when the answer is
empty, does not exist, names the checkout itself, is not a repository's Git
directory, or is one this checkout does not belong to. A Git question that
always has an answer but returns none, as happens under heavy load, is asked
once more and then refused the same way. Rerun the command once; if it refuses
again, report the diagnostics. Never substitute the checkout root or another
path, and never create state files by hand.

Before interpreting unique commits on an old branch as new work, run
`branch audit --head <source-ref> --target <ref> --json` from the primary
checkout. Resolve any replacement candidates before creating an author
worktree or reapplying the branch. See [replacement lineage](replacement-lineage.md).

Before assigning several independent authors, apply `proposalScheduling`:

- `balanced`: prefer consecutive work, but parallelize when it saves meaningful
  time or isolation is necessary; ask only when the tradeoff is substantial;
- `consecutive`: schedule one PR or MR at a time unless isolation is necessary;
- `parallel`: use distinct claimed worktrees for independent PRs or MRs, but
  confirm unusually expensive fan-out.

Once parallel authoring is selected, every author still requires a distinct
claimed worktree. To hand independent units to separate agents, follow
[parallel agents](#parallel-agents). After verified integration, keep the copies,
including dependencies and build artifacts, until separately approved cleanup.

Do not substitute a standalone clone for a claimed worktree. Its separate
common Git directory cannot see this repository's controller and claims, so it
can advance the same remote target while leaving stale local bookkeeping. Close
or safely resume the existing controller before another shipment moves that
target.

Resolve the canonical primary checkout from `git worktree list --porcelain`, not
from the current directory. Record the primary path and return to that exact
checkout after mutations.

Take another snapshot before packaging. Compare evidence:

- A worktree first seen after the opening baseline is a concurrent arrival.
- A pre-existing worktree whose head or change digest differs is actively
  changing.
- Work unchanged across snapshots is stable by default, even when its branch
  name contains `wip`.
- Objects created by this run are attributed by the run ledger and are not
  concurrent arrivals.

Preserve concurrent or active work. Continue independent stable units. If an
ambiguous item truly blocks one unit, defer the question until safe independent
work is complete.

Treat a pause in the current request as authoritative. On resume, re-read the
newest request and fresh repository evidence instead of carrying an old pause
forward forever or silently reviving it. Resume preserved work only when the
user clearly releases the pause or current evidence and policy resolve the
named condition.

The read-only preview takes repeated snapshots without writing
`.git/simple-changes/`. Mutation modes may keep resumable state there, but must
reconstruct truth from fresh Git/provider evidence on every resume.

## Integration-controller lease and concurrent authors

Queue, Sweep, Integrate, Ship, Reconcile, and Resume use one active
integration-controller lease stored
as `simple-changes/active-loop.json` beneath the repository's common Git
directory. `loop start` creates it atomically and records:

- the run and controller identities;
- the opening inventory digest, canonical target ref, and exact target revision,
  plus a digest of the policy, capabilities, remote bindings, and target
  binding that a first shipment scope depends on;
- every worktree's exact path, branch, head, and content-sensitive change
  digest, including staged and unstaged patches plus untracked contents;
- whether the worktree is controller-owned, run-author-owned,
  concurrent-author-owned, or preserved; and
- exact user-approved overrides and audited removal dispositions, when any
  exist.

A fresh Queue or Sweep start leaves earlier worktrees in place. See
[cleanup and completion](cleanup-and-completion.md#ask-before-cleanup).

The lock directory prevents two integration operations from updating shared
manifest, target, proposal, merge, deployment, or cleanup state at once. It is
not a repository-wide authoring mutex. A second controller cannot replace an
active lease without an exact, user-authorized takeover, but run-prepared and
independently claimed authors may continue normal edits and commits in distinct
registered worktrees. Do not remove or rewrite the lock or state file by hand.
Remote fetch and push URLs are lease-bound. A destination change invalidates
the loop; re-verify repository ownership and start a new lease.

`loop guard` is a moment-in-time read-only preflight. It does not reserve a
future mutation. Use `loop exec` only for operations that change shared
integration state, so the same atomic lock covers a fresh manifest check, one
argument-array command, and a fresh post-command check. The reusable callback
awaits asynchronous work under that same boundary. It requires that the
caller's agent ID owns the exact registered controller or run-author worktree on
its recorded branch. It rejects any new unclaimed worktree, branch switch,
incomplete preparation, missing baseline worktree, or head/content change in a
preserved worktree. Run `loop verify` before merge, deployment, cleanup, and
completion even when every earlier operation passed.

`loop exec` pins every registered unit the run does not author itself to its
recorded head: a released or handed-off author's recorded state, and a
preserved, adopted, or retained checkout's baseline or approved override. No
merge-like `loop exec` command can integrate a commit other than a registered
unit's recorded head. While units are pinned, `loop exec` runs only Git and
provider merges that name their commit (`glab mr merge <iid> --sha <head>`, optionally with `-R <project>` and glab's on/off merge flags, such as `--auto-merge=false`);
any other program, including shells, interpreters, and scripts, is refused
before it starts, so run it outside `loop exec` or after the units are
integrated. The only merge-like Git subcommands it runs are `merge`,
`cherry-pick`, `revert`, `rebase`, `reset`, `push`, `fetch`, `update-ref`,
`branch`, `tag`, `worktree`, `stash`, `checkout`, `restore`, `am`, and
`apply`, and one is refused when it could resolve a unit's moving name: an
argument naming a pinned branch in any spelling, a path into a pinned
checkout, an indirect name (`@{...}`, `-`, `FETCH_HEAD`, the stash, another
worktree's refs, `:/` searches, every-branch or stdin options), a fetch or
push mapping, a merge or rebase that names no revision, a `worktree add`
without a start commit and `-b`, `-B`, or `--detach`, or a `checkout <name>`
without `--no-guess` (Git would pick a revision from configuration, the path,
or a remote-tracking branch when it runs), or a revision containing a commit
a unit gained after its recorded head. `-c`, Git options that run commands,
configuration writes, and staging that could record a nested checkout's HEAD
are refused for every Git command; a fetch may write only remote-tracking
refs, a push, fetch, cherry-pick, or revert may use only known options, and
nothing may run in a checkout the run does not author. Name the recorded
commit instead, as in `git merge --ff-only <head>`; the refusal prints that
command when it is certainly equivalent, or says the unit moved and prints
the claim, pause, and accept steps. `loop verify --for merge` also fails
while such a unit's branch has left its recorded head. The controller and its
prepared authors are not pinned.

For a Ship lease whose opening inventory contains local changes, first record
the conserved preview plan with `loop record-scope --receipt <file>`. The plan
must come from the exact current inventory and account for every changed path
in every worktree; the command persists the plan digest with that inventory's
digest and returns the pre-ship scope summary. Until then, `loop guard`,
`loop exec`, and completion fail closed. Record-scope accepts unrelated changes
made after `loop start`: claimed authors' edits and commits, other branches,
stashes, and late claimed worktrees. It still refuses when the pinned target
moved; when policy, discovered capabilities, remote bindings, or the target
binding changed; when `loop verify` fails, so a changed unclaimed opening
worktree first needs `loop allow`; or when the controller checkout or any unit
source worktree differs from its loop-start branch, head, or content. When the
first scope can no longer be recorded and the run has changed nothing yet,
`loop end` closes it with an `abort-unmutated.json` receipt, and a fresh
`loop start` takes a new baseline; a run with mutation evidence is finalized
and replanned instead.
A clean Ship start automatically records a non-mutating empty opening scope
under the existing integration and coordination locks. Its empty units do not
prove delivery: committed-source and release-generated target changes must still
be accounted for in the exact outcome's `additionalPaths`, including rename
originals, removals, and tree entries. It does not retroactively repair old runs.
A `preserved` lease role means only that the controller cannot change or remove
the checkout; it never excludes its finished changes from shipment scope
([focused units](focused-units.md#group-work-into-units)).
If independent review requires source changes, generate a new non-mutating
preview from the exact current inventory and record it with `loop refresh-scope
--receipt <change-plan.json>` before another mutation. This controller-only
action is rejected after an outcome exists and preserves the superseded scope
digest and timestamps in the lease history. A refresh keeps the scoped units and
cannot add a path to a scoped source worktree, but it accepts new paths that the
refreshed plan lists in `preserved` for any other worktree, such as another
agent's actively changing checkout. Outside scoped source worktrees, every path
preserved earlier stays preserved while it is still changed, whatever the
refreshed preview proposes for it. A refresh does not excuse the change itself:
`loop verify` still reports a registered worktree as changed, so record a
user-approved exact-state `loop allow` each time it changes; a worktree that
appeared after loop start is an `unregistered-worktree` violation instead,
handled as described below. `loop exec` also rejects `git switch` and `git
checkout` before Git can move a registered checkout; prepare the correct
branch-bound worktree before the loop instead.
A refresh never reclassifies a unit. To keep a scoped unit out of this
shipment after review found it not ready, hold it with the user's fresh
approval through `loop hold-unit` (see [focused units](focused-units.md#held-unit)).

Use these boundaries after an author is registered:

| Author-local and concurrent | Shared integration and serialized |
| --- | --- |
| Edit, generate, format, and run repository-local checks inside the author's worktree | Create, remove, detach, attach, or prune worktrees |
| `git add` and `git commit` on the author's distinct registered branch | Switch branches or move/update the canonical target or integration branch |
| Read Git/provider state | Merge, cherry-pick, or rebase work into the integration branch |
| Write normal worktree-local caches or build output | Push, mutate proposals, merge remotely, deploy, or clean repository objects |

Author-local operations do not use the global controller lock. Run only shared
integration mutations through `loop exec`: target movement, integration merges
or cherry-picks, pushes, worktree and branch lifecycle changes, and cleanup.

Git already uses separate per-worktree indexes and atomic locks for distinct
branch refs and object writes. Simple Changes should not add a repository-wide
mutex around that ordinary authoring. Authors must still avoid shared Git
maintenance/configuration, stashes, tags, branch deletion, history rewrites,
provider writes, and any command that targets another worktree or branch unless
the matching integration boundary and authority apply.

When a genuine integration lock is busy, wait or retry only that short shared
operation, with [`--wait-lock`](#bounded-lock-waits) where the command offers
it; unrelated authors continue. Never pause them, demand a lease-null
handoff, export patches, or clean worktrees merely to free the lock. When lock
creation or controller state creation instead fails with `EPERM`, `EACCES`,
`EROFS`, or another permission-denied result, treat it as a local
harness/filesystem authorization failure. It is not evidence of a live lock
owner, so do not run recovery or coordinate an owner pause until actual lock
metadata proves contention: preserve work in place, fix that exact permission
boundary, and keep unrelated authoring active.

The default `concurrentWork: "allow-claimed"` policy recognizes an active owner
claim on a distinct non-primary branch as `concurrent-author`. The author may
keep editing and committing without a pause receipt, both when present at loop
start, when claimed after the opening manifest recorded it as `preserved`, and
when arriving later. The next guarded observation promotes a qualifying opening
`preserved` entry and binds its exact claim ID and owner. Head and content-digest
drift are expected for that role. The controller excludes it from the current
integration and cleanup. Verification still fails closed if the claim is
absent, reassigned, or branch-mismatched, if the worktree changed after its
owner released the claim, or if the worktree is primary or on the primary
target branch. A released claim is never refreshed; `loop verify` and `loop
status` then print the exact recovery, which
[recovery](recovery.md#released-claims-and-paused-changes) explains. Use
`concurrentWork: "strict"` for the
older repository-wide serialized behavior. Legacy `preserve` policy values
follow `allow-claimed`.

An external provider mutation that cannot execute inside `loop exec` uses the
narrow fallback: `loop guard` immediately before the call and `loop verify`
immediately after it. Never describe that fallback as an atomic local mutation
lock.

If a process crashes, `loop recover` removes the loop lock only under the
ownership and process-group proofs in
[recovery](recovery.md#locks-and-stale-leases); never remove or rewrite the lock
or state file by hand.

The transient lock and persistent controller lease have different recovery
paths. `loop recover` never transfers the persistent lease. A controller that
reaches the end of its agent turn must run `loop finalize`: a fully reconciled
run closes and deletes the lease, while an incomplete run records its blockers,
marks the controller `relinquished`, disables its mutation authority, and keeps
all ledger evidence. Unexpected finalization errors also relinquish the latest
saved state once ownership and both locks are established, if that state remains
writable; the command still fails and records the error on the controller.
Re-read `loop status --json` before replying to verify release. The next controller
starts with mode `resume`, adopts that exact run ID, and continues from fresh evidence.
Relinquishment is not a repository-wide authoring pause: registered authors may
continue ordinary author-local work, and no controller should destructively
park or clean their work merely to manufacture a lease-null interval.

If a controller disappears before finalization, re-read `loop status` and
follow [recovery](recovery.md#start-from-loop-status); never infer abandonment
from elapsed time or a dead helper PID.

Normal command completion is also process-group scoped. A direct command
leader that exits while background descendants remain does not complete the
guarded mutation. Terminate those descendants and reject the command before
releasing the lock. If the process group cannot be terminated, retain the lock
so explicit recovery must prove the remaining processes inactive.

## Bounded lock waits

Metadata writers take the loop state lock for a moment, so a healthy
concurrent holder, such as another author's attestation or a controller's
`loop exec`, makes them exit 5 at once. These writers accept `--wait-lock`
to wait for that holder instead:

- `author attest`, `proposal record-authors`, `proposal record-review`, and
  `proposal waive-coverage`, the [review ledger
  steps](change-requests.md#review-ledger-steps), and `proposal
  record-decision` ([review rounds](review-and-merge.md#review-rounds));
- `loop record-scope`, `loop refresh-scope`, and `loop record-outcome`;
- `worktree release --ready-receipt`.

`--timeout-ms <n>` bounds the wait: 60000 by default, at most 600000, and
only with `--wait-lock`. Any other command refuses the flags with exit 2.

While a live owner holds the lock, the writer polls it. Once the lock is free
it takes it like any other command and runs once: only a busy acquisition is
retried, never an operation that started. No order among several waiters is
promised. A wait never breaks, steals, takes over, or recovers a lock. It ends
early, exit 5, when the owner's process is gone on this host, because only
`loop recover` may clear that lock under the [stale-lock
rules](recovery.md#locks-and-stale-leases), and when the writer runs inside
the owner itself, such as inside a `loop exec`, because the owner cannot
finish first. When this host's process list cannot be read, it also ends
early for an owner that runs a child command, such as `loop exec`, since the
writer may be part of it. A lock owned on another host, or one whose owner
metadata cannot be read, is waited on until the bound, and no acquisition
starts after it. The wait covers the loop state lock
only: once `loop record-outcome` or `worktree release --ready-receipt` holds
it, a busy worktree coordination lock still exits 5 at once, before anything
is written. Busy refusals show the recorded operation, PID, host and age
when the owner file can be read. This is acquisition evidence, not proof of
continued ownership, elapsed work, or permission to recover. The file does not
record an agent ID; do not infer one from the PID. If a same-host PID is absent
and both locks remain, inspect both owner records and surviving children. If the
original controller cannot act, report the blocked recovery to the owner instead
of repeatedly attempting stale-lease recovery or manually removing locks.

Every early end and every timeout exits 5 with the usual busy message and
writes nothing. With `--json`, the error on stderr adds `lockWait`:
`executed: false`, `operation` (the writer, such as `author attest`),
`outcome` (`timed-out`, `owner-not-running`, `caller-inside-owner`, or
`caller-ancestry-unknown`),
`owner` (`pid`, `hostname`, `operation`, and `createdAt`, plus any recorded
child process or process group; `null` when its metadata was unreadable),
`timeoutMs`, and `waitedMs`. Because nothing ran, the same command may run
again later. Use the flag instead of a hand-written retry loop, and never
wrap the command in one that removes or rewrites the lock.

Reading needs no wait: `initialize --mode preview --proposal <id> --head
<sha>` resolves the reviewer without taking the loop lock or writing the
ledger, so it works while a writer holds the lock.

## New agents during an active loop

An agent joining the same integration unit must begin with `prepare-agent`. The command records a
pending preparation before creating a unique branch and sibling worktree from
the pinned target revision, then registers the completed worktree with the
active run and returns its exact path and the agent's
[work directory](#agent-work-directories). The worktree goes directly beside
the primary checkout, at
`.simple-changes-<repository>--<run>--<purpose>--<agent>`, so Git creates only
that one directory and no parent folder; each part is reduced to lowercase
letters, digits, and hyphens, so the name cannot leave that folder. The
command refuses, creating nothing, when anything already holds that path or the
branch name. Worktrees an older runtime made under
`.simple-changes-worktrees/<repository>/` keep working, because every command
finds a run's worktrees by the paths the run recorded. Use the returned path
as the agent's working directory before it edits, formats, generates, stages,
or commits files.
Repeating the command for the same agent ID returns the existing registration;
if creation stopped partway through, the same command validates and resumes the
recorded preparation instead of guessing or creating another branch. It refuses
to adopt staged, unstaged, or untracked content, and a registered author loses
mutation authority after switching away from the recorded branch.

An independent feature agent instead creates its own isolated worktree and runs
`worktree claim` as the immediate next command. Create it directly beside the
primary checkout, as `.simple-changes-<repository>--<name>`, so it needs no
parent folder; never in a folder made for it, such as
`mkdir -p ~/Developer/<repo>-worktrees`. Simple Changes never removes a
worktree's parent folder; cleanup names an empty folder left in the older
`.simple-changes-worktrees/<repository>/` layout in its notes. If your command
made a parent folder, `rmdir` it (never `rm -r`) after its worktree is removed,
and only when it is empty and you created it. Do not inspect project files
from the new checkout, install dependencies, format, generate, edit, stage, or
commit there before the
claim succeeds. It does not acquire a second integration
lease and does not need `prepare-agent` unless its work is being assigned into
the active integration run.

Read-only review can inspect commit objects or provider diffs without an
authoring worktree. The moment a reviewer needs to make a change, it becomes an
author and must prepare an isolated worktree first.

## Agent work directories

**Windows preservation-only mode.** Native Windows creates private directories
under `%USERPROFILE%\.simple-changes-work` by default (or the explicitly
configured approved private local root). The packaged native guard proves the
ACL, ordinary non-reparse ancestry and physical checkout separation before
creation. Missing helper, shared/redirected root, unprovable checkout inventory,
nested managed layout or unproven ownership fails closed. It does not use the
host's synthetic POSIX mode bits or alter execution policy.

On Windows, opening receipts can be explicitly ingested but their containing
directories are not adopted or transferred. A run gets a fresh directory or
its exact validated current known-session binding. An unidentified preparation
always receives fresh unbound private scratch; it never claims or reuses a
directory, and no later session adopts that scratch. Existing unproven legacy
or conflicting bindings stop reuse. The CLI keeps native records under
`<common Git directory>/simple-changes/windows-work-directories`, outside the
directory older clients sweep. It publishes a new record exclusively after
checking the private state directory and staged file permissions. Temporary
files never authorize reuse. All scratch, opening receipts, temporary
and authoritative binding records remain in place on completion, next start
and manual removal attempts. Both automatic and manual work-directory removal
are disabled until a separately reviewed ownership lifecycle is available.
No claim that the OS sweeps the Windows home root. This does not change POSIX
work-directory workflows described below.

Every file an agent passes to the CLI, such as provider pages, remote-inventory
receipts, proposal bodies, decision files, and waiver or evidence JSON, goes in
that agent's work directory. Never write one inside a checkout, where it is
untracked content that blocks cleanup, or beside one, where nothing removes it.

```sh
WORK_DIR=$(simple-changes workdir --agent-id "$AGENT_ID")
```

On POSIX, outside a run, the command creates a new private (`0700`) directory under the
system temporary directory and prints it; it needs no loop, so it serves the
GitLab opening inventory that `loop start` requires. Call it once per task and
keep the path. `loop start` binds the directory that holds its
`--opening-remote-inventory` file to the run, or binds a new one, and reports it
as `workDir`; `prepare-agent` binds and reports one for each author. Inside a
run, `workdir` prints the directory bound to the agent, binding a new one to
the run for a controller that took over, an author, or any other agent of the
run, such as a reviewer or check runner, so a clean close removes it too. The
first known harness session to use a binding claims it, and a different
session that reuses that agent ID gets a new directory of its own instead;
another session on the controller's agent ID always does, even before the
controller has bound or claimed one.
Binding and claiming take the loop state lock, so two first requests never
lose a directory. `workdir` waits up to 30 seconds for another holder, such as
a controller's `loop exec`, and exits 5 only if the lock is still busy then:
retry it once that operation ends, or keep using the `workDir` your brief
names. Set
`SIMPLE_CHANGES_WORK_ROOT` to an absolute path to move the root. The CLI
refuses a root inside any registered checkout or the Git common directory, one
that is a symlink, owned by another user, or writable by others, and one under
a directory another user could replace.

Bindings live in the run's state, so a clean close finds every directory the
run used, including those of authors who finished and of controllers who
handed off. A `loop finalize` that completes or closes without mutation, and a
successful `loop end`, remove exactly those directories and report them as
`removedWorkDirectories`; the CLI keeps what it ingested in its own state. A
directory that holds a registered checkout or a preservation copy is kept and
reported instead. A
paused or relinquished run keeps them for the resume. Because every directory
is unique, two runs, or two sessions sharing an agent ID, never share or remove
each other's files. Under the loop locks, the next `loop start` removes the
directories of runs that ended without a clean close, such as through `loop
close-equivalent` or `loop archive-recorded`. Remove any other directory with
`simple-changes workdir remove <path>`; the operating system's temporary-file
cleanup eventually sweeps the rest.

The directory is the agent's alone, and so is everything in it: scratch
files, captured command output, proof bundles, review logs, and proposal
drafts belong there too, never in a directory other agents share. A harness
scratch directory is shared: a session's subagents inherit the same path, so
a subagent that cleans up there by pattern deletes the controller's drafts
and receipts with its own. Only the run removes a work directory, through its
clean finalization, or the agent that owns it removes it with `workdir
remove`; never delete by pattern, extension, or age in the work root, a
harness scratch directory, or any other shared directory, and never a
directory you did not create or receive. A file another agent reads after
you finish stays where it is until finalization removes it: leave the
directory in place and report the path.

Preserve uncommitted work in Git, not as loose copies: commit it on its own
branch, and have its owner record the
`worktree pause --disposition preserve-in-place` receipt
([paused changes](recovery.md#released-claims-and-paused-changes)). Never
snapshot a checkout as patches or loose files beside it, in the folder that
holds your repositories, or anywhere else outside Git. When a file-level copy
is unavoidable, it goes only in a `preservation-copy` directory at the top of
your work directory, with a `manifest.json` in it recording the repository
path, remote URL, HEAD SHA, branch, `git status --porcelain` output, reason,
and timestamp. Then make it read-only:
`chmod -R a-w "$WORK_DIR/preservation-copy"`. A clean `loop finalize` or
`loop end`, and the next `loop start`, keep a work directory that holds
`preservation-copy` and warn with its path instead of removing it; the CLI
checks only that the directory is there, not what it holds or where else you
copied work. Read-only, the copy also survives a recursive delete by a process
that honors file permissions, such as an older runtime's cleanup run as an
ordinary user. It does not stop a process running as root: when a runtime
running as root may close the run, commit the work to its own branch instead,
because a file copy has no protection then. Once you prove the target or a
pushed branch contains the copied work, run
`chmod -R u+w "$WORK_DIR/preservation-copy"` and remove the directory with
`simple-changes workdir remove <path>`.

## Parallel agents

When scheduling selects parallel authoring and the host can start isolated
agents and learn when each one finishes, the controller may hand each
independent unit to its own agent instead of authoring the units one after
another. Delegation changes who edits a unit, not what the agents share. When
the host cannot start agents or report their completion, author the units
consecutively; that is a harness limit, not a policy change.

How much to delegate follows the `proposalScheduling` values at the start of
this reference. Every prepared branch
starts from the lease's pinned target revision, so a unit that needs another
unit's result is either authored by the controller after that result is
integrated or delegated only after the controller refreshes its prepared
branch onto the updated target through `loop exec`.

1. After any required scope is recorded, the controller runs `prepare-agent`
   once per independent unit, one call at a time, before starting those
   agents. Give each unit a new agent ID that is never the controller's own,
   and require `created: true` from its first call: a repeated ID returns
   whatever that ID already registered, including the controller's checkout.
   Concurrent calls collide on the busy state lock, so agents gain nothing by
   preparing their own worktrees. Under adversarial review, first run
   `reviewer room --would-author <harness id>/<model ID>` for each planned
   author, with the unit's range and proposal when they exist, and dispatch
   only when it reports `open`; otherwise choose another author model or
   harness, or ask the owner
   ([review identity](review-and-merge.md#review-identity-and-the-review-ledger)).
2. Start the agents together, each with a brief written as
   [messages to other agents](user-communication.md#messages-to-other-agents)
   describes. Give each one its exact prepared path, branch,
   agent ID, and unit scope, and the `workDir` `prepare-agent` reported; the
   checks to run; and its boundary: edit, generate, format, check, stage, and
   commit only inside that worktree. A
   delegated agent runs no `initialize` or `loop` command, push, provider call,
   merge, release, deployment, or cleanup, and never touches another worktree,
   branch, stash, or tag. The runtime still lets any run-prepared author use
   the guarded executor, so this boundary lives in the brief. Required in
   every brief: use the `commitAndAttest` command printed by `prepare-agent`
   for staged commits after binding the checkout with `worktree claim` in
   the same session, with the actual model ID from the executing harness.
   For a raw commit, run its `afterEveryCommit` command immediately, beside
   `worktree claim` for a claimed checkout ([review ledger steps](change-requests.md#review-ledger-steps)).
   Also required in every brief: the agent's scratch files, captured output,
   and notes go only in its own `workDir`; it deletes nothing outside that
   directory, including in a harness scratch directory it shares with the
   controller, and leaves the directory in place when it returns, because the
   run's clean finalization removes it.
3. Each agent returns its final commit, the checks it ran with their results,
   and any open question, leaving its worktree clean and its work directory in
   place. Before treating the unit
   as ready, the controller confirms that the registered branch head equals the
   reported commit, that no uncommitted changes remain, and that `author
   coverage --base <pinned target> --head <commit>` reports complete. For a
   gap, it asks that agent to attest, never attesting for it. A unit with an open
   question or a failed check waits while the others continue.
4. The controller alone pushes, opens or updates proposals, and merges each
   unit through the ordinary serialized path, refreshing and re-verifying
   downstream units after every target move. It changes a delegated worktree,
   including a refresh onto the new target, only after every agent using that
   worktree, whether author or check runner, has returned. After `loop exec`
   returns from a refresh, it attests each rewritten commit with `author
   attest --replays <old sha> --worktree <path>` (plus `--contribution
   implementation` if it changed the implementation), and it runs `proposal
   record-authors` after every proposal creation or head update.

Never let the host create an agent's checkout, including through its own
worktree isolation. A worktree that appears after loop start without run
preparation is an `unregistered-worktree` violation: it blocks every guarded
operation and further `prepare-agent` until it is claimed under
`allow-claimed`, adopted, or rebaselined, and even a claimed one becomes
concurrent-author work this run cannot integrate.

To retry a stopped agent, first confirm the earlier agent has ended, then give
the replacement the same agent ID and prepared path; `prepare-agent` returns
the existing registration instead of creating a second worktree. The
replacement inspects the existing commits and uncommitted changes before
editing. A resumed run whose scope froze can finish registered agents but
cannot prepare new ones.

One exception lets a frozen run finish a changelog the repository requires
for work it already scoped. `prepare-agent --run-id <run> --agent-id <new ID>
--purpose changelog --unit <unit ID>` adds a changelog-only author to a unit
the frozen shipment scope registers. It creates no unit, widens no scope, and
needs no new approval. It is refused before the scope freezes, for any other
purpose, for a unit the frozen scope does not register, for an agent ID
already registered some other way, and when the primary checkout holds no
release surface (`CHANGELOG.md`, `DEVELOPER_CHANGELOG.md`,
`CMS_CHANGELOG.json`, or a Simple Changelogs policy file). Without `--unit`, a
frozen run still refuses every new author. The output's `changelogAuthor`
names the unit and the release surfaces the author may change, recorded when
it was prepared, and its checkout never becomes the controller's: resume or
take over the run from the controller's own checkout. Any other change, in its
worktree, on its branch (even after its checkout is removed), or in a commit
it attested since it was prepared, is a
`changelog-author-outside-release-surfaces` violation: the unit is stale and
verification refuses it, as it does when Git no longer has a commit it
attested. Restore those paths
and integrate no commit that changes them; an attested commit stays in the
review ledger, so its unit stays stale for the run, and the work moves to a
replan or a fresh loop. The author attests every commit as usual, which
changes the unit's authors digest, so reviews recorded before the attestation
stop counting: record the authors of the new head and review it again. The
controller integrates the author's commit into the unit like any prepared
author's.

Read-only work pinned to one exact head may also run in parallel: independent
review and local reproduction of required checks. An agent never reviews a
unit it authored. Reproduce checks inside the unit's registered worktree after
its author has returned, never in a new checkout. Changelog phases keep the
order in [changelog coordination](changelog-coordination.md); because
`prepare` moves the head, review and checks for that head start only after it
lands, and any later commit invalidates pinned results the usual way.

Inventory snapshots, the controller lease, target movement, pushes, merges,
version selection, release, deployment, and finalization stay with the
controller. A snapshot split across agents is not one baseline.

## Ready work blocked by another shipping controller

When a separate task already owns the active shipping controller, keep finished
and verified work on its exact worktree, branch, and commit, with its checks,
release impact, and constraints, and do not start a competing shipment. Ask the
fold-or-wait question in [shipment holds](../SKILL.md#shipment-holds) in plain
language, and do not assume an answer:

- **Fold into the active shipment:** only with explicit approval, record a
  [ready-work receipt](#ready-work-receipts) with `worktree release
  --ready-receipt <file>`. The active controller finds it through `worktree
  status --json` at its next planning point, so no message is needed. When the
  host can identify and contact the exact owning task, you may also tell it
  that the receipt is recorded; never guess a recipient.
- **Ship separately afterward:** leave the claim and work untouched, wait for
  the active shipment to close, then begin a fresh shipment.

Do not contact the other task until the user chooses the first option, and do
not imply that another task accepted, integrated, shipped, or deployed the work
before confirmation.

## Ready-work receipts

A ready-work receipt is the passive form of a handoff. The finished author
records it once, and every controller in every harness on this machine reads it
from the shared coordination directory without either side messaging the
other. Write the author half as JSON:

```json
{
  "scope": "One sentence naming what this unit changes.",
  "checks": [{ "command": "bun run check", "result": "passed" }],
  "releaseImpact": "patch",
  "migrations": [],
  "deploymentConstraints": ["Deploy only after the 17:00 freeze lifts."],
  "unresolvedAuthority": []
}
```

Then run `worktree release --agent-id <owner> --claim-id <id> --ready-receipt
<file>`. The checkout must be clean and on its branch, so commit first. The
runtime binds the claim, owner, path, branch, exact head, and content digest
itself, rejects those fields in the input, and refuses secrets.
`releaseImpact` is `none`, `patch`, `minor`, `major`, or `unknown`; each check
`result` is `passed`, `failed`, or `skipped` with an optional `note`. In the
same lock interval it releases the claim as a completed-work `handoff` that
records the receipted evidence, so an active loop that admitted the author
keeps integrating instead of reporting a stale claim.

The runtime first runs the `author coverage` check on every commit the target
lacks from the head. While any coverage gap remains, it records nothing, keeps
the claim the owner's so the owner can still attest, and prints the exact SHAs
with the owner's own `author attest` commands. A commit another agent made, such as
unmerged work this branch is stacked on, is that agent's to attest from its
own session. To hand off anyway, name exactly those SHAs with
`--leave-uncovered <sha>[,<sha>...]`. That is not a waiver and records
nothing: each receipt's `coverage` in `worktree status` keeps showing them,
and review stays blocked until they are attested or the owner waives them on
the proposal. The check and the release take the loop lock, so a busy holder,
such as a running `loop exec`, makes it exit 5 unless you pass
[`--wait-lock`](#bounded-lock-waits).

`worktree status --json` lists every receipt under `readyWork` with its
freshness: `current` while the branch is still at the receipted head and the
checkout is unchanged, `stale` once either moves, and `shipped` once the target
contains the head. For a stale receipt, ask the owner for a new one; never ship
newer commits on an old receipt. A controller plans current receipts as
ordinary released units and carries their migrations and deployment
constraints into the shipment. A receipt is evidence, not authority: it never
grants ownership, merge, deploy, migration, or cleanup permission.

## Shipment holds

A hold is how any agent tells every shipping controller to stop or wait without
contacting it. Add one when a task outside the shipment could break, or be
broken by, the next merge, deployment, or migration: a production backfill or
migration in progress, an incident, a release freeze, or a companion change
that must land first.

```sh
simple-changes hold add --agent-id "$AGENT_ID" --adapter <harness> \
  --hold-scope ship|deploy|migrations --severity delay|halt \
  --reason "<plain reason the user will read>" [--until-merged <branch>]
```

- **Scope:** `ship` covers merges, deployments, and migrations; `deploy` covers
  deployments; `migrations` covers migration applies. Before a merge, a
  `deploy` or `migrations` hold is advisory: if merging the target deploys or
  migrates automatically, treat it as blocking and ask the user.
- **Severity:** a `delay` pauses the covered step until the user decides; a
  `halt` stops it until the hold ends.
- **Evidence:** `--until-merged <branch>` ends the hold once the target
  contains that branch by ancestry or patch equivalence, and the first gate
  that observes it records the release as `merged`. The branch must exist and
  must not already be contained.

Holds live in `holds.json` beside the worktree claims, so agents in any harness
on this machine see them at once. To reach clones on other machines or in cloud
sandboxes, the owner runs `hold publish --agent-id <owner> --hold-id <id>`,
which pushes the hold as `refs/simple-changes/holds/<id>` to the target remote.
Publishing is a push, so follow
[harness push authorization](harness-push-authorization.md); a repository whose
push authorization is `never` keeps its holds local. Publication is recorded
before the push and confirmed only once the remote lists the ref, so a retry
pushes the same commit and a release that races the push still withdraws it.
Published holds are read with plain `ls-remote` and fetch, never prompt for
credentials, and time out instead of waiting. Another clone judges a published
`--until-merged` hold only from that remote's copy of the branch, never from a
same-named local branch, so push the branch too; otherwise other clones can
clear the hold only when its owner releases it.

The owner ends a hold with `hold release --agent-id <owner> --hold-id <id>` as
soon as its reason is over. Release also withdraws a published ref and reports
a failed withdrawal with its retry. A rejected delete counts as withdrawn only
when Git itself says the ref was already gone and `ls-remote --exit-code` then
finds no such ref, and only for a remote with one destination for fetch and
push. Any other rejection stays pending, a hook or host rule that declined the
delete included, because a host can hide a ref from listings and still keep
it; run `hold release` again to retry. Status lists released holds whose
refs are still published. Another agent releases a hold only with `--approved-by` and
`--reason` from the user, plus `--override-halt` for a halt; the owner's own
clone keeps its record until the owner releases it there, and its gates report
that the published ref was withdrawn elsewhere. No hold is released by elapsed
time.

Check holds at each covered step: run `loop verify --for merge`, `--for
deploy`, or `--for migrations` immediately before that step, and `hold check
--for <step>` for a step outside a loop. `migration apply` enforces
`migrations` holds itself. `loop start` and `loop status` list the holds
recorded here; the gates also evaluate merge evidence and read published holds
from the target remote, plus any `--remote` you name. A gate fails closed when
published holds cannot be read, including when remotes exist but none is the
target; pass `--local-only` only after the user agrees.

When a hold blocks:

- **Delay:** stop and ask: **<owner> asked to delay <step> because <reason>.
  Should I wait, or continue without it?** If the user chooses to continue,
  record `hold waive --run-id <run> --agent-id <controller> --hold-id <id>
  --approved-by <user> --reason "<why>"`.
- **Halt:** stop the covered step and tell the user who halted it and why.
  Waive it only when the user explicitly approves overriding that exact hold,
  adding `--override-halt`.

A waiver binds the current run and the hold's exact content, so it never
carries into the next shipment. Only that run's active controller records one,
and it applies only while that controller holds control. Work a hold does not cover may continue. Holds never block `loop
finalize`: a halted run relinquishes with its blockers recorded like any other
incomplete run.

## Status across repositories

`simple-changes status --all [--root DIR ...] [--json]` shows, for every Simple
Changes repository under the roots `update-local-forks discover` scans (global
skill roots, `~/Developer`, `~/Projects`, `~/Code`, `~/src`, and each
`--root`): the lease with its controller state and liveness (`live`, `stale`,
or `unknown`), unreleased worktree claims and whether each checkout is absent,
moved, or still at its claimed head, recorded holds (a hold until a branch
merges reads `unknown`, not active or satisfied, when the target's history
cannot confirm it, including in a shallow clone), ready-work receipts with
their freshness from refs (unknown when a ref or the target's history cannot
be read, including in a shallow clone) and whether their checkout still
exists,
and a pending guidance notice when the repository's acknowledged guidance is
older than the guidance of the runtime running `status`; a repository that
runs a fork sees that notice once its fork reaches the same guidance. It then lists every fork, compared with the newest
installed Simple Changes source, as `behind`, `current`, `ahead`, or `unknown`.
`simple-changes status` without `--all` shows the current repository only.

It is read-only. It never writes, fetches, or takes a lock: it never runs
`git status` (so no filter, filesystem monitor, or index refresh runs, and
checkout contents are never compared), other Git reads run with optional
locks, lazy fetches, signature verification, and trace output off and with
every inherited `GIT_*` environment variable dropped (each repository is
read by path), the target is read through its full ref so a same-named tag
cannot stand in for it, holds are read from this clone only, and state files are read without their locks. On macOS, Git runs
directly from the developer directory (`DEVELOPER_DIR`, the `xcode-select`
link, or the Command Line Tools), never through `xcrun` or the `/usr/bin/git`
shim, which write a lookup cache (a developer Git that resolves to the shim
counts as the shim); when no such Git exists, `status` and `loop
draft-outcome` refuse and say how to set one. A section it cannot read shows as `unknown` with the
reason rather than a guess, and a local checkout may be behind its remote, so
confirm a fork's state on its remote branch before acting on it. It reports;
it never authorizes recovery, cleanup, or shipping.

## Owner claims and safe pauses

Every owner-created worktree should be claimed immediately with `worktree
claim`. The claim lives beneath the common Git directory, binds the canonical
path, repository identity, branch, HEAD, content-sensitive digest, owner agent,
adapter slug, and opaque `ownerRef`, and is written atomically with mode `0600`.
Do not put titles, prompts, message bodies, credentials, or tokens in the owner
reference.

A claim belongs to the harness session that made it, read from the session
variables `agents/harnesses.json` lists. From any other session, including one
that reports none, its agent ID cannot refresh, pause, detach, attach, or
release the claim, record ready work or a handoff for it, attest through it,
claim another checkout while it is live, or claim the same checkout again
after its release. The refusal prints the approved `worktree takeover` that
moves the claim to the asking session. Never act under another agent's ID: a
new owner claims under its own agent ID, and a replacement session that
continues the work under the same ID takes the claim over with the user's
approval. A claim made without a session, or before this rule, binds to the
first known session that claims it. Subagents that share their parent's
session share its claims, and a harness without a session variable binds
nothing. A harness started from another inherits the parent's session
variable beside its own, so when the environment names sessions of two
harnesses, every command that binds or checks a claim's session (claim,
takeover, pause, detach, attach, release, and the release a handoff makes),
on a bound claim or not, refuses with exit 2 before it takes a lock, until
`--harness <id>` or `--identity-receipt` names the harness it runs in; it
never binds a child's claim to its parent's session. Every `loop start`, a
repeated one and a resume included, `loop takeover`, `workdir` inside a run,
and a direct `loop turn-check` need the same answer, while the turn-end hook
reads the ending session from the harness. The session comes from the
environment, so this
stops mistakes and misread recovery steps, not deliberate impersonation.

An active claim excludes its checkout from packaging, merge, and cleanup, so a
finished branch stays unshippable until its owner runs `worktree release
--claim-id <id>` or hands the work off with `initialize --mode handoff
--agent-id <owner>`, which releases the owner's own claim on the current
checkout the moment the handoff proceeds; released work becomes an ordinary
stable unit that this or any later controller may ship. Release the claim only
because the work is complete, verified, and committed on its branch, never to
"free" a lock or to make a controller's inventory smaller, and only after
attesting every commit on it: a released claim can attest nothing. `worktree status --json` lists every claim, pause
receipt, and recorded release reason; `worktree request` builds the
adapter-shaped pause, detach, or resume message for one exact owner and sends
nothing by itself: the request's `state` is always `constructed`.

For a preservation-only handoff use `loop finalize --preserve-claims`.
If any claim remains unreleased, the command lists the protected claim IDs and exits
5 before cleanup. The controller stays active. Keep the option on retries
until the owners reconcile their claims. With no unreleased claims normal
finalization proceeds, including eligible cleanup. This option protects
claims only. Text in `--reason` never changes cleanup policy.

Finalization also releases claims by evidence, never by elapsed time: the
controller's own active claim on a clean checkout whose exact head the
refreshed target already contains (`releaseReason: "shipped"`), and any live
non-detached claim whose worktree directory no longer exists
(`releaseReason: "worktree-absent"`). A detached claim keeps its branch and is
never released this way. Another owner's live claim on an existing checkout is
untouched.

A claim whose recorded owner no longer exists and whose worktree is still
present is not released by guessing the owner identity; use the audited
`worktree takeover` recovery in
[recovery](recovery.md#inherited-or-broken-state). Its approval names the
checkout's exact branch, HEAD, and status digest. When the vanished owner is
a concurrent author of an active run, the controller takes the claim over
itself with that approval and records the checkout through its own pause and
`loop accept-paused-change`; the run keeps its controller and its shipment
scope, so do not relinquish it to recover.

Do not ask for user approval or call `loop allow` for ordinary claimed
concurrency under `allow-claimed`, described
[above](#integration-controller-lease-and-concurrent-authors). When strict
policy or a real collision blocks a loop, contact only the exact claimed owner.
The owner runs `worktree pause` at a safe boundary. `preserve-in-place` accepts
dirty work but rejects active Git operations and conflicts;
`detach-clean-checkout` additionally requires no changes. The resulting receipt
is evidence, not permission to edit the worktree.

A paused worktree that appeared after loop start, or an opening preserved
worktree whose owner changed it before pausing, is registered with `loop
adopt-worktree` or `loop accept-paused-change` as
[recovery](recovery.md#released-claims-and-paused-changes) describes. `loop
allow` remains the separate exceptional user-approved override path. An
owner's completed release of an adopted checkout that records its exact
accepted state keeps the link current, so the run keeps shipping. A release
that records any other state, or a new owner's claim that the run does not
register as a concurrent author, blocks the run's guarded mutations until a
pause of the checkout's current state is accepted, as that section describes.

Harness support is not uniform. The host orchestration layer must probe exact
discovery, delivery, waiting, scope, and worktree-identity capabilities before
sending a request. Missing capability returns the structured manual next step;
it never selects an owner from a title or weak hint.

The probe reports the owner adapter's nominal profile, never the executing
host's tools, which the runtime cannot see. It is never `automatic`. A profile
that could be automated returns `adapterSupportsAutomation: true` with a
`host-transport-unverified` blocker, so a constructed request is not evidence
that the owner received anything. Deliver it only through a delivery tool
your own host actually has for that exact owner, after verifying every listed
condition, or relay it yourself or through the user. Report a missing,
refused, or held delivery as a blocker; never retry it automatically.
Delivery is never recorded. Only the owner's exact pause receipt acknowledges
a pause or detach request, binding the claim, run, path, branch, HEAD, and
digest, and a request is built only for the active run that will accept it.
While you wait, keep shipping unrelated units. No fallback edits another
session's checkout, restores its branch, writes a pause receipt for it, or
weakens a guard.

## Exact overrides

An override is an exceptional user handoff, not a way to suppress the guard.
When several preserved worktrees each need an override, record each exact
path-and-digest approval independently. The controller persists a valid
per-path override even while other paths remain blocked, so the sequence cannot
deadlock on an impossible all-at-once lease update.
Record it through `loop allow` only after the user explicitly names the work to
include. The command verifies and stores the preserved worktree's absolute
path, current content-sensitive change digest, current head, approver identity,
and reason. It does not accept a wildcard, repository-wide permission, or stale
digest. A later edit or commit changes the evidence and blocks the loop again.

`loop end` is the strict non-mutating completed-run primitive. At the terminal
boundary use `loop finalize` instead. It verifies and records completion,
lists kept worktrees and branches, and can offer eligible items for cleanup
review. It does not delete local branches or remove checkouts, including ones
created by the run or contained in the target. See
[complete and finalize](cleanup-and-completion.md#complete-and-finalize).

## Opening-worktree dispositions

Keep opening checkouts by default, even if unchanged, clean, unclaimed and
contained in the refreshed target. Use `loop retain-worktree` to record an
explicit exclusion. Changed, dirty, claimed, retained, late-arriving or unique
opening work is not cleanup. For an exceptional, separately approved removal
of one opening or adopted worktree, `loop dispose-worktree` records the
manual removal disposition under the active lease. The approval must cover the
exact path, branch, head, target revision and side effects. Never fall back to
unguarded `git worktree remove` for lease-registered state. The command accepts only the
exact current path and content-sensitive status digest, requires the loop
owner and named approver, rejects the canonical primary checkout, and audits
that the worktree is clean and its head has zero unique commits outside the
lease's pinned canonical target revision, where a commit whose exact patch the
target already contains (a squash- or rebase-merged straggler) counts as not
unique and the proving method is recorded. The manifest records its branch,
head, digest, target ref and revision, approver, reason, and
zero-unique-commit result before deletion.

The disposition permits only that opening worktree's absence. It does not
remove the path, authorize `--force`, delete its branch, suppress other
violations, survive an intervening worktree change, or match when its recorded
target ref differs from the active lease's or, until finalization records the
removal as completed, when its recorded target revision differs. Run the exact
removal through `loop exec` so preflight sees the recorded disposition and
postflight proves only the authorized path disappeared. A removal recorded as
completed keeps accepting the absence after the target moves, such as through
a guarded fetch in a resumed run, so the run does not report its own finished
removal as `missing-preserved-worktree`.

If a preserved worktree the run did not create has already disappeared
because its owning task removed it, `loop retire-absent-worktree` records the
absence instead, as [recovery](recovery.md#absent-and-obsolete-worktrees)
describes.

Concurrent cleanup must preserve every path and branch registered by an open
loop, including prepared authors, released claims, and stale or relinquished
runs. Use `prune --dry-run` only for diagnosis, never as approval to apply
`prune` or `worktree cleanup`. A batch offer or selection is for review only.
For an unrelated item, follow
[ask before cleanup](cleanup-and-completion.md#ask-before-cleanup); defer
registered items to the controller. Do not remove a registered checkout
through unguarded Git, filesystem deletion, or editor cleanup. The
controller's exact removal disposition, or an approved retirement record for
a checkout its owner removed, already lets verification accept the absence
without a separate repair. A missing path without either record still requires
investigation; a formerly clean HEAD does not prove that no uncommitted work
was lost.

## Exact retained exclusions

When the user explicitly wants a clean, target-contained, non-primary worktree
left in place and outside the shipment, use `loop retain-worktree` with its exact
current path and status digest. This records role `retained`, keeps mutation
disabled, and exempts the unchanged worktree from completed-run cleanup. It
does not remove, modify, include, push, or merge that worktree.

Any HEAD or digest change invalidates retention. If the worktree becomes active,
its owner must create or refresh an active claim; the lease then promotes it to
`concurrent-author`. Use harness owner discovery and delivery before asking the
user to pause another task. Without an active claim or stable pause, the moving
worktree remains a blocker.
