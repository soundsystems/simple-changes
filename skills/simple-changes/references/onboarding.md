# Conversational onboarding

Contents:

- First review or joint preset
- Explain before asking
- Question presentation contract
- First screen
- Customized questions
- Agents, models, and reviews
- Preference storage
- Confirm, apply, and continue

Use this flow when a write-capable Simple Changes request reaches a repository
without valid repository or personal preferences. Onboarding is a checkpoint
inside the original task, not a separate task. After confirmation, continue the
request without making the user repeat it.

Preview, Pause, and guarded Sync do not block for setup. On a first run, finish
their normal safe behavior and offer: **New to Simple Changes? I can give you a
quick walkthrough of everything it can do.**

## First review or joint preset

For a first **Put it up** with no saved setup, preview
`simple-changes setup --quick-start --json` first. If eligible, replace the
usual walkthrough with **I'll check your change and give you a link to review.
Nothing will go live.** Offer **Use this setup** or **Show options**. Only
after agreement run `simple-changes setup --quick-start --confirm`. It saves
safe review defaults and Ultra-Simple Mode in this repository, not permission
to push. Report the saved changelog choice and continue the original request.
Never retry a refused first save as an overwrite. Show existing choices if
someone else finished setup. For other choices, use ordinary setup below.

For an explicit joint automation request use
[Full Self-Drive](full-self-drive.md) instead. It is never the quick-start
default.

## Explain before asking

Do not open with internal terms such as initialization, mutation, policy source,
or preference scope. Start by saying, in plain language:

- Simple Changes first inventories the repository, separates stable work into
  focused units, checks and reviews those units, then stops, merges, or ships
  according to the selected finish;
- Ship verifies the exact delivered revision and cleanup removes only proven
  safe objects;
- the best way to use it is natural direction such as **Put it up**, **Merge
  it**, or **Ship it**, with urgency stated when speed truly matters;
- Simple Changes has a first-use onboarding flow;
- the main ways it can be used: safe sync, queue, sweep, merge, ship, reconcile
  cleanup, preview, resume, and preservation;
- why it appeared now;
- which parts of future work it controls;
- what the current request already decided;
- what the recommended defaults are; and
- that nothing has been pushed, merged, deployed, or saved yet.

Summarize concrete evidence: the repository path, the finish implied by the
request, whether changelog surfaces and a compatible changelog workflow were
found, whether multiple UI artifacts are relevant, and the exact instruction
file that could receive a pointer. Do not ask for a decision already supplied by
the request or proven repository policy.

