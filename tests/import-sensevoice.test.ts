import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { pcmBlocks, sampleRate } from '../src/import-pcm.mjs'
import { useSenseVoiceImport } from '../src/import-service.ts'
import { MODEL_OFFERS } from '../src/model-catalog.ts'

test('Windows / Linux route only the ONNX SenseVoice download to the portable importer', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'mm-import-'))
  try {
    const offer = MODEL_OFFERS.find((item) => item.id === 'sensevoice-small')!
    const sense = path.join(root, offer.folder)
    const zipformer = path.join(root, 'sherpa-onnx-zipformer-ctc')
    for (const dir of [sense, zipformer]) {
      mkdirSync(dir)
      writeFileSync(path.join(dir, 'model.onnx'), 'x')
      writeFileSync(path.join(dir, 'tokens.txt'), 'x')
    }
    assert.equal(useSenseVoiceImport(sense, 'win32'), true)
    assert.equal(useSenseVoiceImport(sense, 'linux'), true)
    assert.equal(useSenseVoiceImport(sense, 'darwin'), false)
    assert.equal(useSenseVoiceImport(zipformer, 'win32'), false)
    assert.equal(useSenseVoiceImport(root, 'linux'), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('PCM chunks can split a sample and straddle multiple full windows', async () => {
  const n = 20 * sampleRate
  const data = new Float32Array(n * 2 + 5)
  data[n - 1] = 0.25
  data[n] = -0.5
  data[n * 2 + 4] = 0.75
  const raw = Buffer.from(data.buffer)
  const blocks = await Array.fromAsync(pcmBlocks([raw.subarray(0, 3), raw.subarray(3)]))
  assert.deepEqual(blocks.map((x) => x.length), [n, n, 5])
  assert.equal(blocks[0].at(-1), 0.25)
  assert.equal(blocks[1][0], -0.5)
  assert.equal(blocks[2].at(-1), 0.75)
})

test('an exact boundary has no extra tail and a truncated float is an error', async () => {
  const full = Buffer.alloc(20 * sampleRate * Float32Array.BYTES_PER_ELEMENT)
  assert.equal((await Array.fromAsync(pcmBlocks([full]))).length, 1)
  assert.deepEqual(await Array.fromAsync(pcmBlocks([])), [])
  await assert.rejects(Array.fromAsync(pcmBlocks([full, Buffer.alloc(3)])), /不完整/)
})
