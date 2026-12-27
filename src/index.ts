import type { ChatDetail, ChatSummary, Extension, ExtensionHost, ExtensionPrompt } from '@kothar/extension-api'

// Second opinion: a subagent on another engine reviews a finished change or answer, and reports back like any
// subagent. It runs on the Review model list (Settings → Engines → Models), on the first model there whose engine
// isn't the asking chat's (NewChatSpec.avoidEngine); only when none is does it run on the same engine, and says so. Its
// turns are read only (turnOptions), so it reviews and never edits.

export const ROLE = 'review'
export const TOOL = 'second_opinion'
export const COMMAND = 'second-opinion'
// Before reviewers were marked in their own chat folders: the list of them, in the extension's own storage.
const REVIEWERS = 'reviewers.json'
// The mark in a reviewer's chat folder.
const REVIEWER_MARK = 'second-opinion/reviewer.json'
const NAME = 'Second opinion'
const REVIEW_LIST = 'Settings → Engines → Models → Review'

// What the user is told when the command's reviewer had no other engine to run on.
export const SAME_ENGINE_NOTE =
  `This second opinion runs on the same engine as this chat, since no model in ${REVIEW_LIST} runs on another one.`

export const LAST_TURN = 'the last turn in this chat: the user’s latest message and the reply to it, with any changes it made'

export const PROMPTS: ExtensionPrompt[] = [
  {
    id: 'reviewer',
    label: 'What the reviewer is asked',
    where: 'message',
    description: 'The reviewer subagent’s task. {what} is what to review; {focus} is the line about what to look at, if one was given.',
    text:
      'You are giving a second opinion, as a reviewer on a different model from the one that did the work. Your view of ' +
      'the chat above (as it was when you started) shows what was asked and done.\n\n' +
      'Review: {what}{focus}\n\n' +
      'This turn is read only: read the files, diffs and output you need, but don’t change anything. Reply with a one-line ' +
      'verdict (looks right, or has problems), then the problems you found, most serious first, each with where it is ' +
      '(file:line when there is one) and why it matters, then anything you would do differently. If it looks right, ' +
      'say so plainly; don’t invent problems.',
  },
  {
    id: 'read-only-reason',
    label: 'Told the reviewer when it tries to change something',
    where: 'message',
    text: 'You are reviewing for a second opinion: this turn is read only. Report what you find instead of changing it.',
  },
]

const promptOf = (host: ExtensionHost, id: string) =>
  typeof host.prompt === 'function' ? host.prompt(id) : PROMPTS.find((p) => p.id === id)!.text

/** The reviewer's task: the prompt with what to review and the focus filled in. */
export function reviewTask(template: string, what: string, focus?: string): string {
  const about = focus?.trim() ? `\nFocus on: ${focus.trim()}` : ''
  return template.replaceAll('{what}', what.trim()).replaceAll('{focus}', about)
}

// The reviewer chats this extension started, so their turns stay read only: a mark in each reviewer's own chat folder
// (host.chatStorage), which goes with the chat. Reviewers marked before that are in the extension's own REVIEWERS list,
// read until they're gone.
const marks = (host: ExtensionHost) => {
  const legacy = (): string[] => {
    try {
      const ids = JSON.parse(host.storage.read(REVIEWERS) ?? '[]') as unknown
      return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : []
    } catch {
      return []
    }
  }
  const marked = (id: string) => {
    try {
      return host.chatStorage(id).read(REVIEWER_MARK) !== undefined
    } catch {
      return false
    }
  }
  return {
    has: (id: string) => marked(id) || legacy().includes(id),
    add: (id: string) => host.chatStorage(id).write(REVIEWER_MARK, '{}\n'),
    drop(id: string) {
      const ids = legacy()
      if (!ids.includes(id)) return
      const rest = ids.filter((known) => known !== id)
      if (rest.length) host.storage.write(REVIEWERS, JSON.stringify(rest))
      else host.storage.remove(REVIEWERS)
    },
  }
}

