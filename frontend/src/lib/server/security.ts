import crypto from 'node:crypto'

export interface UserRecord {
  id: string
  email: string
  full_name: string
  password_hash: string
  role: string
  active: boolean
  created_at: string
}

const globalForSecret = globalThis as typeof globalThis & { __traceSecretKey?: string }
function getSecretKey(): string {
  const configured = (process.env.SECRET_KEY || '').trim()
  if (configured) return configured
  if (!globalForSecret.__traceSecretKey) {
    globalForSecret.__traceSecretKey = crypto.randomBytes(32).toString('hex')
  }
  return globalForSecret.__traceSecretKey
}
const SECRET_KEY = getSecretKey()
const parsedMinutes = Number(process.env.ACCESS_TOKEN_MINUTES || '720')
const ACCESS_TOKEN_MINUTES = Number.isFinite(parsedMinutes) && parsedMinutes > 0 ? parsedMinutes : 720

function b64url(input: Buffer | string): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

function unb64url(input: string): Buffer {
  const pad = '='.repeat((4 - (input.length % 4)) % 4)
  return Buffer.from(input.replace(/-/g, '+').replace(/_/g, '/') + pad, 'base64')
}

export function hashPassword(value: string): string {
  const salt = crypto.randomBytes(16)
  const derived = crypto.scryptSync(value, salt, 32, { N: 16384, r: 8, p: 1 })
  return `scrypt$16384$${b64url(salt)}$${b64url(derived)}`
}

export function verifyPassword(value: string, encoded: string): boolean {
  try {
    const parts = encoded.split('$')
    if (parts.length !== 4 || parts[0] !== 'scrypt') return false
    const n = Number(parts[1])
    const salt = unb64url(parts[2])
    const expected = unb64url(parts[3])
    const actual = crypto.scryptSync(value, salt, expected.length, { N: n, r: 8, p: 1 })
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected)
  } catch {
    return false
  }
}

export function issueToken(user: UserRecord): string {
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
  const exp = Math.floor(Date.now() / 1000) + ACCESS_TOKEN_MINUTES * 60
  const payload = b64url(JSON.stringify({ sub: user.id, email: user.email, role: user.role, exp }))
  const signing = `${header}.${payload}`
  const sig = b64url(crypto.createHmac('sha256', SECRET_KEY).update(signing).digest())
  return `${signing}.${sig}`
}

export function verifyToken(token: string): { sub: string; email: string; role: string } | null {
  try {
    const parts = token.split('.')
    if (parts.length !== 3) return null
    const [header, payload, signature] = parts
    const signing = `${header}.${payload}`
    const expected = b64url(crypto.createHmac('sha256', SECRET_KEY).update(signing).digest())
    const sigBuf = Buffer.from(signature, 'utf8')
    const expBuf = Buffer.from(expected, 'utf8')
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) return null
    const claims = JSON.parse(unb64url(payload).toString('utf8')) as { sub?: string; email?: string; role?: string; exp?: number }
    if (!claims.sub || !claims.exp || claims.exp < Math.floor(Date.now() / 1000)) return null
    return { sub: claims.sub, email: claims.email ?? '', role: claims.role ?? 'ADMIN' }
  } catch {
    return null
  }
}
