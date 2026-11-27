/**
 * 移动页令牌必须真的签发与过期，而不是只检查格式。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { mintToken, readTokens, revokeAll, verifyToken, TOKEN_TTL_MS } from '../src/mobile-token.ts'

test('签发的令牌能通过校验，随便一个 32 位串不能', () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'mm-token-'))
  try {
    const minted = mintToken(home)
    assert.equal(verifyToken(home, minted.token), true)
    assert.equal(verifyToken(home, 'a'.repeat(32)), false)
    assert.equal(verifyToken(home, ''), false)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('过期令牌不再通过，并被清出表', () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'mm-token-'))
  try {
    const minted = mintToken(home)
    const later = Date.now() + TOKEN_TTL_MS + 1000
    assert.equal(verifyToken(home, minted.token, later), false)
    assert.equal(readTokens(home, later).length, 0)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('撤销后全部失效', () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'mm-token-'))
  try {
    const a = mintToken(home)
    revokeAll(home)
    assert.equal(verifyToken(home, a.token), false)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
