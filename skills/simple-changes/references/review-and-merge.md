# Review and merge

Contents:

- What an agent review examines
- Review identity and the review ledger
- Disputed historical review evidence
- Review rounds
- Signing reviews and merges
- Ordered parallel check preparation

Review eligibility comes from fresh provider and repository evidence:

- exact current head or patch revision;
- required checks and their conclusions;
- required reviewers and independent-review rules;
- approvals bound to that revision;
- unresolved blocking discussions;
- draft state, conflicts, mergeability, and dependencies.

Any new commit, rebase, conflict resolution, or dependency refresh invalidates
approval for the previous revision. Re-fetch checks and discussions as well.
Self-review is never represented as independent review.

## What an agent review examines

When an agent performs the independent review, first pin the exact base and
head revisions and confirm the diff between them is non-empty; a bad revision
or empty diff stops the review before any reviewer is dispatched. Then review
on two separate axes:

- **Standards**: does the change follow the repository's documented
  standards (contributing guides, coding standards, agent instructions)? Cite
  the file and rule for each finding, and skip what tooling already enforces.
- **Spec**: does the change do what its originating issue or spec asked?
  Find the source from the proposal description, commit trailers such as
  `Closes #42`, the branch name, or the issue tracker. Report requirements
  that are missing or partial, behavior nobody asked for, and requirements
  that look implemented but behave wrongly, quoting the spec line for each.
  When no source exists, report `no spec available` rather than inferring
  one from the diff.

Run the axes as separate reviewers when the host can start them, so neither
shapes the other. Report each axis under its own heading with its worst
finding, without merging or reranking across axes: a change can follow every
standard and still build the wrong thing. A requirement deliberately left
out belongs in the proposal's Summary as out of scope; otherwise a Spec
finding is actionable like any other.

