# @mgreten/linear

Linear project management integration for swamp. Provides verified issue CRUD,
viewer auto-assignment, label management by name, comment threads, issue upload
downloads, and document/project-resource retrieval alongside team/project/state
listing — all backed by the official `@linear/sdk`. Every API response is
written as a swamp resource, making it available for CEL expressions, data
queries, and workflow chaining.

## Installation

```bash
swamp extension pull @mgreten/linear
```

## Setup

Create a Linear personal API key at https://linear.app/settings/api and store it
in a swamp vault:

```bash
swamp vault put my-vault linear_api_key   # prompts for the key
```

Then create a model instance:

```bash
swamp model create @mgreten/linear my-linear \
  --global-arg apiKey='${{ vault.get(my-vault, linear_api_key) }}' \
  --global-arg defaultTeamId="<your-team-uuid>" \
  --global-arg defaultProjectId="<your-project-uuid>"
```

## Usage

```bash
# Resolve who you are
swamp model method run my-linear getViewer

# Create an issue auto-assigned to you
swamp model method run my-linear createMyIssue \
  --input title="Fix login bug" \
  --input description="Users report 500 on /login" \
  --input priority=2

# Fetch an issue with its description, comments, attachments, and uploads
swamp model method run my-linear getIssue --input identifier="ENG-123"

# Download the issue's uploaded files (CSVs, videos) into a local directory
swamp model method run my-linear downloadIssueUploads \
  --input identifier="ENG-123" --input directory=.amp/in/ENG-123

# Update an issue
swamp model method run my-linear updateIssue \
  --input identifier="ENG-123" \
  --input priority=4

# Permanently delete an issue after verifying its identifier and team
swamp model method run my-linear deleteIssue \
  --input identifier="ENG-123" \
  --input expectedTeamKey="ENG" \
  --input confirm="delete"

# List your in-progress issues
swamp model method run my-linear listIssues \
  --input assignedToMe=true \
  --input stateType=started

# Add labels by name
swamp model method run my-linear addLabels \
  --input identifier="ENG-123" \
  --input labels="Bug, P1"

# List available labels
swamp model method run my-linear listLabels

# List teams / projects / workflow states
swamp model method run my-linear listTeams
swamp model method run my-linear listProjects
swamp model method run my-linear listStates

# Fetch a document by UUID, slug ID, or canonical Linear URL
swamp model method run my-linear getDocument \
  --input idOrUrl="https://linear.app/acme/document/runbook-998cb1fe27f8"

# Fetch every document and external link in a project's Resources section
swamp model method run my-linear listProjectResources \
  --input projectId="<project-uuid>"

# Fetch the full comment thread on an issue
swamp model method run my-linear listComments --input identifier="ENG-123"

# Post a comment
swamp model method run my-linear createComment \
  --input identifier="ENG-123" \
  --input body="Deployed in v1.2.3"

# Permanently delete a comment you wrote (use its UUID from listComments)
swamp model method run my-linear deleteComment --input commentId="<comment-uuid>"
```

## Global Arguments

| Argument           | Type   | Required | Description                                      |
| ------------------ | ------ | -------- | ------------------------------------------------ |
| `apiKey`           | string | Yes      | Linear personal API key (use a vault expression) |
| `defaultTeamId`    | string | No       | Default team ID when no `teamId` is specified    |
| `defaultProjectId` | string | No       | Default project ID for `createMyIssue`           |

## Methods

### getViewer

Resolve the authenticated user's ID, name, and email. Writes a `viewer`
resource.

### createMyIssue

