/** Regression tests for Linear schemas and the deterministic client adapter. */

import { assertEquals, assertRejects, assertThrows } from "jsr:@std/assert@1";
import { model } from "./linear.ts";
import { parseLinearError } from "npm:@linear/sdk@80.0.0";
import { buildLinearClient, type LinearSDKLike } from "./linear/client.ts";
import { deleteComment } from "./linear/methods.ts";

function sdk(overrides: Partial<LinearSDKLike> = {}): LinearSDKLike {
  const unsupported = (): never => {
    throw new Error("unexpected SDK call");
  };
  return {
    viewer: Promise.resolve({ id: "user-1", name: "Ada", email: "ada@test" }),
    createIssue: unsupported,
    issue: unsupported,
    updateIssue: unsupported,
    deleteIssue: unsupported,
    issues: unsupported,
    teams: unsupported,
    team: unsupported,
    project: unsupported,
    projects: unsupported,
    document: unsupported,
    workflowStates: unsupported,
    issueLabels: unsupported,
    createComment: unsupported,
    comment: unsupported,
    deleteComment: unsupported,
    ...overrides,
  } as LinearSDKLike;
}

function issueNode() {
  return {
    id: "issue-1",
    identifier: "ENG-42",
    title: "Ship it",
    description: undefined as unknown as string,
    url: "https://linear.test/ENG-42",
    priority: 2,
    state: Promise.resolve(undefined),
    team: Promise.resolve({ id: "team-1", name: "Engineering", key: "ENG" }),
    project: Promise.resolve(undefined),
    assignee: Promise.resolve(undefined),
    labels: () =>
      Promise.resolve({
        nodes: [{ id: "label-1", name: "Bug", color: "#f00" }],
      }),
    comments: () => Promise.reject(new Error("unexpected comments call")),
    attachments: () => Promise.reject(new Error("unexpected attachments call")),
  };
}

/** A one-page SDK connection over the given nodes. */
function page<T>(nodes: T[]) {
  return Promise.resolve({
    nodes,
    pageInfo: { hasNextPage: false, endCursor: "" },
    fetchNext: () => Promise.reject(new Error("unexpected next page")),
  });
}

function documentNode() {
  return {
    id: "document-1",
    slugId: "998cb1fe27f8",
    title: "Automated MS Foundations Video Transcript",
    content: "# Transcript\n\nHello",
    url:
      "https://linear.app/example/document/automated-ms-foundations-video-transcript-998cb1fe27f8",
    sortOrder: 4,
    createdAt: new Date("2026-08-24T12:00:00.000Z"),
    updatedAt: "2026-08-25T12:00:00.000Z",
    project: Promise.resolve({ id: "project-1", name: "Foundations" }),
  };
}

Deno.test("global arguments require an API key and preserve optional defaults", () => {
  assertEquals(
    model.globalArguments.parse({
      apiKey: "lin_api_key",
      defaultTeamId: "team-1",
      defaultProjectId: "project-1",
    }),
    {
      apiKey: "lin_api_key",
      defaultTeamId: "team-1",
      defaultProjectId: "project-1",
    },
  );
  assertThrows(() => model.globalArguments.parse({}));
});

Deno.test("issue method schemas enforce required identifiers and priority bounds", () => {
  assertThrows(() => model.methods.getIssue.arguments.parse({}));
  assertEquals(
    model.methods.updateIssue.arguments.parse({
      identifier: "ENG-42",
      priority: 0,
    }),
    { identifier: "ENG-42", priority: 0 },
  );
  assertThrows(() =>
    model.methods.updateIssue.arguments.parse({
      identifier: "ENG-42",
      priority: 5,
    })
  );
});

Deno.test("document methods accept URLs and require a project ID", () => {
  const url =
    "https://linear.app/example/document/automated-ms-foundations-video-transcript-998cb1fe27f8";
  assertEquals(model.methods.getDocument.arguments.parse({ idOrUrl: url }), {
    idOrUrl: url,
  });
  assertThrows(() =>
    model.methods.getDocument.arguments.parse({ idOrUrl: "" })
  );
  assertEquals(
    model.methods.listProjectResources.arguments.parse({
      projectId: "project-1",
    }),
    { projectId: "project-1" },
  );
  assertThrows(() =>
    model.methods.listProjectResources.arguments.parse({ projectId: "" })
  );
});

Deno.test("deleteIssue schema requires exact identity, team, and confirmation", () => {
  const input = {
    identifier: "ENG-42",
    expectedTeamKey: "ENG",
    confirm: "delete" as const,
  };
  assertEquals(model.methods.deleteIssue.arguments.parse(input), input);
  assertThrows(() =>
    model.methods.deleteIssue.arguments.parse({
      identifier: "ENG-42",
      expectedTeamKey: "ENG",
      confirm: "yes",
    })
  );
  assertThrows(() =>
    model.methods.deleteIssue.arguments.parse({
      identifier: "issue-uuid",
      expectedTeamKey: "ENG",
      confirm: "delete",
    })
  );
});

Deno.test("createMyIssue schema accepts its full deterministic payload", () => {
  const input = {
    title: "Ship it",
    description: "Details",
    priority: 4,
    projectId: "project-1",
    labels: "Bug, Urgent",
  };
  assertEquals(model.methods.createMyIssue.arguments.parse(input), input);
});

Deno.test("createIssue schema accepts sub-issue parent and estimate fields", () => {
  const input = {
    title: "Vertical slice: upload endpoint + UI",
    teamId: "team-1",
    parentId: "issue-epic-1",
    estimate: 2,
  };
  assertEquals(model.methods.createIssue.arguments.parse(input), input);
  // Unknown keys are stripped by the non-strict schema (swamp enforces
  // additionalProperties:false at the model boundary, not zod here).
  assertEquals(
    model.methods.createIssue.arguments.parse({ ...input, notAField: true }),
    input,
  );
});

Deno.test("client adapter forwards sub-issue parent and estimate to the SDK", async () => {
  let captured: Record<string, unknown> | undefined;
  const client = buildLinearClient(sdk({
    createIssue: (input) => {
      captured = input as unknown as Record<string, unknown>;
      return Promise.resolve({
        success: true,
        issue: Promise.resolve(issueNode()),
      });
    },
  }));

  const result = await client.createIssue({
    title: "Vertical slice",
    teamId: "team-1",
    parentId: "issue-epic-1",
    estimate: 2,
  });

  assertEquals(captured?.parentId, "issue-epic-1");
  assertEquals(captured?.estimate, 2);
  assertEquals(result.identifier, "ENG-42");
});

type FakeState = { id: string; name: string; type: string };

/** Fill `{name}` placeholders from props, as swamp's logger does. */
function render(msg: string, props: Record<string, unknown> = {}): string {
  return msg.replace(
    /\{(\w+)\}/g,
    (whole, key: string) => key in props ? String(props[key]) : whole,
  );
}

/**
 * A client whose teams list their workflow states over one or more pages (an
 * Error entry makes that page's fetch fail). It records each state lookup and
 * issueCreate, in order, and each issueCreate input.
 */
