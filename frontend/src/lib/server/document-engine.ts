import crypto from 'node:crypto'
import path from 'node:path'

export const SUPPORTED_EXTENSIONS = new Set(['.pdf', '.docx', '.txt', '.md', '.html', '.htm'])

export interface ExtractedClause {
  clause_ref: string | null
  heading: string | null
  body: string
  start: number
  end: number
  page: number | null
  clause_type: string
}

export interface ExtractedChunk {
  content: string
  start: number
  end: number
  ordinal: number
  page: number | null
}

export interface ExtractedProvision {
  modality: 'OBLIGATION' | 'PROHIBITION' | 'PERMISSION'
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
  clause_index: number
  confidence: number
  review_required: boolean
}

export function sha256(data: Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex')
}

function stripHtml(html: string): string {
  return html
    .replace(/<(script|style|noscript)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6]|tr|section|article)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
    .join('\n')
}

export function extractDocument(data: Buffer, filename: string): { text: string; pages: number } {
  const ext = path.extname(filename).toLowerCase()
  if (!SUPPORTED_EXTENSIONS.has(ext)) {
    throw new Error(`Unsupported file type: ${ext || 'unknown'}`)
  }
  if (ext === '.pdf' || ext === '.docx') {
    throw new Error(
      `Direct ${ext.toUpperCase()} parsing requires the standalone Python backend service. Upload TXT, MD, or HTML files in the browser runtime.`,
    )
  }
  let raw = data.toString('utf8').replace(/^\uFEFF/, '')
  if (ext === '.html' || ext === '.htm') {
    raw = stripHtml(raw)
  }
  return { text: raw.trim(), pages: 1 }
}

export function classifyDocument(filename: string, text: string): string {
  const fname = filename.toLowerCase().replace(/_/g, '-')
  const filenameChecks: Array<[string, string[]]> = [
    ['MASTER_SERVICES_AGREEMENT', ['master-services-agreement', 'master-service-agreement', 'msa']],
    ['DATA_PROCESSING_AGREEMENT', ['data-processing-addendum', 'data-processing-agreement', 'dpa']],
    ['SERVICE_LEVEL_AGREEMENT', ['service-level', 'sla']],
    ['SECURITY_POLICY', ['incident-response-policy', 'security-policy']],
    ['RETENTION_POLICY', ['retention-standard', 'retention-policy']],
  ]
  for (const [kind, needles] of filenameChecks) {
    if (needles.some(n => fname.includes(n))) return kind
  }
  const s = `${filename} ${text.slice(0, 3000)}`.toLowerCase()
  const checks: Array<[string, string[]]> = [
    ['DATA_PROCESSING_AGREEMENT', ['data processing addendum', 'data processing agreement', 'processor']],
    ['MASTER_SERVICES_AGREEMENT', ['master services agreement', 'master service agreement', 'msa']],
    ['SERVICE_LEVEL_AGREEMENT', ['service level agreement', 'service levels', 'uptime commitment']],
    ['SECURITY_POLICY', ['information security policy', 'security policy', 'incident response policy']],
    ['RETENTION_POLICY', ['retention policy', 'data retention', 'log retention']],
    ['REGULATION', ['act,', 'regulation', 'statutory', 'government direction']],
    ['STATEMENT_OF_WORK', ['statement of work', 'scope of services']],
  ]
  for (const [kind, needles] of checks) {
    if (needles.some(n => s.includes(n))) return kind
  }
  return 'UNCLASSIFIED'
}

function pageFor(text: string, offset: number): number | null {
  const prefix = text.slice(0, offset)
  const matches = [...prefix.matchAll(/\[PAGE:(\d+)\]/g)]
  return matches.length ? Number(matches[matches.length - 1][1]) : null
}

