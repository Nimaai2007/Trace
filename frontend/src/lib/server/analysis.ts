import { type TraceStore, terms } from './store'

export interface EvidenceRecord {
  id: string
  document_id: string | null
  document: string
  filename: string
  section: string
  page: number | null
  excerpt: string
  kind: string
  score?: number
  modality?: string
  deadline?: string | null
  deadline_date?: string | null
  actor?: string | null
  action?: string
  title?: string
  severity?: string
  confidence?: number
  evidence?: Array<{ document_id: string; document: string; text: string; deadline: string }>
  provenance?: string
  review_status?: string
}

function bm25(query: string, docs: Array<{ record: EvidenceRecord; text: string }>, limit = 8): EvidenceRecord[] {
  const q = new Set(terms(query))
  if (!q.size || !docs.length) return []
  const tokenized = docs.map(d => terms(d.text))
  const n = tokenized.length
  const avgdl = tokenized.reduce((sum, ts) => sum + ts.length, 0) / Math.max(n, 1)
  const df = new Map<string, number>()
  for (const ts of tokenized) {
    for (const term of new Set(ts)) {
      df.set(term, (df.get(term) ?? 0) + 1)
    }
  }
  const scored: Array<{ score: number; record: EvidenceRecord }> = []
  docs.forEach(({ record }, index) => {
    const ts = tokenized[index]
    const tf = new Map<string, number>()
    for (const term of ts) tf.set(term, (tf.get(term) ?? 0) + 1)
    let score = 0
    for (const term of q) {
      const freq = tf.get(term)
      if (!freq) continue
      const docFreq = df.get(term) ?? 0
      const idf = Math.log(1 + (n - docFreq + 0.5) / (docFreq + 0.5))
      score += (idf * (freq * 2.2)) / (freq + 1.2 * (0.25 + (0.75 * ts.length) / Math.max(avgdl, 1)))
    }
    if (score > 0) scored.push({ score, record })
  })
  scored.sort((a, b) => b.score - a.score)
  return scored.slice(0, limit).map(({ score, record }) => ({ ...record, score: Number(score.toFixed(4)) }))
}