function backlogClient(
  pagesByTeam: Record<string, Array<FakeState[] | Error>> = {
    "team-1": [[
      { id: "t1-triage", name: "Triage", type: "triage" },
      { id: "t1-icebox", name: "Icebox", type: "backlog" },
      { id: "t1-todo", name: "Todo", type: "unstarted" },
      { id: "t1-backlog", name: "Backlog", type: "backlog" },
    ]],
    "team-2": [[
      { id: "t2-triage", name: "Triage", type: "triage" },
      { id: "t2-backlog", name: "Backlog", type: "backlog" },
    ]],
  },
) {
  const calls: string[] = [];
  const created: Array<Record<string, unknown>> = [];
  const logs: string[] = [];
  const connection = (
    pages: Array<FakeState[] | Error>,
    i: number,
  ): ReturnType<LinearSDKLike["workflowStates"]> => {
    const entry = pages[i];
    if (entry instanceof Error) return Promise.reject(entry);
    return Promise.resolve({
      nodes: entry.map((s) => ({ ...s, color: "#000" })),
      pageInfo: { hasNextPage: i < pages.length - 1, endCursor: `c${i}` },
      fetchNext: () => connection(pages, i + 1),
    });
  };
  const client = buildLinearClient(sdk({
    workflowStates: (opts) => {
      const teamId = (opts as { filter: { team: { id: { eq: string } } } })
        .filter.team.id.eq;
      calls.push(`states:${teamId}`);
      return connection(pagesByTeam[teamId] ?? [[]], 0);
    },
    createIssue: (input) => {
      calls.push("create");
      created.push(input as unknown as Record<string, unknown>);
      return Promise.resolve({
        success: true,
        issue: Promise.resolve(issueNode()),
      });
    },
  }));
  const context = {
    globalArgs: { apiKey: "k", defaultTeamId: "team-1" },
    logger: {
      info: (msg: string, props?: Record<string, unknown>) =>
        logs.push(render(msg, props)),
    },
    writeResource: (spec: string, instance: string) =>
      Promise.resolve({ spec, instance, data: {} }),
  };
  return { client, context, calls, created, logs };
}

Deno.test("createIssue and createMyIssue default to the target team's Backlog, not Icebox", async () => {
  const { createIssue, createMyIssue } = await import("./linear/methods.ts");
  const t = backlogClient();

  await createIssue(t.client, t.context, { title: "Secret title" });
  await createIssue(t.client, t.context, { title: "Other", teamId: "team-2" });
  await createMyIssue(t.client, t.context, { title: "Secret title" });

  assertEquals(t.created.map((c) => [c.teamId, c.stateId]), [
    ["team-1", "t1-backlog"],
    ["team-2", "t2-backlog"],
    ["team-1", "t1-backlog"],
  ]);
  // Logs name the resolved state, never the issue title.
  assertEquals(t.logs.some((l) => l.includes("Secret title")), false);
  assertEquals(t.logs.filter((l) => l.includes("t1-backlog")).length, 2);
  // Each create logs its completion by identifier.
  assertEquals(
    t.logs.filter((l) => l.startsWith("Created issue ENG-42")).length,
    3,
  );
});

Deno.test("the Backlog lookup reads every page of the team's states", async () => {
  // Regression: only the first page was read, so a backlog-type Icebox on
  // page one was used while the real Backlog sat on page two.
  const { createIssue } = await import("./linear/methods.ts");
  const t = backlogClient({
    "team-1": [
      [
        { id: "icebox", name: "Icebox", type: "backlog" },
        { id: "triage", name: "Triage", type: "triage" },
      ],
      [{ id: "backlog", name: "Backlog", type: "backlog" }],
    ],
  });

  await createIssue(t.client, t.context, { title: "A" });

  assertEquals(t.created.map((c) => c.stateId), ["backlog"]);
});

Deno.test("a failed state page fails before any issue is created", async () => {
  const { createIssue, createMyIssue } = await import("./linear/methods.ts");
  const t = backlogClient({
    "team-1": [
      [{ id: "icebox", name: "Icebox", type: "backlog" }],
      new Error("page two timed out"),
    ],
  });

  await assertRejects(
    () => createIssue(t.client, t.context, { title: "A" }),
    Error,
    "page two timed out",
  );
  await assertRejects(
    () => createMyIssue(t.client, t.context, { title: "B" }),
    Error,
    "page two timed out",
  );
  assertEquals(t.created, []);
});

Deno.test("a missing or ambiguous Backlog fails before any issue is created", async () => {
  const { createIssue, createMyIssue } = await import("./linear/methods.ts");
  const t = backlogClient({
    // Backlog-type states with other names do not count.
    "team-1": [[
      { id: "icebox", name: "Icebox", type: "backlog" },
      { id: "todo", name: "Todo", type: "backlog" },
      { id: "lower", name: "backlog", type: "backlog" },
    ]],
    // A state named Backlog of another type does not count.
    "team-2": [[{ id: "b", name: "Backlog", type: "unstarted" }]],
    "team-3": [
      [{ id: "b1", name: "Backlog", type: "backlog" }],
      [{ id: "b2", name: "Backlog", type: "backlog" }],
    ],
  });

  for (const teamId of ["team-1", "team-2"]) {
    await assertRejects(
      () => createIssue(t.client, t.context, { title: "A", teamId }),
      Error,
      "found 0",
    );
  }
  await assertRejects(
    () => createMyIssue(t.client, t.context, { title: "B" }),
    Error,
    "found 0",
  );
  await assertRejects(
    () => createIssue(t.client, t.context, { title: "C", teamId: "team-3" }),
    Error,
    "found 2",
  );
  assertEquals(t.created, []);
});

Deno.test("an explicit stateId wins without a lookup; an empty one is refused", async () => {
  const { createIssue, createMyIssue } = await import("./linear/methods.ts");
  const t = backlogClient();

  await createIssue(t.client, t.context, { title: "A", stateId: "t1-todo" });
  await createMyIssue(t.client, t.context, {
    title: "B",
    stateId: "t1-triage",
  });
  assertEquals(t.created.map((c) => c.stateId), ["t1-todo", "t1-triage"]);
  assertEquals(t.calls, ["create", "create"]);

  for (const stateId of ["", "  "]) {
    await assertRejects(
      () => createIssue(t.client, t.context, { title: "C", stateId }),
      Error,
      "stateId must not be empty",
    );
    await assertRejects(
      () => createMyIssue(t.client, t.context, { title: "D", stateId }),
      Error,
      "stateId must not be empty",
    );
  }
  assertEquals(t.calls, ["create", "create"]);
});

Deno.test("createEpic resolves each team's Backlog once, before creating anything", async () => {
  const { createEpic } = await import("./linear/methods.ts");
  const t = backlogClient();

  await createEpic(t.client, t.context, {
    parent: { title: "Epic" },
    children: [
      { title: "Inherits team-1" },
      { title: "Own team", teamId: "team-2" },
      { title: "Explicit", stateId: "t1-todo" },
      { title: "Inherits again" },
      { title: "Team-2 again", teamId: "team-2" },
    ],
  });

  assertEquals(t.calls, [
    "states:team-1",
    "states:team-2",
    "create",
    "create",
    "create",
    "create",
    "create",
    "create",
  ]);
  assertEquals(t.created.map((c) => [c.teamId, c.stateId]), [
    ["team-1", "t1-backlog"],
    ["team-1", "t1-backlog"],
    ["team-2", "t2-backlog"],
    ["team-1", "t1-todo"],
    ["team-1", "t1-backlog"],
    ["team-2", "t2-backlog"],
  ]);
});

