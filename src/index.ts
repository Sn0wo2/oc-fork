import { OpenCode } from "@opencode/client"
import { discover, headers } from "@opencode/client/service"
import { Plugin } from "@opencode/plugin"

const spaces = /\s+/g
const prefixes = { branch: /^\/branch(?:\s+|$)/, fork: /^\/fork(?:\s+|$)/ }
const mergePrefix = /^\/merge(?:\s+|$)/
const relative = /^\d{1,3}$/

export default Plugin.define({
  id: "oc-fork",
  async setup(ctx) {
    const controller = new AbortController()
    const pending = new Map<string, { sessionID: string; run: (choice: string) => Promise<void> }>()
    const forms = ctx.session.form
    async function display(sessionID: string, title: string, description: string) {
      await forms.create({
        sessionID,
        title,
        fields: [{ type: "string", key: "choice", title: description, options: [{ value: "close", label: "Close" }] }],
      })
    }
    async function select(
      sessionID: string,
      title: string,
      options: { value: string; label: string; description?: string }[],
      run: (choice: string) => Promise<void>,
    ) {
      if (controller.signal.aborted) return
      const id = `frm_${crypto.randomUUID()}`
      pending.set(id, { sessionID, run })
      try {
        await forms.create({
          sessionID,
          id,
          title,
          fields: [{ type: "string", key: "choice", title: "Select", required: true, options }],
        })
        if (controller.signal.aborted) await forms.cancel({ sessionID, formID: id }).catch(() => {})
      } catch (error) {
        pending.delete(id)
        throw error
      }
    }
    void (async () => {
      for await (const event of ctx.event.subscribe({
        types: ["form.replied", "form.cancelled", "session.deleted"],
        signal: controller.signal,
      })) {
        if (event.type === "session.deleted") {
          for (const [id, item] of pending) if (item.sessionID === event.data.sessionID) pending.delete(id)
          continue
        }
        const item = pending.get(event.data.id)
        if (!item || item.sessionID !== event.data.sessionID) continue
        pending.delete(event.data.id)
        if (event.type !== "form.replied") continue
        const { choice } = event.data.answer
        if (typeof choice === "string")
          void item
            .run(choice)
            .catch(async (error) => {
              await display(item.sessionID, "Command failed", error instanceof Error ? error.message : "Request failed")
            })
            .catch(console.error)
      }
    })().catch((error) => {
      if (!controller.signal.aborted) console.error(error)
    })
    async function client(sessionID: string) {
      const endpoint = await discover()
      if (!endpoint) throw new Error("OpenCode background service unavailable")
      const api = OpenCode.make({
        baseUrl: endpoint.url,
        headers: endpoint.auth ? headers({ url: endpoint.url, auth: endpoint.auth }) : {},
      })
      const session = await ctx.session.get({ sessionID })
      const source = await api.session.get({ sessionID })
      if (source.projectID !== session.projectID || source.time.created !== session.time.created)
        throw new Error("Session belongs to another service")
      return api
    }
    const { forkCommand } = ctx.options ?? {}
    const name = forkCommand === "branch" ? "branch" : "fork"
    const registration = await ctx.command.transform((editor) => {
      editor.add({
        name: "merge",
        description: "Choose a fork answer to add to the original session’s context",
        async execute({ sessionID, prompt }) {
          const argument = prompt.text.trim().replace(mergePrefix, "").trim()
          if (argument !== "list")
            return display(
              sessionID,
              "/merge",
              "Usage: /merge list\n\nAdds a completed answer from a forked session to this session’s context.",
            )
          const source = await ctx.session.get({ sessionID })
          if (!source.fork) throw new Error("Run /merge inside a forked session")
          const parent = await ctx.session.get({ sessionID: source.fork.sessionID })
          const target = parent.title || parent.id
          const api = await client(sessionID)
          async function page(cursor?: string): Promise<void> {
            while (true) {
              const messages = await api.message.list({
                sessionID,
                type: "assistant",
                order: cursor ? undefined : "desc",
                limit: 20,
                cursor,
              })
              const replies = messages.data.flatMap((m) => {
                if (m.type !== "assistant" || m.time.created <= source.time.created || !m.time.completed || m.error)
                  return []
                const text = m.content
                  .flatMap((part) => (part.type === "text" ? [part.text] : []))
                  .join("\n\n")
                  .trim()
                return text ? [{ id: m.id, text }] : []
              })
              const next =
                messages.data.length === 20 && (messages.data.at(-1)?.time.created ?? 0) > source.time.created
                  ? messages.cursor.next
                  : undefined
              if (!replies.length) {
                if (!next) return display(sessionID, "Merge", "No completed answers in this fork")
                cursor = next
                continue
              }
              return select(
                sessionID,
                `Add answer to ${target}`,
                [
                  ...replies.map(({ id, text }) => {
                    return { value: id, label: text.replace(spaces, " ").slice(0, 150) }
                  }),
                  ...(next ? [{ value: "older", label: "Older answers…" }] : []),
                ],
                async (choice) => {
                  if (choice === "older" && next) return page(next)
                  const reply = replies.find((item) => item.id === choice)
                  if (!reply) return
                  await ctx.session.synthetic({
                    sessionID: parent.id,
                    id: `msg_merge_${sessionID}_${reply.id}`,
                    resume: false,
                    description: `/merge · ${source.title || sessionID}`,
                    text: `Reference answer from a fork (not a new request):\n\n${reply.text}`,
                    metadata: { source: "oc-fork", sessionID, messageID: reply.id },
                  })
                  await display(sessionID, "Added to context", target)
                },
              )
            }
          }
          await page()
        },
      })
      editor.add({
        name,
        description: "Fork before a message · search text · 1 = most recent · latest · msg_ID",
        async execute({ sessionID, prompt }) {
          const argument = prompt.text.trim().replace(prefixes[name], "").trim()
          if (!argument || argument === "help")
            return display(
              sessionID,
              `/${name}`,
              [
                `Usage: /${name} [latest | <n> | msg_ID | list | text]`,
                "",
                "latest · Fork before the newest message",
                "<n> · Fork before the nth most recent user message",
                "msg_ID · Fork before a specific message",
                "list · Pick from recent user messages",
                "text · Pick from user messages matching text",
              ].join("\n"),
            )
          const api = await client(sessionID)
          async function fork(before?: string) {
            const child = await api.session.fork({ sessionID, before })
            await display(sessionID, "Fork created", `${child.title}\n${child.id}`)
          }
          if (argument === "latest") return fork()
          if (argument.startsWith("msg_")) {
            const message = await api.session.message.get({ sessionID, messageID: argument })
            return fork(message.id)
          }
          if (relative.test(argument) && Number(argument) > 0) {
            let remaining = Number(argument)
            let cursor: string | undefined
            while (remaining > 0) {
              const limit = Math.min(remaining, 200)
              const messages = await api.message.list({
                sessionID,
                type: "user",
                order: cursor ? undefined : "desc",
                cursor,
                limit,
              })
              const message = messages.data[remaining - 1]
              if (message) return fork(message.id)
              if (!(messages.data.length && messages.cursor.next)) break
              remaining -= messages.data.length
              cursor = messages.cursor.next
            }
            throw new Error("No such user message")
          }
          const query = argument === "list" ? "" : argument.toLowerCase()
          async function page(cursor?: string): Promise<void> {
            let messages: Awaited<ReturnType<typeof api.message.list>>
            do {
              messages = await api.message.list({
                sessionID,
                type: "user",
                order: cursor ? undefined : "desc",
                limit: 25,
                cursor,
              })
              cursor = messages.data.length === 25 ? (messages.cursor.next ?? undefined) : undefined
            } while (
              cursor &&
              query &&
              !messages.data.some((m) => m.type === "user" && m.text.toLowerCase().includes(query))
            )
            const options = messages.data.flatMap((m) =>
              m.type === "user" && m.text.toLowerCase().includes(query)
                ? [
                    {
                      value: m.id,
                      label: m.text.replace(spaces, " ").slice(0, 120) || "Attachment",
                      description: new Date(m.time.created).toLocaleString(),
                    },
                  ]
                : [],
            )
            const next = cursor
            if (!options.length && query) return display(sessionID, "Fork", "No matching user messages")
            return select(
              sessionID,
              "Fork before message",
              [
                ...(query ? [] : [{ value: "latest", label: "Copy entire conversation" }]),
                ...options,
                ...(next ? [{ value: "older", label: "Older messages…" }] : []),
              ],
              async (choice) => {
                if (choice === "older" && next) return page(next)
                if (!query && choice === "latest") return fork()
                if (options.some((o) => o.value === choice)) await fork(choice)
              },
            )
          }
          await page()
        },
      })
    })
    await ctx.command.reload()
    return async () => {
      controller.abort()
      await Promise.allSettled(Array.from(pending, ([formID, { sessionID }]) => forms.cancel({ sessionID, formID })))
      pending.clear()
      await registration.dispose()
    }
  },
})
