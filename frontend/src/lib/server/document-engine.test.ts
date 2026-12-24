import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { extractDocument, extractProvisions, makeChunks, segmentDocument } from './document-engine'
import { runCrossDocumentAnalysis, type TraceStore } from './store'

test('extractProvisions captures negated modals without leaving "not" in action', () => {
  const clauses = [
    {
      clause_ref: '1.1',
      heading: null,
      body: 'The Processor shall not disclose Customer Data to unauthorized third parties.',
      start: 0,
      end: 75,
      page: 1,
      clause_type: 'PROVISION',
    },
  ]
  const provisions = extractProvisions(clauses)
  assert.equal(provisions.length, 1)
  assert.equal(provisions[0].modality, 'PROHIBITION')
  assert.equal(provisions[0].actor, 'The Processor')
  assert.equal(provisions[0].action, 'disclose Customer Data to unauthorized third parties.')
})

test('segmentDocument strips outer parentheses from parenthesized clause refs', () => {
  const clauses = segmentDocument('(a) Written notice must be sent to the Customer.\n')
  assert.equal(clauses.length, 1)
  assert.equal(clauses[0].clause_ref, 'a')
})

test('extractProvisions parses absolute deadlines in UTC and rejects invalid calendar dates', () => {
  const clauses = [
    {
      clause_ref: '1',
      heading: null,
      body: 'The Vendor shall deliver the report by 30 June 2026. The Vendor shall file an update by 31 February 2026.',
      start: 0,
      end: 105,
      page: 1,
      clause_type: 'PROVISION',
    },
  ]
  const provisions = extractProvisions(clauses)
  assert.equal(provisions[0].deadline_date, '2026-06-30')
  assert.equal(provisions[1].deadline_date, null)
})

test('makeChunks preserves valid source offsets against sample MSA', () => {
  const samplePath = path.resolve(process.cwd(), 'samples', 'test-pack', '01-master-services-agreement.md')
  const { text } = extractDocument(fs.readFileSync(samplePath), path.basename(samplePath))
  const chunks = makeChunks(text, 400, 50)
  assert.ok(chunks.length > 1)
  for (const chunk of chunks) {
    assert.ok(chunk.start >= 0 && chunk.end <= text.length && chunk.start < chunk.end)
    assert.equal(text.slice(chunk.start, chunk.end), chunk.content)
  }
})

test('runCrossDocumentAnalysis treats 2 weeks and 14 days as equivalent deadlines', () => {
  const store: TraceStore = {
    initialized: true,
    users: [],
    documents: [
      {
        id: 'd1',
        filename: 'a.md',
        title: 'Doc A',
        document_type: 'UNCLASSIFIED',
        sha256: 'a',
        source_text: '',
        page_count: 1,
        status: 'PROCESSED',
        metadata_json: {},
        created_at: new Date().toISOString(),
        processed_at: new Date().toISOString(),
      },
      {
        id: 'd2',
        filename: 'b.md',
        title: 'Doc B',
        document_type: 'UNCLASSIFIED',
        sha256: 'b',
        source_text: '',
        page_count: 1,
        status: 'PROCESSED',
        metadata_json: {},
        created_at: new Date().toISOString(),
        processed_at: new Date().toISOString(),
      },
    ],
    clauses: [],
    chunks: [],
    obligations: [
      {
        id: 'o1',
        document_id: 'd1',
        clause_id: null,
        modality: 'OBLIGATION',
        actor: 'Provider',
        action: 'notify Customer about any security incident',
        recipient: 'Customer',
        trigger_text: null,
        condition_text: null,
        exception_text: null,
        deadline_text: 'within 2 weeks',
        deadline_date: null,
        deadline_value: 14,
        deadline_unit: 'week',
        source_text: 'Provider shall notify Customer about any security incident within 2 weeks.',
        confidence: 0.72,
        review_required: true,
        created_at: new Date().toISOString(),
      },
      {
        id: 'o2',
        document_id: 'd2',
        clause_id: null,
        modality: 'OBLIGATION',
        actor: 'Provider',
        action: 'notify Customer about any security incident',
        recipient: 'Customer',
        trigger_text: null,
        condition_text: null,
        exception_text: null,
        deadline_text: 'within 14 days',
        deadline_date: null,
        deadline_value: 14,
        deadline_unit: 'day',
        source_text: 'Provider shall notify Customer about any security incident within 14 days.',
        confidence: 0.72,
        review_required: true,
        created_at: new Date().toISOString(),
      },
    ],
    findings: [],
    graphEdges: [],
    chatMessages: [],
  }
  runCrossDocumentAnalysis(store, store.documents[1])
  assert.equal(store.findings.length, 0)
})