export function retrieveEvidence(store: TraceStore, query: string, documentId?: string | null): EvidenceRecord[] {
  const docMap = new Map(store.documents.map(d => [d.id, d]))
  const clauseMap = new Map(store.clauses.map(c => [c.id, c]))
  const oblMap = new Map(store.obligations.map(o => [o.id, o]))

  const candidates: Array<{ record: EvidenceRecord; text: string }> = []
  for (const chunk of store.chunks) {
    if (documentId && chunk.document_id !== documentId) continue
    const doc = docMap.get(chunk.document_id)
    if (!doc) continue
    const clause = chunk.clause_id ? clauseMap.get(chunk.clause_id) : undefined
    const section = clause ? clause.clause_ref || clause.heading || `Chunk ${chunk.ordinal + 1}` : `Chunk ${chunk.ordinal + 1}`
    candidates.push({
      record: {
        id: chunk.id,
        document_id: doc.id,
        document: doc.title,
        filename: doc.filename,
        section,
        page: chunk.page_number,
        excerpt: chunk.content.slice(0, 2200),
        kind: 'document_text',
      },
      text: chunk.content,
    })
  }

  const allDeadlineRecords: EvidenceRecord[] = []
  for (const obl of store.obligations) {
    if (documentId && obl.document_id !== documentId) continue
    const doc = docMap.get(obl.document_id)
    if (!doc) continue
    const clause = obl.clause_id ? clauseMap.get(obl.clause_id) : undefined
    const section = clause ? clause.clause_ref || clause.heading || 'Extracted provision' : 'Extracted provision'
    const content = `${obl.modality}: ${obl.actor || 'Unspecified actor'} ${obl.action}. Deadline: ${obl.deadline_text || 'Not specified'}. Condition: ${obl.condition_text || 'Not specified'}. Exception: ${obl.exception_text || 'Not specified'}. Source: ${obl.source_text}`
    const record: EvidenceRecord = {
      id: obl.id,
      document_id: doc.id,
      document: doc.title,
      filename: doc.filename,
      section,
      page: clause?.page_number ?? null,
      excerpt: obl.source_text,
      kind: 'provision',
      modality: obl.modality,
      deadline: obl.deadline_text,
      deadline_date: obl.deadline_date,
      actor: obl.actor,
      action: obl.action,
    }
    candidates.push({ record, text: content })
    if (obl.deadline_text) allDeadlineRecords.push(record)
  }

  let ranked = bm25(query, candidates, 12)
  const queryLower = query.toLowerCase()
  let domainPattern: RegExp | null = null
  if (['incident', 'notification', 'notify', 'breach'].some(k => queryLower.includes(k))) {
    domainPattern = /\b(incident|notify|notification|breach)\b/i
  } else if (['retention', 'retain', 'logs'].some(k => queryLower.includes(k))) {
    domainPattern = /\b(retain|retention|logs?)\b/i
  } else if (['availability', 'uptime', 'service level'].some(k => queryLower.includes(k))) {
    domainPattern = /\b(availability|uptime|service level)\b/i
  }

  const isDeadlineQuery = ['deadline', 'deadlines', 'time limit', 'notification', 'notify', 'reporting window'].some(k =>
    queryLower.includes(k),
  )
  const isNotificationQuery = ['notification', 'notify', 'incident', 'breach'].some(k => queryLower.includes(k))
  if (isDeadlineQuery) {
    const deadlineRecords = isNotificationQuery
      ? allDeadlineRecords.filter(r => /^\s*(notify|inform|report|provide notice)/i.test(r.action ?? ''))
      : allDeadlineRecords
    const byId = new Map(ranked.map(r => [r.id, r]))
    for (const record of deadlineRecords) {
      if (!byId.has(record.id)) byId.set(record.id, { ...record, score: 0.1 })
    }
    ranked = [...byId.values()].sort((a, b) => (b.score ?? 0) - (a.score ?? 0)).slice(0, 50)
    if (isNotificationQuery) {
      ranked = ranked.filter(r => r.kind !== 'provision' || /^\s*(notify|inform|report|provide notice)/i.test(r.action ?? ''))
    }
  }

  if (domainPattern) {
    ranked = ranked.filter(r => r.kind !== 'provision' || domainPattern!.test(r.excerpt))
  }

  const owningDoc = (nodeId: string): string | null => {
    if (nodeId.startsWith('doc:')) return nodeId.slice(4)
    if (nodeId.startsWith('provision:')) return oblMap.get(nodeId.slice(10))?.document_id ?? null
    if (nodeId.startsWith('clause:')) return clauseMap.get(nodeId.slice(7))?.document_id ?? null
    return null
  }

  const seedRecords = ranked.filter(r => r.kind === 'provision')
  const selectedDocs = new Set((seedRecords.length ? seedRecords : ranked).map(r => r.document_id).filter(Boolean) as string[])
  const relatedDocs = new Set(selectedDocs)
  const relevantEdges = []

  for (const edge of store.graphEdges) {
    const sourceDoc = owningDoc(edge.source_id)
    const targetDoc = owningDoc(edge.target_id)
    const docMatches = (sourceDoc && selectedDocs.has(sourceDoc)) || (targetDoc && selectedDocs.has(targetDoc))
    const relMatches =
      edge.relation === 'POTENTIALLY_INCONSISTENT_WITH' ||
      edge.relation === 'SHARES_TOPIC_WITH' ||
      (queryLower.includes('entity') && edge.relation === 'MENTIONS')
    if (!docMatches || !relMatches) continue
    if (domainPattern && edge.relation === 'POTENTIALLY_INCONSISTENT_WITH') {
      const left = oblMap.get(edge.source_id.slice(10))
      const right = oblMap.get(edge.target_id.slice(10))
      if (!domainPattern.test(`${left?.source_text ?? ''} ${right?.source_text ?? ''}`)) continue
    } else if (domainPattern && edge.relation === 'SHARES_TOPIC_WITH') {
      continue
    }
    relevantEdges.push(edge)
    if (sourceDoc) relatedDocs.add(sourceDoc)
    if (targetDoc) relatedDocs.add(targetDoc)
  }

  const existingIds = new Set(ranked.map(r => r.id))
  for (const obl of store.obligations) {
    if (!relatedDocs.has(obl.document_id) || selectedDocs.has(obl.document_id) || existingIds.has(obl.id)) continue
    if (domainPattern && !domainPattern.test(obl.source_text)) continue
    const doc = docMap.get(obl.document_id)
    if (!doc) continue
    const clause = obl.clause_id ? clauseMap.get(obl.clause_id) : undefined
    ranked.push({
      id: obl.id,
      document_id: doc.id,
      document: doc.title,
      filename: doc.filename,
      section: clause ? clause.clause_ref || clause.heading || 'Extracted provision' : 'Extracted provision',
      page: clause?.page_number ?? null,
      excerpt: obl.source_text,
      kind: 'provision',
      modality: obl.modality,
      deadline: obl.deadline_text,
      deadline_date: obl.deadline_date,
      actor: obl.actor,
      action: obl.action,
      score: 0.05,
    })
  }

  const findingCandidates: Array<{ record: EvidenceRecord; text: string }> = []
  for (const finding of store.findings) {
    if (!finding.document_ids.some(id => relatedDocs.has(id))) continue
    const evidenceText = finding.evidence.map(item => item.text).join(' ')
    if (['incident', 'notification', 'breach'].some(k => queryLower.includes(k)) && !/\b(incident|notification|notify|breach)\b/i.test(evidenceText)) {
      continue
    }
    if (['retention', 'log retention', 'logs'].some(k => queryLower.includes(k)) && !/\b(retain|retention|logs?)\b/i.test(evidenceText)) {
      continue
    }
    if (['availability', 'uptime', 'service level'].some(k => queryLower.includes(k)) && !/\b(availability|uptime|service level)\b/i.test(evidenceText)) {
      continue
    }
    findingCandidates.push({
      record: {
        id: finding.id,
        document_id: null,
        document: 'TRACE finding',
        filename: 'Finding record',
        section: finding.finding_type,
        page: null,
        excerpt: finding.description,
        kind: 'finding',
        title: finding.title,
        severity: finding.severity,
        confidence: finding.confidence,
        evidence: finding.evidence,
      },
      text: `${finding.title} ${finding.description} ${evidenceText}`,
    })
  }
  let matchedFindings = bm25(query, findingCandidates, 5)
  if (!matchedFindings.length && ['conflict', 'inconsistency', 'finding', 'risk'].some(k => queryLower.includes(k))) {
    matchedFindings = findingCandidates.slice(0, 5).map(({ record }) => ({ ...record, score: 0.1 }))
  }
  ranked.push(...matchedFindings)

  for (const edge of relevantEdges.slice(0, 8)) {
    const sourceDoc = owningDoc(edge.source_id)
    const targetDoc = owningDoc(edge.target_id)
    const sourceLabel = (sourceDoc && docMap.get(sourceDoc)?.title) || edge.source_id
    const targetLabel = (targetDoc && docMap.get(targetDoc)?.title) || edge.target_id
    ranked.push({
      id: edge.id,
      document_id: sourceDoc,
      document: 'TRACE knowledge graph',
      filename: 'Graph relationship',
      section: edge.relation,
      page: null,
      excerpt: `${sourceLabel} —[${edge.relation}]→ ${targetLabel}`,
      kind: 'graph_relationship',
      provenance: edge.provenance,
      confidence: edge.confidence,
      review_status: edge.review_status,
      score: 0.08,
    })
  }

  return ranked.slice(0, 30)
}