export function segmentDocument(text: string): ExtractedClause[] {
  const clean = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const lines = clean.split('\n')
  const clauses: ExtractedClause[] = []
  let current: ExtractedClause | null = null
  let offset = 0
  const headingRe = /^\s*(\d+(?:\.\d+){0,5}[.)]?|[A-Z][.)]|\([a-z0-9ivx]+\))\s+(.{2,1200})$/

  for (const line of lines) {
    const stripped = line.trim()
    if (!stripped || /^\[PAGE:\d+\]$/.test(stripped)) {
      offset += line.length + 1
      continue
    }
    const m = stripped.match(headingRe)
    const markdownHeading = stripped.match(/^#{1,6}\s+(.+)$/)
    const markdownNumber = stripped.match(/^#{1,6}\s+(\d+(?:\.\d+){0,5}[.)]?)\s+(.+)$/)
    const isHeading = Boolean(m || markdownHeading)

    if (isHeading) {
      if (current && (current.body.trim() || current.heading)) {
        current.end = offset
        clauses.push(current)
      }
      const numberedText = m ? m[2].trim() : ''
      const sentenceLike = Boolean(
        m && (numberedText.length > 85 || /\b(shall|must|may|means|is|are|will|required)\b/i.test(numberedText)),
      )
      const clauseRef = m
        ? m[1].replace(/[.)]+$/, '').replace(/^\(/, '')
        : markdownNumber
          ? markdownNumber[1].replace(/[.)]+$/, '')
          : null
      const headingText = m
        ? !sentenceLike
          ? numberedText.slice(0, 140)
          : null
        : markdownNumber
          ? markdownNumber[2].trim()
          : markdownHeading
            ? markdownHeading[1].trim()
            : null
      current = {
        clause_ref: clauseRef,
        heading: headingText,
        body: sentenceLike ? `${numberedText}\n` : '',
        start: offset,
        end: clean.length,
        page: pageFor(clean, offset),
        clause_type: sentenceLike ? 'PROVISION' : 'HEADING',
      }
    } else {
      if (!current) {
        current = {
          clause_ref: null,
          heading: null,
          body: '',
          start: offset,
          end: clean.length,
          page: pageFor(clean, offset),
          clause_type: 'PROVISION',
        }
      }
      current.body += `${stripped}\n`
    }
    offset += line.length + 1
  }

  if (current && (current.body.trim() || current.heading)) {
    current.end = clean.length
    clauses.push(current)
  }

  if (!clauses.length) {
    for (const para of clean.split(/\n\s*\n/)) {
      const trimmed = para.trim()
      if (!trimmed) continue
      const idx = clean.indexOf(para)
      clauses.push({
        clause_ref: null,
        heading: null,
        body: trimmed,
        start: idx,
        end: idx + para.length,
        page: pageFor(clean, idx),
        clause_type: 'PROVISION',
      })
    }
  }
  return clauses
}

export function makeChunks(text: string, maxChars = 1100, overlap = 140): ExtractedChunk[] {
  const chunks: ExtractedChunk[] = []
  let start = 0
  let ordinal = 0
  while (start < text.length) {
    let end = Math.min(text.length, start + maxChars)
    if (end < text.length) {
      const boundary = Math.max(
        text.lastIndexOf('\n', end),
        text.lastIndexOf('. ', end),
        text.lastIndexOf('; ', end),
      )
      if (boundary > start + Math.floor(maxChars * 0.55)) {
        end = boundary + 1
      }
    }
    const content = text.slice(start, end).trim()
    if (content) {
      const actualStart = text.indexOf(content, start)
      const resolvedStart = actualStart >= start && actualStart < end ? actualStart : start
      chunks.push({
        content,
        start: resolvedStart,
        end: resolvedStart + content.length,
        ordinal,
        page: pageFor(text, start),
      })
      ordinal += 1
    }
    if (end >= text.length) break
    start = Math.max(start + 1, end - overlap)
  }
  return chunks
}

function extractDeadline(sentence: string): { text: string | null; value: number | null; unit: string | null } {
  const patterns = [
    /within\s+(?:[a-z-]+\s+)*\(?([0-9]+)\)?\s*(?:business|calendar)?\s*(hours?|hrs?|days?|weeks?|months?)/i,
    /no later than\s+(?:[a-z-]+\s+)*\(?([0-9]+)\)?\s*(?:business|calendar)?\s*(hours?|hrs?|days?|weeks?|months?)/i,
    /at least\s+(?:[a-z-]+\s+)*\(?([0-9]+)\)?\s*(?:business|calendar)?\s*(hours?|hrs?|days?|weeks?|months?)/i,
    /not less than\s+(?:[a-z-]+\s+)*\(?([0-9]+)\)?\s*(?:business|calendar)?\s*(hours?|hrs?|days?|weeks?|months?)/i,
  ]
  for (const pattern of patterns) {
    const m = sentence.match(pattern)
    if (m) {
      let unit = m[2].toLowerCase().replace(/s$/, '')
      if (unit === 'hr') unit = 'hour'
      const rawValue = Number(m[1])
      let value = rawValue
      if (unit === 'week') value = rawValue * 7
      else if (unit === 'month') value = rawValue * 30
      return { text: m[0], value, unit }
    }
  }
  return { text: null, value: null, unit: null }
}

