// Windows / Linux 文件导入。保持与 asr-helper transcribe 一致的逐行 JSON 协议。
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'

import { pcmBlocks, sampleRate } from '../src/import-pcm.mjs'

const emit = (event) => process.stdout.write(JSON.stringify(event) + '\n')

async function recognize(file, dir, language) {
  const tokens = path.join(dir, 'tokens.txt')
  const model = ['model.onnx', 'model.int8.onnx'].map((name) => path.join(dir, name)).find(existsSync)
  if (!model || !existsSync(tokens)) throw new Error('SenseVoice 目录中缺少 ONNX 权重或 tokens.txt')
  const { default: sherpa } = await import('sherpa-onnx-node').catch(() => {
    throw new Error('未能加载 sherpa-onnx-node。请安装包含可选依赖的插件版本并重启。')
  })

  // 仅解码本地媒体的第一条音轨，不访问远端播放列表，不生成临时音轨。
  const ffmpeg = spawn('ffmpeg', [
    '-nostdin', '-v', 'error', '-xerror', '-protocol_whitelist', 'file',
    '-format_whitelist', 'wav,flac,mp3,ogg,aac,mov,mp4,m4a,3gp,3g2,mj2,matroska,webm',
    '-i', file, '-map', '0:a:0', '-ac', '1', '-ar', String(sampleRate), '-f', 'f32le', 'pipe:1',
  ], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
  let spawnError
  ffmpeg.on('error', (error) => { spawnError = error })
  const closed = new Promise((resolve) => ffmpeg.once('close', resolve))
  let recognizer
  let processed = 0
  function decode(samples) {
    const startSec = processed / sampleRate
    processed += samples.length
    const endSec = processed / sampleRate
    // 不把长段数字静音喂给模型，保留原始时间轴。
    const length = samples.findLastIndex((value) => value !== 0) + 1
    if (length > 0) {
      recognizer ??= new sherpa.OfflineRecognizer({
        featConfig: { sampleRate, featureDim: 80 },
        modelConfig: {
          tokens, provider: 'cpu', numThreads: 2,
          senseVoice: { model, language: language === 'zh' || language === 'en' ? language : 'auto', useInverseTextNormalization: 1 },
        },
      })
      const stream = recognizer.createStream()
      stream.acceptWaveform({ sampleRate, samples: samples.subarray(0, length) })
      recognizer.decode(stream)
      const text = recognizer.getResult(stream).text.trim()
      if (text) emit({ type: 'snippet', startSec, endSec, text })
    }
    emit({ type: 'progress', processedSec: endSec })
  }

  emit({ type: 'start' })
  try {
    for await (const samples of pcmBlocks(ffmpeg.stdout)) decode(samples)
    const code = await closed
    if (spawnError) throw new Error('无法启动 FFmpeg。请将 ffmpeg 加入 PATH，重启后重试。')
    if (code !== 0 || !processed) throw new Error('FFmpeg 无法解码，请检查文件格式和音轨。')
  } finally {
    if (ffmpeg.exitCode === null) ffmpeg.kill()
  }
}

recognize(...process.argv.slice(2)).catch((error) => {
  emit({ type: 'error', message: error.message })
  process.exitCode = 1
})