Deno.test("createEpic creates no parent when a child's team has no Backlog", async () => {
  const { createEpic } = await import("./linear/methods.ts");
  const t = backlogClient({
    "team-1": [[{ id: "t1-backlog", name: "Backlog", type: "backlog" }]],
    "team-2": [[{ id: "t2-icebox", name: "Icebox", type: "backlog" }]],
  });

  await assertRejects(
    () =>
      createEpic(t.client, t.context, {
        parent: { title: "Epic" },
        children: [{ title: "Fine" }, { title: "Bad", teamId: "team-2" }],
      }),
    Error,
    "team-2",
  );
  await assertRejects(
    () =>
      createEpic(t.client, t.context, {
        parent: { title: "Epic" },
        children: [{ title: "Empty override", stateId: "" }],
      }),
    Error,
    "stateId must not be empty",
  );
  assertEquals(t.created, []);
});

Deno.test("createEpic schema accepts a parent and children with estimates", () => {
  const input = {
    parent: { title: "Epic: photo upload", teamId: "team-1", estimate: 8 },
    children: [
      { title: "Slice 1: upload endpoint + UI", estimate: 2 },
      { title: "Slice 2: thumbnail render + UI", estimate: 3 },
    ],
  };
  assertEquals(model.methods.createEpic.arguments.parse(input), input);
});

Deno.test("client creates a parent then links each child via parentId", async () => {
  const seen: Array<Record<string, unknown>> = [];
  let counter = 0;
  const client = buildLinearClient(sdk({
    workflowStates: () =>
      page([{
        id: "st-backlog",
        name: "Backlog",
        type: "backlog",
        color: "#000",
      }]),
    createIssue: (input) => {
      seen.push(input as unknown as Record<string, unknown>);
      counter += 1;
      const node = { ...issueNode(), id: `issue-${counter}` };
      return Promise.resolve({ success: true, issue: Promise.resolve(node) });
    },
  }));

  // Exercise the fan-out through the exported method so parentId wiring and
  // resource writes are both covered.
  const written: Array<{ spec: string; instance: string }> = [];
  const context = {
    globalArgs: { apiKey: "k" },
    logger: { info: () => {} },
    writeResource: (spec: string, instance: string) => {
      written.push({ spec, instance });
      return Promise.resolve({ spec, instance, data: {} });
    },
  };
  const { createEpic } = await import("./linear/methods.ts");
  const result = await createEpic(client, context, {
    parent: { title: "Epic", teamId: "team-1" },
    children: [{ title: "Child A" }, { title: "Child B" }],
  });

  // Parent created first with no parentId; both children carry the parent id.
  assertEquals(seen[0].parentId, undefined);
  assertEquals(seen[1].parentId, "issue-1");
  assertEquals(seen[2].parentId, "issue-1");
  // Children inherit the parent's teamId when they omit their own.
  assertEquals(seen[1].teamId, "team-1");
  assertEquals(result.dataHandles.length, 3);
  assertEquals(written.length, 3);
});

Deno.test("getIssue and listComments key resources by identifier, not by issue.id", async () => {
  // Regression: both used to writeResource(..., issue.id, ...), producing the
  // SAME data name ("<uuid>") for the issue and its comment thread, so the
  // thread write clobbered the issue. Consumers (the frink-linear-intake
  // workflow) also address them as issue-<identifier> / thread-<identifier>.
  // Assert the resource NAMES are identifier-based and distinct.
  const written: Array<{ spec: string; instance: string }> = [];
  const context = {
    globalArgs: { apiKey: "k" },
    logger: { info: () => {} },
    writeResource: (spec: string, instance: string) => {
      written.push({ spec, instance });
      return Promise.resolve({ spec, instance, data: {} });
    },
  };
  const node = {
    ...issueNode(),
    comments: () => page([]),
    attachments: () => page([]),
  };
  const client = buildLinearClient(sdk({ issue: () => Promise.resolve(node) }));
  const { getIssue, listComments } = await import("./linear/methods.ts");

  await getIssue(client, context, { identifier: "ENG-42" });
  await listComments(client, context, { identifier: "ENG-42" });

  // The issue's UUID is "issue-1"; its human identifier is "ENG-42".
  assertEquals(written[0], { spec: "issue", instance: "issue-ENG-42" });
  assertEquals(written[1], {
    spec: "commentThread",
    instance: "thread-ENG-42",
  });
  // Distinct names — no collision.
  assertEquals(written[0].instance === written[1].instance, false);
  // Never keyed by the raw UUID.
  assertEquals(written.some((w) => w.instance === "issue-1"), false);
});

Deno.test("client reports how many children were created before a failure", async () => {
  let counter = 0;
  const client = buildLinearClient(sdk({
    workflowStates: () =>
      page([{
        id: "st-backlog",
        name: "Backlog",
        type: "backlog",
        color: "#000",
      }]),
    createIssue: () => {
      counter += 1;
      if (counter === 3) {
        return Promise.reject(new Error("rate limited"));
      }
      const node = { ...issueNode(), id: `issue-${counter}` };
      return Promise.resolve({ success: true, issue: Promise.resolve(node) });
    },
  }));
  const context = {
    globalArgs: { apiKey: "k" },
    logger: { info: () => {} },
    writeResource: (spec: string, instance: string) =>
      Promise.resolve({ spec, instance, data: {} }),
  };
  const { createEpic } = await import("./linear/methods.ts");
  await assertRejects(
    () =>
      createEpic(client, context, {
        parent: { title: "Epic", teamId: "team-1" },
        children: [{ title: "A" }, { title: "B" }],
      }),
    Error,
    "1 child issue(s) were created before the failure",
  );
});

Deno.test("comment thread resource rejects count and comment type mismatches", () => {
  const thread = {
    issueId: "issue-1",
    identifier: "ENG-42",
    comments: [{
      id: "comment-1",
      body: "Done",
      authorName: "Ada",
      authorId: "user-1",
      isBot: false,
      createdAt: "2026-07-16T12:00:00.000Z",
    }],
    count: 1,
  };
  assertEquals(model.resources.commentThread.schema.parse(thread), thread);
  assertThrows(() =>
    model.resources.commentThread.schema.parse({ ...thread, count: "1" })
  );
  assertThrows(() =>
    model.resources.commentThread.schema.parse({
      ...thread,
      comments: [{ ...thread.comments[0], isBot: "false" }],
    })
  );
});

Deno.test("client adapter resolves viewer fields", async () => {
  assertEquals(await buildLinearClient(sdk()).getViewer(), {
    id: "user-1",
    name: "Ada",
    email: "ada@test",
  });
});

Deno.test("client adapter normalizes absent issue relations", async () => {
  const client = buildLinearClient(
    sdk({ issue: () => Promise.resolve(issueNode()) }),
  );
  assertEquals(await client.getIssue("ENG-42"), {
    id: "issue-1",
    identifier: "ENG-42",
    title: "Ship it",
    description: "",
    url: "https://linear.test/ENG-42",
    priority: 2,
    state: { id: "", name: "", type: "" },
    team: { id: "team-1", name: "Engineering", key: "ENG" },
    project: null,
    assignee: null,
    labels: [{ id: "label-1", name: "Bug", color: "#f00" }],
  });
});

