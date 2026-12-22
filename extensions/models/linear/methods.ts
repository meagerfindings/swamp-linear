/**
 * Method implementations for the Linear swamp model.
 *
 * Each exported function receives a {@link LinearClient}, a swamp
 * {@link MethodContext}, and method-specific arguments. Returns a
 * {@link MethodResult} containing data handles for all written resources.
 * @module
 */

import type {
  IssueData,
  IssueDetailData,
  IssueFilter,
  LinearClient,
  UploadRef,
} from "./client.ts";
import { hostOf, LINEAR_UPLOADS_HOST } from "./client.ts";

/** Global arguments available to all methods. */
export interface GlobalArgs {
  apiKey: string;
  defaultTeamId?: string;
  defaultProjectId?: string;
}

/** Opaque handle returned by `context.writeResource`. */
export interface DataHandle {
  spec: string;
  instance: string;
  data: Record<string, unknown>;
}

/** Swamp method execution context. */
export interface MethodContext {
  globalArgs: GlobalArgs;
  /** swamp fills `{name}` placeholders in a message from `props`. */
  logger: {
    info: (msg: string, props?: Record<string, unknown>) => void;
    warning?: (msg: string, props?: Record<string, unknown>) => void;
  };
  definition?: { name: string };
  repoDir?: string;
  readResource?: (
    instance: string,
  ) => Promise<Record<string, unknown> | null>;
  writeResource: (
    spec: string,
    instance: string,
    data: Record<string, unknown>,
  ) => Promise<DataHandle>;
}

/** Return type for all method implementations. */
export interface MethodResult {
  dataHandles: DataHandle[];
}

/** Map an {@link IssueData} to the flat resource shape for `writeResource`. */
function issueResourceData(
  issue: Awaited<ReturnType<LinearClient["getIssue"]>>,
): Record<string, unknown> {
  return {
    id: issue.id,
    identifier: issue.identifier,
    title: issue.title,
    description: issue.description,
    url: issue.url,
    priority: issue.priority,
    stateId: issue.state?.id ?? "",
    stateName: issue.state?.name ?? "",
    stateType: issue.state?.type ?? "",
    teamId: issue.team?.id ?? "",
    teamKey: issue.team?.key ?? "",
    projectId: issue.project?.id ?? "",
    projectName: issue.project?.name ?? "",
    assigneeId: issue.assignee?.id ?? "",
    assigneeName: issue.assignee?.name ?? "",
    labelNames: issue.labels.map((l) => l.name).join(", "),
    syncedAt: new Date().toISOString(),
  };
}

/** Build the flat `commentThread` resource shape for `writeResource`. */
function commentThreadResourceData(
  issueId: string,
  identifier: string,
  comments: Awaited<ReturnType<LinearClient["listComments"]>>,
): Record<string, unknown> {
  return {
    issueId,
    identifier,
    comments: comments.map((c) => ({
      id: c.id,
      body: c.body,
      authorName: c.authorName,
      authorId: c.authorId,
      isBot: c.isBot,
      createdAt: c.createdAt,
    })),
    count: comments.length,
  };
}

/** Map a Linear document to the flat `document` resource shape. */
function documentResourceData(
  document: Awaited<ReturnType<LinearClient["getDocument"]>>,
): Record<string, unknown> {
  return {
    id: document.id,
    slugId: document.slugId,
    title: document.title,
    content: document.content,
    url: document.url,
    sortOrder: document.sortOrder,
    projectId: document.project?.id ?? "",
    projectName: document.project?.name ?? "",
    createdAt: document.createdAt,
    updatedAt: document.updatedAt,
    syncedAt: new Date().toISOString(),
  };
}

/**
 * The ID of the team's workflow state named exactly "Backlog" with type
 * `backlog`. New issues default to it so they never fall into Triage or the
 * team's default state. Every page of the team's states is read; a failed
 * page, or anything but exactly one match, fails before any issue is created.
 */
async function backlogStateId(
  client: LinearClient,
  teamId: string,
): Promise<string> {
  const matches = (await client.listStates(teamId)).filter((s) =>
    s.type === "backlog" && s.name === "Backlog"
  );
  if (matches.length !== 1) {
    throw new Error(
      `Expected exactly one workflow state named "Backlog" of type backlog ` +
        `in team ${teamId}, found ${matches.length}; pass stateId explicitly`,
    );
  }
  return matches[0].id;
}

/**
 * Resolve the state for one new issue: a given `stateId` as is, otherwise the
 * team's Backlog. `cache` lets several issues share one lookup per team.
 */
