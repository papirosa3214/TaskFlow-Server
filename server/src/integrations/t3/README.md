# T3 Code v0.1.16

This opt-in adapter uses the HTTP and Effect RPC WebSocket contracts from T3 Code
tag `v0.1.16` (`64fe9a63cd58b36bf61ef950796c1a2f7fcfcbff`). T3 owns its
projects, threads, messages, approval requests and execution. TaskFlow relays
snapshots, history pages and live records on demand.

## Configure on the TaskFlow server

Set `TASKFLOW_T3_HOSTS` in the private instance environment. Each entry has these
fields:

| Field | Value |
| --- | --- |
| `id` | `environmentId` reported by T3 at `/.well-known/t3/environment` |
| `label` | Machine name to show in TaskFlow |
| `url` | T3 origin. On the first VM, use `http://127.0.0.1:3773` if TaskFlow runs on that VM. Other hosts use their authorized HTTPS origin. |
| `bearerEnv` | Name of a private environment variable prefixed with `TASKFLOW_T3_` containing the T3 environment session |

Use a scoped T3 **environment** session with `orchestration:read` and, for
writes, `orchestration:operate`. T3 documents local issuing in
[`t3 auth session issue`](https://github.com/pingdotgg/t3code/blob/v0.1.16/docs/user/remote-access.md).
The adapter verifies the descriptor, sends the bearer only over HTTP(S) to the
configured origin, and obtains an RPC ticket at
`POST /api/auth/websocket-ticket/rpc`. MCP OAuth credentials have a separate
audience. This adapter implements environment bearer sessions. It does not mint
additional authority or implement proof-bound client enrollment. Keep the
first host bound to loopback.

## Owner API

Paths below are relative to `/api/t3`. Use existing TaskFlow owner
authentication.

| Method | Path | Inputs |
| --- | --- | --- |
| GET | `/hosts` | Configured environment IDs and display names |
| GET | `/hosts/:hostId/shell` | Projects and active and archived thread shells |
| GET | `/hosts/:hostId/providers` | Provider instance IDs, driver types, models and availability |
| GET | `/hosts/:hostId/events` | Optional `afterSequence`, NDJSON shell records |
| GET | `/hosts/:hostId/threads/:threadId` | Bounded snapshot with `snapshotSequence` and `historyCursor` |
| GET | `/hosts/:hostId/threads/:threadId/history` | Opaque `cursor` |
| GET | `/hosts/:hostId/threads/:threadId/events` | Optional `afterSequence`, NDJSON thread records |
| GET | `/hosts/:hostId/threads/:threadId/items/:itemId/output` | NDJSON command output, bounded by T3 |
| POST | `/hosts/:hostId/threads` | `requestId`, `projectId`, `title`, `providerInstanceId`, `model`, `text`, optional `worktreePath` |
| POST | `/hosts/:hostId/threads/:threadId/messages` | `requestId`, `text` |
| POST | `/hosts/:hostId/threads/:threadId/configure` | `requestId`, `expectedProviderInstanceId`, `expectedModel`, `providerInstanceId`, `model` |
| POST | `/hosts/:hostId/threads/:threadId/stop` | `runId` |
| POST | `/hosts/:hostId/threads/:threadId/approvals/:requestId` | `decision` of `accept`, `decline` or `cancel` |

Retain the same request ID, host and input when retrying a launch or send.
The adapter supplies stable T3 command, thread and message IDs. T3's command
receipts handle accepted retries. A live approval must still be pending in the
specified thread. Starting a thread reads the native T3 project permission override or server default; caller-supplied runtime modes are rejected. Unknown modes fail without launching.

The owner-only configure route changes the selection in the same T3 thread using the native v0.1.16 `thread.model-selection.set` or `provider.switch` command. It accepts the displayed expected selection, checks current availability and idle state including background work and unanswered requests, and confirms only an authoritative post-command snapshot. An ambiguous acknowledgement is reconciled by reading; a repeat with the same selection does not dispatch again. It does not create an agent run, move a thread to another machine, change permissions, or reconstruct context. Cross-provider handoff carries a bounded portion of the conversation as T3 documents; the complete transcript remains visible. Existing shell/thread subscriptions are the source for list regrouping and the new selection.

Apply snapshots as replacements and events as updates of T3 records by ID.
Resume by the last applied sequence when the stream closes or reports
`disconnected`. A `cursor` record advances the sequence past hidden reasoning.
A shell `snapshot-required` record calls for a fresh shell snapshot from T3.

## Verification

Run the contract stub with
`npm --prefix server test -- test/t3Adapter.test.ts --maxWorkers=4`.
It runs on loopback with two synthetic environments and no model calls.

For the VM check, configure the local 3773 origin and first validate the
descriptor, shell and provider list. Use a confirmed no-cost model and a test
project. Compare the returned thread, model, workspace and messages with the
same thread in T3. Check retry after a lost response, live reconnect, stop and
a pending approval. Record the observed results before enabling downstream
Assistant or iOS integration.

## Delegation from the ordinary Assistant thread (MAK-444)

The configured host opt-in enables external orchestration through
`taskflow_delegate` with `external` selection from `taskflow_t3_discover`
(hosts/projects/providers/models). `question` is the bounded assignment.
The sole public launch operation is `taskflow_delegate`; the internal T3
implementation is not separately registered. Old `taskflow_t3_delegate`
receipts remain readable without executing the old tool name.
`taskflow_t3_delegation_status` reads that exact linked result. `taskflow_delegate_steer` accepts its delegationId as question_id and sends an idempotent native message to the same external thread, keeping the root delegation link and a separate exact follow-up receipt. It never launches a new thread. Planning/continuation has no launch capability; other roles do not
receive T3 launch authority.

The existing durable tool request ledger records the parent TaskFlow thread,
immutable assignment identity and linked T3 environment/thread. New links expose
`parentChatId` and `childThreadId`; legacy links recover their parent only from
the already validated immutable ledger scope. There is no new external session
store, local projection thread, worktree manager or worker queue.
A lost launch acknowledgement is reconciled by reading T3; never blindly
re-launch. Status is from T3 native events and bounded snapshots, not logs; stop
targets only the originating run ID, never a later owner run.

The tool launch question shows the exact host, project, provider/model, task
and unverified cost. T3 does not provide authoritative model pricing. With
TaskFlow confirmations off, an explicit provider and model selection in the
owner's original delegation command suffices; otherwise ask once to disclose
the possible provider charge. No model is assumed free merely from its name.
The T3 runtime uses the owner-selected native project or server mode, independent of TaskFlow operation confirmation; the adapter cannot promise to enforce native-provider steps before they execute. Only the authenticated user endpoints can forward a
live native approval, by the exact host/thread/request and unchanged operation.
No persistent/session-wide authorization decisions are offered. The composer
question and existing Inbox represent the same native request once. Native
T3/desktop settlement closes its TaskFlow projection. Unsupported questions,
missing/oversized details, expired or disconnected provider sessions remain
available in the actual T3 UI; the Assistant never invents or authorizes them.

`GET /api/t3/approvals` returns `{approvals,unavailableHosts}`. Each approval
has `hostId,hostLabel,threadId,threadTitle,requestId,request,item,decisions`.
The shell's native pending-request summary selects the threads to fetch;
`item` is the matching `approval_request` (or null), and `decisions` only
contains supported single-request native options. A delegated request already
projected as a native TaskFlow question is omitted from this external Inbox
list, not from its T3 thread. Native identifiers can be hundreds of characters;
the server bounds router parameters at 4096 and never truncates the identifier.
Use only `accept`, `decline` or `cancel` actually supported by the request.

An Assistant tool result contains the bounded answer and exact native link.
The existing action step gains a typed optional `t3_link` object
(`hostId,threadId,runId?,providerInstanceId,model,status,delegationId,hostLabel?,title?`)
in persisted/legacy live steps and the V1 completed step. The iOS client
opens the T3 thread by these exact identifiers, not by parsing clipped text
or creating a second chat; during execution the existing step shows running
state, legacy live updates carry native status when it changes.

For first deployment use the VM's verified loopback T3 endpoint only; configure
its scoped environment session outside Git and production code, with only
`orchestration:read` and `orchestration:operate`, an appropriate finite expiry
and a rotation procedure. Do not copy tokens to tool results or source control.
Other hosts require a verified HTTPS origin and a separate authorized scoped
environment session. No public exposure, VPN changes or new machine enrollment
are required for the initial VM integration.

Direct owner approval responses require the `fingerprint` shown with the same native request: `approvalFingerprints[requestId]` in a bounded thread snapshot, or `fingerprint` in the owner Inbox projection. An event changing request/item details invalidates the displayed fingerprint until a new snapshot is loaded. A stale fingerprint is rejected without dispatch. This protects the shown operation even if a native provider updates content under the same ID. The V1 parent-chat action stores the link once its existing step completes; use the live external-agent thread list to open an executing thread before then. No new V1 streaming protocol is introduced.
