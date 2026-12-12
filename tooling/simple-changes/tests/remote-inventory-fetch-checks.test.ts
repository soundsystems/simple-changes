import { describe, expect, test } from "bun:test";
import {
  encodeBranchSegment,
  fetchGitLabRemoteInventory,
  parseIncludedResponse,
  RemoteInventoryFetchError,
} from "../../../skills/simple-changes/scripts/adapters/gitlab-remote-inventory.ts";
import {
  buildRemoteInventory,
  type RemoteInventoryPages,
} from "../../../skills/simple-changes/scripts/lib/remote-inventory.ts";
import {
  branchRow,
  type FakeGitLabState,
  fakeGet,
  mergeRequestRow,
} from "./fake-glab.ts";

const SHA = {
  feature: "f".repeat(40),
  merged: "d".repeat(40),
  sub: "5".repeat(40),
  target: "a".repeat(40),
  topic: "b".repeat(40),
};

const options = {
  hostname: "gitlab.com",
  output: "unused.json",
  project: "group/project",
  targetBranch: "main",
};

const fetch = (
  state: FakeGitLabState,
  calls: string[] = [],
  confirmAbsent: string[] = []
): RemoteInventoryPages =>
  fetchGitLabRemoteInventory(
    { ...options, confirmAbsent },
    fakeGet(state, calls)
  );

const refusal = (
  state: FakeGitLabState,
  calls: string[] = [],
  confirmAbsent: string[] = []
): RemoteInventoryFetchError => {
  try {
    fetch(state, calls, confirmAbsent);
  } catch (error) {
    if (error instanceof RemoteInventoryFetchError) {
      return error;
    }
    throw error;
  }
  throw new Error("the fetch did not refuse");
};

const PROJECT_READ = /^projects\/[^/?]+$/u;

const reads = (calls: readonly string[]): number =>
  calls.filter((endpoint) => PROJECT_READ.test(endpoint)).length;

/**
 * The reviewer's R2-1 case: main and topic at the same heads, !1 merged
 * from topic at its head, and !2 open from topic, whose row may lose a
 * field. Totals, raw rows, the open count, and the open targets always add
 * up, so only the row checks can refuse.
 */
const r21 = (
  request: Record<string, unknown>,
  topicPresent = true
): FakeGitLabState => ({
  branches: [
    branchRow("main", SHA.target, true),
    ...(topicPresent ? [branchRow("topic", SHA.topic)] : []),
  ],
  mergeRequests: [mergeRequestRow(1, "topic", "merged", SHA.topic), request],
});

const without = (
  row: Record<string, unknown>,
  key: string
): Record<string, unknown> => {
  const { [key]: _removed, ...rest } = row;
  return rest;
};

const OPEN = mergeRequestRow(2, "topic", "opened", SHA.topic);

