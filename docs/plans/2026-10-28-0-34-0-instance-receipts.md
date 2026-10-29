# Agent-instance independence for lineage, override and handoff receipts

**Date:** 2026-10-28

**Status:** Implemented by the builder (Claude Opus 5.5 at high effort) with
the owner's answers as recommended for all seven open questions. Deviations:
completion reports instance failures as their own blockers beside
`preservedSourceIssue` rather than inside it; the record-outcome test proves
the unchanged lease and override sidecar against 0.33.0's readers and exact
shapes instead of a stubbed recording; and the shared comparison's matrix
test drives `instanceIndependence`, which all three paths call.

**Round-1 review (GPT-6.1 Sol).** Two findings changed the design:

- The attach remedy for outcomes recorded before 0.34.0 is withdrawn (open
  question 1 now fails closed with a fresh re-record). It assumed that no
  recorded handoff means the recording controller's instance is still
  identifiable. A restarted harness session refreshes the controller binding
  under the same agent ID without any handoff, so a second session could
  attach the first session's identity as the reviewer and finish. Nothing
  0.33.0 writes binds an outcome to the session that recorded it: the
  binding is advisory and replaced, the session index is a pointer that is
  removed, and handoffs record agent IDs only. See "No attach for a legacy
  outcome" below.
- The instance record is published create-only by linking it into place,
  and only a missing file counts as absent. JSON `null`, or anything else
  at the path, is a present record that must validate.

**Scope:** Issue #24 (0.34.0, wave 3, branch `fix/0-34-0-instance-receipts`):
the reviewed replacement-lineage receipt, the preserved-source override
receipt and the preserved-source handoff receipt. The review ledger is read,
not changed.

**Base inspected:** `integration/0.34.0` at `866291a` (`main` 7062734, which is
0.33.0, plus the 0.34.0 release plan and wave 1B "lineage keeps work").

**Origin:** Found by the 0.33.0 agent-instance identity builder
(`fix/0-33-0-agent-instance-identity`, head adf25b3). The owner's planning
note: record instances in sidecar receipts so older runtimes keep reading the
existing formats; this is an identity boundary, so the design runs at xhigh.
Written by Claude Opus 5.5 at xhigh effort, as design agent
`b3-instance-receipts` in run `run-mvsvam55-72acb980`.

## Outcome

The three receipt paths decide reviewer independence the way the review
ledger has since 0.33.0: by agent instance, never by agent ID alone. A
reviewer is accepted only when its reported instance or session differs from
the controller's and from every author's that the run can see. One agent
instance recorded under two agent IDs no longer passes as its own reviewer.
When the reviewer's or the controller's instance cannot be shown, the command
refuses with `independence-unproven` and names the missing piece.

Every agent-ID rule stays and still runs first, so nothing becomes looser.
Two small tightenings join them (open question 6):

- in the override and handoff paths, the approver may not be the reviewer,
  as lineage already requires;
- the handoff's copy commit counts its attested authors.

The approver stays the user. A user has no agent instance, so the instance
rule applies only to the agents: reviewer, controller and authors. The
approval rules keep comparing agent IDs.

The instance evidence is written to new sidecar files that no older runtime
opens. Leases, the review ledger, the existing receipts and their schemas, and
the recorded outcome digest keep their exact shape. A 0.33.0 runtime keeps
reading, and keeps finishing, everything 0.34.0 writes.

## Current state

### How the review ledger tells instances apart

`RuntimeIdentity` in `lib/review-ledger.ts` is `{ agent, harness, instance,
session }`, each a string or `null`. The ledger fills it in two ways:

- **Executing identity.** `author attest` and `proposal record-authors`
  resolve it with the module's `executingIdentity`. Session and harness come
  only from the environment, through `lib/harness-session.ts`:
  `CLAUDE_CODE_SESSION_ID` for `claude-code` and `CODEX_THREAD_ID` for
  `codex`. These are the only two harnesses whose `sessionEnv` in
  `agents/harnesses.json` is non-empty; Cursor, Hermes and Grok have none.
  When both variables are set, as when one harness starts another, `--harness`
  names the one this agent runs in, and without it the command refuses
  (exit 2). An `--identity-receipt` (`evals/schemas/identity-receipt.schema.json`)
  may name the harness, session, model and instance instead. It must agree
  with the environment and with `--harness`, `--session`, `--agent` and
  `--instance`, it is never stored, and it corrects a confused identity
  without proving anything against a forged one. `--instance` and `--agent`
  are the values the harness reported, recorded as given or `null`.
  `--session` is only cross-checked, never taken.
- **Reported identity.** `proposal record-review` takes `verified`, the
  reviewer's identity "as the delegate reported them, `null` when not". The
  controller relays it. A delegated copy author in `record-authors` is
  recorded the same way (`source: "delegated"`). A `direct` one must equal
  the executing identity (`parseCopyAuthor`).

`executorIndependence(reviewer, author)` decides each pair. It is a
non-exported `const`:

- Both records name an instance: they are the same agent exactly when the
  instances are equal, whatever sessions, harnesses or models they name.
- Otherwise, both records name a session: they are the same agent exactly
  when the sessions are equal. One session is therefore the same agent
  unless both records name different instances in it, as a background agent
  beside its parent does.
- Otherwise the pair is `unknown`.

Models, harnesses and logical IDs are never consulted. `identityFailure` uses
the results in a fixed order. First, `same` against any *recorded* author
(every attestation, completed ones included) gives `reviewer-not-independent`.
Then `unknown` against any *effective* author (after identity completions)
gives `independence-unproven`. Adversarial diversity comes after both. The
controller is not part of the ledger's test. Only authors are.

Claims carry their sessions differently. The closed claim record
(`WorktreeClaimOwner`: `adapter`, `agentId`, `ownerRef`) has no session field.
Since 0.31.0 the session is marked in the ID of the event that creates,
refreshes or reassigns a claim:
`event-session-<first 32 hex of sha256("claim-session:<harness>:<sessionId>")>-<uuid>`
(`claimSessionDigest`, `claimEventId` and `takeoverEventId` in
`lib/worktree-coordination.ts`). An unbound claim has no such event. A release
takeover writes an ordinary event and marks no session. Events are
append-only, so every session that ever held a claim stays readable as a
digest.