export function offlineAnswer(question: string, evidence: EvidenceRecord[]): string {
  if (!evidence.length) {
    return 'I could not find supporting passages in the documents currently indexed. Upload the relevant agreement, policy or regulation, or try a more specific term. I will not infer an obligation without source evidence.'
  }
  const q = question.toLowerCase()
  if (['conflict', 'contradict', 'inconsistent', 'mismatch', 'difference', 'compare'].some(k => q.includes(k))) {
    let relevant = evidence.filter(e => e.kind === 'provision')
    if (['incident', 'notification', 'notify', 'breach'].some(k => q.includes(k))) {
      relevant = relevant.filter(e => /\b(incident|notify|notification|breach)\b/i.test(e.excerpt))
    } else if (['retention', 'retain', 'logs'].some(k => q.includes(k))) {
      relevant = relevant.filter(e => /\b(retain|retention|logs?)\b/i.test(e.excerpt))
    } else if (['availability', 'uptime', 'service level'].some(k => q.includes(k))) {
      relevant = relevant.filter(e => /\b(availability|uptime|service level)\b/i.test(e.excerpt))
    }
    const findings = evidence.filter(e => e.kind === 'finding')
    const graphPaths = evidence.filter(e => e.kind === 'graph_relationship')
    if (relevant.length || findings.length) {
      let answer = 'I found related provisions and workspace analysis records. These are candidate relationships, not a final legal determination:\n\n'
      if (findings.length) {
        answer +=
          '**Potential issues already flagged by TRACE**\n' +
          findings.slice(0, 5).map(e => `- ${e.title}: ${e.excerpt}`).join('\n') +
          '\n\n'
      }
      answer +=
        '**Source provisions**\n' +
        relevant.slice(0, 8).map(e => `**${e.document} — ${e.section}**\n> ${e.excerpt}`).join('\n\n')
      if (graphPaths.length) {
        answer +=
          '\n\n**Relevant graph relationships**\n' +
          graphPaths.slice(0, 8).map(e => `- ${e.excerpt} (${e.review_status ?? 'unverified'})`).join('\n')
      }
      return answer + '\n\nCheck the parties, triggering event, scope, exceptions, precedence and effective versions before treating these as a conflict.'
    }
  }

  if (['deadline', 'how long', 'within how', 'time limit', 'notice period'].some(k => q.includes(k))) {
    let rows = evidence.filter(e => e.kind === 'provision' && Boolean(e.deadline))
    if (['notification', 'notify', 'incident', 'breach'].some(k => q.includes(k))) {
      rows = rows.filter(e => /^\s*(notify|inform|report|provide notice)/i.test(e.action ?? ''))
    }
    if (rows.length) {
      let answer = 'I found the following time limits in the indexed source text:\n\n'
      for (const e of rows.slice(0, 6)) {
        answer += `- **${e.deadline || 'Time limit in source'}** — ${e.document} (${e.section}): “${e.excerpt.slice(0, 360)}”\n`
      }
      return answer + '\nThese are source-stated time limits. Whether they apply to a particular event depends on the trigger, scope, exceptions and document precedence.'
    }
  }

  let answer = 'Based on the most relevant passages retrieved from your documents:\n\n'
  evidence.slice(0, 5).forEach((e, i) => {
    answer += `**${i + 1}. ${e.document} — ${e.section}**\n> ${e.excerpt.slice(0, 520)}\n\n`
  })
  answer +=
    '**Assessment limits:** This offline response is an evidence summary. It does not establish legal applicability, statutory penalties or a definitive interpretation where the source material is incomplete or ambiguous.'
  return answer
}

