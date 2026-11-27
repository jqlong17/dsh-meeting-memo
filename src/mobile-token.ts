/**
 * 移动页令牌：真签发、真过期、服务端可撤销。
 *
 * 为什么不用「32 位随机串就放行」：那样任何人猜/借一个形如 token 的字符串就能读到
 * 转写与纪要。这里维护一份服务端令牌表，签名校验换成「查表 + 过期判断」，
 * 拿到一个格式正确的串没有用，必须是本进程签发且未过期的。
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import path from 'node:path'

/** 30 天：手机端收藏页面后不必天天重新配对，泄露窗口也可控。 */
export const TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000
const MAX_TOKENS = 20

export interface MobileToken {
  token: string
  issuedAt: string
  expiresAt: string
}

function storeFile(home: string): string {
  return path.join(home, 'mobile-tokens.json')
}

export function readTokens(home: string, now = Date.now()): MobileToken[] {
  const file = storeFile(home)
  if (!existsSync(file)) return []
  try {
    const rows = JSON.parse(readFileSync(file, 'utf8')) as MobileToken[]
    return rows.filter((row) => Date.parse(row.expiresAt) > now)
  } catch {
    return []
  }
}

function writeTokens(home: string, rows: MobileToken[]): void {
  const file = storeFile(home)
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, `${JSON.stringify(rows, null, 2)}\n`, 'utf8')
  renameSync(tmp, file)
}

/** 签发一个新令牌，并顺手清掉已过期的旧令牌。 */
export function mintToken(home: string, now = Date.now()): MobileToken {
  const issued = new Date(now).toISOString()
  const row: MobileToken = {
    token: randomBytes(24).toString('base64url').slice(0, 32),
    issuedAt: issued,
    expiresAt: new Date(now + TOKEN_TTL_MS).toISOString(),
  }
  const rows = [...readTokens(home, now), row].slice(-MAX_TOKENS)
  writeTokens(home, rows)
  return row
}

/** 校验令牌：必须由我们签发且未过期。 */
export function verifyToken(home: string, token: string, now = Date.now()): boolean {
  if (!token) return false
  return readTokens(home, now).some((row) => row.token === token)
}

/** 撤销全部令牌（用户点「断开手机」时用）。 */
export function revokeAll(home: string): void {
  writeTokens(home, [])
}
