# Agent Note: Permanent session deletion through the web UI

Status: implemented

English | [中文](2026-08-17-session-delete.zh.md)

## Problem

Sessions could only be archived, never deleted. Archiving hides a session from every grouping surface but retains its log, its workspace accounting slot, and its search-index rows forever, so users had no way to permanently discard unwanted history — including transcripts containing secrets or large tool outputs. The web sidebar's session row menu ended at Archive, and no host RPC existed to tear a session down.

Deletion is not the same operation as the existing teardown paths. An agent-loop owner teardown disposes the agent but leaves the durable log; a workspace delete explicitly keeps every session log; and archiving keeps both. A delete must stop the live agent (or prove none exists), remove the durable artifact, and drop the session from every workspace account — while staying safe for cold sessions that no agent has ever resumed.

## Decision

### Host: `session.delete` RPC

A new unary `session.delete` on the sessions API (schema, `RpcMethodMap` row, `UNARY_ROUTES` row, `IApiClient` face and the `ApiProxy.sessions` map) resolves the session by id — attached session or persisted inspection — and then:

1. Rejects identities the subagent routing owns with the existing `agent-busy` fence.
2. Flushes the live session's buffered events through the store's `flush` barrier BEFORE disposal: the persistence coordinator's write-behind could otherwise materialize the artifact after our unlink and resurrect the session on the next listing.
3. Disposes the live agent. The teardown capability comes from two sources: `createApiRemoteAgentResolver` now returns `{ agentFor, disposeAgent }` and tracks the exact resume handles it minted, and the proxy records the handles its own `create`/`fork`/`ensureSession` calls mint. A failure to stop the agent fails the RPC as `internal`; nothing is deleted under a live session.
4. Detaches the session from every workspace entity that accounts it.
5. Unlinks the backend artifact (`sessionPersistence.locate` + `fs/promises.unlink`) and best-effort removes the now-empty session directory. `ENOENT` is idempotent success; a non-empty directory is kept.
6. Broadcasts `host/session-removed` when a cold session was deleted (live disposals already emit the frame through `session/disposed`), so the client drops the row without waiting for a re-pull.

The archived set is left untouched: a deleted session is never listed again, so a lingering archive id has no visible effect, and the registry exposes no public unarchive primitive to reuse.

### Client runtime: `deleteSession`

`SessionManager.deleteSession` calls the new RPC, applies the list-removal mutation locally (idempotent with the frame echo), moves the selection to the first remaining session — or clears it — when the removed session was current, flags the resident instance removed, and re-pulls the baseline so cold deletions disappear too. `SessionRuntime.delete` exposes it on the `ISessions` face; the fake API client gains `session.delete` for the test double.

### Web UI: menu entry with confirmation

The session row menu gains a destructive `Delete session` entry below Archive. Because deletion is permanent, it confirms through a browser-owned dialog (title, permanence description, pending status, error retry) mirroring the workspace-delete dialog; the dialog closes when the host promise resolves because the runtime has already dropped the row.

The endpoint name follows the workspace-domain precedent (`workspace.delete`) and the naming the [domain KV storage note](../../proposed/architecture/2026-07-24-domain-kv-storage-and-workspace.md) reserved for the session-delete capability.

## Boundary notes

- `ctx.sessions.flush` returns `false` when no durability listener participates (no persistence backend); the removal continues and the unlink is the only durable change.
- Deleting a session currently running a turn disposes the agent, which stops the loop and awaits its exit before the artifact is unlinked.
- The web-bg deployment plugin and this feature are independent: the patch shim used by the desktop wrapper re-applies this change to published artifacts and must never conflict with installer edits.

## Alternatives considered

- **`SessionPersistence.delete` backend primitive.** The [domain KV storage note](../../proposed/architecture/2026-07-24-domain-kv-storage-and-workspace.md) reserved a persistence-layer delete primitive plus a deleted event. This change deliberately ships without it: the JSONL backend's per-session artifact is directly addressable through the existing `locate` seam, so an unlink covers the shipped deployment with no new backend contract, while a backend whose `locate` returns `undefined` (SQLite) degrades to a metadata-only removal that still stops the agent and detaches workspace accounts. A persistence primitive stays open for a future backend that owns its artifacts.
- **Refuse deletion while the session runs.** Stopping the loop through the owned handle (`dispose()`) mirrors what the ACP bridge and agent-preset switching already do, keeps one user gesture meaningful, and removes the running-check state machine the proposed note sketched. The only failure surfaced as `internal` is a disposal that itself rejects.
- **Reuse archiving semantics.** Archiving keeps every byte and slot by design; a delete that merely archived would leave users with no way to reclaim storage or erase secrets. The two verbs stay distinct in the UI (Archive non-destructive, Delete destructive and confirmed).
- **`session.remove` naming.** The first implementation used `remove`; it was renamed to `delete` before submission for symmetry with `workspace.delete` and the proposed note's reserved endpoint name.

## Consequences

- The desktop wrapper's patch shim (`dsh-client`) re-applies this wire change to published artifacts; the shim and the upstream change now share one behavior, and the shim can be retired once this ships.
- The search index (`dsh-session-query-sqlite`) reconciles against the persistence listing, so a deleted session's rows disappear on the next reconciliation without a delete event.
- The projection cache row for a deleted session is inert: cache reads are identity-checked against a log that no longer exists.
- Delete is destructive by design; the confirmation dialog and the `agent-busy` fence for subagent-owned identities are the guard rails.