export async function maybeLlmAnswer(question: string, evidence: EvidenceRecord[]): Promise<string | null> {
  const apiKey = (process.env.LLM_API_KEY || '').trim()
  if (!apiKey || !evidence.length) return null
  const baseUrl = (process.env.LLM_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, '')
  const model = process.env.LLM_MODEL || 'gpt-4o-mini'
  const context = evidence
    .slice(0, 12)
    .map(e => `[${e.document} | ${e.section} | page ${e.page ?? 'n/a'}]\n${e.title ?? ''}\n${e.excerpt}`)
    .join('\n\n')
  try {
    const response = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        temperature: 0.1,
        messages: [
          {
            role: 'system',
            content:
              'You are TRACE, a document-grounded enterprise compliance assistant. Answer only from supplied evidence. Distinguish explicit text from inference, identify missing facts, do not invent laws or penalties, and cite sources by document and section. If evidence is insufficient, say so. This is not a substitute for legal counsel.',
          },
          { role: 'user', content: `Question: ${question}\n\nEvidence:\n${context}` },
        ],
      }),
    })
    if (!response.ok) return null
    const data = (await response.json()) as { choices?: Array<{ message?: { content?: string } }> }
    return data.choices?.[0]?.message?.content?.trim() || null
  } catch {
    return null
  }
}

export function buildGraphSnapshot(store: TraceStore) {
  const docs = [...store.documents].sort((a, b) => b.created_at.localeCompare(a.created_at))
  const nodes: Array<{ id: string; label: string; type: string; status?: string }> = []
  const edges: Array<{ source: string; target: string; label: string; confidence?: number; review_status?: string }> = []

  for (const doc of docs) {
    nodes.push({ id: `doc:${doc.id}`, label: doc.title, type: 'Document', status: doc.status })
    const docClauses = store.clauses.filter(c => c.document_id === doc.id)
    for (const clause of docClauses) {
      nodes.push({
        id: `clause:${clause.id}`,
        label: clause.clause_ref || clause.heading || `Clause ${clause.ordinal + 1}`,
        type: 'Clause',
      })
      edges.push({ source: `doc:${doc.id}`, target: `clause:${clause.id}`, label: 'CONTAINS' })
      if (clause.parent_clause_id) {
        edges.push({
          source: `clause:${clause.id}`,
          target: `clause:${clause.parent_clause_id}`,
          label: 'SUBCLAUSE_OF',
        })
      }
    }
    const docObls = store.obligations.filter(o => o.document_id === doc.id)
    for (const obl of docObls) {
      nodes.push({ id: `provision:${obl.id}`, label: obl.action.slice(0, 80), type: obl.modality })
      edges.push({ source: `doc:${doc.id}`, target: `provision:${obl.id}`, label: 'CONTAINS_PROVISION' })
    }
  }

  const known = new Set(nodes.map(n => n.id))
  for (const edge of store.graphEdges) {
    if (edge.target_type === 'Entity' && !known.has(edge.target_id)) {
      const entityName = edge.metadata_json.entity || edge.target_id.replace(/^entity:/, '')
      nodes.push({ id: edge.target_id, label: entityName, type: 'Entity' })
      known.add(edge.target_id)
    }
    edges.push({
      source: edge.source_id,
      target: edge.target_id,
      label: edge.relation,
      confidence: edge.confidence,
      review_status: edge.review_status,
    })
  }

  return { nodes, edges, storage: 'In-memory graph mirror' }
}
