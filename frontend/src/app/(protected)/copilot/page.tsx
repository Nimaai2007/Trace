'use client'

import { FormEvent, useCallback, useEffect, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { ArrowUp, FileText, Plus, X } from 'lucide-react'
import { TraceMark } from '@/components/ui/brand'
import { trackPointer } from '@/components/ui/motion'
import { api, type CopilotCitation, type CopilotMessage, type CopilotSession } from '@/lib/api'
import { ErrorState, PageHeader, Skeleton } from '@/components/ui/shared'

const suggestedPrompts = [
  'Which source records have explicit calendar deadlines?',
  'Compare related incident-notification provisions in my documents.',
  'What evidence supports the open conflicts in this workspace?',
]

function createMessageId() {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `trace-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

function renderInlineMarkdown(text: string) {
  const parts = text.split(/(\*\*[^*]+\*\*)/g)
  return parts.map((part, index) => (
    part.startsWith('**') && part.endsWith('**')
      ? <strong key={index}>{part.slice(2, -2)}</strong>
      : <span key={index}>{part}</span>
  ))
}

function SafeMarkdown({ text }: { text: string }) {
  return (
    <div className="space-y-2 break-words text-[15px] leading-7">
      {text.split('\n').map((line, index) => {
        if (!line.trim()) return <div key={index} className="h-1" />
        if (line.startsWith('> ')) return <blockquote key={index} className="exhibit quote px-4 py-2">{renderInlineMarkdown(line.slice(2))}</blockquote>
        if (/^[-*] /.test(line)) return <div key={index} className="pl-4">• {renderInlineMarkdown(line.replace(/^[-*] /, ''))}</div>
        if (/^\d+\.\s/.test(line)) return <div key={index} className="pl-4">{renderInlineMarkdown(line)}</div>
        return <p key={index}>{renderInlineMarkdown(line)}</p>
      })}
    </div>
  )
}

export default function Copilot() {
  const [messages, setMessages] = useState<CopilotMessage[]>([])
  const [sessions, setSessions] = useState<CopilotSession[]>([])
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null)
  const [value, setValue] = useState('')
  const [busy, setBusy] = useState(false)
  const [historyLoading, setHistoryLoading] = useState(true)
  const [error, setError] = useState('')
  const [citationError, setCitationError] = useState('')
  const [openingCitation, setOpeningCitation] = useState<string | null>(null)
  const [visibleSources, setVisibleSources] = useState<Record<string, number>>({})
  const bottom = useRef<HTMLDivElement>(null)
  const composer = useRef<HTMLTextAreaElement>(null)
  const activeSessionRef = useRef<string | null>(null)
  const router = useRouter()

  const loadSession = useCallback(async (sessionId: string) => {
    setHistoryLoading(true)
    setError('')
    try {
      setMessages((await api.chatMessages(sessionId)).items)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Unable to load conversation history')
    } finally {
      setHistoryLoading(false)
    }
  }, [])

  useEffect(() => {
    void (async () => {
      try {
        const result = await api.chatSessions()
        setSessions(result.items)
        const saved = localStorage.getItem('trace_active_chat')
        const active = result.items.find(session => session.id === saved)?.id
          ?? result.items[0]?.id
          ?? null
        setActiveSessionId(active)
        activeSessionRef.current = active
        if (active) {
          await loadSession(active)
        } else {
          setHistoryLoading(false)
        }
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : 'Unable to load chats')
        setHistoryLoading(false)
      }
    })()
  }, [loadSession])
  useEffect(() => {
    if (messages.length) bottom.current?.scrollIntoView({ behavior: 'smooth', block: 'end' })
  }, [messages, busy])

  async function sendMessage(message: string) {
    const question = message.trim()
    if (!question || busy) return
    let targetSessionId = activeSessionId
    try {
      if (!targetSessionId) {
        const created = await api.createChatSession(question.slice(0, 80))
        targetSessionId = created.id
        setSessions(current => [created, ...current])
        setActiveSessionId(created.id)
        activeSessionRef.current = created.id
        localStorage.setItem('trace_active_chat', created.id)
        setMessages([])
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Unable to create chat')
      return
    }
    const requestSessionId = targetSessionId
    setError('')
    setMessages(current => [...current, { id: createMessageId(), role: 'user', content: question, citations: [], created_at: new Date().toISOString() }])
    setBusy(true)
    try {
      const response = await api.ask(question, requestSessionId)
      if (activeSessionRef.current === requestSessionId) {
        setMessages(current => [...current, {
          id: response.message_id,
          role: 'assistant',
          content: response.response,
          citations: response.citations,
          created_at: new Date().toISOString(),
          responder: response.responder,
        }])
      }
      setSessions(current => current.map(session => session.id === requestSessionId
        ? { ...session, title: session.title === 'New chat' ? question.slice(0, 80) : session.title, updated_at: new Date().toISOString() }
        : session))
      setValue('')
    } catch (cause) {
      setValue(question)
      setError(cause instanceof Error ? cause.message : 'Unable to send message')
    } finally {
      setBusy(false)
    }
  }

  async function newChat() {
    try {
      const created = await api.createChatSession('New chat')
      setSessions(current => [created, ...current])
      setActiveSessionId(created.id)
      activeSessionRef.current = created.id
      localStorage.setItem('trace_active_chat', created.id)
      setMessages([])
      setValue('')
      setError('')
      composer.current?.focus()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Unable to create chat')
    }
  }

  async function switchChat(sessionId: string) {
    setActiveSessionId(sessionId)
    activeSessionRef.current = sessionId
    localStorage.setItem('trace_active_chat', sessionId)
    setBusy(false)
    await loadSession(sessionId)
  }

  async function deleteChat(sessionId: string) {
    const session = sessions.find(item => item.id === sessionId)
    if (session && messages.length > 0 && !window.confirm(`Delete "${session.title}"?`)) return
    try {
      await api.deleteChatSession(sessionId)
      const remaining = sessions.filter(item => item.id !== sessionId)
      setSessions(remaining)
      if (activeSessionId === sessionId) {
        const next = remaining[0]?.id ?? null
        setActiveSessionId(next)
        activeSessionRef.current = next
        if (next) {
          localStorage.setItem('trace_active_chat', next)
          await loadSession(next)
        } else {
          localStorage.removeItem('trace_active_chat')
          setMessages([])
        }
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Unable to delete chat')
    }
  }

  async function clearChat() {
    if (!activeSessionId) return
    if (!window.confirm('Clear all messages in this chat?')) return
    try {
      await api.clearChatSession(activeSessionId)
      setMessages([])
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Unable to clear chat')
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    await sendMessage(value)
  }

  async function openCitation(citation: CopilotCitation) {
    setCitationError('')
    setOpeningCitation(citation.source_id)

    try {
      if (citation.kind === 'finding') {
        router.push(`/findings/${citation.source_id}`)
        return
      }
      if (citation.kind === 'graph_relationship') {
        router.push('/graph')
        return
      }

      let sourceDocumentId = citation.document_id ?? null
      if (!sourceDocumentId) {
        const list = await api.documents()
        const sourceDocument = list.items.find(document =>
          document.filename === citation.filename && document.title === citation.document,
        )
        if (!sourceDocument) {
          throw new Error(`The cited document "${citation.filename}" is not available in the document library.`)
        }
        sourceDocumentId = sourceDocument.id
      }

      const detail = await api.document(sourceDocumentId)
      const excerpt = citation.excerpt.trim()
      const matchingClause = detail.clauses.find(clause => {
        const sectionMatches = clause.reference === citation.section || clause.heading === citation.section
        const pageMatches = citation.page === null || clause.page === citation.page
        const textMatches = excerpt.length > 0 && (clause.text.includes(excerpt) || excerpt.includes(clause.text.trim()))
        return sectionMatches && pageMatches && textMatches
      }) ?? detail.clauses.find(clause => {
        const sectionMatches = clause.reference === citation.section || clause.heading === citation.section
        return sectionMatches && (citation.page === null || clause.page === citation.page)
      })

      router.push(`/documents/${sourceDocumentId}${matchingClause ? `#${matchingClause.id}` : '#source-text'}`)
    } catch (cause) {
      setCitationError(cause instanceof Error ? cause.message : 'Unable to open citation source')
    } finally {
      setOpeningCitation(null)
    }
  }

  return (
    <div className="mx-auto flex min-h-[calc(100vh-7rem)] max-w-[780px] flex-col">
      <PageHeader title="Copilot" description="Ask questions about the documents indexed in this workspace." />

      <div className="mt-8 flex flex-1 flex-col">
        <div className="mb-4 flex min-w-0 items-center gap-2 overflow-x-auto pb-1">
          <button type="button" className="btn btn-primary shrink-0" onClick={() => void newChat()}>
            <Plus size={16} aria-hidden="true" /> New chat
          </button>
          {sessions.map(session => (
            <div key={session.id} className={`flex shrink-0 items-center rounded-[var(--radius-control)] border ${activeSessionId === session.id ? 'border-ink bg-sand' : 'border-control bg-paper'}`}>
              <button type="button" className="max-w-44 truncate px-3 py-2 text-sm" onClick={() => void switchChat(session.id)}>
                {session.title}
              </button>
              <button type="button" className="p-2 text-secondary hover:text-critical" aria-label={`Delete ${session.title}`} onClick={() => void deleteChat(session.id)}>
                <X size={15} aria-hidden="true" />
              </button>
            </div>
          ))}
          {activeSessionId && messages.length > 0 && (
            <button type="button" className="btn btn-ghost shrink-0" onClick={() => void clearChat()}>Clear chat</button>
          )}
        </div>
        {historyLoading ? <Skeleton rows={3} /> : error && messages.length === 0 ? <ErrorState message={error} onRetry={() => activeSessionId ? void loadSession(activeSessionId) : void newChat()} /> : (
          <div className="flex flex-1 flex-col gap-6 pb-6">
            {!messages.length && (
              <div className="stagger my-auto flex flex-col items-center gap-3 py-6 text-center">
                <TraceMark size={64} animated />
                <h2 className="font-display mt-2 text-3xl font-medium">Ask your documents</h2>
                <p className="mb-4 text-secondary">Responses are grounded in retrieved source records.</p>
                <div className="grid w-full gap-3 sm:grid-cols-3">
                  {suggestedPrompts.map((prompt, index) => (
                    <button
                      key={prompt}
                      type="button"
                      onClick={() => {
                        setValue(prompt)
                        composer.current?.focus()
                      }}
                      onPointerMove={trackPointer}
                      className="panel spotlight animate-rise min-h-28 p-4 text-left text-sm leading-6 transition duration-300 hover:-translate-y-1 hover:border-control"
                      style={{ animationDelay: `${250 + index * 90}ms` }}
                    >
                      {prompt}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {messages.map(message => message.role === 'user' ? (
              <article key={message.id} aria-label="You" className="animate-rise flex justify-end">
                <p className="max-w-[85%] whitespace-pre-wrap break-words rounded-2xl rounded-br-md bg-sand px-5 py-3 text-sm font-medium leading-6 text-ink">{message.content}</p>
              </article>
            ) : (
              <article key={message.id} aria-label="Copilot" className="animate-rise flex gap-3">
                <span className="hidden sm:block"><TraceMark size={34} /></span>
                <div className="min-w-0 flex-1">
                  <div className="panel rounded-tl-md px-5 py-4">
                    <SafeMarkdown text={message.content} />
                  </div>
                  {message.responder && (
                    <p className="mt-2 text-xs text-secondary">
                      Response by: {message.responder.type === 'cache'
                        ? `Cache, first answered by ${message.responder.model || 'the model'}`
                        : message.responder.type === 'offline'
                          ? `Offline evidence engine${message.responder.reason ? ` — ${message.responder.reason}` : ''}`
                          : message.responder.type === 'model'
                            ? message.responder.model || 'Model'
                            : message.responder.label}
                    </p>
                  )}
                  {message.citations.length > 0 && (
                    <div className="mt-4">
                      <h3 className="mb-2 text-sm font-semibold text-secondary">Sources</h3>
                      <div className="grid gap-3 sm:grid-cols-2">
                        {message.citations.slice(0, visibleSources[message.id] ?? 6).map((citation, index) => {
                          const citationKey = `${message.id}-${citation.source_id}-${index}`
                          return (
                            <button
                              key={citationKey}
                              type="button"
                              disabled={openingCitation === citation.source_id}
                              onClick={() => void openCitation(citation)}
                              className="group animate-rise flex min-w-0 text-left transition duration-300 ease-[var(--ease-spring)] hover:-translate-y-1 disabled:opacity-60"
                              style={{ animationDelay: `${150 + index * 90}ms` }}
                            >
                              <span className="exhibit block w-full p-4">
                                <span className="flex items-center gap-2 pr-4 text-[13px] font-bold">
                                  <FileText size={15} aria-hidden="true" className="shrink-0" />
                                  <span className="min-w-0 break-all">{citation.filename}</span>
                                </span>
                                <span className="mt-1 block text-xs text-ink-soft">{citation.document}, {citation.section}{citation.page ? `, page ${citation.page}` : ''}</span>
                                <span className="font-display mt-3 line-clamp-4 text-[15px] leading-6">{citation.excerpt}</span>
                                <span className="mt-3 block text-xs font-semibold text-ink underline decoration-sand underline-offset-4 group-hover:decoration-ink">{openingCitation === citation.source_id ? 'Opening source…' : 'Open source'}</span>
                              </span>
                            </button>
                          )
                        })}
                      </div>
                      {message.citations.length > (visibleSources[message.id] ?? 6) && (
                        <button
                          type="button"
                          className="btn btn-ghost mt-3"
                          onClick={() => setVisibleSources(current => ({ ...current, [message.id]: message.citations.length }))}
                        >
                          Show more
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </article>
            ))}
            {busy && (
              <div role="status" className="animate-rise flex items-center gap-3 text-sm text-secondary">
                <span className="hidden sm:block"><TraceMark size={34} animated /></span>
                <span aria-hidden="true" className="flex gap-1.5">
                  {[0, 1, 2].map(dot => <span key={dot} className="typing-dot h-2 w-2 rounded-full bg-ink" style={{ animationDelay: `${dot * 150}ms` }} />)}
                </span>
                Retrieving evidence and preparing an answer…
              </div>
            )}
            <div ref={bottom} className="scroll-mb-44" />
          </div>
        )}
      </div>

      <div className="sticky bottom-0 z-10 -mx-1 bg-gradient-to-t from-porcelain from-70% to-transparent px-1 pb-4 pt-6">
        {error && messages.length > 0 && <p role="alert" className="animate-rise mb-3 rounded-lg bg-critical-surface px-3 py-2 text-sm text-critical">{error}</p>}
        {citationError && <p role="alert" className="animate-rise mb-3 rounded-lg bg-critical-surface px-3 py-2 text-sm text-critical">{citationError}</p>}

        <form onSubmit={submit} className="rounded-[var(--radius-panel)] border border-control bg-paper p-2 shadow-[var(--shadow-lift)] transition duration-300 focus-within:border-ink focus-within:shadow-[0_0_0_4px_rgb(201_181_156/50%),var(--shadow-lift)]">
          <textarea
            ref={composer}
            value={value}
            onChange={event => setValue(event.target.value)}
            onKeyDown={event => {
              if (event.key === 'Enter' && !event.shiftKey) {
                event.preventDefault()
                void sendMessage(value)
              }
            }}
            rows={2}
            placeholder="Ask a question about your documents…"
            aria-label="Ask Copilot a question"
            className="w-full resize-none border-0 bg-transparent px-3 py-2 text-[15px] text-foreground outline-none placeholder:text-secondary focus-visible:outline-none"
          />
          <div className="flex items-center justify-between gap-3 px-2 pb-1">
            <span className="text-xs text-secondary">Enter to send, Shift + Enter for a new line</span>
            <button type="submit" disabled={!value.trim() || busy} aria-label="Send message" className="btn btn-primary !w-11 !px-0">
              <ArrowUp size={18} aria-hidden="true" />
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}