Deno.test("client adapter builds nested issue filters and forwards pagination", async () => {
  let received: unknown;
  const client = buildLinearClient(sdk({
    issues: (options) => {
      received = options;
      return Promise.resolve({
        nodes: [],
        pageInfo: { hasNextPage: true, endCursor: "cursor-2" },
      });
    },
  }));
  const result = await client.listIssues(
    {
      teamId: "team-1",
      assigneeId: "user-1",
      stateType: "started",
      projectId: "project-1",
      labelName: "Bug",
    },
    25,
    "cursor-1",
  );
  assertEquals(received, {
    filter: {
      team: { id: { eq: "team-1" } },
      assignee: { id: { eq: "user-1" } },
      state: { type: { eq: "started" } },
      project: { id: { eq: "project-1" } },
      labels: { name: { eq: "Bug" } },
    },
    first: 25,
    after: "cursor-1",
  });
  assertEquals(result, {
    issues: [],
    pageInfo: { hasNextPage: true, endCursor: "cursor-2" },
  });
});

/**
 * A paginated SDK connection over the given pages, in order. An Error entry
 * makes that page's fetch fail.
 */
type FakePage<T> = {
  nodes: T[];
  pageInfo: { hasNextPage: boolean; endCursor: string };
  fetchNext: () => Promise<FakePage<T>>;
};

function pages<T>(...entries: Array<T[] | Error>): Promise<FakePage<T>> {
  const at = (i: number): Promise<FakePage<T>> => {
    const entry = entries[i];
    if (entry instanceof Error) return Promise.reject(entry);
    return Promise.resolve({
      nodes: entry,
      pageInfo: { hasNextPage: i < entries.length - 1, endCursor: `c${i}` },
      fetchNext: () => at(i + 1),
    });
  };
  return at(0);
}

Deno.test("client adapter reads every page of team-scoped and global projects", async () => {
  let teamRequested = "";
  const client = buildLinearClient(sdk({
    team: (id) => {
      teamRequested = id;
      return Promise.resolve({
        projects: () =>
          pages(
            [{ id: "p1", name: "Scoped", state: "started" }],
            [{ id: "p3", name: "Scoped later", state: "backlog" }],
          ),
      });
    },
    projects: () =>
      pages(
        [{ id: "p2", name: "Global", state: "planned" }],
        [{ id: "p4", name: "Global later", state: "completed" }],
      ),
  }));
  assertEquals(await client.listProjects("team-1"), [
    { id: "p1", name: "Scoped", state: "started" },
    { id: "p3", name: "Scoped later", state: "backlog" },
  ]);
  assertEquals(teamRequested, "team-1");
  assertEquals(await client.listProjects(), [
    { id: "p2", name: "Global", state: "planned" },
    { id: "p4", name: "Global later", state: "completed" },
  ]);
});

Deno.test("client adapter reads every page of teams and of the team's labels", async () => {
  let labelFilter: unknown;
  const client = buildLinearClient(sdk({
    teams: () =>
      pages(
        [{ id: "t1", name: "One", key: "ONE" }],
        [{ id: "t2", name: "Two", key: "TWO" }],
      ),
    issueLabels: (opts) => {
      labelFilter = opts.filter;
      return pages(
        [{ id: "l1", name: "Bug", color: "#f00" }],
        [{ id: "l2", name: "Marketing", color: "#0f0" }],
      );
    },
  }));
  assertEquals((await client.listTeams()).map((t) => t.key), ["ONE", "TWO"]);
  assertEquals((await client.listLabels("team-1")).map((l) => l.name), [
    "Bug",
    "Marketing",
  ]);
  // The team filter is unchanged.
  assertEquals(labelFilter, { team: { id: { eq: "team-1" } } });
});

Deno.test("a failed later page fails the list instead of returning a partial one", async () => {
  const failing = new Error("page two timed out");
  const client = buildLinearClient(sdk({
    teams: () => pages([{ id: "t1", name: "One", key: "ONE" }], failing),
    projects: () => pages([{ id: "p1", name: "P", state: "started" }], failing),
    issueLabels: () =>
      pages([{ id: "l1", name: "Bug", color: "#f00" }], failing),
  }));
  await assertRejects(() => client.listTeams(), Error, "page two timed out");
  await assertRejects(() => client.listProjects(), Error, "page two timed out");
  await assertRejects(
    () => client.listLabels("team-1"),
    Error,
    "page two timed out",
  );
});

Deno.test("listProjects keeps its name filter across pages", async () => {
  const written: string[] = [];
  const client = buildLinearClient(sdk({
    team: () =>
      Promise.resolve({
        projects: () =>
          pages(
            [{ id: "p1", name: "Marketing Suite Bugs", state: "backlog" }],
            [
              { id: "p2", name: "Payroll", state: "started" },
              { id: "p3", name: "Marketing Suite Wins", state: "backlog" },
            ],
          ),
      }),
  }));
  const { listProjects } = await import("./linear/methods.ts");
  await listProjects(client, {
    globalArgs: { apiKey: "k", defaultTeamId: "team-1" },
    logger: { info: () => {} },
    writeResource: (spec: string, instance: string) => {
      written.push(instance);
      return Promise.resolve({ spec, instance, data: {} });
    },
  }, { filter: "Marketing" });
  assertEquals(written, ["p1", "p3"]);
});

Deno.test("client adapter resolves a document URL to its slug ID", async () => {
  let requested = "";
  const client = buildLinearClient(sdk({
    document: (id) => {
      requested = id;
      return Promise.resolve(documentNode());
    },
  }));
  const document = await client.getDocument(
    "https://linear.app/example/document/automated-ms-foundations-video-transcript-998cb1fe27f8",
  );
  assertEquals(requested, "998cb1fe27f8");
  assertEquals(document, {
    id: "document-1",
    slugId: "998cb1fe27f8",
    title: "Automated MS Foundations Video Transcript",
    content: "# Transcript\n\nHello",
    url:
      "https://linear.app/example/document/automated-ms-foundations-video-transcript-998cb1fe27f8",
    sortOrder: 4,
    project: { id: "project-1", name: "Foundations" },
    createdAt: "2026-08-24T12:00:00.000Z",
    updatedAt: "2026-08-25T12:00:00.000Z",
  });
});

Deno.test("client adapter lists project documents and external links", async () => {
  const emptyNextPage = () => Promise.reject(new Error("unexpected next page"));
  const client = buildLinearClient(sdk({
    project: () =>
      Promise.resolve({
        id: "project-1",
        name: "Foundations",
        state: "started",
        documents: () =>
          Promise.resolve({
            nodes: [documentNode()],
            pageInfo: { hasNextPage: false, endCursor: "" },
            fetchNext: emptyNextPage,
          }),
        externalLinks: () =>
          Promise.resolve({
            nodes: [{
              id: "link-1",
              label: "Runbook",
              url: "https://example.test/runbook",
              sortOrder: 5,
              createdAt: "2026-08-24T13:00:00.000Z",
              updatedAt: new Date("2026-08-25T13:00:00.000Z"),
            }],
            pageInfo: { hasNextPage: false, endCursor: "" },
            fetchNext: emptyNextPage,
          }),
      }),
  }));

  const resources = await client.listProjectResources("project-1");
  assertEquals(resources.project, {
    id: "project-1",
    name: "Foundations",
    state: "started",
  });
  assertEquals(resources.documents[0].project, {
    id: "project-1",
    name: "Foundations",
  });
  assertEquals(resources.externalLinks, [{
    id: "link-1",
    label: "Runbook",
    url: "https://example.test/runbook",
    sortOrder: 5,
    project: { id: "project-1", name: "Foundations" },
    createdAt: "2026-08-24T13:00:00.000Z",
    updatedAt: "2026-08-25T13:00:00.000Z",
  }]);
});

