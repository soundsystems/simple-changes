# Native host contract

Use these in-process Bun APIs only from an authenticated adapter with its own
independently pinned Ed25519 public keys and an authoritative repository
resolver. The adapter is inside the trust boundary. Never construct a channel
from an agent request, a receipt file, an inherited environment value, or a
repository key. Bind the actual native harness and session when the host
observes the commit. A caller declaring Grok, a relay saying yes, or an old
signature confers no authority.

The adapter declares SIMPLE_CHANGES_HOST_RESTRICTION as read-only,
noninteractive or native-only-relay whenever it cannot perform writes or
obtain the required native decision. An unknown restriction also refuses
writes. This signal only narrows capability. CLI refusals identify a single
next step. A successful preflight still requires the usual guards.

- Use runApprovalPlan in scripts/lib/native-evidence.ts for an exact
  explicit set of preview deployments or proposal openings. The owner sees the complete
  challenge. On decline or timeout the authenticated channel must refuse to
  sign. A subset requires a fresh challenge containing only the subset.
  Recheck the repository and run from live state in observe. The response
  expires in 60 seconds and is consumed synchronously. Run normal policy,
  provider, lease, target, review and native authorization checks in the
  callback. Do not save a reusable grant.
- Use nativeAuthorClaim on a free linked branch, attestNativeCommit at a witnessed native commit event and nativeAuthorClaim with that exact claim ID to release it. Verify the actual repository
  and process session outside the checkout and attest only the event just
  witnessed. When the host reports a model ID, bind it as model on the channel
  and signed author event, separately from the logical actor. Unknown model
  evidence stays unresolved for adversarial review. Native author sessions
  must fit the ledger limit of 128 characters. This adapter API provides no fallback from an unverified Grok
  label into the existing Codex or Claude claim ledger.
- Use exportCandidate and verifyCandidate in scripts/lib/candidate-transfer.ts
  for a staged ordinary text patch. Quiesce both hosts and hold exclusive
  custody throughout each call. Verify the canonical live target, source
  HEAD, review, checks, environment, absence of writers and destination
  identity independently. The host must review exact content with
  allowContent and refuse secrets. Transport only candidate via a private
  approved route. Authenticate its pin separately. Never transfer checkout
  metadata or native permissions. Verification reconstructs a temporary
  Git tree and leaves the source and destination unchanged. Recheck custody
  at adoption, use a new native author, and revalidate live gates.

No host keys are installed by the CLI. Unsupported adapters must keep these
operations unavailable. Diagnostic failure categories never authorize a retry.


For manual fallback, keep the source frozen and wait for explicit release
by the original controller. Reconstruct only reviewed paths on a clean
destination and confirm the pinned tree with the prior reviewer. If any
evidence is absent or changed, rerun checks and review before establishing
a new native author. Never copy the old claim, locks or approvals.

### Optional linked checkout review

A native host can call previewBatch with named linked paths and a verified local target backed by a fresh upstream check. Pass offerBatch the previous displayed review and a display callback. Persist the returned baseline only on successful display. The default threshold counts ten newly eligible branch tips. Set a positive count or false to disable. Display is advisory and cannot authorize cleanup. Directory totals count apparent file bytes inside the checkout, excluding the shared object store.

Execute separately only under an authenticated owner channel with an exclusive editor and writer fence covering all linked checkouts and refs. The host must verify upstream freshness, safety of protected branch and worktree policy, ownership and no competing controllers on each observation. Refuse unknowns. Default to retaining the local branch. Optional local deletion covers the exact approved ref and tip only. Remote operations are outside this action. The journal under the common Git directory records each intent and result. Use reconcileBatch for read-only inspection after interruption. Each attempt has a separate numbered journal. reconcileBatch reports the latest attempt. Only a completed all-skipped attempt can be followed by an identical manifest with fresh approval. Never retry an unresolved action automatically. Cleanup failure must never block shipment.

Wire afterClosure only to a verified close event. Load and persist the last displayed review in the host's per-repository and target settings, never in a project-controlled file. The display callback receives skipped paths, ignored names and unmerged commit IDs only when a review is due. For a manual preview use keptFor on the original review. This evidence stays outside the approval. Without authenticated host integration, no automatic review is installed and execution stays unavailable.

A single execution accepts at most ten reviewed items. If a larger review is shown, select at most ten, rebuild that exact preview and obtain a new decision. Do not split an approval or carry it over between batches.