The controller binding, `<common>/simple-changes/active-loop-controller.json`,
records the session of the current controller tenure. It is advisory and
best-effort, it is replaced on every handoff, and it never gates an operation
(`readControllerBinding` in `lib/loop-lease-core.ts`).

### Reviewed replacement-lineage receipt

- **Format.** `evals/schemas/replacement-lineage-receipt.schema.json`,
  `schemaVersion` 1, closed. `source` holds `path`, `branch`, `headRevision`,
  `changeDigest` and `authorAgentId`. The receipt also names `targetRef` and
  `targetRevision`. `commits` maps each source commit to its replacements.
  `review` holds `reviewerAgentId`, `reviewReference`, `reviewedAt` and
  `decision`, and `approval` holds `approvedBy`, `approvalReference`,
  `approvedAt` and `reason`.
- **Writer.** The controller writes it by hand, from `branch audit` and the
  reviewer's verdict.
- **Readers.** `prune --lineage-receipt <file> --agent-id <controller>
  --approved-by <user>` and `worktree cleanup` with the same flags
  (`parsedLineageReceipt` and `verifiedLineage` in
  `lib/worktree-maintenance.ts`), then `verifyReplacementLineage` in
  `lib/replacement-lineage.ts`. The removal records
  `replacement-lineage/<removalId>-{intent,completed}.json` embed the receipt
  through a `$ref` to its schema, and nothing reads them back.
  `receiptDigest = sha256Json(receipt)` also names the archive (the prefix in
  `newArchiveId`) and sits in its manifest.
- **Identities.** The controller is `--agent-id`. The approver is
  `--approved-by`, which must equal `approval.approvedBy`
  (`assertProcessEvidence`). The reviewer is `review.reviewerAgentId`. The
  authors are `source.authorAgentId`; the owner of every claim on the
  checkout's path or branch, released ones included; both sides of every
  reassign takeover of those claims (`claimOwners`); and the logical ID of
  every attestation of a unique commit, effective and recorded
  (`attestedAuthors`, through `headCoverage`).
- **Rules.** `assertIndependence` compares trimmed strings. The reviewer is
  not the controller and not an author. The approver is not the reviewer,
  the controller or an author.

### Preserved-source override receipt

- **Format.** Input is `preservedSourceOverride` on an outcome unit.
  `splitShipmentOutcomeInput` moves it to
  `<common>/simple-changes/preserved-source-override/<run-id>.json`
  (`evals/schemas/preserved-source-override.schema.json`, `schemaVersion` 1,
  closed). There, `receiptDigest` is the outcome digest the lease records:
  `boundOutcomeDigest(sha256Json(composeShipmentOutcome(...)), holds)`.
- **Readers.** `loop record-outcome` (`preservedSourceOverrideIssue`, then
  `preservedSourceOverrideFailure`). `loop finalize` and `loop end`
  (`storedPreservedSources`, then `recordedPreservedSourceEvidence`, then
  `preservedSourceIssue`). `loop archive-recorded` checks only that the digest
  binding is intact (`recordedOutcomeIntact`), since archival never counts as
  delivery. Every runtime since 0.25.0 reads this sidecar strictly.
- **Identities.** The controller is `lease.ownerAgentId`, the current one at
  each check. The author is `registered.agentId`, the owner of the active
  claim. The reviewer is `reviewerAgentId`. The approver is `approvedBy`,
  restated with `--approved-by` and `--approval-reference`
  (`assertPreservedSourceApproval`).
- **Rules.** The reviewer is not the controller or the author. The approver
  is not the controller or the author. The approver is *not* compared with
  the reviewer.

### Preserved-source handoff receipt

- **Format.** `preservedSourceHandoff` on a delivered unit. It moves to
  `<common>/simple-changes/preserved-source-handoff/<run-id>.json`, a closed
  schema added in 0.33.0, and is bound by the same outcome digest. A runtime
  before 0.33.0 does not read this file, so it refuses to finish, end or
  archive such a run.
- **Readers.** The same as for the override (`preservedSourceHandoffIssue`,
  then `preservedSourceHandoffFailure`).
- **Identities.** The controller is `lease.ownerAgentId`. The owner,
  `ownerAgentId`, must equal the claim owner and the pause receipt's owner,
  and must not be the controller. The reviewer and the approver are named as
  in the override.
- **Rules** (`approvalFailure`). The reviewer is not the controller or the
  owner, and the approver is not the controller or the owner. The approver is
  not compared with the reviewer. The copy commit's attested authors are not
  considered at all.

### The gap

Each path compares only agent IDs, so these all pass today:

- The controller does the review itself and writes
  `reviewerAgentId: "reviewer-1"`.
- An author's Codex thread or Claude session is resumed later and reviews the
  lineage of its own commits as `reviewer-2`.
- A subagent in the author's session, which shares the session and reports
  no instance of its own, reviews the author's preserved work.

The ledger refuses the second and third for the authors it records. It does
not compare the controller at all, because a proposal review only needs
independence from the authors. These receipts also require a reviewer other
than the controller, and only an instance comparison can enforce that against
a second agent ID.

## Design

### Principles

1. **Mirror the ledger.** Use `executorIndependence` itself, exported
   unchanged, and identityFailure's order: definite `same` before `unknown`.
   Reviewers are reported identities, relayed by the controller as
   `record-review` relays them. Controllers are executing identities.
2. **Add, never replace.** Every existing agent-ID rule still runs, and still
   runs first, with its message unchanged. The instance rules run after it.
3. **Record only what cannot be recomputed.** The sidecars hold the
   reviewer's reported identity and the recording controller's executing
   identity. Authors are read live at every check, from the ledger and the
   coordination document, so a later attestation counts at once, as in the
   ledger.
4. **New files only.** No lease key, no ledger key, no new member in an
   existing receipt or schema, and no change to the outcome digest. Each
   sidecar is immutable once written.

### The comparison

`instanceIndependence` (new, in `lib/receipt-instances.ts`) takes the
following inputs:

- The reviewer's reported identity, or none.
- The controller identities. One is the executing identity of the deciding
  command. The other is, for an override or handoff, the controller binding's
  session, but only when the binding names a session other than the
  executing one; it is compared as a session-only record.
