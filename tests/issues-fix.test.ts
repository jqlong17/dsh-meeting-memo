import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { parseMeetings, AiOutputError } from '../src/ai.ts'
import { buildHelperCompileArgs, sherpaCApiReady } from '../src/asr-service.ts'
import { checkConnectionAuthRejection } from '../src/dsh-auth.ts'
import { dumpRawAiOutput } from '../src/service.ts'

const root = path.resolve(import.meta.dirname, '..')
const RANGE = { start: 600, end: 660 }

test('DSH auth compat: legacy requestRejection works for allow and reject', () => {
  assert.equal(checkConnectionAuthRejection({ requestRejection: () => undefined }, { url: '/dsh-mm/rpc' }), undefined)
  assert.equal(checkConnectionAuthRejection({ requestRejection: () => 401 }, { url: '/dsh-mm/rpc' }), 401)
  assert.equal(checkConnectionAuthRejection({ requestRejection: () => 403 }, { url: '/dsh-mm/rpc' }), 403)
})

test('DSH auth compat: DSH 0.2.3+ admit receives absolute URL facts and handles peer/rejection/undefined', () => {
  let received: Record<string, unknown> | undefined
  const ok = checkConnectionAuthRejection(
    {
      admit(facts) {
        received = facts as Record<string, unknown>
        return { peer: { id: 'browser-1' } }
      },
    },
    { method: 'POST', url: '/dsh-mm/rpc?x=1', headers: { host: '127.0.0.1:3091', cookie: 'sid=abc' } },
  )
  assert.equal(ok, undefined)
  assert.equal(received?.method, 'POST')
  assert.equal(received?.url, 'http://127.0.0.1:3091/dsh-mm/rpc?x=1')

  assert.equal(checkConnectionAuthRejection({ admit: () => ({ rejection: 401 }) }, { url: '/dsh-mm/rpc' }), 401)
  assert.equal(checkConnectionAuthRejection({ admit: () => ({ rejection: 403 }) }, { url: '/dsh-mm/rpc' }), 403)
  assert.equal(checkConnectionAuthRejection({ admit: () => undefined }, { url: '/dsh-mm/rpc' }), 403)
})

test('DSH auth compat: fail-closed 403 when neither requestRejection nor admit exists', () => {
  assert.equal(checkConnectionAuthRejection(undefined, { url: '/dsh-meeting-memo/mobile/token' }), 403)
  assert.equal(checkConnectionAuthRejection({}, { url: '/dsh-meeting-memo/mobile/token' }), 403)
})

