import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  classifyDocument,
  extractDocument,
  extractEntities,
  extractProvisions,
  makeChunks,
  segmentDocument,
  sha256,
} from './document-engine'
import { hashPassword, type UserRecord } from './security'

export interface ClauseRecord {
  id: string
  document_id: string
  clause_ref: string | null
  heading: string | null
  body: string
  page_number: number | null
  ordinal: number
  clause_type: string
  parent_clause_id: string | null
  start_char: number
  end_char: number
}

export interface ChunkRecord {
  id: string
  document_id: string
  clause_id: string | null
  content: string
  page_number: number | null
  start_char: number
  end_char: number
  ordinal: number
}

export interface ObligationRecord {
  id: string
  document_id: string
  clause_id: string | null
  modality: string
  actor: string | null
  action: string
  recipient: string | null
  trigger_text: string | null
  condition_text: string | null
  exception_text: string | null
  deadline_text: string | null
  deadline_date: string | null
  deadline_value: number | null
  deadline_unit: string | null
  source_text: string
  confidence: number
  review_required: boolean
  created_at: string
}

export interface FindingRecord {
  id: string
  finding_type: string
  severity: string
  title: string
  description: string
  document_ids: string[]
  evidence: Array<{ document_id: string; document: string; text: string; deadline: string }>
  status: string
  confidence: number
  created_at: string
}

export interface GraphEdgeRecord {
  id: string
  source_id: string
  source_type: string
  target_id: string
  target_type: string
  relation: string
  provenance: string
  confidence: number
  review_status: string
  metadata_json: Record<string, string>
}

export interface ChatMessageRecord {
  id: string
  role: 'user' | 'assistant'
  content: string
  citations: Array<{
    source_id: string
    document: string
    filename: string
    section: string
    page: number | null
    excerpt: string
    kind: string
  }>
  created_at: string
}

export interface DocumentRecord {
  id: string
  filename: string
  title: string
  document_type: string
  sha256: string
  source_text: string
  page_count: number
  status: string
  metadata_json: Record<string, unknown>
  created_at: string
  processed_at: string | null
}

export interface TraceStore {
  initialized: boolean
  users: UserRecord[]
  documents: DocumentRecord[]
  clauses: ClauseRecord[]
  chunks: ChunkRecord[]
  obligations: ObligationRecord[]
  findings: FindingRecord[]
  graphEdges: GraphEdgeRecord[]
  chatMessages: ChatMessageRecord[]
}

const STOP = new Set(
  'the a an and or but if then when where while of to for in on by with from is are was were be been being shall must may will can should within into upon after before as at this that it its their they we you our your any such not no'.split(
    ' ',
  ),
)

export function terms(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9][a-z0-9_-]{1,}/g) ?? []).filter(w => !STOP.has(w))
}

function tokenSet(text: string): Set<string> {
  return new Set(terms(text))
}

function titleFromFilename(filename: string): string {
  const stem = path.basename(filename, path.extname(filename))
  return stem
    .replace(/[_-]+/g, ' ')
    .trim()
    .replace(/\b\w/g, ch => ch.toUpperCase())
}

function addEdgeUnique(store: TraceStore, edge: Omit<GraphEdgeRecord, 'id'>) {
  const exists = store.graphEdges.some(
    e => e.source_id === edge.source_id && e.target_id === edge.target_id && e.relation === edge.relation,
  )
  if (!exists) {
    store.graphEdges.push({ id: crypto.randomUUID(), ...edge })
  }
}

function deadlineHours(value: number | null, unit: string | null): number | null {
  if (value === null || !unit) return null
  const normalized = unit.toLowerCase().replace(/s$/, '')
  if (normalized === 'hour') return value
  if (normalized === 'day') return value * 24
  if (normalized === 'week') return value * 24 * 7
  if (normalized === 'month') return value * 24 * 30
  return value
}