async function resolveStateId(
  client: LinearClient,
  teamId: string,
  stateId: string | undefined,
  cache: Map<string, Promise<string>> = new Map(),
): Promise<string> {
  if (stateId !== undefined) {
    if (!stateId.trim()) {
      throw new Error(
        "stateId must not be empty; omit it to use the team's Backlog",
      );
    }
    return stateId;
  }
  if (!cache.has(teamId)) cache.set(teamId, backlogStateId(client, teamId));
  return await cache.get(teamId)!;
}

/** Result of a swamp pre-flight check. */
export interface CheckResult {
  pass: boolean;
  errors?: string[];
}

/** Policy check: a non-blank Linear API key is configured. */
export function checkApiKey(globalArgs: GlobalArgs): CheckResult {
  return globalArgs.apiKey?.trim() ? { pass: true } : {
    pass: false,
    errors: ["apiKey is empty; reference the Linear API key from a vault"],
  };
}

/** Policy check: `defaultTeamId` is configured, for methods that need it. */
export function checkDefaultTeam(globalArgs: GlobalArgs): CheckResult {
  return globalArgs.defaultTeamId?.trim() ? { pass: true } : {
    pass: false,
    errors: [
      "defaultTeamId is not configured; createMyIssue and addLabels need it",
    ],
  };
}

/**
 * The fields of a `@linear/sdk` LinearError this check reads. The SDK sets
 * `status` only when Linear answered, and types each GraphQL error from the
 * `extensions.type` Linear sent.
 */
interface LinearErrorLike {
  status?: number;
  errors?: Array<{ type?: string }>;
}

/** Why the live check could not confirm the key. */
export type AuthFailure =
  | "rejected"
  | "forbidden"
  | "rate-limited"
  | "server-error"
  | "no-response"
  | "unrecognized";

/**
 * Classify a failed viewer request. Only HTTP 401, or a GraphQL error Linear
 * itself typed as an authentication error, proves the key was rejected. The
 * SDK labels every other 4xx an authentication error too, so its own `type`
 * is not used for that.
 */
export function classifyAuthFailure(err: unknown): AuthFailure {
  const { status, errors } = (err ?? {}) as LinearErrorLike;
  const graphqlType = errors?.[0]?.type;
  if (status === 401 || graphqlType === "AuthenticationError") {
    return "rejected";
  }
  if (status === 403 || graphqlType === "Forbidden") return "forbidden";
  if (status === 429 || graphqlType === "Ratelimited") return "rate-limited";
  if (status !== undefined && status >= 500) return "server-error";
  if (status === undefined && !errors?.length) return "no-response";
  return "unrecognized";
}

/** Remove the API key, and any Linear token, from text shown to the user. */
export function redactSecrets(text: string, apiKey: string): string {
  const withoutKey = apiKey.trim()
    ? text.split(apiKey).join("[REDACTED]")
    : text;
  return withoutKey.replace(/lin_(api|oauth)_[A-Za-z0-9]+/g, "[REDACTED]");
}

/**
 * Live check: the API key authenticates with Linear. Only a proven
 * authentication rejection is reported as a bad key; rate limits, server
 * errors, and failures to reach Linear say the key was not verified. Secrets
 * are redacted from every message.
 */
export async function checkAuthenticated(
  client: LinearClient,
  apiKey: string,
): Promise<CheckResult> {
  try {
    await client.getViewer();
    return { pass: true };
  } catch (err) {
    const status = (err as LinearErrorLike | null)?.status;
    const http = status === undefined ? "no HTTP response" : `HTTP ${status}`;
    const detail = redactSecrets(
      err instanceof Error ? err.message : String(err),
      apiKey,
    );
    const reason = {
      "rejected": `Linear rejected the API key (${http})`,
      "forbidden":
        `Linear accepted the request but denied access (${http}); check the key's permissions`,
      "rate-limited":
        `Linear rate-limited the check (${http}); the key was not verified, retry later`,
      "server-error":
        `Linear returned a server error (${http}); the key was not verified, retry later`,
      "no-response":
        "Could not get a response from Linear (network error or timeout); the key was not verified",
      "unrecognized":
        `The Linear check failed for an unrecognized reason (${http}); the key was not verified`,
    }[classifyAuthFailure(err)];
    return { pass: false, errors: [`${reason}: ${detail}`] };
  }
}

/** Log a created issue by identifier and state, never by its title. */
function logCreatedIssue(context: MethodContext, issue: IssueData): void {
  context.logger.info(
    "Created issue {identifier} in state {stateName} ({stateId})",
    {
      identifier: issue.identifier,
      stateName: issue.state?.name ?? "",
      stateId: issue.state?.id ?? "",
    },
  );
}