Deno.test("client adapter paginates and deduplicates project resources", async () => {
  const secondDocument = {
    ...documentNode(),
    id: "document-2",
    slugId: "abcdef123456",
    title: "Second document",
  };
  const secondPage = {
    nodes: [documentNode(), secondDocument],
    pageInfo: { hasNextPage: false, endCursor: "" },
    fetchNext: () => Promise.reject(new Error("unexpected third page")),
  };
  const client = buildLinearClient(sdk({
    project: () =>
      Promise.resolve({
        id: "project-1",
        name: "Foundations",
        state: "started",
        documents: () =>
          Promise.resolve({
            nodes: [documentNode()],
            pageInfo: { hasNextPage: true, endCursor: "cursor-1" },
            fetchNext: () => Promise.resolve(secondPage),
          }),
        externalLinks: () =>
          Promise.resolve({
            nodes: [],
            pageInfo: { hasNextPage: false, endCursor: "" },
            fetchNext: () => Promise.reject(new Error("unexpected next page")),
          }),
      }),
  }));

  const resources = await client.listProjectResources("project-1");
  assertEquals(resources.documents.map((document) => document.id), [
    "document-1",
    "document-2",
  ]);
});

Deno.test("document methods write distinct document and link resources", async () => {
  const client = buildLinearClient(sdk({
    document: () => Promise.resolve(documentNode()),
    project: () =>
      Promise.resolve({
        id: "project-1",
        name: "Foundations",
        state: "started",
        documents: () =>
          Promise.resolve({
            nodes: [documentNode()],
            pageInfo: { hasNextPage: false, endCursor: "" },
            fetchNext: () => Promise.reject(new Error("unexpected next page")),
          }),
        externalLinks: () =>
          Promise.resolve({
            nodes: [{
              id: "link-1",
              label: "Runbook",
              url: "https://example.test/runbook",
              sortOrder: 5,
              createdAt: "2026-08-24T13:00:00.000Z",
              updatedAt: "2026-08-25T13:00:00.000Z",
            }],
            pageInfo: { hasNextPage: false, endCursor: "" },
            fetchNext: () => Promise.reject(new Error("unexpected next page")),
          }),
      }),
  }));
  const written: Array<{ spec: string; instance: string }> = [];
  const context = {
    globalArgs: { apiKey: "k" },
    logger: { info: () => {} },
    writeResource: (
      spec: string,
      instance: string,
      data: Record<string, unknown>,
    ) => {
      written.push({ spec, instance });
      return Promise.resolve({ spec, instance, data });
    },
  };
  const { getDocument, listProjectResources } = await import(
    "./linear/methods.ts"
  );

  await getDocument(client, context, { idOrUrl: "998cb1fe27f8" });
  await listProjectResources(client, context, { projectId: "project-1" });

  assertEquals(written, [
    { spec: "document", instance: "document-998cb1fe27f8" },
    { spec: "project", instance: "project-1" },
    { spec: "document", instance: "document-998cb1fe27f8" },
    { spec: "projectExternalLink", instance: "project-link-link-1" },
  ]);
});

Deno.test("client adapter sorts comments and resolves user and bot authors", async () => {
  const page = {
    nodes: [
      {
        id: "c2",
        body: "Bot reply",
        createdAt: "2026-07-16T12:01:00.000Z",
        botActor: { id: "bot-1", name: "Helper" },
      },
      {
        id: "c1",
        body: "First",
        createdAt: new Date("2026-07-16T12:00:00.000Z"),
        user: Promise.resolve({ id: "user-1", name: "Ada" }),
      },
    ],
    pageInfo: { hasNextPage: false, endCursor: "" },
    fetchNext: () => Promise.reject(new Error("unexpected next page")),
  };
  const node = { ...issueNode(), comments: () => Promise.resolve(page) };
  const client = buildLinearClient(sdk({ issue: () => Promise.resolve(node) }));
  assertEquals(await client.listComments("issue-1"), [
    {
      id: "c1",
      body: "First",
      authorName: "Ada",
      authorId: "user-1",
      isBot: false,
      createdAt: "2026-07-16T12:00:00.000Z",
    },
    {
      id: "c2",
      body: "Bot reply",
      authorName: "Helper",
      authorId: "bot-1",
      isBot: true,
      createdAt: "2026-07-16T12:01:00.000Z",
    },
  ]);
});

Deno.test("client adapter reports create and update response failures", async () => {
  const client = buildLinearClient(sdk({
    createIssue: () =>
      Promise.resolve({ success: false, issue: Promise.resolve(undefined) }),
    updateIssue: () =>
      Promise.resolve({ success: true, issue: Promise.resolve(undefined) }),
  }));
  await assertRejects(
    () => client.createIssue({ title: "Ship", teamId: "team-1" }),
    Error,
    "issueCreate returned success=false",
  );
  await assertRejects(
    () => client.updateIssue("issue-1", { title: "Renamed" }),
    Error,
    "issueUpdate returned no issue",
  );
});

Deno.test("deleteIssue verifies the live team before deleting and recording", async () => {
  let deletedId = "";
  const client = buildLinearClient(sdk({
    issue: () => Promise.resolve(issueNode()),
    deleteIssue: (id) => {
      deletedId = id;
      return Promise.resolve({ success: true });
    },
  }));
  const written: Array<{
    spec: string;
    instance: string;
    data: Record<string, unknown>;
  }> = [];
  const context = {
    globalArgs: { apiKey: "k" },
    logger: { info: () => {} },
    writeResource: (
      spec: string,
      instance: string,
      data: Record<string, unknown>,
    ) => {
      written.push({ spec, instance, data });
      return Promise.resolve({ spec, instance, data });
    },
  };
  const { deleteIssue } = await import("./linear/methods.ts");

  await assertRejects(
    () =>
      deleteIssue(client, context, {
        identifier: "ENG-42",
        expectedTeamKey: "OTHER",
        confirm: "delete",
      }),
    Error,
    "expected team OTHER, found ENG",
  );
  assertEquals(deletedId, "");
  assertEquals(written, []);

  const result = await deleteIssue(client, context, {
    identifier: "ENG-42",
    expectedTeamKey: "ENG",
    confirm: "delete",
  });
  assertEquals(deletedId, "issue-1");
  assertEquals(result.dataHandles.length, 1);
  assertEquals(written[0].spec, "issueDeletion");
  assertEquals(written[0].instance, "deletion-ENG-42");
  assertEquals(written[0].data.identifier, "ENG-42");
  assertEquals(written[0].data.teamKey, "ENG");
  assertEquals(written[0].data.deleted, true);
});

Deno.test("client adapter rejects an unsuccessful issue deletion", async () => {
  const client = buildLinearClient(sdk({
    deleteIssue: () => Promise.resolve({ success: false }),
  }));
  await assertRejects(
    () => client.deleteIssue("issue-1"),
    Error,
    "issueDelete returned success=false",
  );
});