export function classifyFindingSeverity(
  mismatchKind: string,
  leftText: string,
  rightText: string,
  leftValue: number | null = null,
  leftUnit: string | null = null,
  rightValue: number | null = null,
  rightUnit: string | null = null,
  overlap = 0,
): string {
  const combined = `${leftText} ${rightText}`.toLowerCase()
  const isIncident = /\b(incident|breach|security event|notify|notification)\b/.test(combined)
  const isRetention = /\b(retain|retention|logs?|delete|disposal|preserve)\b/.test(combined)

  if (mismatchKind === 'deadline') {
    const lHrs = deadlineHours(leftValue, leftUnit)
    const rHrs = deadlineHours(rightValue, rightUnit)
    const ratio = lHrs && rHrs ? Math.max(lHrs, rHrs) / Math.max(1e-6, Math.min(lHrs, rHrs)) : 1
    if (isIncident && ratio >= 2) return 'CRITICAL'
    if (isIncident) return 'HIGH'
    if (isRetention && ratio >= 1.5) return 'HIGH'
    if (ratio >= 2 && overlap >= 0.35) return 'HIGH'
    return 'MEDIUM'
  }
  if (mismatchKind === 'numeric commitment') {
    return overlap >= 0.25 ? 'MEDIUM' : 'REVIEW'
  }
  return 'REVIEW'
}

export function runCrossDocumentAnalysis(store: TraceStore, currentDoc: DocumentRecord) {
  const newObls = store.obligations.filter(o => o.document_id === currentDoc.id)
  const docMap = new Map(store.documents.map(d => [d.id, d]))
  const oldObls = store.obligations.filter(o => o.document_id !== currentDoc.id)

  for (const newObl of newObls) {
    const newTerms = tokenSet(`${newObl.action} ${newObl.source_text}`)
    if (!newTerms.size) continue
    for (const oldObl of oldObls) {
      const oldDoc = docMap.get(oldObl.document_id)
      if (!oldDoc) continue
      const oldTerms = tokenSet(`${oldObl.action} ${oldObl.source_text}`)
      if (!oldTerms.size) continue

      let shared = 0
      for (const t of newTerms) if (oldTerms.has(t)) shared += 1
      const union = newTerms.size + oldTerms.size - shared
      const overlap = shared / Math.max(1, union)
      const sameTopic = overlap >= 0.24

      const newAction = terms(newObl.action)[0] ?? ''
      const oldAction = terms(oldObl.action)[0] ?? ''
      const actionPair = new Set([newAction, oldAction])
      const sameAction =
        newAction === oldAction ||
        (actionPair.has('notify') && actionPair.has('inform')) ||
        (actionPair.has('retain') && actionPair.has('preserve'))

      let recipientsCompatible = true
      if (newObl.recipient && oldObl.recipient) {
        const nr = tokenSet(newObl.recipient)
        const or = tokenSet(oldObl.recipient)
        let rShared = 0
        for (const t of nr) if (or.has(t)) rShared += 1
        recipientsCompatible = rShared > 0 && rShared / Math.max(1, nr.size + or.size - rShared) >= 0.35
      } else if (newObl.recipient || oldObl.recipient) {
        recipientsCompatible = false
      }

      const differentDeadline = Boolean(
        newObl.deadline_text &&
          oldObl.deadline_text &&
          (newObl.deadline_value !== oldObl.deadline_value ||
            newObl.deadline_unit !== oldObl.deadline_unit ||
            newObl.deadline_date !== oldObl.deadline_date) &&
          sameAction &&
          recipientsCompatible &&
          overlap >= 0.28,
      )

      const newPct = newObl.source_text.match(/(\d+(?:\.\d+)?)\s*%/)
      const oldPct = oldObl.source_text.match(/(\d+(?:\.\d+)?)\s*%/)
      const differentMetric = Boolean(newPct && oldPct && newPct[1] !== oldPct[1] && overlap >= 0.22)

      const mismatchKind = differentDeadline ? 'deadline' : differentMetric ? 'numeric commitment' : null
      if (mismatchKind) {
        const newValue = differentDeadline ? (newObl.deadline_text ?? '') : (newPct?.[0] ?? '')
        const oldValue = differentDeadline ? (oldObl.deadline_text ?? '') : (oldPct?.[0] ?? '')
        const severity = classifyFindingSeverity(
          mismatchKind,
          newObl.source_text,
          oldObl.source_text,
          newObl.deadline_value,
          newObl.deadline_unit,
          oldObl.deadline_value,
          oldObl.deadline_unit,
          overlap,
        )
        const title = `Potential ${mismatchKind} inconsistency: ${newValue} vs ${oldValue}`
        const exists = store.findings.some(f => f.title === title && f.document_ids.includes(currentDoc.id))
        if (!exists) {
          store.findings.push({
            id: crypto.randomUUID(),
            finding_type: 'POTENTIAL_INCONSISTENCY',
            severity,
            title,
            description:
              'Related provisions contain different time limits or numeric commitments. This is a candidate for human review; party roles, scope, trigger definitions, precedence and exceptions have not been resolved.',
            document_ids: [currentDoc.id, oldDoc.id],
            evidence: [
              { document_id: currentDoc.id, document: currentDoc.title, text: newObl.source_text, deadline: newValue },
              { document_id: oldDoc.id, document: oldDoc.title, text: oldObl.source_text, deadline: oldValue },
            ],
            status: 'OPEN',
            confidence: Number(overlap.toFixed(2)),
            created_at: new Date().toISOString(),
          })
        }
        addEdgeUnique(store, {
          source_id: `provision:${newObl.id}`,
          source_type: 'Provision',
          target_id: `provision:${oldObl.id}`,
          target_type: 'Provision',
          relation: 'POTENTIALLY_INCONSISTENT_WITH',
          provenance: 'DETERMINISTIC_CANDIDATE_MATCH',
          confidence: Number(overlap.toFixed(2)),
          review_status: 'REQUIRES_HUMAN_REVIEW',
          metadata_json: {},
        })
      } else if (sameTopic) {
        addEdgeUnique(store, {
          source_id: `doc:${currentDoc.id}`,
          source_type: 'Document',
          target_id: `doc:${oldDoc.id}`,
          target_type: 'Document',
          relation: 'SHARES_TOPIC_WITH',
          provenance: 'TERM_OVERLAP',
          confidence: Number(overlap.toFixed(2)),
          review_status: 'UNVERIFIED',
          metadata_json: {},
        })
      }
    }
  }
}