- Author attestations, split into *recorded* and *effective*.
- Author claim sessions: every session mark on every counted claim.

It returns the first failure in this order, or none:

1. The reviewer's identity is not given. This is `independence-unproven`.
2. The reviewer's identity shows neither an instance nor a session. This is
   `independence-unproven`.
3. The controller's executing identity shows neither. This is
   `independence-unproven`.
4. `same` against any controller identity, any recorded attestation or any
   claim session gives `reviewer-not-independent`.
5. `unknown` against any controller identity, any effective attestation or
   any claim session gives `independence-unproven`.

A claim session mark is a session-only record. It is compared as
`executorIndependence(reviewer, { instance: null, session: <the marked
session> })` would compare it, without the session itself:

- When the reviewer names a session `s`, the pair is `same` when
  `claimSessionDigest("<h>:<s>")` equals the mark for `h` = `claude-code` or
  `codex`. Marks are only ever written for these two harnesses, and
  `executorIndependence` ignores the harness, since session IDs do not
  collide across harnesses. Otherwise the pair is `independent`.
- When the reviewer names no session, the pair is `unknown`. This matches
  the ledger: a reviewer that reports only an instance cannot be told apart
  from a session-only author.

The rule therefore covers what the ledger covers, across sessions and
harnesses:

- An equal instance is the same agent under any session, harness or model.
- An equal session is the same agent unless both sides name different
  instances in it.
- A record that shows neither instance nor session is refused, never
  guessed.

### What is compared, per receipt

| Party | Lineage | Override | Handoff |
|---|---|---|---|
| Reviewer | `--reviewer-instance` (reported) | unit `reviewerInstance` (reported) | unit `reviewerInstance` (reported) |
| Controller | executing identity of `prune` or `worktree cleanup` | executing identity of `loop record-outcome`, and the binding's session if it differs | same as override |
| Authors: attestations | recorded and effective authors of every unique commit | none (the work is uncommitted) | recorded and effective authors of the copy commit (new) |
| Authors: claim sessions | every mark on every claim on the path or branch, released included; reassign takeovers mark the new owner's session, and the previous owner's marks precede them | every mark on the registered claim | every mark on the owner's claim |
| Authors: ID only | `source.authorAgentId`; unattested unique commits; claims with no mark | a claim with no mark | a claim with no mark; the pause receipt's owner |
| Approver | the user: no instance | the user: no instance | the user: no instance |

A claim with no session mark, the declared lineage author and an unattested
commit carry no identity record: only an agent ID, or nothing. They stay
under the agent-ID rule, as today. Open questions 2 and 3 ask the owner to
confirm this.

### Reviewer identity input

The reviewer reports its own identity, as a ledger reviewer does, and the
controller relays it. The shape is the ledger's `verified`, exactly
(`review-ledger.schema.json#/$defs/identity`):

```json
{ "agent": "gpt-6.1-sol", "harness": "codex", "instance": null, "session": "019a2b3c-4d5e-7f60-8a9b-0c1d2e3f4a5b" }
```

All four keys are required and each value is `null` when not reported. The
patterns are the ledger's: `instance` and `session` are tokens, `harness` is a
harness ID and `agent` is a model name. No model ID is required, because
diversity is not checked here. A reviewer's own `--identity-receipt` maps onto
this shape field for field (`model` becomes `agent`).

- **Lineage.** `prune` and `worktree cleanup` accept
  `--reviewer-instance <json|@file>`, parsed like `--identity-receipt`, and
  only together with `--lineage-receipt`; given without it, the command
  stops with exit code 2. The receipt file is unchanged, so its digest, its
  archive ID prefix and the user's approval inside it stay valid when the
  identity is added later.
- **Override and handoff.** A unit that carries `preservedSourceOverride` or
  `preservedSourceHandoff` also carries `reviewerInstance` in the same shape.
  `splitShipmentOutcomeInput` takes it off the unit along with the override
  or handoff and returns it per unit. It is never stored in the lease or in
  the override and handoff sidecars, and it is not part of
  `composeShipmentOutcome` or the outcome digest. A `reviewerInstance` on a
  unit with neither override nor handoff is refused (exit 3).

### Controller identity

The controller's identity is the exported `executingIdentity`, called with
`--agent-id` as the logical ID and the command's `--harness`,
`--identity-receipt`, `--instance`, `--agent` and `--session`
(`executingIdentityOptions` in `scripts/simple-changes.ts`, plus `--instance`
and `--agent`). It is resolved at command entry, before any lock and before
any directory is touched:

- for `prune` and `worktree cleanup`, only with `--lineage-receipt`;
- for `loop record-outcome`, only when the receipt carries an override or a
  handoff.

An ambiguous environment therefore refuses with the existing message before
anything runs. Plain prunes and plain outcomes are unchanged.

The controller identity counts as shown when it names an instance or a
session. A controller in a harness without a session variable shows one by
passing `--instance`.

For overrides and handoffs, the controller binding's session is added as a
second, session-only controller record when it names a different session.
This happens when the controller's harness restarted and no owner command
has refreshed the binding yet. Previous controller tenures (`controller.handoffs`)
record agent IDs only, so they stay under the agent-ID rule.

### Approver

The approver is the user. It is represented as today, by `approvedBy` (the
name the user gives, as on every approval in Simple Changes: holds,
takeovers, waivers, retirements), `approvalReference` and the approval time,
restated on the command. The sidecars record `"approver": { "kind": "user" }`
and nothing else, with no instance and no session, for these reasons:

- **The code has no agent approver here.** Lineage refuses with "the approval
  must come from the user". Override and handoff call it "manual user
  approval". No flow lets an agent approve these receipts. The #29 round-cap
  decider only "answers which direction" and never grants or waives, so a
  decision never stands in for these approvals.
- **A user has no harness session or agent instance.** The approval reaches
  the CLI only through the controller, which types `--approved-by` in its
  own session. Any session the CLI captured "for the approver" would be the
  controller's. Recording it would make "approver instance differs from the
  controller instance" fail for every real approval, or pass meaninglessly.
- **What identity can show is whether the name belongs to an agent.** That
  is the agent-ID rule, which already runs. The design completes it: the
  approver may not be the reviewer in the override and handoff paths too, as
  lineage already requires.