Deno.test("deleteIssue replays matching evidence without another API mutation", async () => {
  const client = buildLinearClient(sdk());
  const evidence = {
    id: "issue-1",
    identifier: "ENG-42",
    title: "Ship it",
    teamKey: "ENG",
    deleted: true,
    deletedAt: "2026-08-21T12:00:00.000Z",
  };
  const written: Array<Record<string, unknown>> = [];
  const context = {
    globalArgs: { apiKey: "k" },
    logger: { info: () => {} },
    readResource: () => Promise.resolve(evidence),
    writeResource: (
      spec: string,
      instance: string,
      data: Record<string, unknown>,
    ) => {
      written.push(data);
      return Promise.resolve({ spec, instance, data });
    },
  };
  const { deleteIssue } = await import("./linear/methods.ts");

  const result = await deleteIssue(client, context, {
    identifier: "ENG-42",
    expectedTeamKey: "ENG",
    confirm: "delete",
  });

  assertEquals(result.dataHandles.length, 1);
  assertEquals(written, [evidence]);
  await assertRejects(
    () =>
      deleteIssue(client, {
        ...context,
        readResource: () => Promise.resolve({ ...evidence, teamKey: "OTHER" }),
      }, {
        identifier: "ENG-42",
        expectedTeamKey: "ENG",
        confirm: "delete",
      }),
    Error,
    "stored evidence does not match",
  );
});

Deno.test("client adapter reports failed and empty comment creation", async () => {
  const failed = buildLinearClient(sdk({
    createComment: () =>
      Promise.resolve({
        success: false,
        comment: Promise.resolve(undefined),
      }),
  }));
  await assertRejects(
    () => failed.createComment("issue-1", "Hello"),
    Error,
    "commentCreate returned success=false",
  );

  const empty = buildLinearClient(sdk({
    createComment: () =>
      Promise.resolve({
        success: true,
        comment: Promise.resolve(undefined),
      }),
  }));
  await assertRejects(
    () => empty.createComment("issue-1", "Hello"),
    Error,
    "commentCreate returned no comment",
  );
});

Deno.test("deleteComment refuses another author and records only confirmed own deletions", async () => {
  const commentId = "676b2ed6-486a-4589-8a48-a56b8072a13c";
  const args = model.methods.deleteComment.arguments.parse({ commentId });
  const createdAt = new Date("2026-07-16T12:00:00.000Z");
  let isMe = false;
  let success = false;
  const deleted: string[] = [];
  const client = buildLinearClient(sdk({
    comment: ({ id }) => {
      assertEquals(id, commentId);
      return Promise.resolve({
        id,
        body: "a".repeat(200) + "remaining text",
        createdAt,
        user: Promise.resolve({ name: "Ada", isMe }),
        issue: Promise.resolve({ identifier: "ENG-42" }),
      });
    },
    deleteComment: (id) => {
      deleted.push(id);
      return Promise.resolve({ success });
    },
  }));
  const written: string[] = [];
  const context = {
    globalArgs: { apiKey: "k" },
    logger: { info: () => {} },
    writeResource: () => {
      throw new Error("unexpected resource write");
    },
  };

  await assertRejects(
    () => deleteComment(client, context, args),
    Error,
    "the authenticated user is not the author",
  );
  assertEquals(deleted, []);

  isMe = true;
  await assertRejects(
    () => deleteComment(client, context, args),
    Error,
    "commentDelete returned success=false",
  );

  success = true;
  const { dataHandles } = await deleteComment(client, {
    ...context,
    writeResource: (spec, instance, data) => {
      written.push(spec);
      return Promise.resolve({ spec, instance, data });
    },
  }, args);
  assertEquals(deleted, [commentId, commentId]);
  assertEquals(written, ["deletedComment"]);
  assertEquals(dataHandles[0].instance, commentId);
  const { deletedAt, ...record } = model.resources.deletedComment.schema.parse(
    dataHandles[0].data,
  );
  assertEquals(record, {
    id: commentId,
    issueIdentifier: "ENG-42",
    authorName: "Ada",
    createdAt: "2026-07-16T12:00:00.000Z",
    bodyPreview: "a".repeat(200),
  });
  assertEquals(new Date(deletedAt).toISOString(), deletedAt);
});

// ── getIssue detail, uploads, id alias ────────────────────────────────

const UPLOAD_CSV = "https://uploads.linear.app/org/aaa/bbb";
const UPLOAD_MOV = "https://uploads.linear.app/org/ccc/ddd";
const UPLOAD_PNG = "https://uploads.linear.app/org/eee/fff";

function detailNode() {
  return {
    ...issueNode(),
    description:
      `See [Empty Projects.csv](<${UPLOAD_CSV}>) and {braces}.\n![image.png](${UPLOAD_PNG})`,
    comments: () =>
      page([
        {
          id: "c2",
          body: `Video: [IMG_2009.mov](${UPLOAD_MOV})\nsecond line`,
          createdAt: "2026-12-02T00:00:00.000Z",
          user: Promise.resolve({ id: "u2", name: "Bo" }),
        },
        {
          id: "c1",
          body: `Same csv again ${UPLOAD_CSV}`,
          createdAt: new Date("2026-12-01T00:00:00.000Z"),
          user: Promise.resolve({ id: "u1", name: "Al" }),
        },
      ]),
    attachments: () =>
      page([
        {
          id: "a1",
          title: "Zendesk ticket 99",
          url: "https://companycam.zendesk.com/tickets/99",
          sourceType: "zendesk",
          createdAt: "2026-12-01T00:00:00.000Z",
        },
        {
          id: "a2",
          title: "IMG_2009.mov",
          url: UPLOAD_MOV,
          createdAt: "2026-12-01T00:00:00.000Z",
        },
      ]),
  };
}

function recordingContext() {
  const written: Array<
    { spec: string; instance: string; data: Record<string, unknown> }
  > = [];
  const logged: string[] = [];
  return {
    written,
    logged,
    context: {
      globalArgs: { apiKey: "lin_api_secret" },
      definition: { name: "my-linear" },
      logger: {
        info: (msg: string, props?: Record<string, unknown>) =>
          logged.push(render(msg, props)),
      },
      writeResource: (
        spec: string,
        instance: string,
        data: Record<string, unknown>,
      ) => {
        written.push({ spec, instance, data });
        return Promise.resolve({ spec, instance, data });
      },
    },
  };
}

Deno.test("getIssue records comments, attachments, and deduplicated uploads, and logs a summary", async () => {
  const client = buildLinearClient(
    sdk({ issue: () => Promise.resolve(detailNode()) }),
  );
  const { getIssue } = await import("./linear/methods.ts");
  const { written, logged, context } = recordingContext();

  await getIssue(client, context, { identifier: "ENG-42" });

  const data = written[0].data as {
    comments: Array<{ id: string; authorName: string }>;
    attachments: Array<{ sourceType: string }>;
    uploads: Array<{ name: string; url: string; source: string }>;
    commentCount: number;
  };
  assertEquals(written[0].instance, "issue-ENG-42");
  model.resources.issue.schema.parse(data);
  assertEquals(data.commentCount, 2);
  assertEquals(data.comments.map((c) => c.authorName), ["Al", "Bo"]);
  assertEquals(data.attachments.map((a) => a.sourceType), ["zendesk", ""]);
  // First mention wins; the Zendesk link is not an upload.
  assertEquals(data.uploads, [
    { name: "Empty Projects.csv", url: UPLOAD_CSV, source: "description" },
    { name: "image.png", url: UPLOAD_PNG, source: "description" },
    { name: "IMG_2009.mov", url: UPLOAD_MOV, source: "comment:c2" },
  ]);
  const text = logged.join("\n");
  assertEquals(text.includes("Bo: Video: [IMG_2009.mov]"), true);
  assertEquals(text.includes("⏎ second line"), true);
  // Issue text goes in as a placeholder value, so its braces stay literal
  // instead of being read as a template.
  assertEquals(text.includes("{braces}"), true);
  assertEquals(text.includes("{{braces}}"), false);
  assertEquals(
    text.includes(
      "downloadIssueUploads --input identifier=ENG-42 --input directory=<dir>",
    ),
    true,
  );
  assertEquals(text.includes('name == "issue-ENG-42"'), true);
});

