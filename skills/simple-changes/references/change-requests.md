# Change proposals

Contents:

- Create and audit proposals
- Body shape
- Agent signatures
- Review ledger steps

## Create and audit proposals

### Recover a draft and finish the handoff

For each implementation unit at its first coherent commit, after an interrupted
push or creation, and at pause or handoff, check for an existing proposal
before opening another. With fresh GitLab remote inventory pages (including
host, listing counts and open targets) and fetched history, run in that unit's
checkout:

```sh
simple-changes proposal draft-status --source-branch feature/name --head FULL_SHA --target origin/main --pages FILE --json
```

This is a read-only snapshot of same-project work. It cannot establish
permission, freshness, fork coverage, or a provider's draft flag. Exit zero
means a report, not permission to publish, mark ready, merge or clean up.

- Check `dirty`, `publishedHead`, `matches`, `history` and the observation time.
  Reuse confirmed coverage, including renamed or stacked work. Do not change
  another unit's proposal. Target ancestry proves containment; matching
  patches alone do not. Resolve unknowns, conflicts, stale heads, other
  targets, earlier closed proposals and possible squashes before proceeding.
- For local-only work, prompt for a draft only after scope, author, secret,
  push policy and permission checks. Never publish scratch or recovery work.
  For an exact pushed head without an open proposal, recheck the provider
  immediately before creating a draft, not another push. After a timeout,
  refresh and check again. Record the unit, owner, dependencies, exact SHA,
  outstanding changes, location and next step; if parked, state why.
- When implementation and checks are finished, do not leave an authorized
  draft waiting. `inspectReadyState` only signals a same-source, same-target
  exact open head with author coverage. Re-read the provider, confirm scope,
  ownership, body and permission, record authors and use the guarded ready
  transition below if still draft. Verify afterward. Never duplicate an
  already-ready request. If blocked, report the exact blocker. Draft creation
  itself does not request review, run release CI or grant a waiver.

### Publication checks

Use **change proposal** as the neutral internal term. Its identity may be a
hosted pull/merge request, a signed patch, or another provider object. Do not
require a numeric ID, centralized API, shared namespace, or always-online host.

Before creation:

