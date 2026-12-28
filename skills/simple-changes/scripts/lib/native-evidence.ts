import { type KeyObject, randomUUID, verify } from "node:crypto";
import { sha256Json } from "./hash.ts";
import { buildPermissionBundle } from "./permission-bundle.ts";
import { runGit } from "./process.ts";
import { redactSecrets } from "./redact.ts";
import type { PermissionRequestInput } from "./types.ts";

// The embedding host owns the trust pins, authenticated channels and live
// session. No repository file, environment selector or CLI option sets them.
export interface NativeChannel {
  readonly actor: string;
  readonly answer: (challenge: string) => Uint8Array;
  readonly harness?: string;
  readonly key: KeyObject;
  readonly model?: string;
  readonly observe: () => RunScope;
  readonly repositoryAt: (directory: string) => string;
  readonly role: "owner" | "harness" | "custodian";
  readonly session: string;
}
export interface RunScope {
  head: string;
  repository: string;
  run: string;
  target: string;
}
const hash = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const id = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/u;
const encoded = /^[a-f0-9]{64}$/u;
const absent = /^0+$/u;

export const checkScope = (scope: RunScope) => {
  if (
    !(
      [scope.repository, scope.run].every(
        (value) => typeof value === "string" && id.test(value)
      ) &&
      [scope.target, scope.head].every(
        (value) =>
          typeof value === "string" && hash.test(value) && !absent.test(value)
      )
    ) ||
    scope.head.length !== scope.target.length
  ) {
    throw new Error("Invalid repository, run or revision scope");
  }
};

type Purpose =
  | "claim"
  | "release"
  | "approval"
  | "author"
  | "export"
  | "receive"
  | "cleanup";
const roles = {
  approval: "owner",
  author: "harness",
  claim: "harness",
  cleanup: "owner",
  export: "custodian",
  receive: "custodian",
  release: "harness",
} as const;

// A response is useful only inside this call. The host signs only after a
// positive decision about the exact JSON it received. No reusable bearer token.
export function withNativeDecision<T>(
  channel: NativeChannel,
  purpose: Purpose,
  scope: RunScope,
  details: unknown,
  perform: () => T
): T {
  checkScope(scope);
  const { actor, session, role, key, answer } = channel;
  if (
    role !== roles[purpose] ||
    key.type !== "public" ||
    key.asymmetricKeyType !== "ed25519" ||
    typeof session !== "string" ||
    typeof actor !== "string" ||
    !id.test(session) ||
    !id.test(actor)
  ) {
    throw new Error("Unavailable authenticated native channel");
  }
  if (sha256Json(channel.observe()) !== sha256Json(scope)) {
    throw new Error("Stale native scope");
  }
  const issued = Date.now();
  const deadline = performance.now() + 60_000;
  const request = JSON.stringify({
    actor,
    details,
    domain: "simple-changes/native/v1",
    expires: issued + 60_000,
    issued,
    nonce: randomUUID(),
    purpose,
    role,
    scope,
    session,
  });
  const fingerprint = sha256Json({ details, scope });
  const signature = answer(request);
  if (sha256Json(channel.observe()) !== sha256Json(scope)) {
    throw new Error("Native scope changed");
  }
  if (
    signature.length !== 64 ||
    !verify(null, Buffer.from(request), key, signature) ||
    Date.now() < issued ||
    Date.now() > issued + 60_000 ||
    performance.now() > deadline ||
    fingerprint !== sha256Json({ details, scope })
  ) {
    throw new Error("Native decision missing, expired or mismatched");
  }

  return perform();
}

// The callback still runs ordinary repository guards for the named request.
// Unlisted operations and subsequent invocations require their own decision.
type BoundLine = PermissionRequestInput & { artifactDigest: string };
const unsafe =
  /(?:\/\/[^/\s]+@|bearer\s|(?:token|secret|password|api[_-]?key|authorization)\s*[:=]|glpat-|gh[pousr]_|github_pat_|sk-[\w-]{12}|AKIA[A-Z0-9]{16}|PRIVATE KEY)/iu;
export const sensitive = (text: string) =>
  unsafe.test(text) || redactSecrets(text) !== text;
const bindLine = (input: BoundLine) => {
  const { artifactDigest } = input;
  if (
    !encoded.test(artifactDigest) ||
    absent.test(artifactDigest) ||
    sensitive(JSON.stringify(input))
  ) {
    throw new Error("Unsafe or unpinned permission");
  }
  const [item] = buildPermissionBundle([input]).requests;
  if (
    !item ||
    item.target !== input.target ||
    item.reason !== input.reason ||
    item.consequence !== input.consequence
  ) {
    throw new Error("Noncanonical permission");
  }
  return Object.freeze({ ...item, artifactDigest });
};
const withApprovedRequests = <T>(
  owner: NativeChannel,
  scope: RunScope,
  inputs: BoundLine[],
  perform: (requests: ReturnType<typeof bindLine>[]) => T
): T => {
  const requests = inputs.map(bindLine);
  if (sensitive(JSON.stringify([scope, owner.actor, owner.session]))) {
    throw new Error("Unsafe identifiers");
  }
  if (
    requests.some(
      (item) =>
        item.operation !== "deploy-preview" &&
        item.operation !== "open-proposal"
    )
  ) {
    throw new Error("Requires a separate action-specific decision");
  }
  if (
    !requests.length ||
    new Set(requests.map((item) => item.id)).size !== inputs.length
  ) {
    throw new Error("Empty or duplicate permission scope");
  }
  return withNativeDecision(owner, "approval", scope, requests, () =>
    perform(requests)
  );
};