/** Resolve the authenticated user's ID, name, and email. */
export async function getViewer(
  client: LinearClient,
  context: MethodContext,
): Promise<MethodResult> {
  context.logger.info("Resolving authenticated viewer");
  const viewer = await client.getViewer();
  const handle = await context.writeResource("viewer", "me", {
    id: viewer.id,
    name: viewer.name,
    email: viewer.email,
    syncedAt: new Date().toISOString(),
  });
  context.logger.info("Resolved authenticated viewer {viewerId}", {
    viewerId: viewer.id,
  });
  return { dataHandles: [handle] };
}

/** Create an issue auto-assigned to the authenticated user. */
export async function createMyIssue(
  client: LinearClient,
  context: MethodContext,
  args: {
    title: string;
    description?: string;
    priority?: number;
    projectId?: string;
    labels?: string;
    stateId?: string;
  },
): Promise<MethodResult> {
  const teamId = context.globalArgs.defaultTeamId;
  if (!teamId) {
    throw new Error("defaultTeamId is required for createMyIssue");
  }
  const stateId = await resolveStateId(client, teamId, args.stateId);

  const viewer = await client.getViewer();
  context.logger.info(
    "Creating issue in team {teamId} with state {stateId}, assigned to the authenticated user",
    { teamId, stateId },
  );

  const projectId = args.projectId || context.globalArgs.defaultProjectId ||
    undefined;

  let labelIds: string[] | undefined;
  if (args.labels) {
    const labelNames = args.labels.split(",").map((s) => s.trim());
    const allLabels = await client.listLabels(teamId);
    labelIds = [];
    for (const name of labelNames) {
      const found = allLabels.find(
        (l) => l.name.toLowerCase() === name.toLowerCase(),
      );
      if (!found) {
        throw new Error(
          `Label "${name}" not found in team. Available: ${
            allLabels.map((l) => l.name).join(", ")
          }`,
        );
      }
      labelIds.push(found.id);
    }
  }

  const issue = await client.createIssue({
    title: args.title,
    description: args.description,
    teamId,
    projectId,
    priority: args.priority,
    stateId,
    assigneeId: viewer.id,
    labelIds,
  });
  logCreatedIssue(context, issue);

  const handle = await context.writeResource(
    "issue",
    issue.id,
    issueResourceData(issue),
  );
  return { dataHandles: [handle] };
}

/**
 * Fetch a single issue by identifier or UUID, with its comments, attachments,
 * and uploaded files, and log a readable summary.
 *
 * The resource is keyed by `issue-<identifier>` (e.g. `issue-ENG-742`), not by
 * the issue UUID, so consumers can address it deterministically from the
 * human-facing identifier via `data.latest(model, "issue-" + identifier)`.
 * Keying by identifier also keeps this resource distinct from the
 * `commentThread` resource for the same issue (see {@link listComments}), which
 * previously collided when both were keyed by `issue.id`.
 */
export async function getIssue(
  client: LinearClient,
  context: MethodContext,
  args: { identifier: string },
): Promise<MethodResult> {
  const issue = await client.getIssueDetail(args.identifier);
  const handle = await context.writeResource(
    "issue",
    `issue-${issue.identifier}`,
    {
      ...issueResourceData(issue),
      commentCount: issue.comments.length,
      comments: issue.comments,
      attachments: issue.attachments,
      uploads: issue.uploads,
    },
  );
  logLines(context, formatIssueSummary(issue, modelName(context)));
  return { dataHandles: [handle] };
}

/** The instance name used in suggested commands. */
function modelName(context: MethodContext): string {
  return context.definition?.name ?? "<model>";
}

/**
 * Log text line by line. swamp's logger treats `{name}` as a placeholder, so
 * braces from ticket text are doubled to print literally.
 */
function logLines(context: MethodContext, text: string): void {
  for (const line of text.split("\n")) {
    // A placeholder keeps braces in issue text from being read as template.
    context.logger.info("{line}", { line });
  }
}