describe("29. raw rows are checked before anything filters them", () => {
  test("29a/29b. an open MR without source_project_id refuses at once, whether its branch is present or deleted", () => {
    for (const present of [true, false]) {
      const calls: string[] = [];
      const error = refusal(
        r21(without(OPEN, "source_project_id"), present),
        calls,
        present ? [] : ["topic"]
      );
      expect(error.kind).toBe("incomplete-listing");
      expect(error.message).toContain(
        "GitLab returned merge request !2 on merge request page 1 without `source_project_id`, so finalize cannot tell whether it comes from this project"
      );
      // One read, not four.
      expect(reads(calls)).toBe(1);
    }
  });

  test("29c. other project IDs: missing, the wrong type, zero, fractional, null, or foreign", () => {
    for (const request of [
      without(OPEN, "target_project_id"),
      { ...OPEN, source_project_id: "7" },
      { ...OPEN, source_project_id: 0 },
      { ...OPEN, source_project_id: 7.5 },
      { ...OPEN, target_project_id: null },
      { ...OPEN, source_project_id: 99, target_project_id: 99 },
    ]) {
      const calls: string[] = [];
      const error = refusal(r21(request), calls);
      expect(error.kind).toBe("incomplete-listing");
      expect(error.message).toContain("merge request !2");
      expect(reads(calls)).toBe(1);
    }
  });

  test("29d. every remaining field a decision reads is refused with its name", () => {
    const fork = mergeRequestRow(3, "elsewhere", "opened", null, "main", 99);
    const cases: [FakeGitLabState, string][] = [
      [r21(without(OPEN, "iid")), "without a positive integer `iid`"],
      [r21({ ...OPEN, iid: "2" }), "without a positive integer `iid`"],
      [r21({ ...OPEN, iid: 1.5 }), "without a positive integer `iid`"],
      [r21({ ...OPEN, iid: 0 }), "without a positive integer `iid`"],
      [
        r21(without(OPEN, "state")),
        "!2 on merge request page 1 without a known `state`",
      ],
      [r21({ ...OPEN, state: "constructor" }), "without a known `state`"],
      [r21({ ...OPEN, state: "reopened" }), "without a known `state`"],
      [
        r21({ ...fork, state: "constructor" }),
        "!3 on merge request page 1 without a known `state`",
      ],
      [
        r21(without(fork, "target_branch")),
        "!3 on merge request page 1 without a non-empty `target_branch`",
      ],
      [
        r21(without(OPEN, "source_branch")),
        "without a non-empty `source_branch`",
      ],
      [r21(without(OPEN, "sha")), "without a full `sha` or `null`"],
      [r21({ ...OPEN, sha: 7 }), "without a full `sha` or `null`"],
      [
        {
          branches: [
            branchRow("main", SHA.target, true),
            { name: "x", protected: false },
          ],
          mergeRequests: [],
        },
        "branch x on branch page 1 without a full `commit.id`",
      ],
      [
        {
          branches: [
            branchRow("main", SHA.target, true),
            branchRow("x", "a".repeat(39)),
          ],
          mergeRequests: [],
        },
        "without a full `commit.id`",
      ],
      [
        {
          branches: [
            branchRow("main", SHA.target, true),
            { ...branchRow("x", SHA.topic), protected: "false" },
          ],
          mergeRequests: [],
        },
        "without a boolean `protected`",
      ],
      [
        {
          branches: [branchRow("main", SHA.target, true)],
          mergeRequests: [],
          project: {},
        },
        "without a positive integer `id`",
      ],
    ];
    for (const [state, message] of cases) {
      const calls: string[] = [];
      const error = refusal(state, calls);
      expect(error.kind).toBe("incomplete-listing");
      expect(error.message).toContain(message);
      expect(reads(calls)).toBe(1);
    }
  });

  test("29e. supported nulls: a deleted source project, a null head, and a fork row's unread fields", () => {
    // An open MR from a branch named topic into sub whose source project
    // GitLab deleted: set aside, its target counts, and sub is held.
    const deleted = mergeRequestRow(
      4,
      "topic",
      "opened",
      SHA.feature,
      "sub",
      null
    );
    const opening = buildRemoteInventory(
      fetch({
        branches: [
          branchRow("main", SHA.target, true),
          branchRow("topic", SHA.topic),
          branchRow("sub", SHA.sub),
        ],
        mergeRequests: [
          mergeRequestRow(1, "topic", "merged", SHA.topic),
          deleted,
        ],
      })
    ).receipt;
    const pages = fetch(
      {
        branches: [
          branchRow("main", SHA.target, true),
          branchRow("topic", SHA.topic),
          branchRow("sub", SHA.sub),
        ],
        mergeRequests: [
          mergeRequestRow(1, "topic", "merged", SHA.topic),
          deleted,
        ],
      },
      [],
      ["main", "topic", "sub"]
    );
    expect(pages.proposalPages[0]?.setAside).toEqual([
      { objectId: "4", reason: "source-project-deleted", state: "open" },
    ]);
    expect(pages.proposalPages[0]?.openProposalTargets).toEqual([
      { objectId: "4", targetBranch: "sub" },
    ]);
    const built = buildRemoteInventory(pages, {
      opening,
      resolveHolds: () => ({ byName: new Map(), byRevision: new Map() }),
    });
    // topic is still proposed: that MR does not come from this project.
    expect(built.summary.deletionProposals.map((item) => item.name)).toEqual([
      "topic",
    ]);
    // A null head on a merged same-project MR proves nothing.
    const nullHead = buildRemoteInventory(
      fetch(
        {
          branches: [
            branchRow("main", SHA.target, true),
            branchRow("topic", SHA.topic),
          ],
          mergeRequests: [mergeRequestRow(1, "topic", "merged", null)],
        },
        [],
        ["main", "topic"]
      ),
      {
        opening: buildRemoteInventory(
          fetch({
            branches: [
              branchRow("main", SHA.target, true),
              branchRow("topic", SHA.topic),
            ],
            mergeRequests: [mergeRequestRow(1, "topic", "opened", SHA.topic)],
          })
        ).receipt,
        resolveHolds: () => ({ byName: new Map(), byRevision: new Map() }),
      }
    );
    expect(nullHead.summary.deletionProposals).toEqual([]);
    const deletedNullHead = buildRemoteInventory(
      fetch(
        {
          branches: [branchRow("main", SHA.target, true)],
          mergeRequests: [mergeRequestRow(1, "topic", "merged", null)],
        },
        [],
        ["main", "topic"]
      ),
      {
        opening: buildRemoteInventory(
          fetch({
            branches: [
              branchRow("main", SHA.target, true),
              branchRow("topic", SHA.topic),
            ],
            mergeRequests: [mergeRequestRow(1, "topic", "opened", SHA.topic)],
          })
        ).receipt,
      }
    );
    expect(deletedNullHead.summary.externallyDeletedBranches).toEqual([
      { lastHeadRevision: SHA.topic, name: "topic" },
    ]);
    // A fork row without source_branch or sha is accepted.
    const fork = without(
      without(
        mergeRequestRow(5, "x", "opened", null, "main", 99),
        "source_branch"
      ),
      "sha"
    );
    expect(
      fetch({
        branches: [branchRow("main", SHA.target, true)],
        mergeRequests: [fork],
      }).proposalPages[0]?.setAside
    ).toEqual([{ objectId: "5", reason: "fork", state: "open" }]);
  });

  test("29f. under finalize's requirements, supplied pages whose accounting does not add up refuse as incomplete", () => {
    const opening = buildRemoteInventory(
      fetch({
        branches: [
          branchRow("main", SHA.target, true),
          branchRow("topic", SHA.topic),
        ],
        mergeRequests: [],
      })
    ).receipt;
    const good = fetch(
      {
        branches: [
          branchRow("main", SHA.target, true),
          branchRow("topic", SHA.topic),
        ],
        mergeRequests: [
          mergeRequestRow(1, "topic", "merged", SHA.topic),
          mergeRequestRow(2, "x", "opened", null, "topic", 99),
        ],
      },
      [],
      ["main", "topic"]
    );
    const strict = {
      opening,
      requireAbsenceChecks: true,
      requireListingChecks: true,
      requireOpenProposalTargets: true,
    };
    expect(() => buildRemoteInventory(good, strict)).not.toThrow();
    const variants: [string, (pages: RemoteInventoryPages) => void][] = [
      [
        "a row was lost",
        (pages) => {
          const [page] = pages.proposalPages;
          if (page) {
            page.proposals = [];
          }
        },
      ],
      [
        "listed twice among the proposals and set-aside rows",
        (pages) => {
          const [page] = pages.proposalPages;
          if (page) {
            page.setAside = [
              ...(page.setAside ?? []),
              { objectId: "1", reason: "fork", state: "merged" },
            ];
            page.rawItemCount = 3;
          }
        },
      ],
      [
        "do not name exactly its open merge requests",
        (pages) => {
          const [page] = pages.proposalPages;
          if (page) {
            page.openProposalTargets = [];
          }
        },
      ],
      [
        "do not name exactly its open merge requests",
        (pages) => {
          const [page] = pages.proposalPages;
          page?.openProposalTargets?.push({
            objectId: "9",
            targetBranch: "main",
          });
        },
      ],
      [
        "lacks setAside or openProposalTargets",
        (pages) => {
          const [page] = pages.proposalPages;
          if (page) {
            Reflect.deleteProperty(page, "setAside");
          }
        },
      ],
      [
        "listing.projectId",
        (pages) => {
          if (pages.listing) {
            Reflect.deleteProperty(pages.listing, "projectId");
          }
        },
      ],
    ];
    for (const [message, change] of variants) {
      const pages = structuredClone(good);
      change(pages);
      expect(() => buildRemoteInventory(pages, strict)).toThrow(message);
    }
  });
});