export interface AuthorBinding {
  agent: string;
  harness: "grok" | "grok-bot" | "grok-build" | "codex" | "claude-code";
  model?: string;
  session: string;
  tree: string;
}
export const nativeSessionValid = (value: unknown): value is string =>
  typeof value === "string" && id.test(value) && value.length <= 128;
export const supportsNativeAuthor = (name: string) =>
  ["grok", "grok-bot", "grok-build"].includes(name);
const harnesses = new Set([
  "grok",
  "grok-bot",
  "grok-build",
  "codex",
  "claude-code",
]);

// The adapter must observe the native commit event. This function returns
// provenance to that adapter only. It cannot issue controller or review roles.
export const withBoundAuthor = <T>(
  host: NativeChannel,
  scope: RunScope,
  directory: string,
  binding: AuthorBinding,
  record: () => T
): T => {
  if (
    host.harness !== binding.harness ||
    !harnesses.has(binding.harness) ||
    host.model !== binding.model ||
    host.actor !== binding.agent ||
    host.session !== binding.session ||
    !hash.test(binding.tree)
  ) {
    throw new Error("Author identity does not match the native session");
  }
  const recheck = () => {
    const read = (ref: string) =>
      runGit(directory, [
        "--no-replace-objects",
        "rev-parse",
        "--verify",
        ref,
      ]).stdout.trim();
    if (
      host.model !== binding.model ||
      host.actor !== binding.agent ||
      host.session !== binding.session ||
      host.harness !== binding.harness ||
      host.repositoryAt(directory) !== scope.repository ||
      read("HEAD") !== scope.head ||
      read("HEAD^{tree}") !== binding.tree
    ) {
      throw new Error("Author commit or tree changed");
    }
  };
  recheck();
  return withNativeDecision(host, "author", scope, binding, () => {
    recheck();
    return record();
  });
};

export const isDigest = (value: unknown): value is string =>
  typeof value === "string" && encoded.test(value) && !absent.test(value);

// A trusted adapter must supply its own durable, atomic spend operation.
// If the process stops after spending a line, reconcile its distinct operation
// before requesting a replacement. No grant is inferred from an old journal.
export interface ApprovalPlanHost extends NativeChannel {
  readonly appendOnce: (entry: {
    run: string;
    id: string;
    digest: string;
    decision: "spent" | "invalidated";
    challenge: string;
    signature: string;
  }) => boolean;
  readonly currentLine: (id: string) => BoundLine | null;
  readonly enabledForRun: (run: string) => boolean;
}

export const runApprovalPlan = (
  host: ApprovalPlanHost,
  scope: RunScope,
  inputs: BoundLine[],
  execute: (item: BoundLine) => true
) => {
  if (
    host.enabledForRun(scope.run) !== true ||
    process.env.SIMPLE_CHANGES_HOST_RESTRICTION !== undefined
  ) {
    throw new Error("Explicit native approval plan required");
  }
  const pin = sha256Json(scope);
  let challenge = "";
  let signature = "";
  const deadline = performance.now() + 60_000;
  const channel: NativeChannel = {
    actor: host.actor,
    answer: (text) => {
      challenge = text;
      const answer = host.answer(text);
      signature = Buffer.from(answer).toString("base64");
      return answer;
    },
    key: host.key,
    observe: () => host.observe(),
    repositoryAt: (path) => host.repositoryAt(path),
    role: host.role,
    session: host.session,
  };
  return withApprovedRequests(channel, scope, inputs, (requests) =>
    requests.map((item) => {
      const current = host.currentLine(item.id);
      const digest = sha256Json({ item, scope });
      const valid =
        current !== null && sha256Json(bindLine(current)) === sha256Json(item);
      const decision = valid ? "spent" : "invalidated";
      const check = () => {
        if (
          host.enabledForRun(scope.run) !== true ||
          sha256Json(host.observe()) !== pin ||
          sha256Json(scope) !== pin ||
          performance.now() > deadline
        ) {
          throw new Error("Approval plan revoked, changed or expired");
        }
      };
      check();
      if (
        host.appendOnce({
          challenge,
          decision,
          digest,
          id: item.id,
          run: scope.run,
          signature,
        }) !== true
      ) {
        throw new Error("Durable approval receipt required");
      }
      check();
      if (valid) {
        const live = host.currentLine(item.id);
        if (!live || sha256Json(bindLine(live)) !== sha256Json(item)) {
          throw new Error("Permission changed during spend");
        }
        check();
        if (execute(item) !== true) {
          throw new Error("Synchronous success required");
        }
      }
      return { decision, digest, id: item.id };
    })
  );
};
