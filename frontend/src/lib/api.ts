const API = (process.env.NEXT_PUBLIC_API_URL || 'http://localhost:8000/api/v1').replace(/\/+$/, '')
const WAKEUP_DELAY_MS = 5000

let nextRequestId = 1
const slowRequests = new Set<number>()
const wakeupListeners = new Set<(wakingUp: boolean) => void>()

function notifyWakeup() {
  const wakingUp = slowRequests.size > 0
  wakeupListeners.forEach(listener => listener(wakingUp))
}

export function subscribeServerWakeup(listener: (wakingUp: boolean) => void): () => void {
  wakeupListeners.add(listener)
  listener(slowRequests.size > 0)
  return () => {
    wakeupListeners.delete(listener)
  }
}

export interface UserProfile {
  id: string
  email: string
  full_name: string
  role: string
}

export interface LoginResponse {
  access_token: string
  token_type: string
  user: UserProfile
}

export interface DocumentListItem {
  id: string
  filename: string
  title: string
  document_type: string
  status: string
  page_count: number
  created_at: string
  clause_count: number
  provision_count: number
}

export interface DocumentListResponse {
  items: DocumentListItem[]
  total: number
}

export interface DocumentClause {
  id: string
  reference: string | null
  heading: string | null
  text: string
  page: number | null
  type: string
  parent_clause_id: string | null
}

export interface DocumentProvision {
  id: string
  modality: string
  actor: string | null
  action: string
  recipient: string | null
  trigger: string | null
  condition: string | null
  exception: string | null
  deadline: string | null
  deadline_date: string | null
  source_text: string
  confidence: number
  review_required: boolean
}

export interface DocumentDetail {
  id: string
  filename: string
  title: string
  document_type: string
  status: string
  source_text: string
  page_count: number
  clauses: DocumentClause[]
  provisions: DocumentProvision[]
}

export interface UploadDocumentResult {
  id: string
  filename: string
  title: string
  status: string
  duplicate: boolean
  document_type?: string
  pages?: number
  clauses?: number
  chunks?: number
  provisions?: number
  entities?: number
  graph_synced?: boolean
}

export interface UploadResponse {
  processed: number
  duplicates: number
  documents: UploadDocumentResult[]
  errors: Array<{ filename: string; error: string }>
}

export interface FindingEvidence {
  document_id: string
  document: string
  text: string
  deadline: string
}

export interface Finding {
  id: string
  title: string
  description: string
  severity: string
  status: string
  finding_type: string
  document_ids: string[]
  evidence: FindingEvidence[]
  confidence: number
  created_at: string
}

export interface FindingsResponse {
  items: Finding[]
  total: number
}

export interface Deadline {
  id: string
  document_id: string
  document: string
  filename: string
  section: string
  actor: string | null
  action: string
  deadline: string
  deadline_date: string | null
  source_text: string
  confidence: number
  review_required: boolean
}

export interface DeadlinesResponse {
  items: Deadline[]
  total: number
}

export interface GraphNode {
  id: string
  label: string
  type: string
  status?: string
}

export interface GraphEdge {
  source: string
  target: string
  label: string
  confidence?: number
  review_status?: string
}

export interface GraphResponse {
  nodes: GraphNode[]
  edges: GraphEdge[]
  storage: string
}

export interface CopilotCitation {
  source_id: string
  document_id?: string | null
  document: string
  filename: string
  section: string
  page: number | null
  excerpt: string
  kind: string
}

export interface CopilotMessage {
  id: string
  role: 'user' | 'assistant'
  content: string
  citations: CopilotCitation[]
  created_at: string
  responder?: CopilotResponder | null
  intent?: string | null
  model?: string | null
  fallback_reason?: string | null
}

export interface CopilotResponder {
  type: 'quick' | 'scope' | 'model' | 'cache' | 'offline'
  label: string
  model?: string | null
  reason?: string | null
}

export interface CopilotHistoryResponse {
  items: CopilotMessage[]
}

export interface CopilotResponse {
  response: string
  citations: CopilotCitation[]
  provider: string
  evidence_count: number
  graph_context_used: boolean
  limitations: string[]
  session_id: string
  message_id: string
  responder: CopilotResponder
}

