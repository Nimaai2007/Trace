import crypto from 'node:crypto'
import path from 'node:path'
import { NextRequest } from 'next/server'
import { buildGraphSnapshot, maybeLlmAnswer, offlineAnswer, retrieveEvidence } from '@/lib/server/analysis'
import { SUPPORTED_EXTENSIONS } from '@/lib/server/document-engine'
import { issueToken, verifyPassword, verifyToken, type UserRecord } from '@/lib/server/security'
import { getStore, ingestDocumentBuffer } from '@/lib/server/store'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const MAX_UPLOAD_MB = Number(process.env.MAX_UPLOAD_MB || '50')

function requireUser(request: NextRequest): UserRecord | Response {
  const auth = request.headers.get('authorization') || ''
  if (!auth.toLowerCase().startsWith('bearer ')) {
    return Response.json({ detail: 'Authentication required' }, { status: 401 })
  }
  const token = auth.slice(7).trim()
  const claims = verifyToken(token)
  if (!claims) {
    return Response.json({ detail: 'Session is invalid or expired' }, { status: 401 })
  }
  const store = getStore()
  const user = store.users.find(u => u.id === claims.sub && u.active)
  if (!user) {
    return Response.json({ detail: 'Session is invalid or expired' }, { status: 401 })
  }
  return user
}

async function proxyExternal(request: NextRequest, pathParts: string[], base: string): Promise<Response> {
  const target = `${base.replace(/\/$/, '')}/${pathParts.join('/')}${request.nextUrl.search}`
  const headers = new Headers(request.headers)
  headers.delete('host')
  headers.delete('content-length')
  const body = ['GET', 'HEAD'].includes(request.method) ? undefined : await request.arrayBuffer()
  try {
    const response = await fetch(target, { method: request.method, headers, body, cache: 'no-store' })
    const responseHeaders = new Headers(response.headers)
    for (const name of ['content-encoding', 'content-length', 'transfer-encoding', 'connection']) {
      responseHeaders.delete(name)
    }
    return new Response(response.body, { status: response.status, headers: responseHeaders })
  } catch {
    return Response.json({ detail: 'Configured TRACE backend is unavailable.' }, { status: 503 })
  }
}

