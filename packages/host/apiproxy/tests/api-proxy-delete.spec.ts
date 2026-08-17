/**
 * sessions.delete: permanent session deletion. Covers the cold path (persisted
 * artifact unlink + `host/session-removed` broadcast), the live path (dispose
 * the running agent before unlink), workspace-account detach, the unknown and
 * subagent-ownership mappings, an internal failure when disposal rejects, and
 * the idempotent ENOENT / non-empty-directory cases.
 */

import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { Inbox } from '@deepseek-ai/dsh-agent'
import type { Agent, AgentFactory } from '@deepseek-ai/dsh-agent'
import SessionStore from '@deepseek-ai/dsh-session'
import type { Session, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import UserQuestionService from '@deepseek-ai/dsh-user-questions'
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import type { HostFrame } from '@deepseek-ai/dsh-host-apiproxy/api'
import type { RpcRequest, RpcResponse } from '@deepseek-ai/dsh-host-apiproxy/api/rpc'
import { RpcId } from '@deepseek-ai/dsh-host-apiproxy/api/rpc'
import { createApiProxy } from '@deepseek-ai/dsh-host-apiproxy'
import { MemoryStorageBackend } from '../../../storage/storage-domain/tests/helpers/memory-backend.ts'

let nextRpc = 1

function request<P>(payload: P): RpcRequest<P> {
  return { rpcId: RpcId(`remove-${String(nextRpc++)}`), payload }
}

function expectOk<T>(response: RpcResponse<T>): T {
  expect(response.result.ok).toBe(true)
  if (!response.result.ok) throw new Error('unreachable')
  return response.result.value
}

async function nextHostFrame(
  stream: AsyncIterator<RpcRequest<HostFrame>>,
): Promise<RpcRequest<HostFrame>> {
  const next = await stream.next()
  if (next.done === true) throw new Error('Host stream ended before the expected increment')
  return next.value
}

function stubAgent(session: Session): Agent {
  return {
    id: session.id,
    options: {},
    session,
    inbox: new Inbox(session, { inserted: () => {}, discarded: () => {}, claimed: () => {} }),
    status: 'idle',
    ctx: new Context(),
    send: () => {},
    followup: () => {},
    steer: () => ({ outcome: Promise.resolve({ status: 'rejected' as const }) }),
    inject: () => {},
    cancel() {},
    runMaintenance: job => job(new AbortController().signal),
    whenIdle: () => Promise.resolve(),
  }
}

const coldHeader = (id: string, extra: Partial<SessionHeader> = {}): SessionHeader => ({
  id: id as SessionId,
  version: 0,
  cwd: '/proj',
  createdAt: 1,
  seedLength: 0,
  delegationDepth: 0,
  ...extra,
})

/**
 * Compose the API over real Session/Agent/Storage/Workspace services. The
 * persistence seam is a minimal stand-in whose `locate` points at real temp
 * files so the unlink path runs against the filesystem.
 */
async function harness(options: {
  headers?: SessionHeader[]
  locate?: (meta: SessionHeader) => { kind: string; path: string }
  failingDispose?: boolean
} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-apiproxy-remove-'))
  const disposed: SessionId[] = []
  const headers = options.headers ?? []
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(UserQuestionService)
  await ctx.plugin(Storage)
  ctx.storage.backend.register('memory', new MemoryStorageBackend())
  const storageDomain = new DomainFacility(ctx, { backend: 'memory', routes: {} })
  ctx.storage.mount('domain', storageDomain)
  ctx.provide('storageDomain', storageDomain)
  ctx.provide('sessionPersistence', {
    list: () => Promise.resolve(headers),
    inspect: async (id: SessionId) => {
      const header = headers.find(candidate => candidate.id === id)
      if (header === undefined) throw new Error(`inspect: unknown session "${id}"`)
      return { meta: header, events: [] }
    },
    locate: (meta: SessionHeader) => {
      if (options.locate !== undefined) return options.locate(meta)
      // Default: a real artifact under the temp root, mirroring the JSONL
      // backend's session-dir layout.
      const dir = join(root, meta.id)
      mkdirSync(dir, { recursive: true })
      const path = join(dir, 'session.jsonl')
      writeFileSync(path, JSON.stringify(meta), 'utf8')
      return { kind: 'jsonl', path }
    },
  } as never)
  await ctx.plugin(WorkspaceRegistry)

  const factory: AgentFactory = {
    async createAgent(_ownerCtx, createOptions) {
      const session = ctx.sessions.create(
        createOptions.sessionId,
        createOptions.meta === undefined ? {} : { meta: createOptions.meta },
      )
      const agent = stubAgent(session)
      const unregister = ctx.agents.register(agent)
      return {
        agent,
        dispose: async () => {
          if (options.failingDispose === true) throw new Error('dispose boom')
          disposed.push(session.id)
          unregister()
        },
      }
    },
    resume: () => Promise.reject(new Error('resume must not run: every source is attached')),
  }
  ctx.agents.setFactory(factory)

  const api = createApiProxy(ctx, {
    defaultModelSelection: () => ({ provider: 'p', model: 'm' }),
    cwd: root,
  })
  return { ctx, api, root, disposed }
}

describe('sessions.delete', () => {
  it('removes a cold session: artifact unlinked, session-removed frame broadcast', async () => {
    const { api, root } = await harness({
      headers: [coldHeader('session-cold')],
    })
    const stream = api.events.host(request({}), new AbortController().signal)[Symbol.asyncIterator]()
    // Materialize the artifact the harness's default locate() would lazily
    // create, so the pre-delete existence assertion observes real state.
    const artifactDir = join(root, 'session-cold')
    mkdirSync(artifactDir, { recursive: true })
    const artifact = join(artifactDir, 'session.jsonl')
    writeFileSync(artifact, '{}', 'utf8')
    expect(existsSync(artifact)).toBe(true)

    const response = await api.sessions.delete(request({ sessionId: 'session-cold' as SessionId }))
    expect(response.result.ok).toBe(true)
    if (!response.result.ok) return
    expect(response.result.value).toEqual({ removed: true })
    expect(existsSync(artifact)).toBe(false)
    expect(existsSync(join(root, 'session-cold'))).toBe(false)
    const frame = await nextHostFrame(stream)
    expect(frame.payload).toEqual({ type: 'host/session-removed', sessionId: 'session-cold' })
  })

  it('removes a live session: disposes the agent handle before unlinking', async () => {
    const { ctx, api, disposed, root } = await harness()
    const sessionId = expectOk(await api.sessions.create(request({ cwd: root }))).sessionId
    expect(ctx.agents.get(sessionId)).toBeDefined()

    const response = await api.sessions.delete(request({ sessionId }))
    expect(response.result.ok).toBe(true)
    if (!response.result.ok) return
    expect(disposed).toContain(sessionId)
    expect(ctx.agents.get(sessionId)).toBeUndefined()
    expect(existsSync(join(root, sessionId, 'session.jsonl'))).toBe(false)
  })

  it('detaches the session from its workspace account', async () => {
    const { ctx, api, root } = await harness()
    const workspace = await ctx.workspaceRegistry.create(root, 'proj')
    const sessionId = expectOk(await api.sessions.create(request({ cwd: root }))).sessionId
    await workspace.attachSession(sessionId)
    expect(workspace.sessionIds).toContain(sessionId)

    const response = await api.sessions.delete(request({ sessionId }))
    expect(response.result.ok).toBe(true)
    if (!response.result.ok) return
    expect(workspace.sessionIds).not.toContain(sessionId)
  })

  it('maps an unknown session to session-not-found', async () => {
    const { api } = await harness()
    const response = await api.sessions.delete(request({ sessionId: 'session-unknown' as SessionId }))
    expect(response.result.ok).toBe(false)
    if (!response.result.ok) {
      expect(response.result.error.code).toBe('session-not-found')
      expect(response.result.error.details).toEqual({ sessionId: 'session-unknown' })
    }
  })

  it('fences subagent-owned identities with agent-busy', async () => {
    const { api } = await harness({
      headers: [coldHeader('session-child', {
        origin: 'subagent', parentSession: 'session-parent' as SessionId, delegationDepth: 1,
      })],
    })
    const response = await api.sessions.delete(request({ sessionId: 'session-child' as SessionId }))
    expect(response.result.ok).toBe(false)
    if (!response.result.ok) expect(response.result.error.code).toBe('agent-busy')
  })

  it('reports internal when the live-agent disposal rejects', async () => {
    const { ctx, api, root } = await harness({ failingDispose: true })
    const sessionId = expectOk(await api.sessions.create(request({ cwd: root }))).sessionId
    expect(ctx.agents.get(sessionId)).toBeDefined()

    const response = await api.sessions.delete(request({ sessionId }))
    expect(response.result.ok).toBe(false)
    if (!response.result.ok) expect(response.result.error.code).toBe('internal')
  })

  it('succeeds idempotently when the artifact is already gone (ENOENT)', async () => {
    const { api, root } = await harness({
      headers: [coldHeader('session-missing')],
      locate: () => ({ kind: 'jsonl', path: join(root, 'session-missing', 'session.jsonl') }),
    })
    const response = await api.sessions.delete(request({ sessionId: 'session-missing' as SessionId }))
    expect(response.result.ok).toBe(true)
    if (!response.result.ok) return
    expect(response.result.value).toEqual({ removed: true })
  })

  it('succeeds when the artifact directory still holds other files (ENOTEMPTY)', async () => {
    const { api, root } = await harness({
      headers: [coldHeader('session-busy-dir')],
      locate: () => {
        const dir = join(root, 'session-busy-dir')
        mkdirSync(dir, { recursive: true })
        writeFileSync(join(dir, 'session.jsonl'), '{}', 'utf8')
        writeFileSync(join(dir, 'media.bin'), 'x', 'utf8')
        return { kind: 'jsonl', path: join(dir, 'session.jsonl') }
      },
    })
    const response = await api.sessions.delete(request({ sessionId: 'session-busy-dir' as SessionId }))
    expect(response.result.ok).toBe(true)
    if (!response.result.ok) return
    expect(response.result.value).toEqual({ removed: true })
    expect(existsSync(join(root, 'session-busy-dir', 'session.jsonl'))).toBe(false)
  })
})