function extractAbsoluteDeadline(sentence: string): string | null {
  const monthNames = [
    'january', 'february', 'march', 'april', 'may', 'june',
    'july', 'august', 'september', 'october', 'november', 'december',
  ]
  const months = 'January|February|March|April|May|June|July|August|September|October|November|December'
  const isoMatch = sentence.match(/\b(?:by|on or before|no later than)\s+(\d{4}-\d{2}-\d{2})\b/i)
  if (isoMatch) {
    const [y, m, d] = isoMatch[1].split('-').map(Number)
    const dt = new Date(Date.UTC(y, m - 1, d))
    if (dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d) return isoMatch[1]
  }
  const dmyMatch = sentence.match(new RegExp(`\\b(?:by|on or before|no later than)\\s+(\\d{1,2})\\s+(${months})\\s+(\\d{4})\\b`, 'i'))
  if (dmyMatch) {
    const day = Number(dmyMatch[1])
    const month = monthNames.indexOf(dmyMatch[2].toLowerCase())
    const year = Number(dmyMatch[3])
    const dt = new Date(Date.UTC(year, month, day))
    if (dt.getUTCFullYear() === year && dt.getUTCMonth() === month && dt.getUTCDate() === day) {
      return `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`
    }
  }
  const mdyMatch = sentence.match(new RegExp(`\\b(?:by|on or before|no later than)\\s+(${months})\\s+(\\d{1,2}),?\\s+(\\d{4})\\b`, 'i'))
  if (mdyMatch) {
    const month = monthNames.indexOf(mdyMatch[1].toLowerCase())
    const day = Number(mdyMatch[2])
    const year = Number(mdyMatch[3])
    const dt = new Date(Date.UTC(year, month, day))
    if (dt.getUTCFullYear() === year && dt.getUTCMonth() === month && dt.getUTCDate() === day) {
      return `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`
    }
  }
  return null
}

export function extractProvisions(clauses: ExtractedClause[]): ExtractedProvision[] {
  const provisions: ExtractedProvision[] = []
  clauses.forEach((clause, idx) => {
    const body = clause.body || ''
    const sentences = body.split(/(?<=[.!?])\s+(?=[A-Z0-9"'])/)
    for (const sentence of sentences) {
      const s = sentence.replace(/\s+/g, ' ').trim()
      if (s.length < 18) continue

      let modality: ExtractedProvision['modality'] | null = null
      if (/\b(must not|shall not|may not|prohibited|is forbidden)\b/i.test(s)) modality = 'PROHIBITION'
      else if (/\b(shall|must|required to|is obligated to|will)\b/i.test(s)) modality = 'OBLIGATION'
      else if (/\b(may|is permitted to|is entitled to|can)\b/i.test(s)) modality = 'PERMISSION'
      if (!modality) continue

      const modalMatch = s.match(
        /\b(?:must not|shall not|may not|is forbidden|prohibited|is permitted to|is entitled to|required to|is obligated to|shall|must|will|may|can)\b/i,
      )
      const actorRaw = modalMatch && modalMatch.index !== undefined ? s.slice(0, modalMatch.index).replace(/^[ ,;:]+|[ ,;:]+$/g, '') : ''
      const actor = actorRaw ? actorRaw.slice(-120) : null

      const deadline = extractDeadline(s)
      const deadlineDate = extractAbsoluteDeadline(s)
      const deadlineText = deadline.text ?? (deadlineDate ? `by ${deadlineDate}` : null)

      const cm = s.match(/\b(if|when|where|provided that|subject to|in the event that)\b(.+)$/i)
      const condition = cm ? cm[0].trim() : null

      const em = s.match(/\b(except|unless|excluding|notwithstanding|does not apply where)\b(.+)$/i)
      const exception = em ? em[0].trim() : null

      const rm = s.match(/\b(?:notify|inform|report|provide notice to|deliver to)\s+(?:the\s+)?([A-Z][A-Za-z0-9 &.-]{1,70})/)
      const recipient = rm ? rm[1].replace(/[ .,]+$/g, '') : null

      const action =
        modalMatch && modalMatch.index !== undefined
          ? s.slice(modalMatch.index + modalMatch[0].length).replace(/^[ ,;:]+|[ ,;:]+$/g, '')
          : s

      provisions.push({
        modality,
        actor,
        action: action.slice(0, 500),
        recipient,
        trigger_text: condition,
        condition_text: condition,
        exception_text: exception,
        deadline_text: deadlineText,
        deadline_date: deadlineDate,
        deadline_value: deadline.value,
        deadline_unit: deadline.unit,
        source_text: s,
        clause_index: idx,
        confidence: deadlineText || condition || exception ? 0.72 : 0.58,
        review_required: true,
      })
    }
  })
  return provisions
}

export function extractEntities(text: string): string[] {
  const found = new Set<string>()
  for (const m of text.matchAll(/["“]([A-Z][A-Za-z0-9 &.-]{2,60})["”]/g)) {
    found.add(m[1])
  }
  for (const m of text.matchAll(/\b(?:Customer|Vendor|Supplier|Processor|Controller|Company|Provider|Authority|Contractor)\b/gi)) {
    found.add(m[0])
  }
  const canonical = new Map<string, string>()
  for (const value of found) {
    const clean = value.trim()
    if (clean.length <= 2) continue
    const key = clean.toLowerCase()
    const isTitle = clean[0] === clean[0].toUpperCase() && clean.slice(1) === clean.slice(1).toLowerCase()
    if (!canonical.has(key) || isTitle) {
      canonical.set(key, clean)
    }
  }
  return [...canonical.values()].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase())).slice(0, 100)
}