async function handle(request: NextRequest, context: { params: Promise<{ path: string[] }> }): Promise<Response> {
  const { path: pathParts } = await context.params
  const externalBase = (process.env.BACKEND_API_URL || '').trim()
  if (externalBase) {
    return proxyExternal(request, pathParts, externalBase)
  }

  const route = `/${pathParts.join('/')}`
  const method = request.method.toUpperCase()
  const store = getStore()

  if (route === '/health' && method === 'GET') {
    return Response.json({ status: 'ok', service: 'TRACE API' })
  }

  if (route === '/auth/login' && method === 'POST') {
    const body = (await request.json().catch(() => null)) as { email?: string; password?: string } | null
    const email = (body?.email || '').toLowerCase().trim()
    const password = body?.password || ''
    const user = store.users.find(u => u.email.toLowerCase() === email)
    if (!user || !user.active || !verifyPassword(password, user.password_hash)) {
      return Response.json({ detail: 'Incorrect email or password' }, { status: 401 })
    }
    return Response.json({
      access_token: issueToken(user),
      token_type: 'bearer',
      user: { id: user.id, email: user.email, full_name: user.full_name, role: user.role },
    })
  }

  const user = requireUser(request)
  if (user instanceof Response) return user

  if (route === '/auth/me' && method === 'GET') {
    return Response.json({ id: user.id, email: user.email, full_name: user.full_name, role: user.role })
  }

  if (route === '/system/status' && method === 'GET') {
    const hasLlm = Boolean((process.env.LLM_API_KEY || '').trim())
    const useBedrock = process.env.USE_BEDROCK === 'true'
    const hasS3 = Boolean((process.env.S3_BUCKET || '').trim())
    const hasSqs = Boolean((process.env.SQS_QUEUE_URL || '').trim())
    const useTextract = process.env.USE_TEXTRACT === 'true'
    const hasSns = Boolean((process.env.SNS_TOPIC_ARN || '').trim())
    const hasSecrets = Boolean((process.env.AWS_SECRETS_MANAGER_SECRET_ID || '').trim())
    const enablePgvector = process.env.ENABLE_PGVECTOR === 'true'
    return Response.json({
      database: enablePgvector ? 'rds-pgvector' : 'in-memory',
      graph: 'in-memory-mirror',
      storage: hasS3 ? 's3' : 'in-memory',
      queue: hasSqs ? 'sqs' : 'inline-local',
      ocr: useTextract ? 'textract-with-tesseract-fallback' : 'text-only-preview',
      embeddings: useBedrock ? process.env.BEDROCK_EMBEDDING_MODEL_ID || 'amazon.titan-embed-text-v2:0' : 'bm25-only',
      alerts: hasSns ? 'sns' : 'disabled',
      secrets: hasSecrets ? 'aws-secrets-manager' : 'env',
      llm: useBedrock ? `bedrock:${process.env.BEDROCK_MODEL_ID || 'amazon.nova-lite-v1:0'}` : hasLlm ? 'configured' : 'offline-evidence-mode',
      external_ai_enabled: hasLlm || useBedrock,
    })
  }

  if (route === '/documents/upload/init' && method === 'POST') {
    const body = (await request.json().catch(() => null)) as { filename?: string; content_type?: string; size_bytes?: number; sha256?: string } | null
    const filename = path.basename(body?.filename || '')
    const ext = path.extname(filename).toLowerCase()
    if (!filename || !SUPPORTED_EXTENSIONS.has(ext)) {
      return Response.json({ detail: `Unsupported format for ${filename || 'file'}. Use PDF, DOCX, TXT, MD or HTML.` }, { status: 415 })
    }
    if (body?.size_bytes && body.size_bytes > MAX_UPLOAD_MB * 1024 * 1024) {
      return Response.json({ detail: `${filename} exceeds the ${MAX_UPLOAD_MB} MB limit` }, { status: 413 })
    }
    if (body?.sha256) {
      const existing = store.documents.find(d => d.sha256 === body.sha256)
      if (existing) {
        return Response.json({ duplicate: true, document_id: existing.id, filename: existing.filename, status: existing.status })
      }
    }
    const documentId = crypto.randomUUID()
    return Response.json({
      duplicate: false,
      document_id: documentId,
      filename,
      mode: 'direct-api-upload',
      key: `${documentId}_${filename}`,
      upload_url: null,
      expires_in: Number(process.env.S3_PRESIGN_EXPIRES_SECONDS || '900'),
      headers: { 'Content-Type': body?.content_type || 'application/octet-stream' },
    })
  }

  if (route === '/documents/upload/complete' && method === 'POST') {
    return Response.json(
      { detail: 'Presigned S3 upload completion requires the Python backend configured with S3_BUCKET.' },
      { status: 501 },
    )
  }

  if (route === '/dashboard/overview' && method === 'GET') {
    const recentDocs = [...store.documents]
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .slice(0, 5)
      .map(d => ({ id: d.id, title: d.title, filename: d.filename, status: d.status, created_at: d.created_at }))
    const recentFindings = [...store.findings]
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .slice(0, 5)
      .map(f => ({ id: f.id, title: f.title, severity: f.severity, status: f.status, finding_type: f.finding_type }))
    return Response.json({
      kpis: {
        total_documents: store.documents.length,
        total_provisions: store.obligations.length,
        open_findings: store.findings.filter(f => f.status === 'OPEN').length,
        review_required: store.obligations.filter(o => o.review_required).length,
        total_deadlines: store.obligations.filter(o => Boolean(o.deadline_text)).length,
      },
      recent_documents: recentDocs,
      recent_findings: recentFindings,
    })
  }

  if (route === '/documents/upload' && method === 'POST') {
    const form = await request.formData().catch(() => null)
    if (!form) return Response.json({ detail: 'Invalid upload payload' }, { status: 400 })
    const files = form.getAll('files').filter((item): item is File => item instanceof File)
    if (!files.length) return Response.json({ detail: 'No files provided' }, { status: 400 })
    if (files.length > 30) return Response.json({ detail: 'Upload up to 30 files per batch' }, { status: 413 })

    const results: Array<Record<string, unknown>> = []
    const errors: Array<{ filename: string; error: string }> = []

    for (const file of files) {
      const filename = path.basename(file.name || 'document')
      const ext = path.extname(filename).toLowerCase()
      if (!SUPPORTED_EXTENSIONS.has(ext)) {
        errors.push({ filename, error: `Unsupported format for ${filename}. Use PDF, DOCX, TXT, MD or HTML.` })
        continue
      }
      const buffer = Buffer.from(await file.arrayBuffer())
      if (!buffer.length) {
        errors.push({ filename, error: `${filename} is empty` })
        continue
      }
      if (buffer.length > MAX_UPLOAD_MB * 1024 * 1024) {
        errors.push({ filename, error: `${filename} exceeds the ${MAX_UPLOAD_MB} MB limit` })
        continue
      }
      try {
        results.push(ingestDocumentBuffer(store, buffer, filename))
      } catch (err) {
        errors.push({ filename, error: err instanceof Error ? err.message : `Could not read ${filename}` })
      }
    }

    return Response.json({
      processed: results.filter(x => !x.duplicate).length,
      duplicates: results.filter(x => Boolean(x.duplicate)).length,
      documents: results,
      errors,
    })
  }

  if (route === '/documents' && method === 'GET') {
    const skip = Number(request.nextUrl.searchParams.get('skip') || '0')
    const limit = Math.min(Number(request.nextUrl.searchParams.get('limit') || '100'), 200)
    const sorted = [...store.documents].sort((a, b) => b.created_at.localeCompare(a.created_at))
    const slice = sorted.slice(skip, skip + limit)
    return Response.json({
      items: slice.map(d => ({
        id: d.id,
        filename: d.filename,
        title: d.title,
        document_type: d.document_type,
        status: d.status,
        page_count: d.page_count,
        created_at: d.created_at,
        clause_count: store.clauses.filter(c => c.document_id === d.id).length,
        provision_count: store.obligations.filter(o => o.document_id === d.id).length,
      })),
      total: sorted.length,
    })
  }

  if (pathParts[0] === 'documents' && pathParts.length === 2) {
    const documentId = pathParts[1]
    const doc = store.documents.find(d => d.id === documentId)
    if (!doc) return Response.json({ detail: 'Document not found' }, { status: 404 })

    if (method === 'GET') {
      const clauses = store.clauses
        .filter(c => c.document_id === doc.id)
        .sort((a, b) => a.ordinal - b.ordinal)
        .map(c => ({
          id: c.id,
          reference: c.clause_ref,
          heading: c.heading,
          text: c.body,
          page: c.page_number,
          type: c.clause_type,
          parent_clause_id: c.parent_clause_id,
        }))
      const provisions = store.obligations
        .filter(o => o.document_id === doc.id)
        .map(o => ({
          id: o.id,
          modality: o.modality,
          actor: o.actor,
          action: o.action,
          recipient: o.recipient,
          trigger: o.trigger_text,
          condition: o.condition_text,
          exception: o.exception_text,
          deadline: o.deadline_text,
          deadline_date: o.deadline_date,
          source_text: o.source_text,
          confidence: o.confidence,
          review_required: o.review_required,
        }))
      return Response.json({
        id: doc.id,
        filename: doc.filename,
        title: doc.title,
        document_type: doc.document_type,
        status: doc.status,
        source_text: doc.source_text,
        page_count: doc.page_count,
        clauses,
        provisions,
      })
    }

    if (method === 'DELETE') {
      const relatedIds = new Set([
        `doc:${doc.id}`,
        ...store.obligations.filter(o => o.document_id === doc.id).map(o => `provision:${o.id}`),
        ...store.clauses.filter(c => c.document_id === doc.id).map(c => `clause:${c.id}`),
      ])
      store.graphEdges = store.graphEdges.filter(e => !relatedIds.has(e.source_id) && !relatedIds.has(e.target_id))
      store.findings = store.findings.filter(f => !f.document_ids.includes(doc.id))
      store.obligations = store.obligations.filter(o => o.document_id !== doc.id)
      store.chunks = store.chunks.filter(c => c.document_id !== doc.id)
      store.clauses = store.clauses.filter(c => c.document_id !== doc.id)
      store.documents = store.documents.filter(d => d.id !== doc.id)
      return Response.json({ deleted: true, id: documentId })
    }
  }

  if (route === '/deadlines' && method === 'GET') {
    const docMap = new Map(store.documents.map(d => [d.id, d]))
    const clauseMap = new Map(store.clauses.map(c => [c.id, c]))
    const items = store.obligations
      .filter(o => Boolean(o.deadline_text))
      .map(o => {
        const doc = docMap.get(o.document_id)
        const clause = o.clause_id ? clauseMap.get(o.clause_id) : undefined
        return {
          id: o.id,
          document_id: o.document_id,
          document: doc?.title || 'Document',
          filename: doc?.filename || '',
          section: clause ? clause.clause_ref || clause.heading || 'Extracted provision' : 'Extracted provision',
          actor: o.actor,
          action: o.action,
          deadline: o.deadline_text,
          deadline_date: o.deadline_date,
          source_text: o.source_text,
          confidence: o.confidence,
          review_required: o.review_required,
        }
      })
      .sort((a, b) => a.document.localeCompare(b.document))
    return Response.json({ items, total: items.length })
  }

  if (route === '/findings' && method === 'GET') {
    const sorted = [...store.findings].sort((a, b) => b.created_at.localeCompare(a.created_at))
    return Response.json({ items: sorted, total: sorted.length })
  }

  if (pathParts[0] === 'findings' && pathParts.length === 2 && method === 'PATCH') {
    const finding = store.findings.find(f => f.id === pathParts[1])
    if (!finding) return Response.json({ detail: 'Finding not found' }, { status: 404 })
    const status = request.nextUrl.searchParams.get('status') || ''
    if (!['OPEN', 'IN_REVIEW', 'RESOLVED', 'DISMISSED'].includes(status)) {
      return Response.json({ detail: 'Invalid status' }, { status: 400 })
    }
    finding.status = status
    return Response.json({ id: finding.id, status: finding.status })
  }

  if (route === '/graph' && method === 'GET') {
    return Response.json(buildGraphSnapshot(store))
  }

  if (route === '/copilot/message' && method === 'POST') {
    const body = (await request.json().catch(() => null)) as { message?: string; document_id?: string | null } | null
    const message = (body?.message || '').trim()
    if (message.length < 2 || message.length > 6000) {
      return Response.json({ detail: 'Message must be between 2 and 6000 characters' }, { status: 422 })
    }
    const evidence = retrieveEvidence(store, message, body?.document_id)
    const llmResponse = evidence.length ? await maybeLlmAnswer(message, evidence) : null
    const provider = llmResponse ? 'configured-llm' : 'local-evidence-engine'
    const answer = llmResponse ?? offlineAnswer(message, evidence)
    const citations = evidence.map(e => ({
      source_id: e.id,
      document: e.document,
      filename: e.filename,
      section: e.section,
      page: e.page,
      excerpt: e.excerpt,
      kind: e.kind,
    }))
    store.chatMessages.push({
      id: crypto.randomUUID(),
      role: 'user',
      content: message,
      citations: [],
      created_at: new Date().toISOString(),
    })
    store.chatMessages.push({
      id: crypto.randomUUID(),
      role: 'assistant',
      content: answer,
      citations,
      created_at: new Date().toISOString(),
    })
    return Response.json({
      response: answer,
      citations,
      provider,
      evidence_count: citations.length,
      graph_context_used: evidence.some(e => e.kind === 'graph_relationship'),
      limitations:
        provider === 'configured-llm'
          ? []
          : [
              'Offline evidence synthesis is not unrestricted natural-language reasoning.',
              'Legal applicability and consequences require source verification and qualified review.',
            ],
    })
  }

  if (route === '/copilot/history' && method === 'GET') {
    const limit = Math.min(Number(request.nextUrl.searchParams.get('limit') || '50'), 100)
    const items = store.chatMessages.slice(-limit)
    return Response.json({ items })
  }

  return Response.json({ detail: `Not found: ${route}` }, { status: 404 })
}

export const GET = handle
export const POST = handle
export const PATCH = handle
export const DELETE = handle