export function ingestDocumentBuffer(store: TraceStore, data: Buffer, filename: string) {
  const safeFilename = path.basename(filename || 'document')
  const digest = sha256(data)
  const existing = store.documents.find(d => d.sha256 === digest)
  if (existing) {
    return {
      id: existing.id,
      filename: existing.filename,
      title: existing.title,
      status: existing.status,
      duplicate: true,
    }
  }

  const { text, pages } = extractDocument(data, safeFilename)
  if (text.trim().length < 30) {
    throw new Error(`${safeFilename} contains insufficient readable text`)
  }

  const docId = crypto.randomUUID()
  const now = new Date().toISOString()
  const doc: DocumentRecord = {
    id: docId,
    filename: safeFilename,
    title: titleFromFilename(safeFilename),
    document_type: classifyDocument(safeFilename, text),
    sha256: digest,
    source_text: text,
    page_count: pages,
    status: 'PROCESSING',
    metadata_json: { format: path.extname(safeFilename).toLowerCase(), characters: text.length },
    created_at: now,
    processed_at: null,
  }
  store.documents.push(doc)

  const rawClauses = segmentDocument(text)
  const clauseRows: ClauseRecord[] = rawClauses.map((item, ordinal) => ({
    id: crypto.randomUUID(),
    document_id: doc.id,
    clause_ref: item.clause_ref,
    heading: item.heading,
    body: (item.body || '').trim(),
    page_number: item.page,
    ordinal,
    clause_type: item.clause_type || 'PROVISION',
    parent_clause_id: null,
    start_char: item.start || 0,
    end_char: item.end || 0,
  }))
  const clauseByRef = new Map<string, ClauseRecord>()
  for (const row of clauseRows) {
    if (row.clause_ref) clauseByRef.set(row.clause_ref, row)
  }
  for (const row of clauseRows) {
    if (row.clause_ref && row.clause_ref.includes('.')) {
      const parentRef = row.clause_ref.slice(0, row.clause_ref.lastIndexOf('.'))
      const parent = clauseByRef.get(parentRef)
      if (parent) row.parent_clause_id = parent.id
    }
  }
  store.clauses.push(...clauseRows)

  const chunks = makeChunks(text)
  for (const item of chunks) {
    const parentClause = clauseRows.find(c => c.start_char <= item.start && item.start < Math.max(c.end_char, c.start_char + 1))
    store.chunks.push({
      id: crypto.randomUUID(),
      document_id: doc.id,
      clause_id: parentClause?.id ?? null,
      content: item.content,
      page_number: item.page,
      start_char: item.start,
      end_char: item.end,
      ordinal: item.ordinal,
    })
  }

  const provisions = extractProvisions(rawClauses)
  for (const p of provisions) {
    store.obligations.push({
      id: crypto.randomUUID(),
      document_id: doc.id,
      clause_id: clauseRows[p.clause_index]?.id ?? null,
      modality: p.modality,
      actor: p.actor,
      action: p.action,
      recipient: p.recipient,
      trigger_text: p.trigger_text,
      condition_text: p.condition_text,
      exception_text: p.exception_text,
      deadline_text: p.deadline_text,
      deadline_date: p.deadline_date,
      deadline_value: p.deadline_value,
      deadline_unit: p.deadline_unit,
      source_text: p.source_text,
      confidence: p.confidence,
      review_required: true,
      created_at: now,
    })
  }

  doc.status = 'PROCESSED'
  doc.processed_at = new Date().toISOString()

  const entities = extractEntities(text)
  for (const entity of entities) {
    addEdgeUnique(store, {
      source_id: `doc:${doc.id}`,
      source_type: 'Document',
      target_id: `entity:${entity.toLowerCase()}`,
      target_type: 'Entity',
      relation: 'MENTIONS',
      provenance: 'EXTRACTED_ENTITY',
      confidence: 0.65,
      review_status: 'UNVERIFIED',
      metadata_json: { entity },
    })
  }

  runCrossDocumentAnalysis(store, doc)

  return {
    id: doc.id,
    filename: doc.filename,
    title: doc.title,
    document_type: doc.document_type,
    status: doc.status,
    pages,
    clauses: clauseRows.length,
    chunks: chunks.length,
    provisions: provisions.length,
    entities: entities.length,
    graph_synced: false,
    duplicate: false,
  }
}