// Starts reviewers and knows them from before their first turn. createChat sends the task itself, so Kothar can take the
// chat away again when the task can't be sent; the first turn may then begin before createChat returns. Kothar calls
// onChatCreated for the new chat before it sends the task, so that's where it's marked (created).
function openReviewers() {
  // Whose reviewer is being made: set only while createChat runs, which is synchronous.
  let startingFor: string | undefined
  // This run's reviewers, so one whose mark couldn't be written is read only all the same.
  const known = new Set<string>()
  return {
    has: (host: ExtensionHost, id: string) => known.has(id) || marks(host).has(id),
    created(host: ExtensionHost, chat: ChatSummary) {
      if (startingFor === undefined || chat.parentId !== startingFor || chat.name !== NAME) return
      known.add(chat.id)
      marks(host).add(chat.id)
    },
    removed(host: ExtensionHost, id: string) {
      known.delete(id)
      marks(host).drop(id)
    },
    /** A new reviewer below the chat, sent its task. Throws why it can't start. */
    start(host: ExtensionHost, chat: ChatSummary, task: string): string {
      startingFor = chat.id
      let id: string
      try {
        id = host.createChat({ parentId: chat.id, name: NAME, role: ROLE, avoidEngine: chat.engine, checkout: 'shared', task }).id
      } finally {
        startingFor = undefined
      }
      if (marks(host).has(id)) return id
      // Kothar only logs what onChatCreated throws. Without its mark it could edit after a restart, so it doesn't go on.
      known.add(id)
      try {
        marks(host).add(id)
      } catch (error) {
        host.interrupt(id)
        throw error
      }
      return id
    },
  }
}
type Reviewers = ReturnType<typeof openReviewers>

/** Starts a reviewer below the chat; what the asker is told about it. */
function startReview(reviewers: Reviewers, host: ExtensionHost, chat: ChatSummary, what: string, focus?: string) {
  if (!what.trim()) throw new Error('Say what to review.')
  const id = reviewers.start(host, chat, reviewTask(promptOf(host, 'reviewer'), what, focus))
  const started = host.chat(id)
  const engine = started?.runEngine ?? started?.engine ?? chat.engine
  const on = started?.model ? `${engine} · ${started.model}` : engine
  const sameEngine = engine === chat.engine
  return {
    chatId: id,
    engine,
    ...(started?.model && { model: started.model }),
    sameEngine,
    message: sameEngine
      ? `Started a second opinion (${id}) on ${on}, the same engine as this chat: no model in ` +
        `${REVIEW_LIST} runs on another engine. Its report comes back to you as a message; don’t poll it.`
      : `Started a second opinion (${id}) on ${on}. Its report comes back to you as a message; don’t poll it.`,
  }
}

const userChat = (chat: ChatSummary & { worker?: boolean }) => !chat.worker

const hasReply = (host: ExtensionHost, chat: ChatDetail) => host.messages(chat.id).some((m) => m.kind === 'talk')

export function createSecondOpinion(): Extension {
  const reviewers = openReviewers()
  return {
    id: 'second-opinion',
    name: 'Second opinion',
    summary: 'A second AI checks the work',
    docs: 'https://kothar.sh/docs/extensions/#second-opinion',
    description:
      'A reviewer on a different engine checks a finished change or answer and reports back, like any subagent. Ask the ' +
      'agent for a second opinion, or use Get a second opinion in the command palette. Pick its models in ' +
      `${REVIEW_LIST}.`,
    enabledByDefault: false,
    modelRoles: [{ id: ROLE, label: 'Review', description: 'Second opinions. The first model on another engine than the chat’s is used.' }],
    prompts: PROMPTS,

    tools: [
      {
        name: TOOL,
        description:
          'Get a second opinion: a read-only reviewer on a different engine checks a finished change or answer and ' +
          'reports back to you as a subagent does, so don’t poll it. Use it when the user asks for a second opinion or ' +
          'review, or before calling risky work done. Say what to review (a change, a file, an answer) and, if useful, ' +
          'what to focus on. When the report comes, tell the user what it found and what you’ll do about it.',
        inputSchema: {
          type: 'object',
          properties: {
            what: { type: 'string', description: 'What to review: the change, files, branch or answer, in a sentence or two.' },
            focus: { type: 'string', description: 'Optional: what to look at hardest, such as correctness, security or tests.' },
          },
          required: ['what'],
        },
        offered: userChat,
        run(input, { caller, host }) {
          const what = typeof input.what === 'string' ? input.what : ''
          const focus = typeof input.focus === 'string' ? input.focus : undefined
          return startReview(reviewers, host, caller, what, focus).message
        },
      },
    ],

    commands: [
      {
        id: COMMAND,
        label: 'Get a second opinion',
        hint: 'Another engine checks the last reply',
        shown: (chat) => userChat(chat),
        run(chat, { host }) {
          if (!hasReply(host, chat)) throw new Error('There’s no reply in this chat to review yet.')
          if (startReview(reviewers, host, chat, LAST_TURN).sameEngine) host.note(chat.id, SAME_ENGINE_NOTE)
        },
      },
    ],

    turnOptions(chat, { host }) {
      if (!chat.worker || !reviewers.has(host, chat.id)) return undefined
      return { readOnly: true, reason: promptOf(host, 'read-only-reason') }
    },

    onChatCreated(chat, { host }) {
      reviewers.created(host, chat)
    },

    onChatRemoved(chat, { host }) {
      reviewers.removed(host, chat.id)
    },
  }
}

export default createSecondOpinion()