export interface CopilotSession {
  id: string
  title: string
  created_at: string
  updated_at: string
}

export interface CopilotSessionsResponse {
  items: CopilotSession[]
}

export class ApiError extends Error {
  status: number

  constructor(message: string, status: number) {
    super(message)
    this.name = 'ApiError'
    this.status = status
  }
}

function formatErrorDetail(detail: unknown, status: number): string {
  if (typeof detail === 'string' && detail.trim()) return detail
  if (Array.isArray(detail) && detail.length > 0) {
    const first = detail[0] as { msg?: unknown }
    if (typeof first?.msg === 'string' && first.msg.trim()) return first.msg
  }
  return `Request failed (${status})`
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = typeof window !== 'undefined' ? localStorage.getItem('trace_token') : null
  const headers = new Headers(init.headers)
  if (token) headers.set('Authorization', `Bearer ${token}`)
  if (!(init.body instanceof FormData) && init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json')

  const requestId = nextRequestId++
  const showWakeup = !path.startsWith('/documents/upload') && !path.startsWith('/copilot/message')
  const wakeupTimer = typeof window !== 'undefined' && showWakeup
    ? window.setTimeout(() => {
        slowRequests.add(requestId)
        notifyWakeup()
      }, WAKEUP_DELAY_MS)
    : undefined

  try {
    let res: Response
    try {
      res = await fetch(`${API}${path}`, { ...init, headers, cache: 'no-store' })
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') throw err
      throw new ApiError('Unable to reach the server. Please check that the backend is running and try again.', 0)
    }
    const data = await res.json().catch(() => ({}))
    if (!res.ok) {
      if (res.status === 401 && path !== '/auth/login') {
        localStorage.removeItem('trace_token')
        if (window.location.pathname !== '/login') window.location.assign('/login')
      }
      throw new ApiError(formatErrorDetail((data as { detail?: unknown }).detail, res.status), res.status)
    }
    return data as T
  } finally {
    if (wakeupTimer !== undefined) window.clearTimeout(wakeupTimer)
    if (slowRequests.delete(requestId)) notifyWakeup()
  }
}
export const api = {
  request,
  login: (email: string, password: string) => request<LoginResponse>('/auth/login', { method: 'POST', body: JSON.stringify({ email, password }) }),
  me: () => request<UserProfile>('/auth/me'),
  documents: () => request<DocumentListResponse>('/documents'),
  document: (id: string) => request<DocumentDetail>(`/documents/${id}`),
  upload: (files: File[]) => { const form = new FormData(); files.forEach(f => form.append('files', f)); return request<UploadResponse>('/documents/upload', { method: 'POST', body: form }) },
  removeDocument: (id: string) => request<{ deleted: boolean; id: string }>(`/documents/${id}`, { method: 'DELETE' }),
  findings: () => request<FindingsResponse>('/findings'),
  deadlines: () => request<DeadlinesResponse>('/deadlines'),
  updateFinding: (id: string, status: string) => request<{ id: string; status: string }>(`/findings/${id}?status=${encodeURIComponent(status)}`, { method: 'PATCH' }),
  graph: () => request<GraphResponse>('/graph'),
  ask: (message: string, session_id?: string, document_id?: string) => request<CopilotResponse>('/copilot/message', { method: 'POST', body: JSON.stringify({ message, session_id, document_id }) }),
  chatSessions: () => request<CopilotSessionsResponse>('/copilot/sessions'),
  createChatSession: (title = 'New chat') => request<CopilotSession>('/copilot/sessions', { method: 'POST', body: JSON.stringify({ title }) }),
  chatMessages: (sessionId: string) => request<CopilotHistoryResponse>(`/copilot/sessions/${sessionId}/messages`),
  deleteChatSession: (sessionId: string) => request<{ deleted: boolean; id: string }>(`/copilot/sessions/${sessionId}`, { method: 'DELETE' }),
  clearChatSession: (sessionId: string) => request<{ cleared: boolean; id: string }>(`/copilot/sessions/${sessionId}/messages`, { method: 'DELETE' }),
  status: () => request<{ database: string; graph: string; llm: string; external_ai_enabled: boolean }>('/system/status'),
}