test('DSH auth compat: rpc.ts and mobile.ts do not call requestRejection directly and index.ts injects connection.authentication', () => {
  const rpcSrc = readFileSync(path.join(root, 'src/rpc.ts'), 'utf8')
  const mobileSrc = readFileSync(path.join(root, 'src/mobile.ts'), 'utf8')
  const indexSrc = readFileSync(path.join(root, 'src/index.ts'), 'utf8')
  assert.equal(/\.requestRejection\s*\(/.test(rpcSrc), false, 'rpc.ts must go through checkConnectionAuthRejection')
  assert.equal(/\.requestRejection\??\s*\(/.test(mobileSrc), false, 'mobile.ts must go through checkConnectionAuthRejection')
  assert.ok(indexSrc.includes("'connection.authentication'"), 'index.ts must inject optional connection.authentication')
})

test('parseMeetings: handles pure JSON, markdown fences, and prose wrapper', () => {
  const pure = JSON.stringify({
    meetings: [{ start: '10:00', end: '11:00', topic: '架构评审', content: '### 核心结论\n- 确定方案 A' }],
  })
  assert.equal(parseMeetings(pure, RANGE, false)[0].topic, '架构评审')

  const fenced = `\`\`\`json\n${pure}\n\`\`\``
  assert.equal(parseMeetings(fenced, RANGE, false)[0].topic, '架构评审')

  const wrapped = `好的，以下是整理结果：\n${pure}\n如需补充请告诉我。`
  assert.equal(parseMeetings(wrapped, RANGE, false)[0].topic, '架构评审')
})

test('parseMeetings: handles raw newlines, tabs, double JSON output, and unescaped quotes inside content', () => {
  const withRawNewline = `{
    "meetings": [
      {
        "start": "10:00",
        "end": "11:00",
        "topic": "需求对齐",
        "content": "> 💡 **本场背景**
> 讨论上线计划

### 核心结论
-\t第一条结论"
      }
    ]
  }`
  const m1 = parseMeetings(withRawNewline, RANGE, false)
  assert.equal(m1.length, 1)
  assert.equal(m1[0].topic, '需求对齐')
  assert.ok(m1[0].content.includes('### 核心结论'))

  const one = JSON.stringify({
    meetings: [{ start: '10:00', end: '11:00', topic: '双份输出', content: '第一份正文' }],
  })
  const doubled = `${one}\n\n${one}`
  const m2 = parseMeetings(doubled, RANGE, false)
  assert.equal(m2.length, 1)
  assert.equal(m2[0].topic, '双份输出')

  const withUnescapedQuote = `{"meetings":[{"start":"10:00","end":"11:00","topic":"引号场景","content":"讨论了"灰度发布"的方案，决定周三推进。"}]}`
  const m3 = parseMeetings(withUnescapedQuote, RANGE, false)
  assert.equal(m3.length, 1)
  assert.ok(m3[0].content.includes('灰度发布'))

  assert.throws(() => parseMeetings('完全没有 JSON 的纯文本', RANGE, false), AiOutputError)
})

test('dumpRawAiOutput: appends timestamped raw model output into ai-raw.log', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'dsh-mm-raw-'))
  try {
    const file = dumpRawAiOutput(tmp, {
      day: '2026-12-13',
      range: '10:00–11:00',
      model: 'test/model',
      error: '模型返回的 JSON 无法解析',
      output: '{"broken": \n',
    })
    assert.ok(file && file.endsWith('ai-raw.log'))
    const text = readFileSync(file, 'utf8')
    assert.ok(text.includes('day=2026-12-13'))
    assert.ok(text.includes('model=test/model'))
    assert.ok(text.includes('{"broken":'))
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('buildHelperCompileArgs & sherpaCApiReady: supports both with-sherpa and without-sherpa builds', () => {
  const withSherpa = buildHelperCompileArgs({
    mergedSource: '/tmp/merged.swift',
    outputBinary: '/tmp/asr-helper',
    hasSherpa: true,
    bridgeHeader: '/repo/native/bridge.h',
    sherpaRoot: '/home/runtimes/sherpa',
  })
  assert.ok(withSherpa.includes('-DHAS_SHERPA'))
  assert.ok(withSherpa.includes('-import-objc-header'))
  assert.ok(withSherpa.includes('-lsherpa-onnx-c-api'))
  assert.ok(withSherpa.includes('-rpath'))
  assert.ok(withSherpa.includes('CoreAudio'))

  const withoutSherpa = buildHelperCompileArgs({
    mergedSource: '/tmp/merged.swift',
    outputBinary: '/tmp/asr-helper',
    hasSherpa: false,
    bridgeHeader: '/repo/native/bridge.h',
    sherpaRoot: '/home/runtimes/sherpa',
  })
  assert.equal(withoutSherpa.includes('-DHAS_SHERPA'), false)
  assert.equal(withoutSherpa.includes('-lsherpa-onnx-c-api'), false)
  assert.ok(withoutSherpa.includes('/tmp/merged.swift'))
  assert.ok(withoutSherpa.includes('ScreenCaptureKit'))

  const tmp = mkdtempSync(path.join(os.tmpdir(), 'dsh-mm-sherpa-'))
  try {
    assert.equal(sherpaCApiReady(tmp), false)
    mkdirSync(path.join(tmp, 'include', 'sherpa-onnx', 'c-api'), { recursive: true })
    mkdirSync(path.join(tmp, 'lib'), { recursive: true })
    writeFileSync(path.join(tmp, 'include', 'sherpa-onnx', 'c-api', 'c-api.h'), '// header\n')
    assert.equal(sherpaCApiReady(tmp), true)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('panel.tsx does not treat undefined === undefined as active model when models is null', () => {
  const panelSrc = readFileSync(path.join(root, 'src/client/panel.tsx'), 'utf8')
  assert.equal(panelSrc.includes('localSenseVoice?.id === models?.selectedId'), false)
  assert.equal(panelSrc.includes('coreml?.id === models?.selectedId'), false)
})