Before the first screen, check for saved global personal defaults as
[preference storage](#preference-storage) describes.

## Question presentation contract

Onboarding is for the repository owner, not an implementation quiz. Ask one
question at a time unless two choices are inseparable. Each question must first
explain what is being decided and why it matters. Present a numbered,
choose-one list in which every option includes:

- a short outcome label;
- **Recommended** on the evidence-backed default;
- what Simple Changes will do;
- what the user or team will experience; and
- the important boundary or tradeoff.

Accept the option number or label. Do not lead with enum values, policy field
names, framework jargon, an unexplained yes/no prompt, or language such as
“before I mutate Git.” Show stored values only as secondary receipt detail when
it helps an expert verify the result.

Use a compact text diagram when a choice changes workflow reach, write scope,
audience, or data flow. Label both the active and stopped path. Skip diagrams
when one sentence is clearer.

## First screen

Show the recommended workflow for the current request before asking the first
question. For example:

```text
ready work -> focused proposal -> checks -> STOP for review
```

Then ask **Simple Changes can set up the workflow before continuing. Choose
one:**

1. **Use recommended setup (Recommended)**: Use the finish implied by the
   current request, ask only when blocked, keep production behind confirmation,
   preserve changelog work for its owning workflow, and save visible repository
   policy when a repository exists. Show a full receipt before writing.
2. **Walk me through it**: Explain every main workflow and each preference in
   plain language, one at a time, before saving anything.
3. **Customize**: Explain and ask only the unresolved preferences below, one at
   a time.
4. **Use recommended setup for this run only**: Apply the same defaults to the
   current task without writing repository or personal preferences. Onboarding
   appears again next time.

Before these choices, say in one sentence that the user can direct the workflow
naturally (**Sync with main**, **Put this up**, **Open changes for everything
ready**, **Merge what's ready**, **Ship what's ready**, **Clean up the repo**,
**Show me what you would do**, **Continue**, or **Leave this work alone**) and
that Simple Changes coordinates with Simple Changelogs when available but does
not author changelogs itself. Save the full per-use catalog for **Walk me
through it**; do not turn the first screen into a wall of text.

Setup is the same under [Ultra-Simple Mode](ultra-simple-mode.md), said in
its words. After any of these choices is saved, the mode can be added with
`setup --communication ultra-simple`.

Outside Git, the recommended durable scope is private personal preferences
because repository policy is unavailable. An explicit current request always
overrides a recommendation.

## Customized questions

Customize is not a fixed questionnaire. Ask only the questions that are
operative for the current request and repository evidence: skip the production
and shipping-mode questions unless the finish reaches Ship, skip the migration
question unless migration tooling or pending migrations were discovered, skip
the changelog question unless changelog surfaces or a compatible skill were
found, skip the scheduling question unless the run will produce multiple
independent change proposals, and skip UI artifact naming unless several UI
artifacts will be saved.
A skipped question is asked lazily at the first moment it becomes operative
(for example, the production question on the first Ship request); record the
answer then. Two questions are always asked: the finish and preference storage.

Before the finish choice, show all three paths:

```text
Review: ready work -> proposal -> checks -> STOP for review
Merge:  ready work -> proposal -> checks -> approval -> merge -> STOP
Ship:   ready work -> proposal -> checks -> approval -> merge
        -> authorized deploy -> live verification
```

Ask **How far should I usually take ready work? Choose one:**

1. **Put it up for review**: Create focused proposals, run checks, and stop.
2. **Merge when approved**: Also merge the exact revision after checks and
   required reviews pass.
3. **Ship when approved**: Also deploy authorized targets and verify the live
   result.

Mark the current request's finish **Recommended**. Explain that this is a normal
finish line, not blanket permission for high-risk operations.

Only for Ship, ask **What should happen with production? Choose one:**

1. **Ask me first (Recommended)**: Merge automatically, then confirm before a
   production deployment.
2. **Deploy automatically**: Deploy when repository rules and all normal
   release checks allow it.
3. **Never deploy production**: Stop after merge or an authorized preview.

Then, only when Ship is the finish, ask **How should routine Ship requests
run? Choose one:**

1. **Standard shipping (Recommended)**: Complete changelog and release
   reconciliation before the first production deployment.
2. **Expedited by default**: Keep focused checks, independent review, and
   merge before deployment, then complete release reconciliation, final
   verification, and cleanup immediately afterward.
3. **Break-glass by default (Advanced)**: When **Deploy automatically** is also
   selected, treat an ordinary Ship request as authority to deploy one exact
   candidate before independent review after rollback is verified. Immediately
   finish focused checks, review, merge/reconciliation, final verification, and
   cleanup afterward.

Offer option 3 only when **Deploy automatically** was selected in the
production question; otherwise mention in one sentence that an advanced
break-glass mode exists and requires automatic production deployment.

**Ship when approved** with **Deploy automatically** is what
[Ultra-Simple Mode calls Autopilot](ultra-simple-mode.md#autopilot). It is
chosen here, with these questions and their confirmations.

Then, only when this run will actually produce more than one independent
change proposal, ask **When there are multiple independent change proposals,
what should I optimize for? Choose one:** Use **PRs** for a detected GitHub
target and **MRs** for a detected GitLab target throughout the displayed
question and choices; otherwise keep the neutral **change proposal** wording.

1. **Balanced (Recommended)**: Work consecutively by default; use parallel
   claimed worktrees when they save meaningful time or isolation is necessary,
   and ask again only when the tradeoff is substantial.
2. **Save space**: Prefer consecutive change proposals to minimize duplicated
   dependencies, build outputs, caches, and worktrees.
3. **Save time**: Prefer separate claimed worktrees for independent change
   proposals so they finish sooner, while confirming unusually expensive fan-out.

Explain that Git history is shared, while dependencies and generated output may
be duplicated. This is a scheduling preference, not a relaxation of worktree
isolation after parallel work is selected; completed-worktree cleanup follows
the normal proven-integration rules in
[inventory and concurrency](inventory-and-concurrency.md). Do not add a
recurring dependency-cleanup question.

Ask **Should agents sign the PRs/MRs they author, review, or merge?** (use
the forge's term) in the full walkthrough. Offer:

1. **Sign with model name and version (Recommended)**: Every agent appends
   a double-bracketed `Authored by`, `Reviewed by`, or `Merged by` line with
   its model name and version to the proposal description, and co-authors are
   credited from commit trailers and changelog signatures, so provider history
   shows which model did what.
2. **No signatures**: Proposals carry no agent signature; provider history
   shows only the account that acted.

Recommended setup keeps signatures on. The signature format and placement are
defined in [change proposals](change-requests.md) and
[review and merge](review-and-merge.md); a signature is attribution, never
approval or authority.

Then ask **Should Simple Changes configure this harness for routine repository
pushes? Choose one:**

1. **Configure this harness (Recommended for automatic Ship)**: After this
   confirmation, configure the narrowest repository-scoped push permission the
   detected harness supports for the verified remote. Harness sandbox, network,
   administrator, credential, and provider policy still apply.
2. **Ask for each push**: Leave harness settings unchanged and request approval
   at each Git push boundary.
3. **Never push**: Do not request or configure push permission; stop with local
   work ready.

This preference must use the current harness's documented permission mechanism.
It never grants blanket shell access and never claims that repository policy can
override host security. Before saving this choice, give the exact scoped-push
explanation and confirmation from
[harness-aware Git push authorization](harness-push-authorization.md); do not
treat a bare “auto push” answer as sufficient to write policy.

Then ask **How should reviewed database migrations be handled during Ship?
Choose one:**

1. **Ask after review (Recommended)**: Audit every exact pending migration,
   then confirm before applying it to the remote target.
2. **Auto-apply routine after review (Advanced)**: After review, automatically
   apply only routine, reversible, bounded, lock-safe migrations to saved exact
   provider/project/environment targets.
3. **Auto-apply eligible after review (Advanced)**: After review,
   automatically apply routine and other eligible safe migrations to saved
   exact targets.
4. **Never apply automatically**: Audit and report migrations, but leave every
   remote apply for a separate workflow.

Explain that both automatic tiers still review every operation, need verified
backup or rollback evidence and planned post-apply checks, and never cover the
exclusions in [high-risk actions](migrations-and-high-risk-actions.md).

For either automatic tier, collect and display every exact
`provider:project:environment` target. Do not accept an automatic tier without
at least one bound target, and do not infer a target from a migration filename.

When relevant, ask **How should changelog work be handled? Choose one:**

1. **Delegate when available (Recommended when installed)**: Use a compatible
   changelog skill when present; otherwise preserve and report the work.
2. **Preserve and report (Safe fallback)**: Leave changelog destinations
   untouched and identify the remaining work.
3. **Ask before delegating**: Confirm before handing the changelog portion to a
   compatible skill.

Explain that Simple Changes never writes release notes itself.
When compatible Simple Changelogs is installed, preselect **Delegate when
available**. When changelog work is relevant but the skill is not installed or
compatible, first explain that it owns release classification and release-note
writing, then ask **Would you like me to install Simple Changelogs now?** Never
install it silently. Offer **Yes, install it** and **No, keep changelog work
preserved and reported**; run the install command only after that consent. If
the user agrees, ask **When should I set up Simple Changelogs: now, after this
shipment, or later?**

- **Now:** Run its separate owner-controlled onboarding, rediscover
  compatibility, then return with delegation recommended.
- **After this shipment:** Record a follow-up and preserve current changelog
  work. If this shipment requires changelog reconciliation before it can
  complete, explain that setup must happen now or the shipment must stop at the
  safe pre-release boundary.
- **Later:** Leave the skill installed but unconfigured and preserve/report
  changelog work until the user asks to set it up.

This preference, installation consent, and setup timing grant no version,
release, publication, deployment, or data-write authority.

Ask UI artifact naming only when several screenshots, design exports, static
previews, or similar iterations will be saved and no repository convention
already decides it. Offer:

1. **Follow repository convention (Recommended)**: Use the established format;
   ask if none exists.
2. **Number and date**: Use zero-padded sequence and ISO date names.
3. **Date only**: Use ISO date names.
4. **Number only**: Use zero-padded sequence names.

Ordinary UI source files, Git revisions, deployment identities, package
versions, and release versions do not use this preference.

Ask **When should I ask for permission or help? Choose one:**

1. **Only when blocked (Recommended)**: Continue through already-authorized
   work and interrupt only for a decision that is genuinely required.
2. **At major steps**: Confirm before consequential workflow steps even when
   they are otherwise authorized.
3. **Don't interrupt me**: Skip anything that lacks authority and report it at
   the end.

## Agents, models, and reviews

`initialize` reports `detectedHarnesses` (a running session variable or a
home-directory root named in `agents/harnesses.json`; nothing inside is read)
and `authoringQuestion.models` and `.review`, each `pending`, `answered`,
`repair`, or `not-applicable`, from validated sidecars and current detection,
never from the guidance acknowledgement. Preview, Pause, guarded Sync, and
read-only modes are `not-applicable`. For `repair`, show the file's errors and
ask the owner to repair or remove it; never overwrite it. Fill `<names>` and
`<agent>` with display names; an unknown id shows as itself.

**Models.** Recommended setup records, without asking, the most capable model
at `xhigh` for every detected agent and `"proposals": { "harness": "running" }`.
Customize and the walkthrough explain that the skill can hand proposal writing
and reviews to a specific model, but only inside the agents the owner uses,
then ask the agent list. When a Simple Changelogs sidecar already lists agents
(its repository sidecar, then its personal `authoring.json`; a malformed file
counts as absent and imports nothing), ask **Simple Changelogs already lists
your agents: `<names>`. Use the same list here?** with **Yes (Recommended)**
or **Edit the list**. Otherwise ask **Which coding agents do you use?** with
**The ones I found: `<names>` (Recommended)**, **Edit the list**, and **Only
the agent running now** (omitted when nothing beyond it is detected; with
nothing detected, offer only **Edit the list**). Then, per agent, ask **In
`<agent>`, which model should write proposal descriptions and merge messages?**
with **The most capable model available, at xhigh effort (Recommended)**, **A
specific model** (name it, then an effort, `xhigh` by default; `max` is offered
only with its cost, the slowest and most expensive setting), or **Do not guide
this** (`null`).

**Reviews.** With two or more detected agents, ask the review questions in
every setup style, run-only included, whatever the agent list selected;
otherwise ask them in Customize and the walkthrough, or when a second model
name was recorded. Explain that a review from a different agent catches what
the author's model tends to miss, and self-review never counts. Ask **Who
should perform independent reviews?**

1. **A different agent (Recommended when more than one agent is recorded)**:
   offered only with two or more recorded agents.
2. **A different model in the same agent (Recommended otherwise)**: offered
   only when the running agent is identified; its id binds the model.
3. **Any independent reviewer**: a separate session of the same model counts,
   as today. Records `{ "harness": "running", "adversarial": false }`.

Ask it only when it has two or more options: with fewer than two recorded
agents and an unidentified running agent, say that the review question waits
until another agent is recorded or the running agent is identified, record
nothing, and leave it pending.

After option 1, ask **Which agent should review?** among the recorded agents
except the author's (the running one; none is excluded when it is unknown),
in data-file order then unknown ids alphabetically, the first recommended; a
single candidate skips the question. If that agent has no entry yet, ask its
model question worded "which model should review". After option 2, ask **Which
model in `<agent>` should review?** and an effort (`high` recommended). The
name must be the model ID the agent reports, such as `model-5-5`; ask again
for a display name or an effort label, for the model ID recorded for that
agent (compared after folding case and one `provider/` prefix), and when the
recorded model is itself not an ID. Options 1 and 2 record
`adversarial: true`. Naming the author's own model under option 2 is not
self-review, which is only the same agent instance: say that a separate
session of that model is an independent reviewer under option 3, and ask
again.

Every option then sets the review loop. Unless the model question already
asked it, ask **Which effort should the first review of a change use?** with
`high` recommended, so a review that finds problems has somewhere to
escalate. Then ask **After a review finds problems, how should later reviews
of that change run?** with **At xhigh, after blocking or should-fix findings
(Recommended)** (`escalateOnFindings: "xhigh"`), **At xhigh, after any
finding** (the same plus `reviewLoop.escalateOn: "any"`), or **Same effort as
before** (`null`). Last, ask **When review rounds keep finding problems, when
should the agent stop and check with you?** with **After 2 rounds in a row, or
4 more without a clean review (Recommended)** or **Never; review until
clean** (`reviewLoop` with `convergenceRounds` and `roundCap` both `null`). A
recommended answer records no `reviewLoop` key, so a file that keeps the
recommendations stays readable by runtimes before 0.31.0; see
[review rounds](review-and-merge.md#review-rounds).

Only when that answer keeps a round cap (not **Never; review until clean**),
ask **When reviews reach the round cap, who should decide what to do next?**

1. **A fast model decides, then tells you (Recommended)**: records
   `review.extensions.capDecision: "decide"` and a `capDecider` at
   `fast-capable` and `medium`. With two or more recorded agents, recommend
   one other than the author's (the running one), shown by display name, as
   "`<agent>`, a fast model at medium effort": another vendor's model is
   the least likely to share the author's blind spots, and it is not the
   instance that wrote the code. With one recorded agent, recommend that
   agent as a separate instance, and say that it may be the author's model
   family, which is allowed because independence is per instance.
2. **Ask me every time**: records `capDecision: "ask"`, today's behavior.
3. **A specific model**: ask for the agent, the model ID (ask again for a
   display name or an effort label, as the reviewer question does), and the
   effort, `medium` recommended.

With no agent identified, offer only options 2 and 3. Say: "This chooses who
makes the call at the round cap. It grants no push, merge, deploy or
migration authority and never skips a review. You see the decision and the
reason before merge." The fields and the rubric are in
[authoring preferences](setup-and-policy.md#authoring-preferences) and
[review rounds](review-and-merge.md#review-rounds); setup writes these two
`extensions` members itself.

While `authoringQuestion.review` is `pending`, `initialize` also prints the
question itself as `authoringReviewQuestion`; ask it once in each write-capable
run before mutation, whatever the guidance version, because acknowledging an
update never answers it. Its choices follow the agents recorded when it is
answered: while the models question is pending, ask that first (the printed
choices assume its recommended answer, so drop **A different agent** if fewer
than two agents end up recorded). It is null while only one answer is possible,
one recorded agent and an unidentified running agent; the question stays
pending until the owner records another agent. If no different reviewer model is named, ask R1 again
rather than recording **Any independent reviewer**.

An existing sidecar whose review role keeps a round cap and records no
`review.extensions.capDecision` gets the round-cap question the same way:
`initialize` prints it as `authoringCapDecisionQuestion` in each
write-capable run, whatever the guidance version, and until it is answered
the agent asks the user at the cap. Record the answer with `setup
--authoring`, passing the whole current sidecar with the review role's two
members added, since an answer replaces the file.

Say: "This is a preference, not a permission. The agent still asks before
launching another tool for the first time, and every proposal and review is
signed by the model that actually wrote it." Save the answer with the chosen
storage (`references/setup-and-policy.md`, "Authoring preferences"); run-only
asks but writes nothing, so a pending question returns next time. Terminal
setup saves it with the policy and reports the confirmed answer as
`authoringAnswer` and the file written, if any, as `authoring`; after
run-only, apply `authoringAnswer` to the current request only: pass it as
`--authoring-request` to every `initialize`, `proposal record-review`,
`loop start --mode resume`, `loop exec`, and `loop finalize` of the run, and save nothing; pass its `policy`
too, as [Run-only setup](#run-only-setup) describes. Otherwise, and
for an existing repository, record it with `simple-changes setup --authoring
'<json>' --scope <repository|personal> --confirm`, a transaction that writes
only the sidecar.

## Preference storage

Before the main preference questions, inspect the normal private policy path.
When a saved policy exists, explain that **Global personal defaults** are a
private fallback used only when a repository has no visible team policy, then
ask **I found existing global personal defaults. Would you like to use them for
this run?** Offer:

1. **Use global personal defaults (Recommended)**: Apply them to this run and
   change no preference file.
2. **Review or replace them**: Continue onboarding. If global personal storage
   is selected later, clearly state that the existing private fallback will be
   updated and overwritten.

Before asking where to save the answers, explain the storage boundary. **This
choice controls only where the workflow is remembered.** It does not expand the
current task's authority.

```text
Repository               -> <primary-checkout>/.simple-changes.json -> team policy
Global personal defaults -> private preferences.json               -> private fallback
This run                 -> no file                                -> ask next time
```

Ask **Where should these preferences live? Choose one:**

1. **This repository (Recommended for teams)**: Save visible project policy
   beside the code so teammates and future agents use the same workflow.
2. **Global personal defaults**: Save a private fallback used only when a
   repository has no team policy. If one already exists, label this choice
   **Update global personal defaults** and say it overwrites that saved file.
3. **This run only**: Write no preference file and ask again next time.

Repository policy overrides personal preferences; the current request overrides
both. Name the exact path in the question or adjacent explanation. Use
placeholders only when the runtime genuinely cannot resolve a path.

After durable scope is known, offer an existing exact instruction file. Explain
that the short managed pointer makes completed implementation discover Simple
Changes automatically; it does not copy this skill's rules or grant new
authority. Then offer the optional scratch-file rule for the same file, even
when the user leaves the pointer out: it gives every agent one scratch folder
of its own outside project folders, and lets it delete only that folder. Then
offer the optional review-loop rule, which tells agents how to run review
rounds in Simple Changes runs with your review settings. Never create an
instruction file, follow a symlink, or duplicate a managed block.

## Confirm, apply, and continue

Before writing, show a plain-language receipt containing:

- the exact ready-work path and stopping point;
- production behavior when relevant;
- routine shipping mode when relevant;
- harness-aware Git push authorization when relevant;
- migration handling and every automatic target when relevant;
- changelog behavior when relevant;
- UI artifact naming when relevant;
- when the user will be interrupted;
- the exact preference path, or that no file will be written;
- the exact instruction-pointer target and managed block, when selected;
- the scratch-file rule block, when selected;
- the review-loop rule block, when selected; and
- the high-risk operations that still require explicit exact-target authority.

Ask for confirmation only after displaying the receipt. If confirmed, apply the
selected setup and state exactly what was written. If declined, write nothing.
Then continue the original request without another setup gate.

### Run-only setup

Run-only setup writes nothing, so a plain `initialize` in the same run still
reports `onboardingRequired: true` and `mutationAllowed: false`. To continue
the run, pass setup's `policy` object, unchanged, as
`--policy-request '<json>'` (or `@<file>`) to every later `initialize` and
`loop start` of that run, and its `authoringAnswer`, when not null, as
`--authoring-request` to every `initialize`, `proposal record-review`,
`loop start --mode resume`, `loop exec`, and `loop finalize`. Setup prints both exact values as `runRequest`
(`policyRequest` and `authoringRequest`); the `initialize` hand-off also
prints the resulting status as `initialization`. Never save them.

- The request applies only when no repository or personal policy is saved.
  Under a saved policy it is reported as `policyRequest.status: ignored` and
  changes nothing. It is not the user's current request, whose explicit
  instructions still apply as usual.
- It is never trusted with consequential authority: automatic push
  configuration, production allow, non-standard shipping, and automatic
  migration apply fall back to ask, standard, or review, with
  `policyTrust: untrusted`. Ask for those at their boundaries as usual.
- A malformed, partial, or stale request exits 2 and changes nothing; run
  setup again.
- Every other check is unchanged: update notices, handoff readiness, the
  loop, ownership, and review. The next run asks again.

In a non-TTY agent runtime, `initialize --json` is only the machine-readable
handshake. The agent must present this same conversational flow in chat and pass
the explicit answers to `setup`. Never expose the raw handshake as though it
were the onboarding question.

### If setup stops halfway

If another setup is running, let it finish. If it stopped, run
`simple-changes setup-recovery --json` from the same host and personal
configuration directory. Inspection does not change any settings. It refuses
live, foreign, unreadable and legacy owners. Never remove a lock by age.

For a confirmed dead process, inspect the private directory first.
`originals.json` maps each planned file to its pre-save bytes and mode;
a null backup means the path did not exist. Before that index is finished,
transactional writes have not started. A single-file save may have only an
owner record. Keep backup contents private, including instruction files.
With the user's agreement, `simple-changes setup-recovery --attempt-id UUID
--confirm` archives just that interrupted attempt beside the lock and
releases it. It never restores or deletes settings. Compare current files
with the backups, preserve any newer edits and confirm any restoration
separately before retrying setup. If ordinary rollback cannot safely undo
a changed file, inspect the retained `setup.recovered-*` directory as well.