function findSamplesDir(): string | null {
  const candidates = [
    path.resolve(process.cwd(), 'samples', 'test-pack'),
    path.resolve(process.cwd(), '..', 'samples', 'test-pack'),
  ]
  for (const dir of candidates) {
    if (fs.existsSync(dir)) return dir
  }
  return null
}

function seedStore(store: TraceStore) {
  if (store.initialized) return
  store.initialized = true

  const adminEmail = (process.env.ADMIN_EMAIL || 'admin@trace.com').toLowerCase().trim()
  const adminPassword = process.env.ADMIN_PASSWORD || 'TRACE@123456'
  const adminName = process.env.ADMIN_NAME || 'TRACE Administrator'

  store.users.push({
    id: crypto.randomUUID(),
    email: adminEmail,
    full_name: adminName,
    password_hash: hashPassword(adminPassword),
    role: 'ADMIN',
    active: true,
    created_at: new Date().toISOString(),
  })

  const samplesDir = findSamplesDir()
  if (samplesDir) {
    const files = fs
      .readdirSync(samplesDir)
      .filter(f => f.endsWith('.md') && f.toLowerCase() !== 'readme.md')
      .sort()
    for (const file of files) {
      try {
        const data = fs.readFileSync(path.join(samplesDir, file))
        ingestDocumentBuffer(store, data, file)
      } catch {
        // Ignore unreadable sample file
      }
    }
  }
}

const globalForTrace = globalThis as typeof globalThis & { __traceStore?: TraceStore }

export function getStore(): TraceStore {
  if (!globalForTrace.__traceStore) {
    globalForTrace.__traceStore = {
      initialized: false,
      users: [],
      documents: [],
      clauses: [],
      chunks: [],
      obligations: [],
      findings: [],
      graphEdges: [],
      chatMessages: [],
    }
  }
  seedStore(globalForTrace.__traceStore)
  return globalForTrace.__traceStore
}