/** Cut text to `max` characters, marking the cut. */
function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** A short, readable view of an issue for stdout; the full text is in data. */
export function formatIssueSummary(
  issue: IssueDetailData,
  model: string,
): string {
  const lines = [
    `${issue.identifier} ${issue.title}`,
    `state: ${issue.state.name || "-"} · priority: ${issue.priority} · ` +
    `assignee: ${issue.assignee?.name ?? "-"} · team: ${issue.team.key} · ` +
    `labels: ${issue.labels.map((l) => l.name).join(", ") || "-"}`,
    issue.url,
    "",
    `description (${issue.description.length} chars):`,
  ];
  const descLines = issue.description.trim().split("\n");
  lines.push(...descLines.slice(0, 40).map((l) => `  ${clip(l, 240)}`));
  if (descLines.length > 40) {
    lines.push(`  … ${descLines.length - 40} more lines in the issue record`);
  }
  lines.push("", `comments (${issue.comments.length}):`);
  for (const c of issue.comments) {
    const body = clip(c.body.trim().replace(/\s*\n\s*/g, " ⏎ "), 400);
    lines.push(
      `  ${c.createdAt} ${c.authorName || "unknown"}${
        c.isBot ? " (bot)" : ""
      }: ${body}`,
    );
  }
  lines.push("", `attachments (${issue.attachments.length}):`);
  for (const a of issue.attachments) {
    lines.push(
      `  ${a.title || "(untitled)"}${
        a.sourceType ? ` [${a.sourceType}]` : ""
      }: ${a.url}`,
    );
  }
  lines.push("", `uploads (${issue.uploads.length}):`);
  for (const u of issue.uploads) {
    lines.push(`  ${u.name} (${u.source}): ${u.url}`);
  }
  if (issue.uploads.length > 0) {
    lines.push(
      `  download: swamp model method run ${model} downloadIssueUploads --input identifier=${issue.identifier} --input directory=<dir>`,
    );
  }
  lines.push(
    "",
    `full record: swamp data query 'modelName == "${model}" && name == "issue-${issue.identifier}"' --select content`,
  );
  return lines.join("\n");
}

/** Minimal fetch signature used for upload downloads (injectable in tests). */
export type FetchLike = (
  url: string,
  init: { headers: Record<string, string>; signal?: AbortSignal },
) => Promise<Response>;

/** Make a link text safe and unique as a file name in one directory. */
export function safeFileName(name: string, taken: Set<string>): string {
  const base = (name.split(/[\\/]/).at(-1) ?? "")
    .replace(/[^A-Za-z0-9._ -]/g, "_")
    .replace(/^[.\s]+/, "")
    .trim()
    .slice(0, 120) || "upload";
  let candidate = base;
  for (let n = 2; taken.has(candidate.toLowerCase()); n++) {
    const dot = base.lastIndexOf(".");
    candidate = dot > 0
      ? `${base.slice(0, dot)}-${n}${base.slice(dot)}`
      : `${base}-${n}`;
  }
  taken.add(candidate.toLowerCase());
  return candidate;
}

/**
 * Download every uploads.linear.app file referenced by an issue into a local
 * directory (created 700, files written 600), and record each path and size.
 * Read-only on Linear. The API key is sent only to uploads.linear.app.
 */
export async function downloadIssueUploads(
  client: LinearClient,
  context: MethodContext,
  args: { identifier: string; directory: string },
  fetchImpl: FetchLike = fetch,
): Promise<MethodResult> {
  context.logger.info("Downloading uploads for issue {identifier}", {
    identifier: args.identifier,
  });
  const issue = await client.getIssueDetail(args.identifier);
  const directory = args.directory.startsWith("/")
    ? args.directory
    : `${context.repoDir ?? Deno.cwd()}/${args.directory}`;
  await Deno.mkdir(directory, { recursive: true, mode: 0o700 });

  const taken = new Set<string>();
  const files: Array<
    UploadRef & { path: string; size: number; contentType: string }
  > = [];
  const failed: Array<UploadRef & { error: string }> = [];
  for (const upload of issue.uploads) {
    if (hostOf(upload.url) !== LINEAR_UPLOADS_HOST) {
      failed.push({ ...upload, error: `not on ${LINEAR_UPLOADS_HOST}` });
      continue;
    }
    const path = `${directory}/${safeFileName(upload.name, taken)}`;
    try {
      const res = await fetchImpl(upload.url, {
        headers: { Authorization: context.globalArgs.apiKey },
      });
      if (!res.ok || !res.body) {
        await res.body?.cancel();
        throw new Error(`HTTP ${res.status}`);
      }
      const file = await Deno.open(path, {
        write: true,
        create: true,
        truncate: true,
        mode: 0o600,
      });
      await res.body.pipeTo(file.writable);
      await Deno.chmod(path, 0o600);
      const { size } = await Deno.stat(path);
      files.push({
        ...upload,
        path,
        size,
        contentType: res.headers.get("content-type") ?? "",
      });
    } catch (err) {
      failed.push({ ...upload, error: (err as Error).message });
    }
  }

  const handle = await context.writeResource(
    "issueUploads",
    `uploads-${issue.identifier}`,
    {
      issueId: issue.id,
      identifier: issue.identifier,
      directory,
      downloadedAt: new Date().toISOString(),
      count: files.length,
      files,
      failed,
    },
  );
  logLines(
    context,
    [
      `${issue.identifier}: ${files.length} of ${issue.uploads.length} upload(s) saved to ${directory} (mode 600)`,
      ...files.map((f) =>
        `  ${f.path} (${f.size} bytes, ${f.contentType || "unknown type"})`
      ),
      ...failed.map((f) => `  failed: ${f.name} ${f.url}: ${f.error}`),
      "These are customer files: delete them when the investigation ends.",
    ].join("\n"),
  );
  if (failed.length > 0) {
    throw new Error(
      `downloadIssueUploads: ${failed.length} upload(s) failed: ` +
        failed.map((f) => `${f.name} (${f.error})`).join(", "),
    );
  }
  return { dataHandles: [handle] };
}