Emergency Ship does not weaken merge policy
([deployments](deployments.md#emergency-ship-exception)): `break-glass` never
merges through protected branches early or represents the deployment as
approval. Request review of the exact deployed revision immediately after its
health verification and focused checks. If review requests changes, move to
`rollback-required` and either restore the recorded production revision or
produce a separately checked corrective revision. Never merge or
release-reconcile a rejected live candidate as though it passed.

Address actionable findings inside the intended unit, rerun relevant checks,
push the new revision, and request/re-run review against that revision. Keep
unrelated findings out of the unit unless they are required for correctness.
For Ship, record each material review-driven change against the proposal's
original reviewed head: the request or discussion, resulting commit and
behavioral delta, checks rerun, approval invalidation, and approval obtained for
the replacement head. This evidence feeds the final shipped-state summary; when
review changed nothing, record that explicitly instead of inventing a delta.

Merge in dependency order only when the current revision satisfies policy.
Integrate a released, handed-off, or preserved unit locally by its recorded
commit ID, never its branch name, which `loop exec` refuses; see
[inventory and concurrency](inventory-and-concurrency.md#integration-controller-lease-and-concurrent-authors).
Return the canonical merged commit/revision and refresh downstream units after
their base changes. Missing authentication, unavailable reviewers, and
unsupported provider capabilities are blockers with distinct statuses, not
guessed success.

When repository or provider policy requires the merger to be independent from
the author, record the approved revision and executor identity separately and
re-check both immediately before merge. Do not convert a policy-required
non-author merge into an author merge merely because an independent review
already exists.

Use `loop independent-merge-status --run-id ID --json` to inspect the
installed adapter. This is read-only and issues no execution handoff.
If the current runtime cannot authorize the independent executor, report an
unsupported handoff and keep the proposal open. Do not give the executor an
author's or controller's identity, bypass the guard, or substitute a manual
merge. GitLab's source SHA parameter pins only the source. Re-reading the
target before dispatch cannot enforce an exact target at merge time. A
workflow requiring that guarantee needs an atomic provider operation that
checks the expected target and merges together, or must stop without merging.

## Review identity and the review ledger

Two requirements apply. **Executor independence** is the rule above: the
reviewer is a different agent instance from every author of the change. A
model may review its own model's work in a separate session, or as a
different agent in one session; the same model and harness are no
objection. The same instance never counts, even when a record names a
different harness or model for it: an equal instance ID is the same agent
under any session, and one session is the same agent unless both records
name different instances in it. Records that show neither are refused
(`independence-unproven`), never guessed. The same rule decides the reviewer
of a [reviewed replacement lineage](replacement-lineage.md#remove-a-reviewed-replaced-checkout)
and of a [preserved-source override](focused-units.md#preserved-source-override)
or handoff, where the controller counts as well as the authors.
When the review role sets `adversarial: true`, review also needs
**diversity**: a different harness, or the same harness with a different
model ID, from every author. Model IDs are what harnesses report, such as
`model-5-5`, compared exactly after folding case and one `provider/`
prefix; a display name, an effort label, or a note is not an ID. Within one
harness a missing or non-ID name on either side fails closed
(`author-identity-missing`, `reviewer-identity-missing`, or, before
dispatch, `reviewer-model-id-missing`) with the next step; across harnesses
a reported name is enough. Before a proposal is named, the author is the
configured `proposals` model, so a missing author ID there is fixed with
`setup --authoring`; after, it is a recorded attestation, which its author
completes. Diversity adds to executor independence and never
replaces it.

The evidence lives in `review-ledger.json` under `<common git
dir>/simple-changes/`, beside the loop lease. Each write takes the loop lock,
validates the whole file, and replaces it atomically. A malformed ledger is
reported, never repaired silently, and blocks acceptance until the owner
repairs it.

The ledger root, each attestation, each completion, and each review attempt
may carry an `extensions` object for fields a newer Simple Changes adds. A
reader accepts any members in it without interpreting them, every write keeps
them byte for byte, and a new ledger has none. The one member this runtime
reads and writes is the root's `capDecisions` ([review rounds](#review-rounds)):
it only appends decisions there, at the end of a proposal's list, and keeps
each recorded one exactly under its proposal at its position, and every other
member exactly. A ledger holding extensions
spelled otherwise than Simple Changes writes JSON (a number, string escape,
key order, repeated key, or a byte that is not valid UTF-8), for example after
a hand edit, reads as malformed, since no write could keep them exactly; one
that differs only in spacing is read but never rewritten, and no write drops
or changes an extensions object the file holds. A field goes there only when
a reader that ignores it can only be stricter, never looser, the way findings
without `severities` still escalate. A field that could loosen a gate goes
outside `extensions`: a runtime that does not know it reads the ledger as
malformed and says a newer Simple Changes may have written it, so update that
runtime. Runtimes before 0.32.0 reject `extensions` too, so they read a
ledger holding a round-cap decision as malformed.

- **Attestation.** Authors attest every commit, and replays link rewritten
  commits to their sources ([ledger steps](change-requests.md#review-ledger-steps)).
  Effective authors follow those links at read time, so a later attestation
  anywhere in a commit's ancestry counts at once. An author's
  `--complete-identity` completion of its own earlier attestation (step 1
  there) means the missing instance or model ID no longer leaves independence
  or diversity unknown; no other commit or replay source changes. A completion an earlier runtime
  wrote under its rule, which compared reported names, stays valid; a
  display name it added is still not a model ID.
  A runtime before 0.31.0 reads a ledger holding a completion that adds a
  model ID to a display-name record as malformed, so update every runtime
  that shares the repository before completing one.
- **Coverage.** `proposal record-authors` binds a head to the effective
  authors of its range and computes `authorsDigest`. A commit with no author,
  a replay source with none, and an inconclusive replay nobody attested are
  gaps; a head with no gaps is fully covered. `author coverage --base
  <target> --head <sha>` reads the same coverage and digest before any
  proposal exists, writes nothing, and never counts a waiver.
- **Before dispatch.** `initialize --proposal <id> --head <sha>
  [--authoring-request <json-or-@path>]` resolves the reviewer against that
  head, with the current request's answer on top when one is passed;
  incomplete coverage is `unresolved` under either setting. Under `adversarial: true`, a `blocked` or `unresolved`
  reviewer stops the review step: ask the owner, and never review your own
  proposal to fill the gap.
- **Before dispatching an author.** Under `adversarial: true`, run
  `reviewer room --would-author <harness id>/<model ID>` before starting any
  author, a fix author after findings and one whose release notes will be
  copied into implementation commits included. Pass `--base <target> --head
  <sha>` for the commits so far and `--proposal <id>` once one exists, plus
  the run's `--authoring-request`. It writes nothing. It counts every attested
  author of the range and of the proposal's latest recorded head, adds each
  would-be author, and checks the review model at the effort the escalation
  floor requires now (`required.effort`) and after escalating findings
  (`required.escalationEffort`). Each route, the configured one, other
  detected harnesses, and any harness a reported run names, shows its
  `eligibility`, the conflicting authors with the commits that introduced
  them, and `ruledOutByWouldAuthor`. `status` is `open` (exit 0) only when the
  configured reviewer stays eligible and a reported real run proves it at
  every effort the floor can require; `unverified` means it stays eligible
  but no such run was reported; `alternative-only` means only another
  harness running the same model would, which the owner must choose;
  `closed` means this author would leave no eligible reviewer; `unknown`
  means evidence is missing, such as an author or review model named by a
  display name, effort label, or `most-capable` instead of a model ID, an
  attested author with neither instance nor session, an unattributed commit,
  or an unreadable ledger, and counts as closed. An effort label, even inside an ID such as `model-5-5-xhigh`, is
  never a different model, and a coverage waiver does not count here. For
  anything but `open`, pick another author model or harness, or ask the
  owner, before dispatching.
  A route counts as available only after a real run of that model at that
  effort, never from credential, sign-in, or status text; report each such
  run with `--verified-route <harness id>/<model ID>@<effort>`, and otherwise
  availability stays `unknown` and the room `unverified`.
- **Coverage waivers.** Only the owner waives, before dispatch:
  `proposal waive-coverage --proposal <id> --head <sha> --authors-digest
  <digest> --receipt <waiver.json>` with `{"approvedBy", "reason",
  "unattributed": [<sha>], "gaps": {<commit>: {"unresolvedSources",
  "uncoveredEdits"}}}` naming exactly the outstanding items. A waiver covers
  only what it names and goes stale when the digest changes.
- **Post-return gate.** Record every returned review with `proposal
  record-review --proposal <id> --head <sha> --attempt-id <uuid> --receipt
  <attempt.json>` holding `requested` (`harness`, `model`, `effort`),
  `verified` (`instance`, `session`, `harness`, `agent` as the delegate
  reported them, `null` when not), `effort`, `effortSource`, `verdict`
  (`findings`, `clean`, `failed`), and `findingsCount`, plus `severities`
  (`blocking`, `shouldFix`, `nit` counts adding up to `findingsCount`) when
  the reviewer graded its findings. Pass the same
  `--authoring-request` as `initialize`: a request can make the gate
  adversarial for this run and never loosens a saved setting. It is accepted
  only when the head is covered or waived, the reviewer is a different agent
  instance from every author (above), and, when adversarial, its harness or
  model differs too. Missing evidence rejects; a `clean` verdict never proves
  independence; a rejected attempt stays rejected. Disclose a reported
  identity that differs from the target.
- **Approval.** Reviewed means an accepted `clean` attempt on the current
  head whose digest still matches, plus the fresh evidence above. Resume
  (`loop start --mode resume`, with the run's `--authoring-request`)
  revalidates accepted attempts under the run's gate; one that no longer
  passes needs a fresh review.
- **Escalation as a floor.** With `escalateOnFindings` set, once a review of
  a proposal reports escalating findings, later reviews of it, replacement
  revisions included, run at least at that effort. Escalating findings are
  blocking or should-fix ones, or any finding under `reviewLoop.escalateOn:
  "any"`; findings recorded without `severities` always escalate. It never
  lowers an effort and never reaches `max` by itself; a `max` the user asks
  for is recorded with `effortSource: "request"`.

## Disputed historical review evidence

A wrong finding count or author attribution is a dispute about evidence, not
permission to rewrite the ledger. Keep the original review, author record,
exact revision and verified source intact. Record the discrepancy separately
in the owning tracker or proposal, including the affected identity and a
pointer to the original evidence, without copying private transcripts or
tokens into the tracker. An external annotation is not a review, a waiver,
or an amendment the CLI can consume.

Do not proceed on disputed proof. For an incorrect review receipt after the
head moved, obtain and record a genuine new review of the current author
range. If an author identity is disputed, independently establish the correct
current attribution and reviewer independence first; a fresh review alone
does not fix false author evidence. If that cannot be proved through a
supported route, retain the evidence and report that exact merge blocker.
Do not record a substitute under another agent's identity, reuse an old
attempt ID with a different payload, edit the ledger bytes, or use a coverage
waiver to hide a known attribution error.

## Review rounds

Run review as a loop at the exact head, rounds counted per proposal:

- Ask the reviewer to give each finding a severity, **blocking**,
  **should-fix**, or **nit**, with its file and line, the inputs, and the wrong
  result, and record them as `severities`. Fix nits too; by default only
  blocking and should-fix findings escalate (`reviewLoop.escalateOn: "any"`
  escalates on every finding).
- After the first round, scope each re-review to the fixes, the boundary they
  protect (what must never break), and what they touched. Before merge, run
  one full-range review at the final head. A clean review counts only for the
  head it read.
- Tell the reviewer which findings the user deferred or accepted, or a
  round-cap decision filed as issues, so it does not report them again.
- Judge each finding against the change's goal: the user's request and the
  proposal's stated purpose. Findings inside the goal are part of the work:
  fix them without asking, at any round. Shipping a repair with known bugs in
  what it repairs defeats the change. The round cap still bounds the loop.
- `initialize --proposal <id> --head <sha>` reports `reviewer.loop`:
  `consecutiveEscalatingRounds`, `roundsSinceEscalation`, the
  `convergenceCheck` (`due` at `reviewLoop.convergenceRounds`, default 2), and
  the `roundCap` (`reached` at `reviewLoop.roundCap`, default 4), with a
  `message`. Beside it, `reviewer.capDecision` (`ask` or `decide`),
  `reviewer.capDecider`, and `reviewer.capDecisions` (the decisions recorded
  for the proposal, kept as history) say who decides at the cap, and
  `reviewer.currentCapDecision` whether the latest round's decision applies
  now. A round is a review with
  findings, accepted or not, or an accepted clean review, which starts the
  loop over; failed reviews and clean reviews the gate rejected are no round.
  When the check is due and those findings sit in one area, stop patching:
  say whether the approach is the problem and propose an alternative before
  the next fix. When the cap is reached, follow the round-cap decision below.
  The runtime counts rounds; judging the area is yours, and neither signal
  approves or skips a review.

At the round cap, `review.extensions.capDecision` in the
[authoring preferences](setup-and-policy.md#authoring-preferences) says who
decides:

- **`ask`** (the default, also when the setting is absent or unreadable):
  stop and ask the user whether to ship with the open findings filed as
  issues, change the design, or keep reviewing.
- **`decide`**: a fresh agent instance decides by the rubric below. Carry the
  decision out in the same turn and report it with a one-line override, such
  as "Fixing all five because they are parser bugs inside this repair; say
  'ship as-is' to stop." It is never a blocking question.

The decider is `reviewer.capDecider`: an agent instance that wrote none of
the proposal's commits and is not the run's controller, by the executor
independence rule above. Resolve `fast-capable` to the target agent's fastest
model that is still strong at reasoning, and `most-capable` as for reviewers.
Brief it with the change's goal, the open findings with their severities, a
summary of the diff, the repository's threat model when it has one, and this
rubric. It takes the first clause that fits:

1. **Ask the user** (`ask-user`) when the choice would ship with a blocking
   finding open (`blocking-open`); the fix needs wider scope or new authority
   (`wider-scope`); a redesign failed at its own job, meaning its new findings
   are the same kind of bug it was meant to remove (`redesign-failed`); or
   the decider is not confident (`not-confident`). New, narrower findings
   with clear fixes after a redesign mean the work is converging: keep
   fixing.
2. **Fix** (`fix`, or `redesign` at most once per proposal) when the findings
   are inside the change's goal (`inside-goal`), or are in-scope correctness
   bugs whose named root-cause fix fits on the same branch while nothing is
   pushed yet (`root-cause`).
3. **Ship with the findings filed as issues** (`ship-with-issues`) only for
   findings outside the goal (`outside-goal`): out-of-scope edge cases, nits,
   defects already on the target, or a fix larger than the change itself.
   File issues only under the authority the run already has to open
   proposals on that provider; otherwise list them in the report. Then
   review again with them deferred: approval still needs a clean review.

The controller records the answer with `proposal record-decision --proposal
<id> --head <sha> --decision-id <uuid> --receipt <decision.json>`, passing
the run's `--authoring-request`. The receipt holds `decider` (`instance`,
`session`, `harness`, and `agent`, the model ID that actually ran, as the
decider reported them), `effort`, `clause`, `outcome`, and `reason`, the one
line the user reads. The decision answers the proposal's latest round, and
each round past the cap gets its own. Independence is per instance, as for
a reviewer: a fresh child in the controller's session qualifies when the
controller records from that session with `--instance` and the decider names
a different instance. Nothing is recorded, and a reason code says why, when
the decider is an author of the head (`decider-is-author`), the recording
instance or the run's controller (`decider-is-controller`), or cannot be told
apart from them (`independence-unproven`, as when either side of a shared
session names no instance); when it reports no harness or model ID
(`decider-identity-missing`); when `ask` is in force (`cap-decision-ask`) or
no decider resolves (`decider-unresolved`); when the cap is not reached, the
head is stale, its coverage is incomplete, or the round is already decided;
when the latest round read an older head (`stale-round`), as a delayed review
does: it still counts as a round, but its grades never decide a newer head;
when it would ship past a blocking or ungraded finding (`blocking-open`); and
for a second redesign (`redesign-already-chosen`). A retry with the same
`--decision-id` and receipt records nothing new, and those checks run again:
while the decision still applies the retry repeats its step, and once the
setting, a newer head or round, coverage, independence, or the rubric rules
it out, `currentValidity` says why and `next` says not to carry it out.
`initialize --proposal <id> --head <sha>` runs the same checks, against that
head, before `reviewer.loop` gives a decision's step, and reports the verdict
as `reviewer.currentCapDecision`. A decision they rule out stays recorded as
history and is never carried out: when a newer head or round is the reason,
review or decide that first; otherwise its round gets no second decision, so
ask the user. The result's `disclosure` names a decider that ran in another
harness, or in the configured harness a model ID other than the configured
one, compared canonically; a sentinel is the decider's to resolve. The ledger
keeps it under its root `extensions.capDecisions`, which 0.32.0 and 0.33.0
keep unread, so they ask the user at the cap as before.

A decision only answers "which direction?". It never grants push, merge,
deploy, migration, or install authority, never skips or waives a review, and
never counts as approval. Show it and its reason to the user before merge.

## Signing reviews and merges

When `proposalSignatures` is `agent-and-version` (the default), the agent that
completes an independent review appends `[[Reviewed by <model name>
<version>]]` to the proposal's signature block, and the agent that merges
appends `[[Merged by <model name> <version>]]` immediately before the merge,
both in the format defined in
[change proposals](change-requests.md). Post the same review line as the
review comment or approval body when the provider supports one, and add the
trailer `Merged-By-Agent: <model name> <version>` to the merge commit message
when the provider lets the merger set it. A delegated review is signed with
the model the reviewer reported, never the configured preference. Author and
reviewer signatures from
the same model name and version still do not make a review independent; the
independence rule above is decided by executor identity, not by signatures.

## Ordered parallel check preparation

### Avoid redundant full runs

Before expensive checks, inventory approved, ready changes for the same
outcome, including documentation and release notes. Prepare them together
where the existing scope, ownership and policy allow. Do not combine
unrelated work to save a run. Use focused checks during editing. Never
skip a required pre-proposal check. When the provider requires an opening
inventory of existing proposals, queue the draft first if permitted, then
refresh inventory before the Ship run. Do not widen frozen scope.

For the same candidate, check whether the required run is in progress or
already verified before starting a second copy. Reuse only if the repository
accepts that proof for the identical commit, required inputs and environment,
and the evidence is current. Never relabel an earlier result. A changed head
still needs fresh review and every check required for that revision.

Keep commit evidence separate from provider and integration evidence:
- New MR, same head: refresh provider inventory and approvals. Where
  repository policy shares receipts across linked worktrees, check the Git
  common directory. A new MR alone does not invalidate commit-only checks.
- New head, even a README credit: get new exact-head proof when required.
- Target advanced: revalidate against the new target and invalidate stale
  target-bound evidence. Repeat full qualification if the candidate changes
  or required proof no longer applies. Never reuse a stale merge result.

If work arrives mid-run, distinguish release blockers from polish. A defect
that changes correctness, safety or release accuracy needs a corrected
candidate before shipment. For optional polish, preserve it separately and
name the next already-required run that will include it. If there is none,
tell the owner and ask whether to run separately or defer. Never silently
defer required scope or mark pending work shipped. Do not cancel another
owner's checks or create a second controller.

Order independently reviewed changes before starting bounded parallel CI
preparation. Review and live holds still apply to each unit. Check
preparation does not authorize a merge. Actual integration remains serialized
on the protected target, and ordinary non-author and approval gates still run.

A one-use merge handoff and durable ordered-queue state require confirmed file
and containing-directory synchronization, including newly created ledger
ancestors. If the filesystem rejects directory synchronization, no merge
authority or provider dispatch follows from that write. A spend marker
remains in place on uncertainty. A failed issuance may leave a digest-named
audit file, but the bearer nonce is never recorded there or returned after a
failed durability or deadline check. A successful synchronization does not
extend the authorization deadline: the next clock sample must not precede
the verified pre-write sample or reach expiry. Exact queue preparation and
check dispatch stop if the provider withdraws exact capability, preserving
any older reservations whose provider outcome is still unknown.

A preflight-only receipt says checks ran for a source. It is never merge-ready
evidence. Apply the ordinary serial verification against the current target.
If separately reviewed changes can be combined, approve the compatible batch
and verify the single actual integration candidate against its real target.
Do not include held units or alter project merge settings to manufacture
an exact candidate.

An exact receipt binds the provider, project, target, ordered predecessor
chain, source SHA, independent review and required checks to a provider-prepared
commit. Before merging, the provider must support conditional dispatch on the
exact source **and** target and identify the existing owned CI check on restart.
GitLab's source-SHA predicate is not a target condition; without an additional
verified atomic provider capability, use the preflight-only route. Never pass
a predicted hash, tree match, or local prefetch off as an exact receipt.

The active Ship controller can inspect the ordered local snapshot with
`simple-changes loop queue-status --run-id ID --agent-id ID --json`. Pass the
same `--authoring-request` if one set stricter review rules for the run. It
excludes held units and only marks an exact locally scoped, independently
reviewed proposal as `preflight-only`. It does not access the provider, start
CI, or authorize a merge. A signed historical review must be revalidated
by the normal live review gate before it can be counted. Reported target SHA
comes from local Git state. When the target provider cannot be resolved,
every scoped unit still appears: held units stay held and other units are
provider-unverified.

No production queue dispatch command or provider adapter is wired. The
experimental queue ledger and bounded dispatch are covered by fixture tests.
The local repository lock serializes cooperating controllers sharing that
common Git directory. Separate clones require authority and target concurrency
coordination at dispatch, not a local lock alone. Check providers must create
or recover runs idempotently by the candidate binding. Unknown check ownership
keeps its reservation. An internal adapter can reconcile it only with matching
terminal evidence or an authoritative guarantee an unidentified check was never
accepted and cannot still start; a missing response is not that guarantee.
A failed predecessor, withdrawn proposal, changed source, held unit, or
unexpected target requires
rechecking the dependent exact chain. Changing the order requires a new queue;
the previous receipts remain historical evidence, not permission to merge.
No source branches or worktrees are deleted.

### Historical import coverage for independent handoffs

Signed records require independently authenticated protected-target evidence.
The read-only adapter supports same-project GitLab.com proposals on the
repository's configured remote-tracking integration branch only. It verifies
the authenticated account, exact project and proposal, the separately read
protected target branch at the signed base, and that the proposal did not
move during those reads. Missing permission, an unsupported forge or remote,
a moving target or proposal, or a failed read holds the signed record. The
controller revalidates at receipt intake, review, and handoff issue and
consumption. It never falls back to an ordinary waiver for a signed record.
Ordinary unsigned waivers stay unchanged when their exact unresolved
commits and edits do not overlap the target policy's listed historical imports.

The ordinary coverage rule stays in force. To opt in for an exact historical
import, first land a reviewed repository-owned
`.simple-changes-historical-imports.json` on the protected target with
`{"schemaVersion":1,"imports":["<full original commit SHA>"],"owner":"<stable owner ID>","ownerPublicKey":"<base64url Ed25519 SPKI DER>"}`.
It is a list of eligible historical imports, not an approval. The importing
proposal cannot opt itself in, and an uncommitted copy is ignored.

For each affected proposal/head, use the existing `proposal waive-coverage`
command with an exact current authors digest, authorized owner, reason and
all outstanding imported SHAs, with no replay or uncovered-edit gaps. Include
`ownerApproval: { reference, signature }` in the receipt. The trusted owner
signs the ASCII hexadecimal SHA-256 canonical JSON digest returned by
`historicalOwnerApprovalDigest` (domain, proposal, head, target, authors
digest, owner, reason, sorted import SHAs and approval reference), as a
base64url Ed25519 detached signature. Never share the private key with the
controller. A typed name or pasted reference is not proof. An
unlisted commit, additional unknown edit, changed head or authors digest,
another proposal, or a waiver for another purpose requires a new decision.
At review planning and recording, the coverage audit separates the unknown
imports from any effective authors. The internal #54 issue and consume
gates recompute it against the current target, reviewer and executor and pin
the accepted review and approval digest. The handoff carries the waiver
from that exact clean review; a separately supplied waiver must match it.
CI, holds, provider proof and executor independence do not come from this
waiver. Recorded contributors
remain ineligible; unknown attribution stays unknown.

This contract does not make any provider's source-only condition an atomic
target guard. GitLab handoff still refuses; no supported live independent
dispatcher is introduced here.
