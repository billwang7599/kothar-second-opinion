import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ChatDetail, Extension, ExtensionHost } from '@kothar/extension-api'
import { createFakeAdapter, type FakeStep } from '@kothar/core/fake'
import { startCore } from '@kothar/core/main'
import type { ChatEntry, ClientMessage, SessionOptions } from '@kothar/core/shared'
import { sandboxingMachine } from '@kothar/core/test-machine'
import { until } from '@kothar/core/test-wait'
import secondOpinion, { COMMAND, createSecondOpinion, LAST_TURN, PROMPTS, reviewTask, ROLE, SAME_ENGINE_NOTE, TOOL } from './index.ts'

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean()
})

const REVIEW: FakeStep[] = [{ type: 'text.completed', text: 'Verdict: looks right.' }]

// A core with two fake engines, alpha (the default) and beta, and Second opinion on. review: the Review list. before:
// extensions Kothar calls before it.
async function start(review: { engine: string; model: string }[], before: (garage: string) => Extension[] = () => []) {
  const garage = realpathSync(mkdtempSync(join(tmpdir(), 'kothar-second-opinion-')))
  cleanups.push(() => rmSync(garage, { recursive: true, force: true }))
  let host: ExtensionHost | undefined
  const extension = createSecondOpinion()
  extension.onStart = (context) => void (host = context.host)
  const sessions: { engine: string; options: SessionOptions }[] = []
  const engine = (id: string) => {
    const base = createFakeAdapter(REVIEW, 0)
    return {
      ...base,
      id,
      start: (...args: Parameters<typeof base.start>) => (sessions.push({ engine: id, options: args[1] }), base.start(...args)),
    }
  }
  const env = { KOTHAR_ENGINE: 'alpha', KOTHAR_GARAGE: garage, KOTHAR_WORK: join(garage, 'work'), KOTHAR_PORT: '0' }
  const kothar = await startCore({ env, adapters: [engine('alpha'), engine('beta')], extensions: [...before(garage), extension], machine: sandboxingMachine })
  cleanups.push(() => kothar.close(true))
  const { core } = kothar
  const handle = (m: ClientMessage) => core.handle(m, () => {})
  handle({ type: 'engine.setEnabled', engine: 'alpha', enabled: true })
  handle({ type: 'engine.setEnabled', engine: 'beta', enabled: true })
  handle({ type: 'workFolder.set', path: join(garage, 'work') })
  await core.refreshEngines()
  handle({ type: 'extension.setEnabled', extensionId: 'second-opinion', enabled: true })
  handle({ type: 'models.setList', role: 'chat', models: [{ engine: 'alpha', model: 'fake-small' }] })
  handle({ type: 'models.setList', role: ROLE, models: review })
  await until(() => host !== undefined)
  handle({ type: 'chat.create', name: 'Space' })
  const space = core.chats().findLast((c) => c.name === 'Space')!.id
  const detail = (id: string) => host!.chat(id) as ChatDetail
  const entries = (id: string) => host!.read(id) as unknown as ChatEntry[]
  return { core, garage, handle, host: () => host!, space, detail, entries, sessions, extension }
}

type Started = Awaited<ReturnType<typeof start>>
// The space's first message, replied to.
async function reply(t: Started) {
  t.handle({ type: 'chat.send', chatId: t.space, text: 'Fix the login bug' })
  await until(() => t.detail(t.space).status === 'idle' && t.host().messages(t.space).some((m) => m.kind === 'talk'))
}
const notes = (t: Started) => t.entries(t.space).flatMap((e) => (e.type === 'extension.note' ? [e.text] : []))