/** Update fields on an existing issue. */
export async function updateIssue(
  client: LinearClient,
  context: MethodContext,
  args: {
    identifier: string;
    title?: string;
    description?: string;
    stateId?: string;
    priority?: number;
    assigneeId?: string;
    projectId?: string;
  },
): Promise<MethodResult> {
  const fields = Object.keys(args).filter((k) =>
    k !== "identifier" && args[k as keyof typeof args] !== undefined
  );
  context.logger.info("Updating issue {identifier} fields {fields}", {
    identifier: args.identifier,
    fields: fields.join(", "),
  });

  const existing = await client.getIssue(args.identifier);

  const input: Record<string, unknown> = {};
  if (args.title !== undefined) input.title = args.title;
  if (args.description !== undefined) input.description = args.description;
  if (args.stateId !== undefined) input.stateId = args.stateId;
  if (args.priority !== undefined) input.priority = args.priority;
  if (args.assigneeId !== undefined) input.assigneeId = args.assigneeId;
  if (args.projectId !== undefined) input.projectId = args.projectId;

  const updated = await client.updateIssue(existing.id, input);
  context.logger.info("Updated issue {identifier} fields {fields}", {
    identifier: updated.identifier,
    fields: fields.join(", "),
  });
  const handle = await context.writeResource(
    "issue",
    updated.id,
    issueResourceData(updated),
  );
  return { dataHandles: [handle] };
}

/**
 * Permanently delete an issue after verifying its live identifier and team.
 */
export async function deleteIssue(
  client: LinearClient,
  context: MethodContext,
  args: {
    identifier: string;
    expectedTeamKey: string;
    confirm: "delete";
  },
): Promise<MethodResult> {
  const evidenceName = `deletion-${args.identifier}`;
  const existing = await context.readResource?.(evidenceName);
  if (existing) {
    if (
      existing.identifier !== args.identifier ||
      existing.teamKey !== args.expectedTeamKey ||
      existing.deleted !== true ||
      typeof existing.id !== "string" ||
      typeof existing.title !== "string" ||
      typeof existing.deletedAt !== "string"
    ) {
      throw new Error(
        `Refusing deletion replay for ${args.identifier}: stored evidence does not match the requested issue and team`,
      );
    }
    context.logger.info("Issue {identifier} was already deleted", {
      identifier: args.identifier,
    });
    const handle = await context.writeResource(
      "issueDeletion",
      evidenceName,
      existing,
    );
    return { dataHandles: [handle] };
  }

  context.logger.info("Verifying issue {identifier} for deletion", {
    identifier: args.identifier,
  });
  const issue = await client.getIssue(args.identifier);
  if (issue.identifier !== args.identifier) {
    throw new Error(
      `Refusing deletion: requested ${args.identifier}, resolved ${issue.identifier}`,
    );
  }
  if (issue.team.key !== args.expectedTeamKey) {
    throw new Error(
      `Refusing deletion of ${args.identifier}: expected team ${args.expectedTeamKey}, found ${issue.team.key}`,
    );
  }

  await client.deleteIssue(issue.id);
  const deletedAt = new Date().toISOString();
  const handle = await context.writeResource(
    "issueDeletion",
    evidenceName,
    {
      id: issue.id,
      identifier: issue.identifier,
      title: issue.title,
      teamKey: issue.team.key,
      deleted: true,
      deletedAt,
    },
  );
  context.logger.info("Deleted issue {identifier}", {
    identifier: issue.identifier,
  });
  return { dataHandles: [handle] };
}

/** Query issues with filters. */
export async function listIssues(
  client: LinearClient,
  context: MethodContext,
  args: {
    teamId?: string;
    assignedToMe?: boolean;
    stateType?: string;
    projectId?: string;
    labelName?: string;
  },
): Promise<MethodResult> {
  const filter: IssueFilter = {};

  filter.teamId = args.teamId || context.globalArgs.defaultTeamId;

  if (args.assignedToMe) {
    const viewer = await client.getViewer();
    filter.assigneeId = viewer.id;
  }
  if (args.stateType) filter.stateType = args.stateType;
  if (args.projectId) filter.projectId = args.projectId;
  if (args.labelName) filter.labelName = args.labelName;

  // Name the filters, not their values.
  context.logger.info("Listing issues filtered by {filters}", {
    filters: Object.keys(filter).filter((k) =>
      filter[k as keyof IssueFilter] !== undefined
    ).join(", ") || "none",
  });

  const result = await client.listIssues(filter);
  const handles: DataHandle[] = [];

  for (const issue of result.issues) {
    handles.push(
      await context.writeResource("issue", issue.id, issueResourceData(issue)),
    );
  }

  context.logger.info("Listed {count} issue(s)", { count: handles.length });
  return { dataHandles: handles };
}