Create an issue auto-assigned to the authenticated user, using `defaultTeamId`
and `defaultProjectId` from global arguments. Accepts optional `priority`,
`projectId` override, comma-separated `labels` (resolved by name), and
`stateId`. Without `stateId`, the issue goes to the team's Backlog (see
[Default state: Backlog](#default-state-backlog)).

### getIssue

Fetch a single issue by `identifier` (e.g. `ENG-123`) or UUID; `id` works as an
alias, and passing neither fails with a message naming `identifier=`. Writes
`issue-<identifier>` with state, assignee, labels, and project plus:

- `description` (full Markdown)
- `comments`: every comment, oldest first, with `authorName`, `createdAt`,
  `body`, and `isBot`
- `attachments`: linked items (Slack threads, Intercom, Zendesk, files) with
  `title`, `url`, `sourceType`, and `creatorName`
- `uploads`: every `uploads.linear.app` file linked from the description,
  comments, or attachments, with its name (the Markdown link text), URL, and
  where it was found

The run log prints a readable summary: the header, the first 40 description
lines, each comment on one line, attachments, uploads, and the commands to
download the uploads and read the full record.

### downloadIssueUploads

Read-only. Downloads every file in `getIssue`'s `uploads` list into `directory`
(created with mode 700 if missing; relative paths resolve from the repo root).
Files are written with mode 600, named after their link text, with path
separators stripped and duplicates suffixed. `uploads.linear.app` needs the API
key in the `Authorization` header; the key is sent only to that host. Writes
`uploads-<identifier>` with `directory`, and `files` (each `path`, `size`,
`contentType`, source URL) and `failed` entries. If any download fails, the
record is still written and the run fails naming the files.

Uploads are customer data: delete the directory when the work ends.

### updateIssue

Update fields on an existing issue. Only sends fields that are provided — pass
any combination of `title`, `description`, `stateId`, `priority`, `assigneeId`,
`projectId`.

### deleteIssue

Permanently delete one issue with a fail-closed identity check. The method
requires the exact human-readable `identifier`, the `expectedTeamKey`, and the
literal confirmation `delete`. It resolves the issue first, refuses to mutate
when either live value differs, checks Linear's deletion result, and writes an
`issueDeletion` audit resource only after success. Replaying the same deletion
returns the matching stored evidence without issuing another Linear mutation;
mismatched or malformed evidence fails closed.

### listIssues

Query issues with filters: `teamId`, `assignedToMe`, `stateType` (backlog /
unstarted / started / completed / canceled), `projectId`, `labelName`. Writes
each matching issue as an `issue` resource.

### addLabels

Attach labels to an issue by name. Resolves label names to IDs via the team's
full label list (every page) and merges with existing labels (additive).

### listLabels

List available labels for a team, reading every page. Writes each label as a
`label` resource.

### createIssue

Create an issue with full control over all fields: `title`, `description`,
`teamId`, `projectId`, `priority`, `stateId`, `assigneeId`, `parentId`,
`estimate`.

#### Default state: Backlog

Without `stateId`, `createIssue`, `createMyIssue`, and `createEpic` put each new
issue in its team's Backlog instead of Triage or the team's default state. The
Backlog is the team's one workflow state named exactly `Backlog` with type
`backlog`; other backlog-type states such as `Icebox` are never used. Every page
of the team's states is read. The method fails before creating anything when a
page fails to load or when the team has no such state or more than one. Then
pass `stateId` explicitly. A sub-team that inherits its parent's workflow
statuses may not list a Backlog of its own, so it also needs an explicit
`stateId`.

A non-empty `stateId` is always used as given. An empty or blank `stateId` is
refused before anything is created; omit it to get the Backlog.

Pass `parentId` (an existing issue ID) to create the new issue as a
**sub-issue** of that parent. Pass `estimate` to set the story-point estimate on
the team's configured estimation scale. To create a whole epic in one call,
prefer `createEpic` below.

### createEpic

Create an epic in a single call: one parent issue plus N child sub-issues linked
to it. The parent is created first; each child is then created with its
`parentId` set to the parent's returned ID, inheriting the parent's `teamId`
unless it sets its own. Each issue without a `stateId` goes to its own team's
Backlog (see [Default state: Backlog](#default-state-backlog)). Every team's
Backlog is resolved once, before the parent is created, so a team without a
usable Backlog fails the call with nothing created.

```yaml
# method inputs
parent:
  title: "Epic: photo upload pipeline"
  teamId: "team-abc"
  estimate: 8
children:
  - { title: "Slice 1: upload endpoint + minimal UI", estimate: 2 }
  - { title: "Slice 2: thumbnail render + gallery UI", estimate: 3 }
```

Every issue (parent and each child) is written as an `issue` resource. Linear
has no multi-issue transaction, so creation is **not atomic**: if a child fails
after the parent (and some siblings) succeeded, the method throws an error
naming how many children were created, so you can reconcile rather than blindly
recreate the whole epic.

### listTeams

List all Linear teams, reading every page. Writes each team as a `team`
resource.

### listProjects

List projects, optionally filtered by team or name substring. Every page is
read before the name filter applies. Writes each project as a `project`
resource.

### getDocument

Fetch one Linear document by UUID, 12-character slug ID, or canonical
`linear.app/.../document/...` URL. Writes a `document` resource containing the
title, Markdown content, canonical URL, sort order, timestamps, and associated
project. Documents without a project use empty `projectId` and `projectName`
fields.

### listProjectResources

Fetch all entries displayed in a Linear project's **Resources** section. The
method follows pagination for both entity types and writes Documents as
`document` resources and external links as `projectExternalLink` resources. It
also refreshes the owning `project` resource, including when the Resources
section is empty.

### listStates

List workflow states for a team, reading every page. Writes each state as a
`workflowState` resource.

### listComments

Fetch all comments on an issue as a single thread resource, sorted oldest-first.
Follows pagination to exhaustion. Writes one `commentThread` resource named
`thread-<identifier>`. Accepts `id` as an alias for `identifier`.

### createComment

Post a markdown `body` comment on an issue, then re-fetch and write the
refreshed `commentThread` resource so consumers always read from one spec.

### deleteComment

Permanently delete a comment by its `commentId` UUID from `listComments`.
Linear must confirm the API key's user wrote the comment. On success, the
method writes a `deletedComment` record named by the comment UUID, including
a preview of up to 200 characters. Run `listComments` to refresh the thread.

## Pre-flight Checks

swamp runs these before every method except the `get…` and `list…` reads.
Methods still validate their own inputs before writing, so skipping checks is
safe.

| Check                  | Label    | Runs before                        | Verifies                                |
| ---------------------- | -------- | ---------------------------------- | --------------------------------------- |
| `linear-api-key`       | `policy` | every non-read method              | `apiKey` is set and not blank           |
| `linear-default-team`  | `policy` | `createMyIssue`, `addLabels`       | `defaultTeamId` is set                  |
| `linear-authenticated` | `live`   | every non-read method              | Linear accepts the key (reads `viewer`) |

The live check reports a bad key only when Linear proves it: HTTP 401, or an
error Linear typed as an authentication error. A 403 says access was denied; a
rate limit (429), server error (5xx), or failure to reach Linear says the key
was not verified, so retry later. Anything else is reported as unrecognized.
Every message has the key, and any `lin_api_`/`lin_oauth_` token, redacted.
Skip it offline with `--skip-check-label live`, or run all checks without
changing anything with `swamp model validate <name>`.

## Logging

Every method logs an entry and a completion line with swamp's structured
placeholders, never string interpolation. Methods that change Linear name issue
identifiers, teams, state IDs, comment IDs, and changed field names, never issue
titles, descriptions, or comment bodies. `listIssues` logs which filters are set,
not their values. Read summaries such as `getIssue`'s pass each line as a
placeholder value, so braces in issue text print as written.

## Resources

| Resource              | Description                                 | Lifetime | GC  |
| --------------------- | ------------------------------------------- | -------- | --- |
| `issue`               | Linear issue with relations                 | infinite | 200 |
| `team`                | Linear team                                 | infinite | 50  |
| `project`             | Linear project                              | infinite | 100 |
| `document`            | Document with Markdown and project          | infinite | 200 |
| `projectExternalLink` | External link from a project's Resources    | infinite | 200 |
| `workflowState`       | Workflow state (Backlog, etc.)              | infinite | 50  |
| `viewer`              | Authenticated Linear user                   | infinite | 5   |
| `label`               | Issue label                                 | infinite | 100 |
| `commentThread`       | Full comment thread on an issue             | infinite | 200 |
| `deletedComment`      | Comment deletion record                     | infinite | 20  |
| `issueUploads`        | Local paths and sizes of downloaded uploads | infinite | 50  |
| `issueDeletion`       | Verified issue deletion audit               | infinite | 50  |

## How It Works

Uses the official `@linear/sdk@80.0.0` TypeScript SDK to communicate with
Linear's GraphQL API. The SDK is instantiated at method execution time from the
`apiKey` global argument — no credentials are stored in the extension source.

The client layer normalizes the SDK's promise-based relation loading (where
`issue.state`, `issue.team`, etc. are separate promises) into flat data objects
before writing them as swamp resources. Linear Documents and external project
links are separate API entities; `listProjectResources` preserves that
distinction while retrieving both parts of the Resources UI.

## Acknowledgments

The client abstraction pattern (typed `LinearSDKLike` interface,
`buildLinearClient` factory, promise-based relation resolution) is derived from
[`@hivemq/linear`](https://swamp.club/extensions/@hivemq/linear) by HiveMQ. This
extension extends their foundation with viewer resolution, issue updates, label
management, and filtered listing.

## License

MIT — see LICENSE.txt for details.