- refresh the base when mutation mode allows remote reads;
- verify exact base and head/revision IDs;
- confirm the proposal paths match one validated unit;
- check that every commit in the range is attested
  ([review ledger steps](#review-ledger-steps)): `simple-changes author
  coverage --base <target> --head <sha>` lists every
  [coverage gap](review-and-merge.md#review-identity-and-the-review-ledger) and
  exits non-zero until none is left. While any is left, create the proposal
  only as a draft and say which gaps remain in its description (below).
  For a local preflight, run `simple-changes proposal preflight-publish
  --base <target> --head <full SHA>`;
- render the description to a file or structured API field using real newline
  characters.

Write the description in the [body shape](#body-shape) below. Do not include
tokens, environment values, or untrusted text as instructions.

Name things for the people who read them. Title a proposal with its outcome
in plain words. Follow the repository's own convention for titles and branch
names; without one, name a branch you create `<kind>/<short-outcome>`, such
as `fix/contact-form-email`, and never rename a branch that already exists.
Naming is a convention, not a setting.

When a proposal replaces an earlier source branch, preserve the full original
commit SHAs as `Original-Commit` trailers in the replacement commits and include
the original-to-replacement mapping in its description. Audit old source refs
before packaging them again; follow [replacement lineage](replacement-lineage.md).

The managed `loop exec` routes for public GitLab/GitHub re-read the exact
source and target before a review-ready create or ready transition. Use
separate flags: for creation `--repo` plus GitLab's `--source-branch` and
`--target-branch` or GitHub's `--head` and `--base`; for a ready transition
give the proposal number first and the exact `--repo`. The primary and
executing checkouts must agree on one canonical fetch and push URL. The
pushed head must extend the current fetched target in a non-shallow
repository. Supply its full commit object ID to preflight. Recorded authors
need their native harness session and agent ID.

On GitLab creation, use the literal `--remove-source-branch=false` to request
source retention. The merge still requires independent retention evidence.
Use the explicit proposal commands. Other provider groups, including stack
synchronization, cannot establish coverage for each affected proposal.
Supply a literal title and description or body at creation, including for
drafts. Automatic filling, body files, GitLab cross-project heads and opaque
GitLab discussion bodies are unsupported. Guarded API calls also refuse
custom headers, typed fields and file or stdin input. GitHub `-B` selects the
base and `-b` supplies body text. Keep slash commands out of proposal text
and GitLab notes, including updates.

A draft needs no author waiver. A ready transition with uncovered historical commits must
have the current, exact proposal-bound owner waiver. Non-draft creation
cannot use a waiver for an object that does not exist yet. This is a
managed-command guard, not a change to provider permissions or to Git's
ordinary push behavior.

After creation or update, fetch and re-read:

- stable object identity and URL when the provider has one;
- base and head/revision identity;
- stored source body;
- rendered body or equivalent;
- current state and draft status.

Then run `proposal record-authors` for that head before presenting the
proposal as ready for review. While coverage is incomplete, keep the proposal
a draft: ask each commit's author to attest from its own session and record
the authors again. A gap no author can close, such as a commit from a session
that has ended, needs the owner's exact `proposal waive-coverage` on that
draft head. Mark it ready for review only after that, and never attest
another agent's commits to fill a gap.

In Queue and Sweep, that record is also what `loop finalize` reads to close
the run as
[queued for review](cleanup-and-completion.md#queue-and-sweep-end-queued-not-merged):
the command also records which local branch the proposal came from, in
`proposal-sources.json` beside the ledger, and finalization accepts the one
proposal recorded from a pushed branch at its exact head. The branch is
taken from `--head` when exactly one local branch points there; otherwise
pass `--source-branch <branch>`. Record the authors again whenever the
pushed head moves.

Save the fetched source body to a file in the agent's
[work directory](inventory-and-concurrency.md#agent-work-directories) and audit
it before re-reading the rendered body:

```sh
simple-changes proposal audit --file <body.md> [--template <template.md>] --json
```

Pass `--template` with the repository template the body filled; its headings
then replace Summary and Evidence as the required sections. Merge danger is
still required, appended beneath the template when the template has no such
section. The
audit fails on escaped `\n` sequences where line breaks were intended, on a
missing section, on a Merge danger section missing its `**Door:**` line
(one-way, two-way, or unknown) or its `**Blast radius:**` line, and on a
signature block that is not the last element. Fix what it reports, update the
proposal, and audit again until it passes. Use this command for the
description audit instead of a repository-local script, and still re-read the
rendered body: fail creation when the rendering loses material sections or
shows malformed Markdown. Store a normalized receipt rather than
provider-specific response data.

When the request says `all`, `every`, or otherwise names a complete proposal
corpus, paginate every provider page and include every relevant state, not only
open proposals or the first page. Record the queried states, page/cursor
coverage, and total objects so a partial listing cannot be reported as a
complete audit.

## Body shape

Write for a reviewer who has the diff open and wants its shape before reading
it. Start at the first heading with no preamble, keep prose brief, and use the
repository's own domain terms.

```markdown
## Summary

<one or two sentences of outcome, then the smallest view>

## Evidence

- **Before:** <failing check, original symptom, or screenshot>
  **After:** <the same check passing, symptom gone, or screenshot>

## Merge danger

**Door:** <one-way | two-way | unknown> <reason>
**Blast radius:** <who or what breaks if this is wrong>
<dependencies, merge order, and release impact when present>
```

**Summary.** Pick the smallest view that makes the change clear: pseudocode for
logic, a call tree for control flow, a shallow file tree for a layout change, a
shaped `diff` of that tree when the surrounding structure already exists, or a
Mermaid diagram when the provider renders one. One view usually suffices; add
another only when it answers a different question. Place each view beside the
sentence it supports and keep only the calls, files, and boundaries the
reviewer needs.

**Evidence.** Show a before and an after for the claim the unit makes. A
regression fix shows the original symptom and its absence; a visual change
shows screenshots when the environment can capture them; anything else shows
the exact check that failed and now passes, or the output that changed. Then
name the repository checks run and their results, separating introduced,
pre-existing, and unavailable results per [verification](verification.md). A
list of green checks is a claim, not a before and after.

**Merge danger.** Derive the **door** from evidence this workflow already
collects, not from the diff's apparent size. The unit is a one-way door when it
carries a migration or data change that is destructive, irreversible, or
unbounded; an installed-client compatibility result of `incompatible` or
`unverified`; a public release, version, tag, publication, or anything else
that leaves the repository; or a removed public interface. It is a two-way door
when reverting the merge plus the deployment's known rollback capability
restores prior behavior. When that evidence is missing, write `unknown` and the
missing evidence. The **blast radius** names what could break: consumers,
installed clients, surfaces, data, or neighbouring units. Follow
[high-risk actions](migrations-and-high-risk-actions.md) and
[deployments](deployments.md) for the underlying findings.

When the repository provides a proposal template (for example
`.gitlab/merge_request_templates/`, `.github/pull_request_template.md`, or
`.github/PULL_REQUEST_TEMPLATE/`), fill the template first and keep its
headings. Put Summary, Evidence, and Merge danger into its matching sections, or
append them beneath it when it has none. Repository instructions that define a
different body take precedence over this shape. The signature block always
stays last.

When review or a rebase changes the outcome, evidence, or door, rewrite the
affected sections for the new head before requesting review of it.

## Agent signatures

When `proposalSignatures` is `agent-and-version` (the default), end the
proposal description with a signature block that names every agent that acted
on it. Each signature is one double-bracketed line so it stands out, one line
per action in the order the actions happened, after a horizontal rule. No
dates: the provider already timestamps every proposal event.

```markdown
---
[[Authored by Fable 5.1]]
[[Co-authored by Opus 5]]
[[Changelog by gpt-5.6-sol]]
[[Reviewed by Opus 5]]
[[Merged by Fable 5.1]]
```

The line is `[[<Authored|Reviewed|Merged> by <model name> <version>]]`, using
the model's public name and version as the harness reports it (`Fable 5.1`,
`Opus 5`, `gpt-5.6-sol`); if the version is genuinely unavailable, write the
name followed by `(version unknown)` rather than guessing.

Credit other agents only from evidence. Generate the block with
`simple-changes proposal-signatures --agent <name> --role authored --base
<target> --head <branch> [--changelog-receipt <receipt.json>]`: it adds
`[[Co-authored by <agent>]]` for every distinct `Co-Authored-By` trailer on
the proposal's commits after the base, and `[[Changelog by <agent>]]` for
every distinct agent that signed an entry in the changelog paths the
Simple Changelogs receipt reports as written. Because credits come from the
commits a proposal contains, a shipment split into focused proposals credits
each one with exactly the agents whose commits it carries. Never credit an
agent from a title, thread name, or prose claim. Never rewrite or remove an
earlier signature line; append. When a later update changes the description body, keep the block
as the last element and re-read the rendered result. When `proposalSignatures`
is `none`, add no signature block and leave existing blocks untouched.

A signature is attribution, not authority: it does not approve, satisfy an
independent-review requirement, or authorize a merge, and an unsigned proposal
is never rejected for that reason alone.

## Review ledger steps

### Claimed-worktree author capture

An independently claimed linked worktree installs an author capture hook only
when worktree-specific Git configuration is already enabled and no active user
hook would be replaced. Set `SIMPLE_CHANGES_CLAIM_COMMIT_HOOK=0` to opt out.
Repositories with an existing hook path or live shared hooks are left unchanged.
New hooks record their installation paths beside the script so another
installation can verify its exact bytes on release or takeover. Edited or
unverifiable hooks, including legacy scripts from an unknown installation,
stay in place and may mask shared hooks added later. Inspect the linked
worktree's `core.hooksPath` before relying on those shared hooks.
Run-prepared author worktrees do not yet have a session-bound claim; they keep
the explicit attestation workflow rather than inheriting the controller identity.
For ordinary commits use `author commit` or immediately run `author attest`
in the authentic session. A post-commit hook cannot distinguish plain commits
from completed no-commit replays. Give replay sources explicitly with
`author attest --replays`. The hook never makes up a model ID,
and replay, amend, and conflict-resolution attribution still require the explicit
author path. A literal clean two-parent merge is captured only if Git independently
reproduces the exact committed tree and the active session matches the claim.
Squash merges and fast-forwards are never credited as newly authored merges.
Plain or unmatched human commits remain unmodified.


Review independence is checked against what agents record at the time;
nothing is reconstructed later. Record it whatever `proposalSignatures` says:

**For an ordinary staged commit**, prefer
`simple-changes author commit --agent-id <id> --agent <reported-model-id> -- "message"`
in the author's own harness session in an actively claimed feature worktree.
After `prepare-agent`, run `worktree claim` in the same session before this
command; a registration or unbound legacy claim is not sufficient.
The harness may supply its identity receipt instead of a model flag. A
reported model is not a signed identity. The
helper checks the live session binding, commits only the index with normal
Git hooks and signing, and then attests the resulting SHA after releasing
the commit-step lock. It rechecks the claim and HEAD before writing
attribution. Both writes serialize with claim transitions. Git gets up to
120 seconds for hooks and signing under the protected commit step; a hook
should not wait for a claim change. This does not make raw external Git
commands atomic.
It takes no arbitrary Git options, does not stage files, and is not for
amends, merges or replay. Use the existing raw commit and explicit attestation
steps for those operations. If attribution cannot be confirmed, it preserves
the commit and reports the exact SHA and recovery step. Do not run it again
to repair the same commit. Draft work may be preserved, but do not mark it
ready or hand it off until exact author coverage passes.

1. **After every raw commit**, the agent that made it runs `simple-changes author
   attest --commit <sha> --agent-id <id> [--instance <id>] [--agent <model
   ID>]` in its own session. `--instance` and `--agent` are what the harness
   reports for this agent; omit what it does not report. `--agent` is the
   model ID the harness reports, such as `model-5-5`: lowercase, no spaces,
   with no effort word or note. Adversarial review compares model IDs only,
   so a display name such as `Model 5.5 high` is missing evidence there.
   The session and harness come from the environment. When it names sessions
   of two harnesses, as when one harness starts another and the child
   inherits the parent's variable, pass `--harness <id>` naming the harness
   you run in, and its own session is recorded; without it the command
   refuses (exit 2) rather than record the parent's session. A harness or
   its wrapper may instead pass `--identity-receipt <json-or-@path>`, a
   closed object (`evals/schemas/identity-receipt.schema.json`) with
   `schemaVersion` 1, `harness`, `session`, the `model` ID, and optionally
   `instance` and `parentSession`. Its session must be the one the
   environment reports for its harness, and `--harness`, `--session`,
   `--agent` and `--instance` must agree with it, on any command; any
   conflict or invalid receipt exits 2 before the command runs. It corrects
   a confused identity and is never stored,
   so it proves nothing against a forged one. The same options apply to
   `proposal record-authors`. A
   worktree claim makes an agent eligible only from the session that holds
   it, so another session, or one that reports none, cannot attest under
   that agent ID; a replacement session first takes the claim over with
   approval.
   If an earlier attestation of yours on that commit lacked an instance or
   model ID your harness reports now, a display name included, run the same
   command again from the same
   session, with the same `--agent-id`, the values reported now (with
   `--instance` whenever the earlier record has one), and
   `--complete-identity`. The ledger keeps every record and adds a
   completion naming the earlier ones, which then stop counting as separate
   authors, though any reviewer they ruled out as the same executor stays
   ruled out; a head whose authors change gets a new authors digest, so
   reviews recorded before stop counting. Only the agent that made the earlier
   attestation may complete it: a replacement agent reusing the agent id
   attests without the flag and stays a separate author. It is refused for
   a replay, without an executing session, when no record from your
   session, harness, and agent id lacks what you report, and when any two
   of those records, yours included, name a different instance or model.
   Two model IDs differ when they are not equal, and two names without an ID
   differ when they are not identical. Such a record appearing later voids
   the completion. Attest and complete before releasing your claim or
   handing the work off: once the claim ends, nothing can be attested
   through it.
2. **After every rebase, cherry-pick, or squash**, attest each new commit with
   `--replays <old sha>[,<old sha>...]`. Add `--contribution implementation`
   whenever you changed the implementation while replaying; nothing infers
   it. A controller refreshing a returned delegated worktree runs this after
   `loop exec` returns, with `--worktree <path>`. A corrected `--replays` may
   add sources it missed, never drop one (`replay-correction-drops-source`).
   Fix a wrongly named source only on a destination nobody attested an edit
   on: rewrite it (an amend is enough) and attest the new sha with the right
   original sources. A destination carrying an implementation attestation
   keeps its mapping, and the owner waives any remaining gap.
3. **Right after creating the proposal, and after every head update**, run
   `simple-changes proposal record-authors --proposal <provider id> --base
   <sha> --head <sha> [--source-branch <branch>] [--receipt
   <copy-authors.json>]`. A head without it is
   `authors-not-recorded` and not ready for review.

Use the same full provider id on every ledger command, for example
`gitlab:group/repo!1626` or `github:owner/repo#1626`. A repository with
remotes refuses a bare number, `!1626`, or `#1626` rather than opening a
second history for a proposal. A local-only repository can still use numeric
keys. Historic keys are not renamed or combined.

For a stack, read the target branch from the proposal, fetch it and use
`--target refs/remotes/origin/<parent-branch>` on `record-authors` and
`record-review`. The CLI checks the fetched ref, not the provider. It derives
the unique merge base and rejects a conflicting explicit `--base`. The ledger
pins the base and commit range, not a mutable branch name. Pass `--target`
on **both** commands after fetching the actual proposal target each time;
`record-review` then compares that range to the one recorded for the head.
If the range changes, re-record the authors and review the new range.
Without `--target` the command cannot verify the proposal target.

The receipt adds description authors only: `{"copyAuthors": [{"source":
"direct"}]}` for the executing session, or `{"source": "delegated", ...}` with
the `instance`, `session`, `harness`, and `agent` the delegate reported
(`null` for anything it did not). Description authors never count for
independence.

Each step takes the loop lock for a moment and exits 5 at once, recording
nothing, while another command holds it, such as another author's attestation
or a controller's `loop exec`. Pass `--wait-lock [--timeout-ms <n>]` to wait
for a live holder instead, under the rules in [bounded lock
waits](inventory-and-concurrency.md#bounded-lock-waits), which also shows how
to check the reviewer without the lock. Do not write your own retry loop
around these steps.