The closed `kind` enum is deliberate. If the owner ever allows an agent
approver, a new kind such as `"agent"` with an identity is a format change
that 0.34.0 refuses, which is the stricter direction.

### Sidecar 1: lineage instance record

The path is `<common>/simple-changes/replacement-lineage/<removalId>-instances.json`,
beside `<removalId>-intent.json`. The schema is
`evals/schemas/replacement-lineage-instances.schema.json`:

```json
{
  "kind": "replacement-lineage-instances",
  "schemaVersion": 1,
  "removalId": "lineage-<uuid>",
  "receiptDigest": "<sha256Json(receipt), as in the intent record and archive manifest>",
  "recordedAt": "2026-10-28T23:00:00.000Z",
  "reviewer": {
    "agentId": "<receipt.review.reviewerAgentId>",
    "source": "reported",
    "identity": { "agent": null, "harness": "codex", "instance": null, "session": "<thread>" }
  },
  "controller": {
    "agentId": "<--agent-id>",
    "source": "executing",
    "identity": { "agent": null, "harness": "claude-code", "instance": null, "session": "<session>" }
  },
  "approver": { "kind": "user" }
}
```

- **Shape.** Every object is closed. `identity` uses
  `review-ledger.schema.json#/$defs/identity`, and the schema also requires
  a non-null `instance` or `session` in both identities.
- **When it is written.** `removeReviewedReplacement` writes it with
  create-only semantics, after the archive is complete and immediately
  before the intent record, under the cleanup locks. A failure before that
  point leaves no instance record, as it leaves no intent. A dry run and a
  refusal write nothing.
- **Binding.** `receiptDigest` and `removalId` equal those of the intent and
  completed records and of the archive manifest.
- **Use.** It is audit evidence only. Lineage decides at run time, and no
  runtime reads the record back. File mode 0600, directory 0700, as the
  removal records use.

### Sidecar 2: preserved-source instance record

The path is
`<common>/simple-changes/preserved-source-instances/<run-id>/<outcome digest>.json`
(`receiptSidecarPath` with a digest, a new `ReceiptSidecarDirectory`). The
schema is `evals/schemas/preserved-source-instances.schema.json`:

```json
{
  "kind": "preserved-source-instances",
  "schemaVersion": 1,
  "runId": "run-...",
  "outcomeDigest": "<lease.shipmentOutcome.receiptDigest>",
  "recording": "with-outcome",
  "recordedAt": "2026-10-28T23:00:00.000Z",
  "controller": {
    "agentId": "<lease.ownerAgentId when recorded>",
    "source": "executing",
    "identity": { "agent": null, "harness": "claude-code", "instance": null, "session": "<session>" },
    "boundSession": null
  },
  "units": [
    {
      "unitId": "docs",
      "evidence": "handoff",
      "evidenceDigest": "<sha256Json(the handoff entry as its sidecar stores it)>",
      "reviewer": {
        "agentId": "<entry.reviewerAgentId>",
        "source": "reported",
        "identity": { "agent": null, "harness": "codex", "instance": null, "session": "<thread>" }
      },
      "approver": { "kind": "user" }
    }
  ]
}
```

- **Fields.** `boundSession` is `{ "harness", "sessionId" }` or `null`.
  `recording` is always `with-outcome`: the record is written with the
  outcome, by the controller that records it, and evidence is never attached
  later (below). A future runtime that adds another way would write another
  value, which 0.34.0 refuses. `units` holds exactly one entry for each
  override and each handoff in the outcome, sorted by `unitId`.
- **Binding.** The record is bound to the outcome by `runId`, by
  `outcomeDigest` (in the path and in the content), and per unit by
  `evidenceDigest`. Replacing, editing or adding an override or handoff
  therefore never matches.
- **Immutability.** The record is created once and never rewritten. It is
  written to a temporary file and linked into place, as the lineage instance
  record is, so it never replaces anything at its path. Only a missing
  directory entry counts as no record. Anything else, JSON `null` and links
  included, is a stored record and is validated strictly: one that is not a
  valid record for this outcome refuses with exit 5. A valid one with
  identical content is a no-op (a retry after a lost answer), and any
  difference refuses with exit 5. Neither writes anything. A re-recorded outcome with different content has a new
  digest and gets its own file. The old file stays as inert audit evidence,
  as the override sidecar does. Expiry belongs to #21.
- **Reading.** Absent only when no directory entry exists
  (`readStoredReceiptSidecar`, which tells absence apart from any content).
  Otherwise an O_NOFOLLOW regular file (`readImmutableRecoveryEvent`), then
  strict schema validation, then the binding checks above.

### Where each check runs

