# GitLab adapter

Contents:

- Source-branch preservation before merge
- Remote inventory fetcher
- Gate merges on hosted CI
- Recover a passed pipeline whose publication failed

Support tier: **beta target**.

Discover project identity, target branch, and actor through an authenticated
connector, REST/GraphQL API, or `glab`. Paginate merge requests, approvals,
discussions, and pipelines. Normalize IID as provider metadata; project identity
plus exact head SHA is the portable revision identity.

Collect required pipeline jobs, approval rules, unresolved discussions, draft
state, conflicts, merge status, dependencies, and the canonical merge commit.

Distinguish a skipped required job from success. When policy requires a
non-author reviewer/merger, route accordingly and invalidate approval after any
head change.

For cleanup, paginate the project branch endpoint and the complete MR corpus;
do not treat local `refs/remotes/*`, the project
`remove_source_branch_after_merge` default, or an individual MR's
`should_remove_source_branch` value as proof that the source branch was removed.
Correlate each branch name and `commit.id` with all matching `source_branch`
records and their current `state` and `sha`. Always preserve the project's
default branch; everything else to preserve, and when a head is obsolete,
follows the
[remote-branch reconciliation gate](../cleanup-and-completion.md#remote-branch-reconciliation-gate).

Delete through the exact URL-encoded project/branch API target only after that
gate proves that exact head obsolete. After every bounded deletion, refresh
evidence, then paginate all branches again and record the final remote-branch
reconciliation receipt. The receipt's `project`, `targetBranch`, and
`targetRevision` must describe the refreshed project target exactly.

## Source-branch preservation before merge

The GitLab merge flag is a request, not evidence that GitLab will keep a
source branch. When a source ref must be kept, check the exact open MR before
any merge. Bind the result to GitLab's authenticated project identity, MR IID,
source and target branches, and exact live source and target revisions.
Require explicit `force_remove_source_branch: false`. The merge preference
`should_remove_source_branch` must be present and have the same value
(`false` or `null`) on both open MR reads, before and after checking the refs.
An older controller may require both values to be false. Respect its refusal
and leave the MR and project settings unchanged. Missing fields, unsupported
forks, stale reads and inconsistent refs leave retention unverified.

The guarded immediate GitLab merge accepts only the exact integration or
shipping controller and requires the verified opening inventory to bind that
MR, source ref and head. The command must be explicit:

```sh
glab mr merge IID --repo https://gitlab.com/GROUP/PROJECT --sha FULL_HEAD \
  --auto-merge=false --remove-source-branch=false --yes
```

The project execution guard still runs first. If the effective provider state
does not prove retention, no merge command starts. On success, the controller
requires independent GitLab reads that show the MR merged at the same source
head and the original branch still at that exact head. If readback is
inconclusive, inspect the provider outcome before retrying; the merge may
already have happened. This guard applies to this controller path, not raw
GitLab browser or CLI actions, shell wrappers, raw API calls or arbitrary
client aliases. The built-in `glab mr accept` alias and noncanonical
repository selector placement refuse, rather than implying retention.

The read-only adapter can establish an observation, not an atomic guarantee.
GitLab documents a source SHA merge precondition and a no-removal request,
but no precondition that prevents a retention preference from changing
between the read and the merge. Do not treat this observation as permission
to dispatch when the release requires atomic retention. A merge result and
an actual post-merge, exact-head source ref read are separate evidence; seeing
a commit in the merge graph never proves its original branch survived.

## Remote inventory fetcher

`scripts/adapters/gitlab-remote-inventory.ts` is the reference fetcher for
[`remote-inventory build`](../cleanup-and-completion.md#build-the-receipts-from-provider-pages).
It pages through every project branch and every open, merged, and closed merge
request with read-only `glab api` GET calls (100 per page, merge requests
oldest first so one opened mid-listing lands on a later page), and writes the
normalized pages the builder reads:

```sh
bun skills/simple-changes/scripts/adapters/gitlab-remote-inventory.ts \
  --hostname gitlab.com --project group/project --target-branch main \
  --raw-dir "$WORK_DIR/opening-raw" --output "$WORK_DIR/opening-pages.json"
```

`--hostname` and `--project` are the host and project path from the target
remote URL, gitlab.com included, not a local path or numeric ID. `--hostname`
is required, so glab never picks a host from the directory it runs in or from
`GITLAB_HOST`, and the pages record it as `hostname`. `--raw-dir` keeps each
raw body; its `responseDigest` is the SHA-256 of those saved bytes.
`--opening-remote-inventory FILE` also confirms each opening branch the
listing lacks. `loop finalize` and `loop reconcile-remote-branches --fetch`
run the same fetcher in-process, before any loop lock, with glab in the
target's own checkout.

### Remotes finalize reads

Finalize and `--fetch` read GitLab only for a target remote with one
endpoint. That remote is the one the target ref tracks, else the only GitLab
remote. It
must have exactly one `url`, and the URL Git fetches from (`git remote
get-url`, after any `insteadOf` rewrite) must have one of these shapes, with
or without `.git`:

- `https://HOST/GROUP/PROJECT`, with no port or `:443`, and no user or
  credentials;
- `git@HOST:GROUP/PROJECT`;
- `ssh://git@HOST/GROUP/PROJECT`, with no port or `:22`.

Every call names that host and project. Pages, supplied ones included, are
used only when their `hostname` and `project` are the same. A `pushurl` does
not matter, because nothing here pushes, so keep extra push destinations
there rather than as a second `url`.

Any other remote gets no automatic call. That includes a second `url` in
either order, another port, credentials or another user in the URL, and
another scheme. They record `provider-unavailable` naming the shape,
and a receipt still binds the project of the URL Git fetches from. Either
give the remote one supported URL (an `insteadOf` rewrite counts), or record
each run's reconciliation by hand: build the receipt from pages read from
that remote's own endpoint, record it with `loop reconcile-remote-branches
--receipt`, and finalize with `--no-remote-fetch`. The standalone fetcher
cannot name a port, so for an https URL with one, fetch those pages another
way.

Every call is `glab api --hostname H --include ENDPOINT`, a GET from a fixed
argument array, with stdin closed, a 30-second limit, and a 180-second
deadline for the whole fetch. glab gets the user's environment without the
variables that would choose a host, an API host, a project, or another
checkout (`GITLAB_HOST`, `GL_HOST`, `GITLAB_URI`, `GITLAB_API_HOST`,
`GITLAB_REPO`, `REMOTE_ALIAS`, `GIT_REMOTE_URL_VAR`, `GIT_DIR`, and Git's other
redirecting variables); its credentials stay the user's. glab's stderr and any
failing body are redacted before they reach a message or receipt. Completeness
comes from GitLab's own counts, not from page length:

- **Each read** starts with `GET projects/<project>` for the project's own
  ID, then lists every branch and every merge request, then asks GitLab to
  count the `opened` and `locked` merge requests (both, since a double count
  can only refuse). Two consecutive reads must pass every check and agree, and
  four reads that never do refuse.
- **Pages** must carry `X-Page`, `X-Per-Page`, `X-Prev-Page`, and
  `X-Next-Page` once each, and a page with a next page has exactly 100 rows.
  `X-Total` and `X-Total-Pages`, on every page or none, must add up to the
  rows returned. GitLab leaves them out over 10,000 items: a branch listing
  without them is refused, and a merge request listing without them is
  accepted only when the open count matches.
- **Raw rows** are checked before anything filters or counts them. A branch
  needs a name, a full commit ID, and a boolean `protected`. Every merge
  request needs a positive integer `iid`, a known `state`, `target_project_id`
  equal to the project's ID, and `source_project_id` as a positive integer or
  `null`; an open one needs `target_branch`, and a same-project one needs
  `source_branch` and `sha` (a full head or `null`). A row that fails refuses
  the fetch at once, naming the merge request or branch and the field.
- **Set-aside rows.** A merge request from a fork, or whose source project
  GitLab deleted (`source_project_id: null`), is named under `setAside` and
  left out of `proposals`, because its source branch is not this project's.
  Every open one still lists its `target_branch` under `openProposalTargets`,
  so the branch it targets is never proposed for deletion. A `locked` merge
  request counts as open.
- **Absence checks.** Each open merge request source and target, and each
  requested opening branch, that the listing lacks is read directly. Its name
  must pass `git check-ref-format`, and is encoded as one path segment with
  every `.` as `%2E`. Only GitLab's `404 Branch Not Found` confirms it gone;
  `200` means the listing skipped it, and anything else refuses.

The fetcher never reads a merge request head ref
(`refs/merge-requests/<iid>/head`). GitLab moves that ref with the merge
request's head and deletes it 14 days after the merge request merges or
closes, so the report names one only as a route to check against an exact
head, never as kept.

## Gate merges on hosted CI

Adapters must state what deadline expiry and Ctrl-C do to a **remote**
job. A verification deadline can cancel an owned queued or running attempt;
it is not necessarily a local wait limit. Document a supported detach and
resume command, bound to the same run, attempt, head and base, or state
that verification is foreground-only. Do not shorten a deadline to detach.
A detached, pending or canceled job is not a verified result. For example, a
caller-side monitor timing out can stop observation while the job keeps
running; a repository adapter's verification deadline might instead cancel
that job. Check the adapter's documented behavior and the provider receipt
before treating either as canceled. Resume observation of that same run,
not a replacement attempt. A transient or inconclusive provider read leaves
verification pending, never passed.

A repository can refuse a merge whose hosted pipeline has not passed by
declaring an [`execGuard`](../setup-and-policy.md) in `.simple-changes.json` and
running merges through `loop exec`:

```json
{ "execGuard": ["sh", "scripts/exec-guard.sh"] }
```

The guard receives the exec argv after its own and lets every command it does
not gate pass:

```sh
#!/bin/sh
# Gate only `glab mr merge <iid>`; every other command passes.
if [ "$1" != glab ] || [ "$2" != mr ] || [ "$3" != merge ]; then
  exit 0
fi
# This example requires --repo immediately after the IID.
[ "$5" = --repo ] && [ -n "$6" ] || exit 1
status=$(glab mr view "$4" --repo "$6" -F json --jq '.head_pipeline.status') || exit 1
if [ "$status" != success ]; then
  echo "exec guard: the head pipeline of !$4 is ${status:-missing}" >&2
  exit 1
fi
```

The integration or shipping controller uses the same explicit merge command
as in [source-branch preservation](#source-branch-preservation-before-merge).

```sh
simple-changes loop exec --run-id RUN_ID --agent-id CONTROLLER -- \
  glab mr merge IID --repo https://gitlab.com/GROUP/PROJECT --sha FULL_HEAD \
  --auto-merge=false --remove-source-branch=false --yes
```

A guard refusal leaves the merge unstarted. If the guard passes, the
controller checks source retention before starting the merge. A production
guard also binds the pipeline to the exact `--sha` being merged and decides
how to treat skipped or manual jobs. The provider's own merge checks still
apply.

## Recover a passed pipeline whose publication failed

A repository adapter that runs hosted CI for an exact candidate and then
publishes the result, such as an external commit status, has two phases:
compute and publication. When compute passed but publication or the final
provider read failed, the adapter records a `forge` provider receipt with
`status: partial`, never `failed`. The receipt names the pipeline id and attempt
in `immutableResultId`, and the exact `headRevision` and `baseRevision` it ran
for. `failed` means the computed result failed.

Recovery retries publication only. It reads that exact pipeline again and
re-checks the project, the merge request, the source and base revisions, the
owned pipeline id and attempt, every required job, and the current head
pipeline. It then publishes idempotently, without dispatching another run.
Source or base movement, a different run, a missing required job, or an
ambiguous dispatch invalidates the recovery, and the adapter starts a fresh
verification instead. Recovery never adopts an unrelated green pipeline,
changes review requirements, bypasses holds, or edits a ledger or receipt by
hand.