describe('Second opinion', () => {
  it('is off by default and declares one Review model list', () => {
    expect(secondOpinion.enabledByDefault).toBe(false)
    expect(secondOpinion.modelRoles).toEqual([expect.objectContaining({ id: 'review', label: 'Review' })])
    expect(secondOpinion.settings ?? []).toEqual([])
  })

  it('offers its tool and its palette command in a user’s chat, not in a subagent', () => {
    const tool = secondOpinion.tools!.find((t) => t.name === TOOL)!
    expect(tool.inputSchema.required).toEqual(['what'])
    expect(tool.offered({ id: 'a', name: 'Space', engine: 'alpha' })).toBe(true)
    expect(tool.offered({ id: 'b', name: 'Sub', engine: 'alpha', parentId: 'a', worker: true })).toBe(false)
    const command = secondOpinion.commands!.find((c) => c.id === COMMAND)!
    expect(command.label).toBe('Get a second opinion')
    const context = {} as Parameters<NonNullable<typeof command.shown>>[1]
    expect(command.shown!({ id: 'a', worker: false } as ChatDetail, context)).toBe(true)
    expect(command.shown!({ id: 'b', worker: true } as ChatDetail, context)).toBe(false)
  })

  it('fills in what to review and the focus', () => {
    const text = PROMPTS.find((p) => p.id === 'reviewer')!.text
    expect(reviewTask(text, ' the login fix ', 'security')).toContain('Review: the login fix\nFocus on: security')
    expect(reviewTask(text, 'the login fix')).not.toContain('{focus}')
  })

  it('starts a read-only reviewer on the first Review model whose engine isn’t the chat’s', async () => {
    const t = await start([
      { engine: 'alpha', model: 'fake-large' },
      { engine: 'beta', model: 'fake-large' },
      { engine: 'beta', model: 'fake-small' },
    ])
    const caller = t.detail(t.space)
    expect(caller.engine).toBe('alpha')
    const tool = t.extension.tools!.find((x) => x.name === TOOL)!
    const said = tool.run({ what: 'the login fix', focus: 'security' }, { caller, values: {}, host: t.host() }) as string
    const reviewer = t.core.chats().find((c) => c.parentId === t.space)!
    expect(reviewer).toMatchObject({ name: 'Second opinion', worker: true, role: 'review', engine: 'beta' })
    expect(t.detail(reviewer.id).model).toBe('fake-large')
    expect(said).toContain(`(${reviewer.id}) on beta · fake-large`)
    expect(said).not.toContain('same engine')
    // It's marked as a reviewer in its own chat folder, which goes with it, not in a list of the extension's.
    expect(existsSync(join(t.garage, 'chats', reviewer.id, 'second-opinion', 'reviewer.json'))).toBe(true)
    expect(existsSync(join(t.garage, 'extensions', 'second-opinion', 'reviewers.json'))).toBe(false)

    // Its task names what to review; its turn is read only, on beta.
    await until(() => t.sessions.some((s) => s.engine === 'beta'))
    const session = t.sessions.find((s) => s.engine === 'beta')!
    expect(session.options.readOnly).toBe(true)
    expect(session.options.model).toBe('fake-large')

    // Its reply comes back as a normal subagent report in the chat.
    await until(() => t.entries(t.space).some((e) => e.type === 'worker.report'))
    const report = t.entries(t.space).find((e) => e.type === 'worker.report')!
    expect(report).toMatchObject({ name: 'Second opinion', text: 'Verdict: looks right.' })
    expect(report).not.toHaveProperty('quiet')
  })

  it('runs on the same engine, and says so, when no Review model is on another engine', async () => {
    const t = await start([{ engine: 'alpha', model: 'fake-large' }])
    const tool = t.extension.tools!.find((x) => x.name === TOOL)!
    const said = tool.run({ what: 'the answer above' }, { caller: t.detail(t.space), values: {}, host: t.host() }) as string
    const reviewer = t.core.chats().find((c) => c.parentId === t.space)!
    expect(t.detail(reviewer.id)).toMatchObject({ engine: 'alpha', model: 'fake-large' })
    expect(said).toContain('the same engine as this chat')
    expect(said).toContain('Settings → Engines → Models → Review')
  })

  it('says so in the chat when the palette’s reviewer runs on the same engine', async () => {
    const t = await start([{ engine: 'alpha', model: 'fake-large' }])
    await reply(t)
    await t.extension.commands!.find((c) => c.id === COMMAND)!.run(t.detail(t.space), { host: t.host(), values: {} })
    expect(notes(t)).toEqual([SAME_ENGINE_NOTE])
  })

  it('reviews the last turn from the palette, once the chat has a reply', async () => {
    const t = await start([{ engine: 'beta', model: 'fake-small' }])
    const command = t.extension.commands!.find((c) => c.id === COMMAND)!
    const context = { host: t.host(), values: {} }
    expect(() => command.run(t.detail(t.space), context)).toThrow(/no reply/)

    await reply(t)
    await command.run(t.detail(t.space), context)
    const reviewer = t.core.chats().find((c) => c.parentId === t.space)!
    expect(reviewer).toMatchObject({ engine: 'beta', role: 'review' })
    const task = t.entries(reviewer.id).find((e) => e.type === 'user.message') as { text?: string } | undefined
    expect(task?.text ?? '').toContain(`Review: ${LAST_TURN}`)
    // On another engine, there's nothing to say.
    expect(notes(t)).toEqual([])
  })

  it('adds its Review list to Settings → Engines → Models only while it’s on', async () => {
    const t = await start([])
    const info = () => t.core.extensions().find((e) => e.id === 'second-opinion')!
    expect(info().modelRoles).toEqual([expect.objectContaining({ id: 'review', label: 'Review' })])
    t.handle({ type: 'extension.setEnabled', extensionId: 'second-opinion', enabled: false })
    expect(info().modelRoles).toBeUndefined()
  })

  const ask = (t: Started, what = 'the login fix') =>
    t.extension.tools!.find((x) => x.name === TOOL)!.run({ what }, { caller: t.detail(t.space), values: {}, host: t.host() }) as string
  const isReadOnly = (t: Started, id: string) => t.extension.turnOptions!(t.detail(id), { host: t.host(), values: {} })?.readOnly === true
  const below = (t: Started) => t.core.chats().filter((c) => c.parentId === t.space)

  it('is read only from its first turn, whether it starts at once or waits for a free slot', async () => {
    const t = await start([{ engine: 'beta', model: 'fake-small' }])
    t.handle({ type: 'workers.set', limit: 1 })
    ask(t, 'the first change')
    ask(t, 'the second change')
    // The first has its slot already; the second’s task waits in its queue.
    expect(below(t).map((c) => c.status !== 'idle')).toEqual([true, false])
    expect(below(t)[1]!.queue).toMatchObject([{ text: expect.stringContaining('Review: the second change') }])
    await until(() => t.entries(t.space).filter((e) => e.type === 'worker.report').length === 2)
    expect(t.sessions.filter((s) => s.engine === 'beta').map((s) => s.options.readOnly)).toEqual([true, true])
  })

  it('makes nothing else read only when a reviewer can’t start', async () => {
    const t = await start([{ engine: 'beta', model: 'fake-small' }])
    const engines = (enabled: boolean) => {
      for (const engine of ['alpha', 'beta']) t.handle({ type: 'engine.setEnabled', engine, enabled })
    }
    engines(false)
    expect(() => ask(t)).toThrow(/is off/)
    // Kothar 0.6.0 leaves the reviewer, still read only; later ones take it away again.
    expect(below(t).every((c) => isReadOnly(t, c.id))).toBe(true)
    engines(true)
    // Another subagent, even one that looks the same.
    const { id } = t.host().createChat({ parentId: t.space, name: 'Second opinion', role: ROLE })
    expect(isReadOnly(t, id)).toBe(false)
  })

  it('stops a reviewer it can’t mark, which is read only all the same', async () => {
    // A file where the mark's folder goes.
    const t = await start([{ engine: 'beta', model: 'fake-small' }], (garage) => [
      {
        id: 'in-the-way',
        name: 'In the way',
        description: '',
        enabledByDefault: true,
        onChatCreated: (chat) => {
          if (chat.worker) writeFileSync(join(garage, 'chats', chat.id, 'second-opinion'), '')
        },
      },
    ])
    let id = ''
    const removed = t.extension.onChatRemoved!
    t.extension.onChatRemoved = (chat, context) => ((id = chat.id), removed(chat, context))
    expect(() => ask(t)).toThrow(/ENOTDIR|EEXIST/)
    const [reviewer] = below(t)
    if (reviewer) expect(isReadOnly(t, reviewer.id)).toBe(true)
    await until(() => below(t).length === 0)
    expect(id).not.toBe('')
    expect(t.sessions.filter((s) => s.engine === 'beta').every((s) => s.options.readOnly)).toBe(true)
  })

  it('leaves other subagents’ turns alone', async () => {
    const t = await start([{ engine: 'beta', model: 'fake-small' }])
    const turn = t.extension.turnOptions!
    expect(turn({ ...t.detail(t.space) }, { host: t.host(), values: {} })).toBeUndefined()
    expect(turn({ ...t.detail(t.space), id: 'other', worker: true }, { host: t.host(), values: {} })).toBeUndefined()
  })
})