/** Attach labels to an issue by name (additive — preserves existing labels). */
export async function addLabels(
  client: LinearClient,
  context: MethodContext,
  args: { identifier: string; labels: string },
): Promise<MethodResult> {
  const teamId = context.globalArgs.defaultTeamId;
  if (!teamId) {
    throw new Error("defaultTeamId is required to resolve label names");
  }

  const labelNames = args.labels.split(",").map((s) => s.trim());
  context.logger.info("Adding labels {labels} to issue {identifier}", {
    labels: labelNames.join(", "),
    identifier: args.identifier,
  });

  const existing = await client.getIssue(args.identifier);
  const allLabels = await client.listLabels(teamId);

  const existingLabelIds = existing.labels.map((l) => l.id);
  const newLabelIds: string[] = [];

  for (const name of labelNames) {
    const found = allLabels.find(
      (l) => l.name.toLowerCase() === name.toLowerCase(),
    );
    if (!found) {
      throw new Error(
        `Label "${name}" not found. Available: ${
          allLabels.map((l) => l.name).join(", ")
        }`,
      );
    }
    newLabelIds.push(found.id);
  }

  const mergedIds = [...new Set([...existingLabelIds, ...newLabelIds])];
  const updated = await client.updateIssue(existing.id, {
    labelIds: mergedIds,
  });
  context.logger.info("Issue {identifier} now has {count} label(s)", {
    identifier: updated.identifier,
    count: updated.labels.length,
  });
  const handle = await context.writeResource(
    "issue",
    updated.id,
    issueResourceData(updated),
  );
  return { dataHandles: [handle] };
}

/** List available labels for a team. */
export async function listLabels(
  client: LinearClient,
  context: MethodContext,
  args: { teamId?: string },
): Promise<MethodResult> {
  const teamId = args.teamId || context.globalArgs.defaultTeamId;
  if (!teamId) {
    throw new Error("No teamId specified and no defaultTeamId configured");
  }

  context.logger.info("Listing labels for team {teamId}", { teamId });
  const labels = await client.listLabels(teamId);
  const handles: DataHandle[] = [];

  for (const l of labels) {
    handles.push(
      await context.writeResource("label", l.id, {
        id: l.id,
        name: l.name,
        color: l.color,
        syncedAt: new Date().toISOString(),
      }),
    );
  }

  context.logger.info("Listed {count} label(s) for team {teamId}", {
    count: handles.length,
    teamId,
  });
  return { dataHandles: handles };
}

/** Create an issue with full control over all fields. */
export async function createIssue(
  client: LinearClient,
  context: MethodContext,
  args: {
    title: string;
    description?: string;
    teamId?: string;
    projectId?: string;
    priority?: number;
    stateId?: string;
    assigneeId?: string;
    parentId?: string;
    estimate?: number;
  },
): Promise<MethodResult> {
  const teamId = args.teamId || context.globalArgs.defaultTeamId;
  if (!teamId) {
    throw new Error("No teamId specified and no defaultTeamId configured");
  }
  const stateId = await resolveStateId(client, teamId, args.stateId);

  if (args.parentId) {
    context.logger.info(
      "Creating issue in team {teamId} with state {stateId} under parent {parentId}",
      { teamId, stateId, parentId: args.parentId },
    );
  } else {
    context.logger.info(
      "Creating issue in team {teamId} with state {stateId}",
      {
        teamId,
        stateId,
      },
    );
  }

  const issue = await client.createIssue({
    title: args.title,
    description: args.description,
    teamId,
    projectId: args.projectId,
    priority: args.priority,
    stateId,
    assigneeId: args.assigneeId,
    parentId: args.parentId,
    estimate: args.estimate,
  });
  logCreatedIssue(context, issue);

  const handle = await context.writeResource(
    "issue",
    issue.id,
    issueResourceData(issue),
  );
  return { dataHandles: [handle] };
}

/**
 * Create a Linear epic: one parent issue, then N child sub-issues linked to
 * it via `parentId`. Children are created sequentially after the parent so
 * each can reference the parent's returned ID. Every issue (parent and each
 * child) is written as an `issue` resource.
 *
 * Linear has no multi-issue transaction, so creation is not atomic: if a
 * child fails after the parent (and some siblings) succeeded, the error names
 * how many children were created so the caller can reconcile rather than
 * blindly retry the whole epic.
 */