Deno.test("getIssue, listComments, and downloadIssueUploads accept id as an alias", () => {
  assertEquals(model.methods.getIssue.arguments.parse({ id: "SE-301" }), {
    id: "SE-301",
  });
  assertEquals(model.methods.listComments.arguments.parse({ id: "SE-301" }), {
    id: "SE-301",
  });
  const err = assertThrows(() => model.methods.getIssue.arguments.parse({}));
  assertEquals(String(err).includes("identifier=SE-123"), true);
  assertThrows(() =>
    model.methods.downloadIssueUploads.arguments.parse({ id: "SE-301" })
  );
});

Deno.test("downloadIssueUploads saves files with mode 600 and sends the key only to Linear", async () => {
  const client = buildLinearClient(
    sdk({ issue: () => Promise.resolve(detailNode()) }),
  );
  const { downloadIssueUploads } = await import("./linear/methods.ts");
  const { written, context } = recordingContext();
  const dir = await Deno.makeTempDir();
  const requests: Array<{ url: string; auth: string }> = [];
  const fetchImpl = (
    url: string,
    init: { headers: Record<string, string> },
  ) => {
    requests.push({ url, auth: init.headers.Authorization });
    return Promise.resolve(
      new Response(`body of ${url}`, {
        headers: { "content-type": "text/csv" },
      }),
    );
  };
  try {
    await downloadIssueUploads(
      client,
      context,
      { identifier: "ENG-42", directory: `${dir}/SE-42` },
      fetchImpl,
    );
    assertEquals(requests.map((r) => r.url), [
      UPLOAD_CSV,
      UPLOAD_PNG,
      UPLOAD_MOV,
    ]);
    assertEquals(requests.every((r) => r.auth === "lin_api_secret"), true);
    const record = written[0];
    assertEquals(record.instance, "uploads-ENG-42");
    model.resources.issueUploads.schema.parse(record.data);
    const files = record.data.files as Array<{ path: string; size: number }>;
    assertEquals(files.map((f) => f.path), [
      `${dir}/SE-42/Empty Projects.csv`,
      `${dir}/SE-42/image.png`,
      `${dir}/SE-42/IMG_2009.mov`,
    ]);
    for (const f of files) {
      const info = await Deno.stat(f.path);
      assertEquals(info.mode! & 0o777, 0o600);
      assertEquals(info.size, f.size);
      assertEquals(f.size > 0, true);
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("downloadIssueUploads records a failed download and then fails the run", async () => {
  const client = buildLinearClient(
    sdk({ issue: () => Promise.resolve(detailNode()) }),
  );
  const { downloadIssueUploads } = await import("./linear/methods.ts");
  const { written, context } = recordingContext();
  const dir = await Deno.makeTempDir();
  const fetchImpl = (url: string) =>
    Promise.resolve(
      url === UPLOAD_PNG
        ? new Response("nope", { status: 403 })
        : new Response("ok"),
    );
  try {
    await assertRejects(
      () =>
        downloadIssueUploads(
          client,
          context,
          { identifier: "ENG-42", directory: dir },
          fetchImpl,
        ),
      Error,
      "image.png (HTTP 403)",
    );
    assertEquals((written[0].data.files as unknown[]).length, 2);
    assertEquals(
      (written[0].data.failed as Array<{ url: string }>)[0].url,
      UPLOAD_PNG,
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("safeFileName strips paths and deduplicates case-insensitively", async () => {
  const { safeFileName } = await import("./linear/methods.ts");
  const taken = new Set<string>();
  assertEquals(safeFileName("../../etc/passwd", taken), "passwd");
  assertEquals(safeFileName("report.csv", taken), "report.csv");
  assertEquals(safeFileName("REPORT.csv", taken), "REPORT-2.csv");
  assertEquals(safeFileName(".hidden", taken), "hidden");
  assertEquals(safeFileName("", taken), "upload");
});

/** Context with a recording, placeholder-filling logger. */
function loggingContext(globalArgs: Record<string, string> = {
  apiKey: "k",
  defaultTeamId: "team-1",
}) {
  const logs: string[] = [];
  return {
    logs,
    context: {
      globalArgs: globalArgs as { apiKey: string; defaultTeamId?: string },
      logger: {
        info: (msg: string, props?: Record<string, unknown>) =>
          logs.push(render(msg, props)),
      },
      writeResource: (spec: string, instance: string) =>
        Promise.resolve({ spec, instance, data: {} }),
    },
  };
}

Deno.test("createMyIssue and addLabels find labels on a later page", async () => {
  const seen: Array<Record<string, unknown>> = [];
  const client = buildLinearClient(sdk({
    workflowStates: () =>
      pages([{ id: "b", name: "Backlog", type: "backlog", color: "#000" }]),
    issueLabels: () =>
      pages(
        [{ id: "l1", name: "Bug", color: "#f00" }],
        [{ id: "l2", name: "Marketing", color: "#0f0" }],
      ),
    issue: () => Promise.resolve(issueNode()),
    createIssue: (input) => {
      seen.push(input as unknown as Record<string, unknown>);
      return Promise.resolve({
        success: true,
        issue: Promise.resolve(issueNode()),
      });
    },
    updateIssue: (_id, input) => {
      seen.push(input as unknown as Record<string, unknown>);
      return Promise.resolve({
        success: true,
        issue: Promise.resolve(issueNode()),
      });
    },
  }));
  const { createMyIssue, addLabels } = await import("./linear/methods.ts");
  const { context } = loggingContext();

  await createMyIssue(client, context, { title: "T", labels: "marketing" });
  await addLabels(client, context, {
    identifier: "ENG-42",
    labels: "Marketing",
  });

  assertEquals(seen[0].labelIds, ["l2"]);
  // addLabels keeps the issue's existing label and adds the later-page one.
  assertEquals(seen[1].labelIds, ["label-1", "l2"]);
});

Deno.test("mutating methods log entry and completion without titles, descriptions, or bodies", async () => {
  const client = buildLinearClient(sdk({
    issue: () => Promise.resolve({ ...issueNode(), comments: () => page([]) }),
    updateIssue: () =>
      Promise.resolve({
        success: true,
        issue: Promise.resolve(issueNode()),
      }),
    issueLabels: () => pages([{ id: "l2", name: "Bug", color: "#f00" }]),
    createComment: () =>
      Promise.resolve({
        success: true,
        comment: Promise.resolve({
          id: "comment-9",
          body: "Secret body",
          createdAt: new Date("2026-12-22T00:00:00Z"),
          user: Promise.resolve({ id: "u", name: "Ada", isMe: true }),
          botActor: undefined,
        }),
      }),
  }));
  const { updateIssue, addLabels, createComment } = await import(
    "./linear/methods.ts"
  );
  const { context, logs } = loggingContext();

  await updateIssue(client, context, {
    identifier: "ENG-42",
    title: "Secret title",
    description: "Secret description",
  });
  await addLabels(client, context, { identifier: "ENG-42", labels: "Bug" });
  await createComment(client, context, {
    identifier: "ENG-42",
    body: "Secret body",
  });

  assertEquals(logs, [
    "Updating issue ENG-42 fields title, description",
    "Updated issue ENG-42 fields title, description",
    "Adding labels Bug to issue ENG-42",
    "Issue ENG-42 now has 1 label(s)",
    "Posting comment on issue ENG-42",
    "Created comment comment-9 on issue ENG-42",
  ]);
});

Deno.test("pre-flight checks cover every method swamp runs them for", async () => {
  const { PREFLIGHT_METHODS } = await import("./linear.ts");
  // swamp skips checks for methods named like reads and lists.
  const expected = Object.keys(model.methods)
    .filter((m) => !/^(get|read|describe|show|list|search|find)/i.test(m))
    .sort();
  assertEquals([...PREFLIGHT_METHODS].sort(), expected);

  const checks = model.checks;
  assertEquals(checks["linear-api-key"].labels, ["policy"]);
  assertEquals(checks["linear-api-key"].appliesTo, PREFLIGHT_METHODS);
  assertEquals(checks["linear-authenticated"].labels, ["live"]);
  assertEquals(checks["linear-authenticated"].appliesTo, PREFLIGHT_METHODS);
  assertEquals(checks["linear-default-team"].labels, ["policy"]);
  assertEquals(checks["linear-default-team"].appliesTo, [
    "createMyIssue",
    "addLabels",
  ]);
});

Deno.test("policy checks fail on a blank key or a missing default team", async () => {
  const checks = model.checks;
  const run = (name: keyof typeof checks, globalArgs: Record<string, string>) =>
    checks[name].execute({
      globalArgs: globalArgs as { apiKey: string; defaultTeamId?: string },
    });

  assertEquals(
    (await run("linear-api-key", { apiKey: "lin_api_x" })).pass,
    true,
  );
  assertEquals((await run("linear-api-key", { apiKey: "  " })).pass, false);
  assertEquals(
    (await run("linear-default-team", { apiKey: "k", defaultTeamId: "t" }))
      .pass,
    true,
  );
  assertEquals(
    (await run("linear-default-team", { apiKey: "k" })).pass,
    false,
  );
  assertEquals(
    (await run("linear-default-team", { apiKey: "k", defaultTeamId: " " }))
      .pass,
    false,
  );
});

Deno.test("the live check passes when Linear accepts the key", async () => {
  const { checkAuthenticated } = await import("./linear/methods.ts");
  assertEquals(
    await checkAuthenticated(buildLinearClient(sdk()), "key"),
    { pass: true },
  );
});

/**
 * Build an error the way @linear/sdk does from a failed request. The raw
 * shape is what Linear sends; the SDK's declared input type is narrower.
 */
const linearError = (raw: unknown) =>
  parseLinearError(raw as Parameters<typeof parseLinearError>[0]);

Deno.test("the live check calls a key rejected only when Linear proves it", async () => {
  const { checkAuthenticated } = await import("./linear/methods.ts");
  const key = "lin_api_secret123";
  // Errors built the way @linear/sdk builds them from a failed request.
  const cases: Array<[string, unknown, string]> = [
    [
      "HTTP 401",
      linearError({
        message: `GraphQL Error (Code: 401): ${key} is not valid`,
        response: { status: 401 },
      }),
      "Linear rejected the API key (HTTP 401): GraphQL Error (Code: 401): [REDACTED] is not valid",
    ],
    [
      "authentication-typed GraphQL error",
      linearError({
        response: {
          status: 400,
          errors: [{
            message: "Authentication required, not authenticated",
            extensions: { type: "authentication error" },
          }],
        },
      }),
      "Linear rejected the API key (HTTP 400): Authentication required, not authenticated",
    ],
    [
      "403",
      linearError({ message: "Forbidden", response: { status: 403 } }),
      "Linear accepted the request but denied access (HTTP 403); check the key's permissions: Forbidden",
    ],
    [
      "429",
      linearError({ message: "Too many", response: { status: 429 } }),
      "Linear rate-limited the check (HTTP 429); the key was not verified, retry later: Too many",
    ],
    [
      "500",
      linearError({ message: "Oops", response: { status: 500 } }),
      "Linear returned a server error (HTTP 500); the key was not verified, retry later: Oops",
    ],
    [
      "503",
      linearError({ message: "Unavailable", response: { status: 503 } }),
      "Linear returned a server error (HTTP 503); the key was not verified, retry later: Unavailable",
    ],
    [
      "network failure",
      linearError(new TypeError("fetch failed")),
      "Could not get a response from Linear (network error or timeout); the key was not verified: Fetch failed",
    ],
    [
      // The SDK types any other 4xx as an authentication error; that is a
      // guess, so it must not be reported as a rejected key.
      "plain 400",
      linearError({ message: "Bad request", response: { status: 400 } }),
      "The Linear check failed for an unrecognized reason (HTTP 400); the key was not verified: Bad request",
    ],
    [
      "non-Linear error carrying another token",
      new Error("boom lin_oauth_abcDEF123 and lin_api_secret123"),
      "Could not get a response from Linear (network error or timeout); the key was not verified: boom [REDACTED] and [REDACTED]",
    ],
  ];

  for (const [name, error, expected] of cases) {
    const client = buildLinearClient(sdk({
      get viewer() {
        return Promise.reject(error);
      },
    }));
    const result = await checkAuthenticated(client, key);
    assertEquals(result, { pass: false, errors: [expected] }, name);
    assertEquals(JSON.stringify(result).includes("secret123"), false, name);
  }
});

Deno.test("read and list methods log with placeholders and name filters, not values", async () => {
  const client = buildLinearClient(sdk({
    viewer: Promise.resolve({ id: "user-1", name: "Ada", email: "ada@test" }),
    issues: () => page([]),
    issueLabels: () => pages([{ id: "l1", name: "Bug", color: "#f00" }]),
    teams: () => pages([{ id: "t1", name: "One", key: "ONE" }]),
    team: () =>
      Promise.resolve({
        projects: () => pages([{ id: "p1", name: "P", state: "started" }]),
      }),
    workflowStates: () =>
      pages([{ id: "s", name: "Backlog", type: "backlog", color: "#000" }]),
  }));
  const methods = await import("./linear/methods.ts");
  const raw: string[] = [];
  const { context, logs } = loggingContext();
  const recording = {
    ...context,
    logger: {
      info: (msg: string, props?: Record<string, unknown>) => {
        raw.push(msg);
        context.logger.info(msg, props);
      },
    },
  };

  await methods.listIssues(client, recording, {
    assignedToMe: true,
    labelName: "Secret label",
    projectId: "project-secret",
  });
  await methods.listLabels(client, recording, {});
  await methods.listTeams(client, recording);
  await methods.listProjects(client, recording, {});
  await methods.listStates(client, recording, {});

  assertEquals(logs.slice(0, 2), [
    "Listing issues filtered by teamId, assigneeId, projectId, labelName",
    "Listed 0 issue(s)",
  ]);
  assertEquals(logs.includes("Listed 1 label(s) for team team-1"), true);
  assertEquals(logs.includes("Listed 1 team(s)"), true);
  assertEquals(logs.includes("Listing projects for team team-1"), true);
  assertEquals(logs.includes("Listed 1 project(s)"), true);
  assertEquals(
    logs.includes("Listed 1 workflow state(s) for team team-1"),
    true,
  );
  // No filter value reaches the log, and no message is built by
  // interpolation (each is a fixed template).
  assertEquals(
    logs.some((l) => /Secret label|project-secret|user-1/.test(l)),
    false,
  );
  assertEquals(raw.every((m) => !/team-1|Secret|ENG-/.test(m)), true);
});
