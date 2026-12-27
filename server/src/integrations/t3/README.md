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
| POST | `/hosts/:hostId/threads/:threadId/stop` | `runId` |
| POST | `/hosts/:hostId/threads/:threadId/approvals/:requestId` | `decision` of `accept`, `decline` or `cancel` |

Retain the same request ID, host and input when retrying a launch or send.
The adapter supplies stable T3 command, thread and message IDs. T3's command
receipts handle accepted retries. A live approval must still be pending in the
specified thread. Starting a thread always requests `approval-required`.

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