export async function createEpic(
  client: LinearClient,
  context: MethodContext,
  args: {
    parent: {
      title: string;
      description?: string;
      teamId?: string;
      projectId?: string;
      priority?: number;
      stateId?: string;
      assigneeId?: string;
      estimate?: number;
    };
    children: Array<{
      title: string;
      description?: string;
      teamId?: string;
      projectId?: string;
      priority?: number;
      stateId?: string;
      assigneeId?: string;
      estimate?: number;
    }>;
  },
): Promise<MethodResult> {
  const teamId = args.parent.teamId || context.globalArgs.defaultTeamId;
  if (!teamId) {
    throw new Error("No teamId specified and no defaultTeamId configured");
  }

  // Resolve every issue's state before creating any, one lookup per team, so a
  // bad team or state leaves nothing half-created.
  const cache = new Map<string, Promise<string>>();
  const parentStateId = await resolveStateId(
    client,
    teamId,
    args.parent.stateId,
    cache,
  );
  const childStateIds: string[] = [];
  for (const child of args.children) {
    childStateIds.push(
      await resolveStateId(
        client,
        child.teamId || teamId,
        child.stateId,
        cache,
      ),
    );
  }

  context.logger.info(
    "Creating epic in team {teamId} with state {stateId} and {count} child issue(s)",
    { teamId, stateId: parentStateId, count: args.children.length },
  );

  const parent = await client.createIssue({
    ...args.parent,
    teamId,
    stateId: parentStateId,
  });
  const handles: DataHandle[] = [
    await context.writeResource("issue", parent.id, issueResourceData(parent)),
  ];

  for (let i = 0; i < args.children.length; i++) {
    const child = args.children[i];
    try {
      const created = await client.createIssue({
        ...child,
        teamId: child.teamId || teamId,
        stateId: childStateIds[i],
        parentId: parent.id,
      });
      handles.push(
        await context.writeResource(
          "issue",
          created.id,
          issueResourceData(created),
        ),
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Epic parent ${parent.identifier} created; child ${i + 1}/` +
          `${args.children.length} failed: ${message}. ` +
          `${i} child issue(s) were created before the failure.`,
      );
    }
  }

  context.logger.info(
    "Created epic {identifier} with {count} child issue(s)",
    { identifier: parent.identifier, count: handles.length - 1 },
  );
  return { dataHandles: handles };
}

/** List all Linear teams and sync them as resources. */
export async function listTeams(
  client: LinearClient,
  context: MethodContext,
): Promise<MethodResult> {
  context.logger.info("Listing Linear teams");
  const teams = await client.listTeams();
  const handles: DataHandle[] = [];

  for (const t of teams) {
    handles.push(
      await context.writeResource("team", t.id, {
        id: t.id,
        name: t.name,
        key: t.key,
        syncedAt: new Date().toISOString(),
      }),
    );
  }

  context.logger.info("Listed {count} team(s)", { count: handles.length });
  return { dataHandles: handles };
}

/** List Linear projects, optionally filtered by team. */
export async function listProjects(
  client: LinearClient,
  context: MethodContext,
  args: { teamId?: string; filter?: string },
): Promise<MethodResult> {
  const teamId = args.teamId || context.globalArgs.defaultTeamId;
  context.logger.info("Listing projects for team {teamId}", {
    teamId: teamId ?? "all teams",
  });

  const projects = await client.listProjects(teamId);
  const handles: DataHandle[] = [];

  for (const p of projects) {
    if (args.filter && !p.name.includes(args.filter)) continue;
    handles.push(
      await context.writeResource("project", p.id, {
        id: p.id,
        name: p.name,
        state: p.state,
        syncedAt: new Date().toISOString(),
      }),
    );
  }

  context.logger.info("Listed {count} project(s)", { count: handles.length });
  return { dataHandles: handles };
}

/** Fetch one Linear document by UUID, slug ID, or canonical document URL. */
export async function getDocument(
  client: LinearClient,
  context: MethodContext,
  args: { idOrUrl: string },
): Promise<MethodResult> {
  context.logger.info("Fetching Linear document {idOrUrl}", {
    idOrUrl: args.idOrUrl,
  });
  const document = await client.getDocument(args.idOrUrl);
  const handle = await context.writeResource(
    "document",
    `document-${document.slugId}`,
    documentResourceData(document),
  );
  context.logger.info("Fetched Linear document {slugId}", {
    slugId: document.slugId,
  });
  return { dataHandles: [handle] };
}

/**
 * List every document and external link in a Linear project's Resources.
 *
 * The project itself is always refreshed, even when its Resources section is
 * empty. Documents and external links remain separate swamp resource specs to
 * preserve Linear's entity distinction.
 */
export async function listProjectResources(
  client: LinearClient,
  context: MethodContext,
  args: { projectId: string },
): Promise<MethodResult> {
  context.logger.info("Listing Resources for Linear project {projectId}", {
    projectId: args.projectId,
  });
  const resources = await client.listProjectResources(args.projectId);
  const syncedAt = new Date().toISOString();
  const handles: DataHandle[] = [
    await context.writeResource("project", resources.project.id, {
      id: resources.project.id,
      name: resources.project.name,
      state: resources.project.state,
      syncedAt,
    }),
  ];

  for (const document of resources.documents) {
    handles.push(
      await context.writeResource(
        "document",
        `document-${document.slugId}`,
        documentResourceData(document),
      ),
    );
  }

  for (const link of resources.externalLinks) {
    handles.push(
      await context.writeResource(
        "projectExternalLink",
        `project-link-${link.id}`,
        {
          id: link.id,
          label: link.label,
          url: link.url,
          sortOrder: link.sortOrder,
          projectId: link.project.id,
          projectName: link.project.name,
          createdAt: link.createdAt,
          updatedAt: link.updatedAt,
          syncedAt,
        },
      ),
    );
  }

  context.logger.info(
    "Fetched {documents} document(s) and {links} external link(s) for Linear project {projectId}",
    {
      documents: resources.documents.length,
      links: resources.externalLinks.length,
      projectId: resources.project.id,
    },
  );
  return { dataHandles: handles };
}

/** List workflow states for a team and sync them as resources. */
export async function listStates(
  client: LinearClient,
  context: MethodContext,
  args: { teamId?: string },
): Promise<MethodResult> {
  const teamId = args.teamId || context.globalArgs.defaultTeamId;
  if (!teamId) {
    throw new Error("No teamId specified and no defaultTeamId configured");
  }

  context.logger.info("Listing workflow states for team {teamId}", {
    teamId,
  });
  const states = await client.listStates(teamId);
  const handles: DataHandle[] = [];

  for (const s of states) {
    handles.push(
      await context.writeResource("workflowState", s.id, {
        id: s.id,
        name: s.name,
        type: s.type,
        color: s.color,
        syncedAt: new Date().toISOString(),
      }),
    );
  }

  context.logger.info("Listed {count} workflow state(s) for team {teamId}", {
    count: handles.length,
    teamId,
  });
  return { dataHandles: handles };
}

/**
 * Fetch all comments on an issue as a single thread resource.
 *
 * Keyed by `thread-<identifier>` (e.g. `thread-ENG-742`) so it is addressable
 * from the human-facing identifier and stays distinct from the `issue-`
 * resource — both used to collide when keyed by `issue.id`.
 */
export async function listComments(
  client: LinearClient,
  context: MethodContext,
  args: { identifier: string },
): Promise<MethodResult> {
  context.logger.info("Listing comments for issue {identifier}", {
    identifier: args.identifier,
  });

  const issue = await client.getIssue(args.identifier);
  const comments = await client.listComments(issue.id);

  const handle = await context.writeResource(
    "commentThread",
    `thread-${issue.identifier}`,
    commentThreadResourceData(issue.id, issue.identifier, comments),
  );
  context.logger.info("Listed {count} comment(s) on issue {identifier}", {
    count: comments.length,
    identifier: issue.identifier,
  });
  return { dataHandles: [handle] };
}

/** Delete a comment authored by the authenticated user and record the result. */
export async function deleteComment(
  client: LinearClient,
  context: MethodContext,
  args: { commentId: string },
): Promise<MethodResult> {
  context.logger.info("Verifying ownership of comment {commentId}", {
    commentId: args.commentId,
  });
  const comment = await client.deleteComment(args.commentId);
  const handle = await context.writeResource("deletedComment", comment.id, {
    ...comment,
    deletedAt: new Date().toISOString(),
  });
  context.logger.info("Deleted comment {commentId}", {
    commentId: comment.id,
  });
  return { dataHandles: [handle] };
}

/** Post a markdown comment on an issue, then refresh the full thread. */
export async function createComment(
  client: LinearClient,
  context: MethodContext,
  args: { identifier: string; body: string },
): Promise<MethodResult> {
  context.logger.info("Posting comment on issue {identifier}", {
    identifier: args.identifier,
  });

  const issue = await client.getIssue(args.identifier);
  const created = await client.createComment(issue.id, args.body);
  context.logger.info("Created comment {commentId} on issue {identifier}", {
    commentId: created.id,
    identifier: issue.identifier,
  });

  const comments = await client.listComments(issue.id);
  const handle = await context.writeResource(
    "commentThread",
    `thread-${issue.identifier}`,
    commentThreadResourceData(issue.id, issue.identifier, comments),
  );
  return { dataHandles: [handle] };
}
