# Deployments

Contents:

- Retry from committed source
- Emergency Ship exception
- Discover canonical targets completely
- Reconcile stale provider-managed targets
- Skill releases

Deployment support is a capability contract, not a provider name. Discover the
repository's documented workflow and classify the delivery model:

- Git-connected build;
- uploaded atomic artifact;
- image/container rollout;
- edge/serverless publish;
- self-hosted control plane.

Distinguish preview, staging, and production. Production requires explicit
current authority or effective policy that clearly grants it; repository
policy is effective only with its local trust receipt, per
[setup and policy](setup-and-policy.md). A `release-gate` decision is never
that authority.

A production deployment of a Web product is a product release. Normally, before
invoking the provider, require a v2 or later `verified` changelog receipt for the exact
refreshed canonical target. It must bind the effective policy, selected version,
decision digest, input target, reconciliation head, and finalized target. An
unresolved version, `decision-required`, unavailable or blocked delegation,
preserve-and-report disposition, unmerged reconciliation, failed final
verification, or target-contained pending item blocks normal production.

## Retry from committed source

When a provider retries an uploaded deployment, do not upload a primary
checkout, a dirty checkout, or a detached scratch directory. Ignored files,
local secrets, generated files and nested worktrees are not release inputs.
Use the exact integrated and independently reviewed revision from the
existing deployment decision. Refresh the authorized target before
preparing any retry; this step is read-only and does not refresh the remote:

```sh
bun skills/simple-changes/scripts/committed-source-manifest.ts \
  "$REPOSITORY" refs/remotes/origin/main "$REVIEWED_FULL_COMMIT"
```

The command reads local Git objects only and prints a manifest of paths,
modes and blob IDs with the commit, tree and manifest digest. It refuses a
moved target, missing blobs, symlinks, submodules and unsafe paths. It does
not create an export, approve a retry, compare provider artifacts, or deploy.
An adapter must independently materialize and verify a committed-only
payload against this manifest. A plain directory copy is not equivalent;
a plain `git archive` is not proof of equality either, because attributes
can omit files or substitute content. If the adapter cannot demonstrate
that the uploaded bytes and modes match, use an established Git-connected
delivery path or keep the upload blocked.

Bind manifest digest and verified upload artifact digest to the exact
provider project, environment, target revision and deployment evidence.
A failed export, stale target, substituted payload, or successful upload
without provider readback is not a verified deployment. Recheck the
current target and all applicable approvals before any provider mutation.

## Emergency Ship exception

Emergency Ship is a narrow exception to the normal ordering. Its urgency
evidence remains run-bound, while advanced policy may save break-glass ordering:

- `expedited` runs focused checks, independent review, and merge before the
  first deployment, then records `live-unreconciled` while changelog/version
  reconciliation, remaining verification, and cleanup continue.
- `break-glass` requires current-request or saved break-glass ordering,
  production authority, and a known native rollback or corrective-release
  capability. Saved `shippingMode: "break-glass"` plus
  `productionDeploy: "allow"` makes an ordinary Ship request sufficient without
  another authorization prompt. It deploys one exact candidate immediately,
  before focused checks or independent review, and records `live-unreviewed`
  until those deferred steps complete.

Treat rollback as a capability, not a provider-name checklist or a required
pre-deploy inventory call. Repository/provider configuration may establish the
capability before the run. Atomic deployment history, retained immutable
artifacts, revision traffic switching, provider-native previous-deployment
rollback, or an enabled automatic rollback controller are sufficient. This
includes common configurations on Vercel, Netlify, Cloudflare Workers,
Railway, Render, Cloud Run, and ECS. Do not delay the first deployment merely
to fetch the currently live deployment ID when the provider can already roll
back to its previous successful production state.

Fail closed only when rollback capability is unknown or genuinely unavailable,
such as expired artifacts, mutable image tags without a pinned digest,
unconfigured rollout controllers, deleted provider bindings/resources, or
stateful changes that the deployment provider cannot reverse. Database/schema
migrations, persistent disks, external APIs, secrets, environment, DNS, and
other state remain separate authority and recovery boundaries; native code
rollback does not make those reversible.

Active user impact, urgency, or a claim that testing passed may recommend
break-glass but cannot authorize it. An unambiguous request such as “deploy
first and review afterward” can. Break-glass never authorizes migrations,
backfills, secrets, environment changes, DNS changes, store releases, history
rewrites, or bypassing a protected merge.

Immediately after deployment, verify candidate health, run focused checks, and
resume the deferred sequence. A
review rejection requires rollback or a corrective revision. Approval proceeds
through canonical Git integration and forward changelog/version reconciliation;
never rewrite an already observed release record. Persist candidate, initial
deployment, reconciliation, canonical, and final production evidence so Resume
does not repeat any operation. Record each step with
`loop emergency record --run-id <id> --agent-id <you> --state <file>` and
read the next required action from `loop emergency status --run-id <id>`;
both bind to the active run and refuse a stale or replayed ledger.

After reconciliation, decide the final production action from immutable
evidence:

1. When the final canonical revision is already live, verify it without another
   deployment.
2. When revisions differ but both resolve to the same immutable artifact,
   require explicit artifact-equivalence proof and bind the canonical revision
   to that existing artifact before final verification.
3. Otherwise deploy the final canonical runtime artifact and verify it replaces
   the emergency candidate.

Do not create a second deployment merely because reconciliation produced a new
Git revision. Conversely, matching filenames, version text, build logs, or
human claims are not artifact-equivalence proof. Completion still requires
approved independent review, canonical Git and release state, final production
verification, remaining checks, and cleanup.

A successful deployment receipt includes provider, immutable deployment
identity, project, environment, intended committed revision, observed revision,
provider readiness, URL, delivery model, the complete configured canonical-target
inventory, each observed target mapping, focused smoke evidence, and safe
provider evidence. For a Web production deployment, the run report also binds
that receipt to the verified product release version and release-reconciliation
evidence from the same intended revision.

When the verified receipt names a release tag, `release-tag` must finish
`created` or `already-present` before the deployment call; a blocked tag stops
the deployment. See
[release tags](changelog-coordination.md#release-tags).

For Ship and resumed Ship loops, resolve the canonical remote target branch
(normally `main`) again after the final merge. Its exact head is the deployment
receipt's intended revision. Do not copy the revision from a deployment record
or retain a pre-merge target revision: both can make a stale deployment appear
current. Inspect the production deployment even when the run did not create a
new one, and compare its observed revision with that refreshed target head.

Verification requires all of:

1. the intended code is committed and, for production, the intended revision
   equals the freshly resolved canonical target head after all merges;
2. for Web production, a read-only final changelog verification names that same
   intended revision and proves the prepared reconciliation is integrated;
3. the provider built or deployed that exact immutable revision;
4. the deployment reached its provider-specific ready state;
5. every configured canonical endpoint is observed exactly once and resolves to
   that deployment;
6. focused smoke checks exercise the changed user journey;
7. when the verified receipt names a release tag, `release-tag --dry-run`
   reports `already-present`. Repositories with no deployment, such as skill
   repositories and libraries consumed from `main`, still run this check; for
   them it is the release's final verification, except that a repository whose
   policy names `repositoryKind: "skill"` also needs its
   [install receipt](#skill-releases).

After observation, build the composite `release-delivery-receipt` with
`simple-changes release-delivery --changelog-receipt <verified.json>
--provider-receipt <deployment.json> [--request <request.json>]`. It derives
the transaction and optional release-set IDs, train, version, decision digest,
input/reconciliation/finalized revisions, provider receipt ID, and deployed
revision from those two sources rather than copying them, so the composite
cannot disagree with its inputs. `complete` requires the observed deployment
revision to equal the verified finalized target; the command exits nonzero for
`partial` or `blocked`. Use structured failure codes for drift or incomplete
observation; never parse provider prose to decide a retry. Release-set grouping
is reporting only and does not make independent trains atomic.

An exit code, a `Ready` label, the newest deployment's source revision, or a
preview URL alone is insufficient. Record partial failure honestly and resume
from fresh Git and provider state without creating a duplicate deployment.

Retries reuse the selected version only when the transaction, decision digest,
verified finalized target, and immutable artifact are unchanged. Code, policy,
owner, schema, or target changes return to classification. A provider failure
alone never selects another version.

If production is behind the canonical target, a Ship loop may create, reuse, or
promote a verified artifact for the refreshed target revision only when
production deployment is authorized. Without that authority, do not mutate the
deployment; report both revisions and the exact blocked action. A deployment
ahead of or divergent from the canonical target is also drift and must not be
reported as complete.

## Discover canonical targets completely

Build the expected target inventory from committed repository policy,
application configuration, provider project configuration, and documented
production origins. Do not infer it from the aliases attached to the new
deployment alone: that is the state being verified and can omit a stale target.

For wildcard routes, prove ownership of the wildcard and verify only concrete
hostnames established by repository evidence. Do not invent customer, tenant,
or branch hostnames, and do not attempt to enumerate an unbounded namespace.
Normalize harmless URL spelling differences before comparison, but preserve
meaningful paths.

A production receipt is partial when:

- the expected inventory is absent or duplicated;
- an expected target was not observed;
- an unexpected target appears in the observed production set;
- any observed target resolves to another immutable deployment; or
- only one of several canonical endpoints was checked.

Create shipment-specific deployment checkouts through `prepare-agent` so the
active run records them as run-created cleanup artifacts. Do not classify a
temporary deployment checkout as `retained`; retention means that checkout is
expected to remain after shipment, so its later disappearance correctly looks
like lost work.

## Reconcile stale provider-managed targets

Use a bounded recovery sequence against the existing verified artifact:

1. Confirm production-deploy authority, immutable deployment identity, expected
   project/environment, freshly resolved canonical target revision, matching
   intended revision, and provider readiness.
2. Refresh the complete expected target inventory and every observed mapping.
3. When supported and the artifact is not already current, perform one
   provider-native promotion of that existing artifact.
4. Refresh all target mappings; do not trust promotion command success.
5. If mappings remain stale, use one provider-managed target reconciliation
   only when the adapter supports it and ownership of every exact target by the
   same project is proven.
6. Refresh every target and run the focused smoke journey through a canonical
   endpoint.
7. Stop as partial or blocked when convergence still fails. Do not create a
   duplicate deployment merely to retry routing.

Promotion and same-project provider-managed target attachment are deployment
finalization operations. External DNS edits, ownership transfers, targets
belonging to another project, wildcard replacement, secret/environment changes,
and arbitrary domain reassignment remain separate high-risk actions requiring
exact authority.

Persist each attempt in the run ledger or provider receipts so resume cannot
repeat promotion or target reconciliation indefinitely. The generic decision
contract allows at most one of each before blocking.

## Skill releases

A skill reaches people through its installed copy, not its tag. In a
repository whose policy names `repositoryKind: "skill"`, now or when the run
opened (see [setup and policy](setup-and-policy.md#repository-kind)), a run
reports delivery `verified` only with a release install receipt for the
release that contains everything the run delivered.

Installing a release is an outward step that needs the user's approval, like
a merge or a tag. It is never part of `loop finalize`, which finishes without
one. After the tag is created and the user approves the install:

1. Install the tagged skill directory, keeping a backup of the copy it
   replaces, as the user approved.
2. Record the receipt from the run's controller:

   ```sh
   simple-changes release-install --run-id <id> --agent-id <you> \
     --tag <tag> --skill-path <dir in the repository> \
     --install <installed copy> --approved-by <who approved> \
     --smoke '<JSON argv>' [--fork-discovery <discover.json>] --json
   ```

3. Finalize. The receipt must exist before `loop finalize` runs.

`release-install` writes nothing to the install. It refuses, and records
nothing, unless the local tag names a commit the run's target contains, the
installed copy holds exactly the files of the tag's `--skill-path` directory,
byte for byte, with no file missing or extra, and the `--smoke` command, a JSON argv run in the installed copy, exits 0 and leaves
the copy unchanged. For example, `["bun","scripts/simple-changes.ts","skill","check"]`.
The command runs as given, but the receipt, the output, and any refusal
show only its plainly safe arguments: the program, as given apart from any
`password=`-style value or URL credentials in it, then bare flags such as
`--skill-dir` and plain words or paths such as `check` or
`scripts/simple-changes.ts`. Every other argument shows as `[REDACTED]`,
including any with `=`, `:`, a space, or a quote, an option with its value
attached (`-pVALUE`), and the argument after a one-letter option or an
option whose name suggests a credential, such as `--token`. So does a bare
flag or a plain word or path that may hold a credential: one that the CLI's
credential redaction for error messages would change, or one that, split at
`/`, `.`, `_`, `-`, `@`, and `+` into runs of letters and digits, has any of
these:

- a run of 16 or more, whatever its mix;
- a run of 8 or more that mixes upper case, lower case, and digits, or that
  switches at least 3 times from a letter to a digit, a digit to a letter,
  or lower case to upper case;
- at least 8 such switches across all its runs;
- at its start or right after a separator, a known credential prefix:
  `ghp`, `gho`, `ghu`, `ghs`, `ghr`, `github_pat`, `glpat`, `gldt`, `glrt`,
  `glptt`, `glcbt`, `xoxa`, `xoxb`, `xoxp`, `xoxr`, or `xoxs` followed by
  `_` or `-`; `sk`, `pk`, or `rk`, then `live` or `test`, each followed by
  `_` or `-`; `npm_`, `pypi-`, `hf_`, `AIza`, `ya29.`, or a JWT's `eyJ`; or
  `AKIA` or `ASIA` followed by a capital letter or digit.

That redacts more than it must, by design: the receipt names the smoke
command recognizably, never its secrets. It cannot tell every credential
from a word, so give the smoke command any credential it needs through the
environment it inherits, never its argv.

The smoke command's output is never shown or kept.

`release-install` reads the tag, its tree, and the target's history as Git
stores them, ignoring replacement refs and any graft file, and so does
finalization, so a `git replace` or graft left from local inspection never
stands in for the tagged tree or its ancestry.

The install, followed through any link, must lie outside every worktree of
this repository and its Git directory, whose files are the repository's, not
an install's; finalization checks that again.
`--approved-by` names who approved the install; it records that approval and
grants none. The receipt goes in the run's history as
`release-install-<digest>.json`, validated by
`evals/schemas/release-install-receipt.schema.json`.

Forks pinned to an older release are follow-ups, not part of this delivery:
each fork ships under its own repository's policy. Pass the output of
`update-local-forks discover --json` as `--fork-discovery`, and the receipt's
`forkSyncs` lists each fork, by path and pin, that is not pinned at the
installed release commit. Forks in a linked worktree are skipped, since they
update in their primary checkout, and only Simple Changes forks are listed,
since discovery finds no others. A pending fork sync never counts against
delivery.