describe("8. page and listing checks", () => {
  const base = (): FakeGitLabState => ({
    branches: [
      branchRow("main", SHA.target, true),
      ...Array.from({ length: 150 }, (_, index) =>
        branchRow(`b-${String(index).padStart(3, "0")}`, SHA.feature)
      ),
    ],
    mergeRequests: [
      mergeRequestRow(1, "b-001", "merged", SHA.merged),
      mergeRequestRow(2, "b-001", "opened", SHA.feature),
    ],
  });

  test("each failure refuses after the stated reads and records nothing", () => {
    const cases: [Partial<FakeGitLabState>, string, number][] = [
      // A valid-JSON last page that is incomplete: X-Total 2, one row.
      [
        { dropRows: { "merge-requests:1": [1] } },
        "advertised 2 merge requests",
        4,
      ],
      [{ truncate: ["branches:2"] }, "not complete JSON", 4],
      [
        { dropRows: { "branches:1": [5] } },
        "a page with a next page has exactly 100",
        4,
      ],
      [
        { headers: { "branches:1": { "x-page": "9" } } },
        "x-page header on branches page 1 is not 1",
        4,
      ],
      [
        { headers: { "branches:2": { "x-next-page": null } } },
        "left the x-next-page header out",
        4,
      ],
      [
        { headers: { "branches:1": { "x-total": ["151", "151"] } } },
        "repeated the x-total header",
        4,
      ],
      [
        { counts: { opened: 2 } },
        "counts 2 open merge request(s), but the listing returned 1",
        4,
      ],
      [
        { omitTotals: ["branches"] },
        "branch listing cannot be checked for completeness",
        1,
      ],
      [{ omitTotals: ["counts"] }, "open merge requests cannot be counted", 1],
    ];
    for (const [override, message, expectedReads] of cases) {
      const calls: string[] = [];
      const error = refusal({ ...base(), ...override }, calls);
      expect(error.kind).toBe("incomplete-listing");
      expect(error.message).toContain(message);
      expect(reads(calls)).toBe(expectedReads);
    }
  });

  test("an open MR left out with the totals left out is caught by the open count", () => {
    const error = refusal({
      ...base(),
      dropRows: { "merge-requests:1": [1] },
      omitTotals: ["merge-requests"],
    });
    expect(error.message).toContain(
      "counts 1 open merge request(s), but the listing returned 0"
    );
  });

  test("merge request totals left out with a matching open count are accepted, and a fork's open MR is counted and named", () => {
    const pages = fetch({
      ...base(),
      mergeRequests: [
        ...base().mergeRequests,
        mergeRequestRow(3, "elsewhere", "opened", null, "b-002", 99),
      ],
      omitTotals: ["merge-requests"],
    });
    expect(pages.listing?.proposals).toEqual({
      advertisedTotal: null,
      openCount: 2,
    });
    expect(pages.proposalPages[0]?.rawItemCount).toBe(3);
    expect(pages.proposalPages[0]?.setAside).toEqual([
      { objectId: "3", reason: "fork", state: "open" },
    ]);
  });

  test("supplied pages without listing checks are refused by finalize's requirements and accepted by remote-inventory build", () => {
    const opening = buildRemoteInventory(fetch(base())).receipt;
    const pages = fetch(base(), [], []);
    const { listing: _listing, ...bare } = pages;
    expect(() => buildRemoteInventory(bare, { opening })).not.toThrow();
    expect(() =>
      buildRemoteInventory(bare, { opening, requireListingChecks: true })
    ).toThrow("these pages do not carry the fetcher's listing checks");
  });

  test("glab's --include output is parsed: status, headers once each, then the body", () => {
    const parsed = parseIncludedResponse(
      new TextEncoder().encode(
        'HTTP/2.0 404 Not Found\r\nContent-Type: application/json\r\nX-Page: 1\r\n\r\n{"message":"404 Branch Not Found"}'
      )
    );
    expect(parsed?.status).toBe(404);
    expect(parsed?.headers.get("x-page")).toEqual(["1"]);
    expect(new TextDecoder().decode(parsed?.body)).toBe(
      '{"message":"404 Branch Not Found"}'
    );
    expect(parseIncludedResponse(new TextEncoder().encode("[]"))).toBeNull();
  });
});