**Lineage.** `verifyReplacementLineage` runs the instance check right after
`assertIndependence` and before the byte proof and the archive plan. So does
a dry run, which reports the verdict without writing. A refusal keeps the
existing frame ("Reviewed replacement lineage for <path> is refused: … Nothing
was written or removed.", exit 5). `ReplacementLineageOutcome` gains an
output-only `instances` summary: the reviewer and controller identities, how
many attestations and claim sessions were compared, and the verdict. It is
never written to the cleanup history, which older runtimes validate strictly.

**Recording an outcome.** In `loop record-outcome`, for each unit with an
override or handoff, after `preservedSourceOverrideIssue` or
`preservedSourceHandoffIssue` returns no issue, the instance check runs with
the unit's `reviewerInstance`. A failure is reported as an invalid override
or handoff with the reason (exit 3), and nothing is written. On success, the
instance sidecar is written under the same loop and coordination locks,
before the lease.

**Completion.** `shipmentOutcomeCompletionBlockers` reads the instance
sidecar once, after `storedPreservedSources`. Every caller of
`loopCompletionBlockers` therefore gets the check: `loop finalize`
(`finalizationDecision`), `loop end` (`endLoop`) and the post-cleanup recovery
check. `preservedSourceIssue` then adds the instance check
for each override or handoff unit, using the recorded reviewer and controller
identities and the live authors. A missing record, a mismatched record or a
failing check is a completion blocker, so the run stays open with its source
untouched. Instance evidence is deliberately left out of
`recordedOutcomeIntact`, which gates automatic cleanup and archival. It
proves independence, not that the held or preserved work is protected, and
`loop archive-recorded` never reports delivery. The completion check compares
the recording controller, not the controller that finalizes. The recorder is
the controller whose outcome the review vouches for, and requiring the
finaliser's own session would block finalizing from a plain terminal.

### Refusals and what their messages say

Each message names the rule code first, so #23's refusal log can count
them, then the parties, what matched or what is missing, and the next step.

- **Reviewer identity not given.** "independence-unproven: the receipt names
  reviewer `<id>`, but no reviewer instance was given, so it cannot be shown
  to be another agent instance than the controller and every author. Pass
  `--reviewer-instance` (or `reviewerInstance` on the unit) with the
  instance and session the reviewer reported. The receipt and its approval
  stay valid."
- **Reviewer shows neither instance nor session.** The message names the
  reviewer and says that its harness's session or thread ID is what to
  report.
- **Controller shows neither.** "independence-unproven: this command reports
  no harness session and no `--instance` for controller `<id>`. Run it from
  the controller's harness session, or pass `--instance` or
  `--identity-receipt`."
- **Reviewer is the controller.** "reviewer-not-independent: reviewer `<id>`
  is the same agent instance as controller `<id>` (equal instance `<x>` |
  equal session `<y>`), even though it is recorded under another agent ID.
  The review must come from another agent instance; get a new review."
- **Reviewer is an author.** The same form, naming the matching author: the
  attested author `<agent ID>` of commit `<sha>` (recorded `<instance or
  session>`), or the session that held claim `<claimId>` of `<owner>`.
- **An author record shows neither.** "independence-unproven: commit `<sha>`'s
  attested author `<agent ID>` recorded neither an instance nor a session,
  so the reviewer cannot be shown to be another instance." The next step is
  that author's `author attest --complete-identity` from its own session, or,
  for lineage, keeping the checkout and removing it by hand once its work is
  safe.
- **Reviewer names no session where a claim is bound.** The message says the
  claim records only a session, so the reviewer must report its session.
- **Approver is the reviewer (override and handoff, new).**
  "approver-is-reviewer: the approver `<name>` is the reviewer; the approval
  must come from the user."
- **Missing instance evidence at completion.** "independence-unproven: the
  shipment outcome of `<run>` was recorded without agent-instance evidence,
  as a runtime before 0.34.0 records it, …" It says that nothing shows which
  controller session recorded it, so the evidence cannot be attached, and
  that the next step is a new review and approval, then recording the
  outcome again.
- **Attach attempted on a legacy outcome.** `loop record-outcome` with the
  identical receipt refuses with the same code and next step (exit 5), and
  writes nothing.
- **Instance evidence does not match at completion.** The message says the
  record does not match the recorded outcome, then gives the restore or
  re-record next step.
- **Instance record conflict at write.** The message says an instance record
  for this outcome already exists with other reviewers, or is not a valid
  record for it, that a recorded one is never replaced, and that nothing was
  written.

## Compatibility

### Older runtimes reading what 0.34.0 writes

- **Leases, the ledger, the override and handoff sidecars, removal records,
  archives and every existing schema keep their exact shape.** 0.34.0 adds
  no key to any of them, and the outcome digest is computed as before. An
  older runtime reads all of them exactly as it reads files it wrote.
- **No older runtime opens the new files.**
  `replacement-lineage/*-instances.json` sits in a directory only written,
  never listed. `preserved-source-instances/` is a new directory. Under the
  state directory, older code lists only `history/<run-id>/`, `held-units/`
  and `archives/`, each filtered by its own name pattern, and the design
  writes into none of them.
- **What stays looser in an older runtime:**
  - **0.33.0 consuming a lineage receipt.** It applies the agent-ID rules
    only, as it does today. This is not a regression, and nothing 0.34.0
    wrote is ignored, because the lineage receipt is an input. A controller
    that follows 0.34.0's guidance passes `--reviewer-instance`, which 0.33.0
    rejects as an unknown option (exit 2), so the controller cannot believe
    the instance check ran when it did not.
  - **0.33.0 recording an outcome.** Given a 0.34.0 receipt, it refuses: its
    `shipment-outcome` schema closes units, and it does not take
    `reviewerInstance` off them. A receipt written for 0.33.0 records with
    0.33.0's rules, which is again not a regression.
  - **0.33.0 (or 0.25.0 to 0.32.0 for overrides) finishing a run whose
    outcome 0.34.0 recorded.** It rechecks the agent-ID rules and every
    source, claim and target binding, and completes. It does not recheck
    the instance evidence. This is acceptable under `SECURITY.md`:
    - 0.34.0 already decided independence by instance when it recorded the
      outcome.
    - The recorded identities can change only by editing Simple Changes'
      own state files, which are trusted.
    - All a 0.34.0 recheck would add is live author data: a frozen claim
      and, for a handoff, the copy commit's attestations. That data moves
      between recording and completion only through a new session mark or
      attestation naming the reviewer's own session, which is not a
      realistic path to self-review.

    Making old runtimes refuse instead would mean binding the sidecar into
    the outcome digest, and that backfires (open question 4).
  - **0.33.0 re-recording a 0.34.0 outcome with a different receipt.** It
    writes a new digest and leaves the instance record inert. 0.34.0 then
    treats the run as legacy (below), while 0.33.0 can finish it under its
    own rules. A byte-identical re-record keeps the digest, so the instance
    record still matches.
- **No older runtime is made stricter by accident.** Plain prunes, plain
  cleanups and outcomes without overrides or handoffs never resolve a
  session and never see a new flag or field.

### 0.34.0 reading what older runtimes wrote

| Input | 0.34.0 | Why |
|---|---|---|
| Lineage receipt without `--reviewer-instance` | Refuse, `independence-unproven`; nothing written | Self-review is in scope, and refusing keeps the checkout. The cost is relaying the reviewer's identity: the receipt and its approval stay valid, so the user is not asked again. |
| `record-outcome` with an override or handoff and no `reviewerInstance` | Refuse (exit 3) | Same reasoning. The approval window (one hour) is the controller's to meet. |
| Outcome with an override or handoff, recorded by ≤0.33.0, finalized or ended by 0.34.0 | Completion blocker, `independence-unproven`: get a new review and approval, then record the outcome again | Same rule as the ledger: since 0.33.0 a review an older copy accepted is revalidated under the new rule on resume, and records that show neither are refused. The recording controller's instance was never recorded, so it cannot be compared. The source is kept either way. |
| `record-outcome` with the identical receipt of such an outcome | Refuse, `independence-unproven` (exit 5); nothing written | No attach (below). |
| Outcome without overrides or handoffs | Unchanged | No instance evidence is involved. |
| `loop archive-recorded` of a legacy run | Unchanged | Archival never counts as delivery. |

**No attach for a legacy outcome.** The first version of this design let
`loop record-outcome`, given the byte-identical receipt and a
`reviewerInstance` per unit, attach an instance record to a legacy outcome
when no controller handoff had happened since it was recorded. It then
compared the reviewers with the executing controller and kept the original
recording time and approval. The round-1 review showed this is unsound.
Ordinary owner commands refresh the controller binding whenever the session
changes (`refreshControllerSession`), without a handoff. So session A records
the outcome as `controller`, session B repeats `loop start` as `controller`,
and session B attaches session A's identity as the reviewer under another
agent ID. The attach compares the reviewer with B, never with A, and the run
finishes.

Attaching would need durable evidence, written when the outcome was
recorded, of the controller session or instance that recorded that exact
outcome. 0.33.0 writes none:

- the controller binding is advisory, best effort, and replaced on every
  refresh;
- the per-session index (`recordControllerSession`) is a pointer for
  turn-end hooks, removed when the session stops controlling the run, and
  never bound to an outcome;
- `controller.handoffs` records agent IDs only;
- the lease's `shipmentOutcome` holds the receipt, digest and time.

A matching logical ID and the absence of handoffs are not evidence. So 0.34.0
never attaches. When the lease's outcome has exactly the submitted digest,
carries an override or handoff, and has no instance record, `loop
record-outcome` refuses with `independence-unproven` (exit 5) before the unit
checks and writes nothing. Completion blocks with the same code. The next step
is a new review and approval, then recording the outcome again. The new
approval changes the receipt, so it is a new outcome with a new digest,
recorded with its own instance record, its recording time and its approval
window judged now. This asks the user again, which is the cost of failing
toward keeping. A legacy run is rare, its source is never touched, and 0.33.0
can still finish it under its own rules.

An outcome 0.34.0 records carries the recording controller's executing
identity in its instance record. Completion compares the reviewers with that
recorded identity, not with whoever finalizes, so a later restart or rebind
changes nothing. A retry of the same outcome from another session fails the
identity comparison (another controller identity) and refuses.

## Interplay

### Wave 1B (lineage keeps work)

1B changed only the hardened boundary in `replacement-lineage.ts`:

- raw-byte filter overrides (`callbackFreeOverrides`);
- the own-refs listing check in `namedObjectsOf`;
- the reftable keep;
- `assertReviewedReplacementUnchanged`.

It did not change `assertIndependence`, the receipt or its schema. #24 is
built on 1B's head, so nothing conflicts; the order of refusals is what
matters:

- The instance check is a verification step. It runs in
  `verifyReplacementLineage`, before `archivePlan`, so it writes nothing and
  shows in a dry run.
- 1B's boundary refusals run later, in `assertReviewedReplacementUnchanged`
  under the boundary, and are unchanged.
- The new instance record is written in `removeReviewedReplacement` after
  1B's pins and archive are complete. It joins the existing record paths, so
  the "not removed by this run" and keep-after-drift reports list it too.
- 1B's principle holds: an unproven instance keeps the checkout.

### #29 round-cap decider (2a-ii, concurrent)

#29 records a cap decision in the review ledger and refuses a decider that is
an author or controller instance, through `executorIndependence`. Both units
need that function, and an executing identity, outside their usual reach:

- #24 changes `review-ledger.ts` by exactly two words: `export` on
  `executorIndependence` and on `executingIdentity`. Neither body nor
  signature changes, nothing moves or is renamed, and no other ledger code is
  touched. If #29 exports them too, the conflict is the same line with the
  same resolution.
- Neither unit changes the semantics of `executorIndependence`. Both depend
  on them being identical. A test in #24 pins the receipt checks to the
  ledger's results across the whole instance/session matrix.
- #24's own logic lives in a new module, `lib/receipt-instances.ts`: the
  claim-mark comparison, the "shown" rule, the ordered failure, the sidecar
  readers and writers. #29 does not depend on it. A later change may move
  #29's controller-instance check onto it.
- "Controller instance" means the same thing in both units: the executing
  identity of the command that records the decision. #29's brief should say
  so.
- A #29 decision is never an approval for these receipts (see Approver).

### Other units

- **#23** (refusal log, wave 3). The new refusals carry stable codes:
  `independence-unproven` and `reviewer-not-independent`, plus
  `approver-is-reviewer` for the new approval rule. Whichever of #23 and #24
  lands second wires the new sites into the log.
- **#21** (0.35.0 state store). Both sidecar kinds move into the store and
  get its expiry.
- **#22 and 2b** (finalize). They change `loop-lease-finalize.ts`. #24's edit
  there is local to `shipmentOutcomeCompletionBlockers` and
  `preservedSourceIssue`; rebase on whatever 2a to 2c landed.

## Implementation map

| File | Change |
|---|---|
| `scripts/lib/review-ledger.ts` | Export `executorIndependence` and `executingIdentity`; nothing else. |
| `scripts/lib/worktree-coordination.ts` | Export `claimSessionMarks(document, claimIds)` (every mark on those claims' events) and `sessionMatchesMark(session, mark)` (tries both session harnesses). |
| `scripts/lib/receipt-instances.ts` (new) | Parse and validate a reported identity; `instanceIndependence`; read and write both sidecars. |
| `scripts/lib/replacement-lineage.ts` | `ReplacementLineageContext` gains `reviewerInstance` and `controllerIdentity`; check after `assertIndependence`; `VerifiedReplacementLineage` carries both; `removeReviewedReplacement` writes the instance record; outcome `instances` summary. |
| `scripts/lib/worktree-maintenance.ts` | Prune and cleanup options take the reviewer instance and the executing identity, resolved before the locks; pass them to `verifiedLineage`. |
| `scripts/lib/preserved-source-override.ts` | `splitShipmentOutcomeInput` takes `reviewerInstance` off units; override approval refuses approver = reviewer. |
| `scripts/lib/preserved-source-handoff.ts` | Approver = reviewer refused; copy-commit attested authors join the ID and instance checks (open question 6). |
| `scripts/lib/loop-lease-shipment.ts` | Resolve the controller identity; per-unit instance check; write the instance sidecar create-only; refuse a legacy outcome's identical receipt. |
| `scripts/lib/loop-lease-core.ts` | `PRESERVED_SOURCE_INSTANCES_DIRECTORY` in `ReceiptSidecarDirectory`; `readStoredReceiptSidecar` (absence told apart from any content) and `createReceiptSidecar` (published by link, never replacing). |
| `scripts/lib/loop-lease-finalize.ts` | Read the record in `shipmentOutcomeCompletionBlockers`; the instance issue in `preservedSourceIssue`. |
| `scripts/lib/schema.ts`, `evals/schemas/` | Register the two new schemas; no existing schema changes. |
| `scripts/simple-changes.ts` | `--reviewer-instance` (prune and worktree cleanup, only with `--lineage-receipt`); pass `--instance`, `--agent`, `--harness`, `--identity-receipt` and `--session` to those commands and to `loop record-outcome`; help text, including the paragraph that lists commands which record or check the executing session. |
| Docs | `references/replacement-lineage.md` (receipt and independence paragraphs, record files); `references/focused-units.md` (both exceptions, compatibility sentences); `references/review-and-merge.md` (one sentence: the instance rule also decides these receipts); `CHANGELOG.md`, `DEVELOPER_CHANGELOG.md`; a guidance notice under whatever guidance version 0.34.0 carries when this lands. `SKILL.md` is untouched (102 bytes left). |

## Test plan

Tests set the session variables explicitly; the preload clears them
(`harness-environment.ts`). Every existing lineage, override and handoff test
passes without edits, apart from adding the new required input, which shows
the agent-ID rules are unchanged.

### Fixture A: lineage

Use the existing reviewed-replacement fixture. Add:

- an attestation of one unique commit by `author-a`, made in Claude session
  `S_A`;
- a released claim on the checkout by `author-a`, bound in `S_A`, with a
  reassign takeover to `author-c` in session `S_C2`;
- the controller `controller-a` running in `S_K`.

Expected results:

- **Accepted.** With a reviewer reporting `{harness: "codex", session:
  "T_R"}`, the checkout is removed. The instance record matches the intent
  record's `receiptDigest` and `removalId`. The receipt digest and archive ID
  prefix equal those of the same run's dry run.
- **Same instance under two agent IDs.**
  - The reviewer (`reviewer-b`) reports session `S_K`: refused as the
    controller.
  - It reports `S_A` with harness `null`: refused, naming the attested
    author. With the attestation removed, it is refused naming the claim
    session (harness-independent digest).
  - It reports `S_C2`: refused through the takeover's mark.
  - It reports instance `i-1` in a different session from an attestation
    with instance `i-1`: refused.
  - In every case nothing is written: no archive, pin or record, and the
    checkout is intact.
- **Same session, different instances (ledger parity).**
  - Reviewer `{instance: "i-1", session: "S_K"}` with the controller on
    `--instance i-2` in `S_K`: accepted.
  - The same reviewer with the controller reporting no instance: refused as
    the controller (`same`: one session, and only one side names an
    instance).
- **Missing instance.** Each of these is refused:
  - no flag;
  - an all-null identity;
  - instance only, while a claim is bound;
  - the controller environment cleared with no `--instance`;
  - an attested author with neither instance nor session;
  - both session variables set without `--harness` (exit 2, before any
    lock).
- **Legacy.** A v1 receipt without the flag is refused. Rerun with the flag
  and the unchanged file: accepted with the original approval. A flag
  without `--lineage-receipt` exits 2.
- **Unrecorded authors stay ID-only.** An unattested unique commit and an
  unmarked claim are not refused on instances. Pin this so any change is
  deliberate.

### Fixture B: override

Use the existing fixture: a dirty, actively claimed author checkout, claim
made in `S_A`, controller in `S_K`.

- **Accepted.** The sidecar is at
  `preserved-source-instances/<run>/<digest>.json`. The lease and the
  override sidecar are byte-identical to a recording of the same receipt
  with the instance check stubbed (helper), so the outcome digest is
  unchanged.
- **Same instance under two agent IDs.** A reviewer in `S_K`, or in `S_A`,
  is refused (exit 3), and nothing is written.
- **New approver rule.** `approvedBy` equal to `reviewerAgentId` is refused.
- **Missing or misplaced input.** A missing `reviewerInstance` is refused,
  and so is a `reviewerInstance` on a unit without an override.
- **Finalize.** Finalize passes with the sidecar. Each of these blocks
  completion and leaves the source and claim untouched: sidecar deleted;
  sidecar for another digest; an edited reviewer; an extra or missing unit.
- **Immutability.** An identical retry is a no-op. A different identity for
  the same digest refuses with exit 5.
- **Legacy.** Record, then delete the instance sidecar; this is on-disk
  identical to 0.33.0's output.
  - Finalize and end block with `independence-unproven`.
  - The identical receipt refuses (exit 5) from the same session, after a
    `loop takeover`, and after a restart: session A records, session B
    repeats `loop start` under the same agent ID (no handoff), and B relays
    A's identity as the reviewer. The lease is byte-identical and no instance
    record is written.
  - A new approval records a new outcome with `with-outcome` evidence, and
    finalize completes.
- **Create-only.** A file holding JSON `null` at the record's path, before
  the outcome or after it, refuses (exit 5) and is left byte-identical; it
  is never replaced with a record or a different reviewer.
- **Older-runtime readability.**
  - The stored lease and sidecars validate against the unchanged
    `loop-lease` and `preserved-source-override` schemas.
  - The unchanged `recordedPreservedSourceEvidence` accepts them, which is
    0.33.0's finalize path.
  - A receipt with `reviewerInstance` fails the unchanged `shipment-outcome`
    schema, which is 0.33.0's record path.

### Fixture C: handoff

Use the existing fixture: the owner's claim made before the run in `S_O`, a
preserve-in-place pause, and a copy commit attested by delegate `copier` in
Codex thread `T_C`.

- **Same instance under two agent IDs.** A reviewer in `S_O` (owner), in
  `T_C` (copy author) or in the controller's session is refused.
- **Accepted, finalize, legacy (no attach), immutability.** As in fixture B.
- **Unbound owner claim.** The owner's claim was made with no session
  variable. It is accepted on instances (only the agent-ID rules apply).
  Pin this behaviour (open question 2).

### Cross-cutting tests

- **Matrix.** In `agent-instance-identity.test.ts`, one table drives the
  lineage, override and handoff checks and the ledger's
  `executorIndependence`. Each side names an instance, a session, both or
  neither, equal or different. All four must agree.
- **Schemas.** `schema.test.ts`: both new schemas are registered and closed,
  and they require an instance or session.
- **Prose.** `skill-contract.test.ts`: pin the new reference sentences.
- **CLI.** `cli.test.ts`: `--reviewer-instance` parsing, `@file` and help.

## Risks graded against SECURITY.md

| Risk | Threat-model class | Grade | Why |
|---|---|---|---|
| One instance reviews its own lineage removal, override or handoff under another agent ID | Self-review (in scope) | Fixed by this design | The reviewer's reported instance is compared with the controller's and the authors'. |
| Reviewer identity is relayed, so a made-up one passes | Needs an agent to fabricate evidence: deliberate, not a cooperating agent's mistake | Hardening idea (nit) | Same trust as the ledger's `verified`. A reviewer that self-records from its own session is open question 7. |
| 0.33.0 finishes a 0.34.0 outcome without rechecking instances | Older runtimes | Nit | The decision was made with instances at recording, and the evidence changes only by editing trusted state. |
| 0.33.0 used for a whole lineage removal or outcome | Older runtimes | Issue (documented) | 0.33.0's own guarantees, no regression. The new flag and field make 0.33.0 refuse 0.34.0-shaped input. |
| An author with no identity record (unmarked claim, session-less harness, unattested lineage commit) | Self-review (in scope), residual | Issue (accepted) | The agent-ID rule still applies. Lineage removal is archived and restorable, and override and handoff remove nothing. Refusing would strand handoffs (open questions 2 and 3). |
| Same-session subagents and instance-only reviewers are refused | Not a safety failure | Friction | Fails toward keeping, and matches the ledger. |
| A legacy override or handoff run blocks at completion after an upgrade | Leaving a mess (minor) | Friction | Rare. A new review and approval records it again; the source is kept meanwhile, and 0.33.0 can still finish it. |
| A later controller session attaches an earlier one's identity as the reviewer | Self-review (in scope) | Fixed (round-1 review) | Evidence is never attached to an outcome recorded without it. |
| An instance record path holds `null` or other content and is replaced | Simple Changes' own state files (trusted) | Fixed (round-1 review) | Only a missing entry is absent; publication links create-only. |
| An agent is entered as the approver under a fresh name | Self-review by approval | Out of reach of identity rules | No identity can show that a name belongs to a human. Mitigated by restated flags, the reference and the freshness windows, as today. |
| Instance sidecar edited or removed | Simple Changes' own state files (trusted) | Nit | Validated strictly to catch bugs and older runtimes; mismatch blocks completion. |
| #24 and #29 both export from `review-ledger.ts` | Engineering | n/a | Same-line, same-resolution merge. |

## Open questions for the owner

1. **Legacy override and handoff outcomes at completion.** 0.34.0 refuses to
   finish them.
   - **Decided after the round-1 review.** Fail closed with a fresh
     re-record: a new review and approval, then `record-outcome` again. The
     owner had first chosen attach (re-running `record-outcome` with the
     identical receipt, keeping the recorded time and approval). That
     depended on identifying the recording controller, which nothing 0.33.0
     writes can do (see "No attach for a legacy outcome").
   - The remaining alternative is legacy acceptance with a disclosed
     warning, which does not catch an older runtime's self-review.
2. **Claims with no session mark.** Should an override or handoff refuse when
   the principal author's claim carries no session mark?
   - **Recommended.** No. Treat it as having no identity record, under the
     agent-ID rule, and pin it with a test.
   - Refusing would make both exceptions unusable for authors in harnesses
     with no session variable (Cursor, Hermes, Grok). It would also strand
     handoffs, because re-claiming an `adopted-preserved` claim makes it
     `active`, which the handoff refuses.
3. **Unattested unique commits in lineage.** Should a lineage removal
   require full attestation coverage, or the owner's waiver, as the ledger's
   gate does?
   - **Recommended.** No, keep today's rule. Lineage exists for old
     branches, which usually predate attestation, and its removal is
     archived and restorable.
4. **Binding the instance sidecar into the outcome digest.** Binding would
   make older runtimes refuse to finish runs that 0.34.0 recorded.
   - **Recommended.** Do not bind. A bound 0.33.0 would print "record the
     outcome again" and then re-record without instance evidence. That is
     worse than finishing on evidence 0.34.0 already checked.
5. **Same-session reviewers.** Should a reviewer in the controller's own
   session, with a different reported instance, count as independent?
   - **Recommended.** Yes, for parity with the ledger ("a different agent in
     one session"). The alternative is to require a different session from
     the controller for these three receipts only.
6. **Tightenings beyond instances.**
   - **Recommended.** Include two:
     - the approver may not be the reviewer in the override and handoff
       paths, as in lineage;
     - the handoff copy commit's attested authors count as authors, by ID
       and by instance, as unique commits do in lineage.
   - Both are stricter, and a reviewer that made the copy reviewing it is
     the same accident. The alternative is to add only the instance checks.
7. **Who records the reviewer's identity.**
   - **Recommended.** The controller relays it now, as the ledger's
     `record-review` does. Reviewers often run read-only, for example
     through the Codex CLI.
   - A reviewer that records itself from its own session, so the session is
     read from the environment, is stronger evidence. Revisit it with #21's
     state store.

## Rollback

Revert the unit's commits. Nothing that an older runtime reads changes
shape, so no migration is needed. Written instance records become inert
files: no older code reads them, and #21 expires them later. A run whose
outcome 0.34.0 recorded can still be finished by 0.33.0.