describe("absence checks", () => {
  test("20. branch names are one path segment, with every dot encoded, and Git's rules come first", () => {
    expect(encodeBranchSegment("feat/a%b.é")).toBe("feat%2Fa%25b%2E%C3%A9");
    expect(() => encodeBranchSegment("feat/.hidden")).toThrow(
      "which Git rejects as a branch name"
    );
    const calls: string[] = [];
    const error = refusal(
      {
        branches: [branchRow("main", SHA.target, true)],
        mergeRequests: [mergeRequestRow(1, "feat/.hidden", "opened", null)],
      },
      calls
    );
    expect(error.message).toContain("which Git rejects as a branch name");
    expect(
      calls.some((endpoint) => endpoint.includes("/repository/branches/"))
    ).toBe(false);
  });

  test("only GitLab's own 404 confirms a branch gone", () => {
    const state = (answer: {
      body: unknown;
      status: number;
    }): FakeGitLabState => ({
      absent: { topic: answer },
      branches: [branchRow("main", SHA.target, true)],
      mergeRequests: [],
    });
    expect(
      fetch(
        state({ body: { message: "404 Branch Not Found" }, status: 404 }),
        [],
        ["topic"]
      ).absenceChecks?.map((check) => check.name)
    ).toEqual(["topic"]);
    for (const answer of [
      { body: { message: "404 Project Not Found" }, status: 404 },
      { body: { message: "boom" }, status: 500 },
    ]) {
      expect(refusal(state(answer), [], ["topic"]).message).toContain(
        "so its absence is not confirmed"
      );
    }
  });
});
