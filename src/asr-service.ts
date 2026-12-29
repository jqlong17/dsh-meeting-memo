/**
 * Supervises the Swift capture helper. The panel only flips enabled/mode;
 * closing the sidebar does not stop recording.
 */
import { execFile, execFileSync, spawn } from 'node:child_process'
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { AsrModelRegistry, type AsrModel } from './asr-models.ts'
import { appendActivity, appendSnippet, asrLogRoot, dayKey, type AsrMode } from './asr-log.ts'
import { addChargedModel, applyMeasured, parseFootprint, trimMemory, type MemoryParts, type MemorySample } from './memory-sample.ts'
import { audioHealthOf, audioNeedsRestart, type AudioHealth } from './audio-health.ts'
import { setAssignment } from './speaker-assignments.ts'
import { buildCentroids, decodeEmbedding, matchSpeaker, type CentroidSet } from './speaker-live.ts'
import { readLabels } from './speaker-labels.ts'
import { sherpaCommand, sherpaHome, sherpaReady, transcribeWav } from './sherpa.ts'

/**
 * 采集助手的 stderr 里带着绝对路径和英文底层错误，直接顶到面板上会吓到用户。
 * 这里折叠本机路径，并把几类常见故障换成一句人话；兜底才展示原文。
 */
export function friendlyError(text: string): string {
  const raw = String(text || '').trim()
  if (!raw) return '转写服务出错了，点「重启采集」试一次。'
  const home = process.env.HOME
  let out = home && home.length > 1 ? raw.split(home).join('~') : raw
  out = out.replace(/file:\/\//g, '')
  if (/model is not found|mlmodelc|model\.onnx|vocab\.json/i.test(out)) {
    return '模型文件找不到或已损坏，去「模型」里重新下载一份。'
  }
  if (/TCC|not authorized|Operation not permitted|permission/i.test(out)) {
    return '系统权限被拒绝，去上面的「权限」里重新授权。'
  }
  if (/AudioDevice|device unavailable|HAL|!obj/i.test(out)) {
    return '音频设备不可用，换一个麦克风或重新插拔耳机试试。'
  }
  return out.length > 200 ? `${out.slice(0, 200)}…` : out
}

export interface AsrStatus {
  enabled: boolean
  running: boolean
  phase: 'idle' | 'starting' | 'running' | 'paused' | 'failed'
  mode: AsrMode
  language: AsrLanguage
  model: { id: string; name: string; path: string; kind?: string; format?: string; summary?: string; bytes?: number; appleCoreML?: boolean } | null
  rssBytes: number | null
  memory: MemorySample[]
  logRoot: string
  helper: string | null
  mic: boolean | null
  system: boolean | null
  /** 正在使用的麦克风名字。 */
  input: string
  /** 指定的设备 UID；空表示跟随系统默认。 */
  inputUID: string
  /** 可选输入设备。 */
  inputs: Array<{ uid: string; name: string; default?: boolean }>
  /** Whether audio frames actually arrive, not only whether speech was detected. */
  audio: AudioHealth
  audioRestarts: number
  message: string
  startedAt: string | null
  lastSnippetAt: string | null
  /** 最近一分钟的真实采集量：缓冲数与峰值，用来判断「可用但没声音」。 */
  buffers?: { mic: number; system: number; micPeak: number; systemPeak: number } | null
  /** 需要人看一眼的提示（例如麦克风回退），不是错误。 */
  notice: string | null
  /** 最近的链路中断记录，最新的在前。 */
  interruptions: Array<{ at: string; seconds: number; cause: 'sleep' | 'device' | 'stall' | 'silent' | 'restart' }>
  /** 链路心跳：采集进程多久没吭声、多久没出转写、这次启动以来出过几条。 */
  /** 最近一分钟的真实采集量：缓冲数与峰值，用来判断「可用但没声音」。 */
  buffers?: { mic: number; system: number; micPeak: number; systemPeak: number } | null
  /** 需要人看一眼的提示（例如麦克风回退），不是错误。 */
  notice: string | null
  /** 最近的链路中断记录，最新的在前。 */
  interruptions: Array<{ at: string; seconds: number; cause: 'sleep' | 'device' | 'stall' | 'silent' | 'restart' }>
  heartbeat: {
    /** 最近一次采集事件（每秒都有，正常应 < 5 秒）。 */
    eventAgeSec: number | null
    /** 最近一条转写距今秒数。 */
    snippetAgeSec: number | null
    /** 本次启动以来产出的转写条数。 */
    snippetsSinceStart: number
    /** 有语音但迟迟没有转写的累计秒数（判定「转写哑了」）。 */
    speechWithoutSnippetSec: number
    /** 自动恢复次数（心跳丢失 / 音频断流 / 转写哑掉）。 */
    restarts: number
    /** 最近一次自动恢复的原因。 */
    lastReason: string | null
  }
  lastError: string | null
}

export type AsrLanguage = 'zhen' | 'zh' | 'en' | 'auto'

interface Persisted {
  enabled: boolean
  mode: AsrMode
  language: AsrLanguage
  /** 指定麦克风设备 UID；空表示跟随系统默认。 */
  input?: string
}

const FILE = 'asr-service.json'

/** 上一个 helper 的 pid：重载插件时旧进程可能没被回收，这里兜底清一次。 */
function pidFile(home: string): string {
  return path.join(home, 'asr-helper.pid')
}

/**
 * 扫描本插件目录下的全部 helper 进程，杀掉不属于本次启动的那些。
 *
 * 为什么需要：pid 文件只记得最后一个 helper。调试用的探针、被 SIGTERM 忽略的僵尸、
 * 崩溃后没来得及清理的进程都不会出现在 pid 文件里，却都在抢同一个麦克风——
 * 结果就是面板显示「可用」但录不到，或者名字停在旧设备上。
 */
function sweepHelpers(home: string): void {
  const marker = path.join(home, 'bin', 'asr-helper')
  let out = ''
  try {
    out = execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' })
  } catch {
    return
  }
  for (const line of out.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const space = trimmed.indexOf(' ')
    if (space <= 0) continue
    const pid = Number(trimmed.slice(0, space))
    const command = trimmed.slice(space + 1)
    if (!Number.isFinite(pid) || pid <= 0 || pid === process.pid) continue
    if (!command.includes(marker) || !command.includes('capture')) continue
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // 已经退出
    }
  }
}

function reapStaleHelper(home: string): void {
  let pid = 0
  try {
    pid = Number(readFileSync(pidFile(home), 'utf8').trim())
  } catch {
    return
  }
  if (!Number.isFinite(pid) || pid <= 0 || pid === process.pid) return
  try {
    process.kill(pid, 0)
  } catch {
    return
  }
  // 只杀确实是我们的 helper，避免误伤同 pid 复用的其它进程
  try {
    const command = readFileSync(`/proc/${pid}/cmdline`, 'utf8')
    if (!command.includes('asr-helper')) return
  } catch {
    // macOS 没有 /proc；用 ps 兜底
    try {
      const out = execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' })
      if (!out.includes('asr-helper')) return
    } catch {
      return
    }
  }
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    // 已经退出
  }
}


function kanaHeavy(text: string): boolean {
  let kana = 0
  let han = 0
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0
    if (code >= 0x3040 && code <= 0x30ff) kana += 1
    else if (code >= 0x4e00 && code <= 0x9fff) han += 1
  }
  return kana >= 2 && kana > han
}

function silenceWav(file: string): void {
  const samples = 8000
  const data = Buffer.alloc(samples * 2)
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + data.length, 4)
  header.write('WAVE', 8)
  header.write('fmt ', 12)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(16000, 24)
  header.writeUInt32LE(32000, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(data.length, 40)
  writeFileSync(file, Buffer.concat([header, data]))
}

function processRss(pid: number): number | null {
  try {
    const kb = Number(execFileSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8' }).trim())
    return Number.isFinite(kb) && kb > 0 ? kb * 1024 : null
  } catch {
    return null
  }
}

function pluginRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
}

function readPersisted(home: string): Persisted {
  const file = path.join(home, FILE)
  if (!existsSync(file)) return { enabled: true, mode: 'tracks', language: 'zhen' }
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { enabled?: unknown; mode?: unknown; language?: unknown; input?: unknown }
    const mode = parsed.mode === 'raw' || parsed.mode === 'merged' || parsed.mode === 'tracks' ? parsed.mode : 'tracks'
    const language = parsed.language === 'zh' || parsed.language === 'en' || parsed.language === 'auto' || parsed.language === 'zhen'
      ? parsed.language
      : 'zhen'
    const input = typeof parsed.input === 'string' && parsed.input.trim() ? parsed.input.trim() : undefined
    return { enabled: parsed.enabled !== false, mode, language, ...(input ? { input } : {}) }
  } catch {
    return { enabled: true, mode: 'tracks', language: 'zhen' }
  }
}

function writePersisted(home: string, value: Persisted): void {
  mkdirSync(home, { recursive: true })
  const file = path.join(home, FILE)
  const tmp = `${file}.tmp-${process.pid}`
  writeFileSync(tmp, `${JSON.stringify({ version: 1, ...value }, null, 2)}\n`, 'utf8')
  renameSync(tmp, file)
}

export class AsrRuntime {
  private readonly home: string
  private readonly timeZone: string
  private child: ChildProcess | null = null
  private persisted: Persisted
  private phase: AsrStatus['phase'] = 'idle'
  private message = '等待选择模型'
  private mic: boolean | null = null
  private system: boolean | null = null
  private startedAt: string | null = null
  private lastSnippetAt: string | null = null
  private snippetsSinceStart = 0
  private speechWithoutSnippetSec = 0
  private lastRestartReason: string | null = null
  private notice: string | null = null
  private interruptions: AsrStatus['interruptions'] = []
  private lastError: string | null = null
  private helperPath: string | null = null
  private buffer = ''
  private generation = 0
  private runningModelId: string | null = null
  private memory: MemorySample[] = []
  private memorySampleKey = ''
  private tickTimer: ReturnType<typeof setInterval> | null = null
  private highMemoryStrikes = 0
  private memoryTimer: ReturnType<typeof setInterval> | null = null
  /** Last footprint actually measured while an external model was loaded. */
  private loadedFor: string | null = null
  private loadedFootprint = 0
  /** Last moment the helper said anything at all. The mic can stall without exiting. */
  private lastEventAt = 0
  /** Per-minute audio ticks, used to tell a quiet room from a dead input tap. */
  private audioTicks: Record<string, unknown>[] = []
  /** 实际在用的麦克风名字，由 helper 上报。 */
  private inputName = ''
  /** 声纹模型路径；为空表示不做实时说话人识别。 */
  private readonly embedModel: string
  /** 质心缓存，标签文件一变就重建。 */
  private centroids: CentroidSet | null = null
  private centroidsKey = ''
  /** 当天 snippets.jsonl 的行号游标。 */
  private snippetLine = 0
  /** 可用输入设备，启动时问一次 helper。 */
  private inputs: Array<{ uid: string; name: string; default?: boolean }> = []
  private audioRestarts = 0
  private lastReconnectAt = 0
  /** 系统声音连续重连次数：超过上限就停下来，别把麦克风也一起拖进重启循环。 */
  private systemDeadAttempts = 0
  private watchdog: ReturnType<typeof setInterval> | null = null
  private restarts = 0
  private disposed = false
  private readonly models: AsrModelRegistry
  private readonly root: string

  constructor(home: string, timeZone: string, sourceRoot: string = pluginRoot()) {
    this.embedModel = resolveEmbedModel(home)
    this.home = home
    this.timeZone = timeZone
    this.models = new AsrModelRegistry(home)
    this.persisted = readPersisted(home)
    this.root = sourceRoot
    this.logRoot()
    this.loadInterruptions()
  }

  logRoot(): string {
    const root = asrLogRoot(this.home)
    mkdirSync(root, { recursive: true })
    return root
  }

  status(): AsrStatus {
    const model = this.models.selected()
    return {
      enabled: this.persisted.enabled,
      running: this.child !== null && this.phase === 'running',
      phase: this.persisted.enabled ? this.phase : 'paused',
      mode: this.persisted.mode,
      language: this.persisted.language,
      model: model ? {
        id: model.id,
        name: model.name,
        path: model.path,
        kind: model.kind,
        format: model.format,
        summary: model.summary,
        ...(model.bytes ? { bytes: model.bytes } : {}),
        appleCoreML: model.kind === 'coreml-sensevoice',
      } : null,
      rssBytes: this.child?.pid ? processRss(this.child.pid) : this.memory.at(-1)?.rss ?? null,
      memory: trimMemory(this.memory),
      logRoot: this.logRoot(),
      helper: this.helperPath,
      mic: this.mic,
      system: this.system,
      input: this.inputName,
      inputUID: this.persisted.input ?? '',
      inputs: this.inputs,
      audio: audioHealthOf(this.audioTicks, this.system !== false),
      audioRestarts: this.audioRestarts,
      message: this.message,
      startedAt: this.startedAt,
      lastSnippetAt: this.lastSnippetAt,
      buffers: (() => {
        const last = this.audioTicks[this.audioTicks.length - 1]
        if (!last) return null
        return {
          mic: Number(last.micBuffers) || 0,
          system: Number(last.systemBuffers) || 0,
          micPeak: Number(last.micPeak) || 0,
          systemPeak: Number(last.systemPeak) || 0,
        }
      })(),
      notice: this.notice,
      interruptions: this.interruptions.slice(0, 5),
      heartbeat: {
        eventAgeSec: this.lastEventAt ? Math.round((Date.now() - this.lastEventAt) / 1000) : null,
        snippetAgeSec: this.lastSnippetAt ? Math.round((Date.now() - Date.parse(this.lastSnippetAt)) / 1000) : null,
        snippetsSinceStart: this.snippetsSinceStart,
        speechWithoutSnippetSec: Math.round(this.speechWithoutSnippetSec),
        restarts: this.restarts,
        lastReason: this.lastRestartReason,
      },
      lastError: this.lastError,
    }
  }

  async setEnabled(enabled: boolean): Promise<AsrStatus> {
    this.persisted.enabled = enabled
    writePersisted(this.home, this.persisted)
    if (!enabled) {
      this.stopChild()
      this.phase = 'paused'
      this.message = '已暂停。打开后会继续录音和转写。'
      return this.status()
    }
    await this.start()
    return this.status()
  }

  /** 切换麦克风：空字符串表示跟随系统默认。 */
  async setInput(uid: string): Promise<AsrStatus> {
    const clean = uid.trim()
    this.persisted = { ...this.persisted, ...(clean ? { input: clean } : {}) }
    if (!clean) delete this.persisted.input
    writePersisted(this.home, this.persisted)
    if (this.persisted.enabled) await this.start()
    return this.status()
  }

  /** 问 helper 有哪些输入设备（每次切换后刷新）。 */
  async refreshInputs(): Promise<void> {
    try {
      const helper = await this.ensureHelper()
      const out = await new Promise<string>((resolve, reject) => {
        const child = spawn(helper, ['inputs'], { stdio: ['ignore', 'pipe', 'ignore'] })
        let text = ''
        child.stdout?.setEncoding('utf8')
        child.stdout?.on('data', (chunk: string) => { text += chunk })
        child.on('error', reject)
        child.on('exit', () => resolve(text))
      })
      const line = out.split('\n').find((item) => item.includes('"type":"inputs"')) ?? ''
      if (line) {
        const parsed = JSON.parse(line) as { items?: Array<{ uid: string; name: string; default?: boolean }> }
        this.inputs = parsed.items ?? []
      }
    } catch {
      this.inputs = []
    }
  }

  async setMode(mode: AsrMode): Promise<AsrStatus> {
    this.persisted.mode = mode
    writePersisted(this.home, this.persisted)
    if (this.persisted.enabled && this.child) {
      this.stopChild()
      await this.start()
    }
    return this.status()
  }

  async setLanguage(language: AsrLanguage): Promise<AsrStatus> {
    this.persisted.language = language
    writePersisted(this.home, this.persisted)
    if (this.persisted.enabled && this.child) {
      this.stopChild()
      await this.start()
    }
    return this.status()
  }

  async start(): Promise<void> {
    if (this.disposed || !this.persisted.enabled) return
    const model = this.models.selected()
    if (!model) {
      this.phase = 'idle'
      this.message = '服务已打开，但还没有选定可录音的模型。'
      return
    }
    if (!model.usable) {
      this.phase = 'failed'
      this.message = model.note || '这个模型还不能用来录音。可选 Core ML，或 sherpa-onnx 的 SenseVoice / Zipformer / Moonshine。'
      return
    }
    if (model.kind !== 'coreml-sensevoice' && !sherpaReady(this.home)) {
      this.phase = 'failed'
      this.message = model.kind === 'onnx-sensevoice' && (process.platform === 'win32' || process.platform === 'linux')
        ? '当前平台暂不支持实时录音。请在「离线导入」手动输入本机文件路径，用 SenseVoice 转写。'
        : 'sherpa-onnx 官方运行时还没放进插件目录。'
      return
    }
    if (this.child && this.runningModelId === model.id) return
    if (this.child) this.stopChild()
    this.phase = 'starting'
    this.message = '正在启动采集…'
    try {
      const helper = await this.ensureHelper()
      void this.refreshInputs()
      this.spawn(helper, model)
    } catch (error) {
      this.phase = 'failed'
      this.lastError = error instanceof Error ? error.message : String(error)
      this.message = friendlyError(this.lastError)
    }
  }

  dispose(): void {
    this.disposed = true
    this.stopChild()
  }

  /**
   * 转写刚落库就比对已登记的人；命中才写，没命中留空（面板显示未识别）。
   * 质心只在标签文件变化时重建，平时的开销就是一次 192 维点积。
   */
  /** 拿当前质心判一下这条是谁；判不出来返回 null。 */
  private matchLive(track: string, emb: string, device: string): { name: string; score: number } | null {
    if (!this.embedModel) return null
    const vector = decodeEmbedding(emb)
    if (!vector) return null
    const set = this.centroidsFor(dayKey(this.timeZone), device, track)
    if (!set.centroids.size) return null
    return matchSpeaker(vector, set)
  }

  private writeAssignment(day: string, line: number, track: string, hit: { name: string; score: number }): void {
    try {
      setAssignment(this.home, day, line, {
        speaker: 'live',
        name: hit.name,
        track,
        score: Math.round(hit.score * 1000) / 1000,
        source: 'live',
      })
    } catch {
      // 写不进去不影响转写
    }
  }

  private centroidsFor(day: string, device: string, track: string): CentroidSet {
    let stamp = ''
    try {
      stamp = String(statSync(path.join(this.home, 'speaker-labels.json')).mtimeMs)
    } catch {
      stamp = '0'
    }
    const key = `${day}:${track}:${device}:${stamp}`
    if (this.centroids && this.centroidsKey === key) return this.centroids
    // 标签跨天共用：昨天登记的样本，今天照样用来认人
    const labels = readLabels(this.home)
    this.centroids = buildCentroids(
      this.logRoot(), labels, this.home,
      track === 'mic' ? (device || undefined) : undefined,
      track,
    )
    this.centroidsKey = key
    return this.centroids
  }

  private spawn(helper: string, model: AsrModel): void {
    reapStaleHelper(this.home)
    sweepHelpers(this.home)
    const day = dayKey(this.timeZone)
    const audio = path.join(this.logRoot(), day, 'audio')
    const external = model.kind !== 'coreml-sensevoice'
    mkdirSync(audio, { recursive: true })
    const inputArgs = this.persisted.input ? ['--input', this.persisted.input] : []
    const embedArgs = this.embedModel ? ['--embed-model', this.embedModel] : []
    this.snippetLine = countSnippetLines(this.logRoot(), dayKey(this.timeZone))
    this.snippetsSinceStart = 0
    this.speechWithoutSnippetSec = 0
    const args = external
      ? ['capture', '--engine', 'external', '--audio', audio, '--mode', this.persisted.mode, '--language', this.persisted.language, ...inputArgs]
      : ['capture', '--model', model.path, '--mode', this.persisted.mode, '--language', this.persisted.language, ...(this.persisted.mode === 'raw' ? ['--audio', audio] : []), ...inputArgs, ...embedArgs]
    const generation = ++this.generation
    this.runningModelId = model.id
    this.memory = []
    this.audioTicks = []
    this.watchMemory()
    this.startSleepWatch()
    const child = spawn(helper, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    this.child = child
    try {
      writeFileSync(pidFile(this.home), String(child.pid ?? ''), 'utf8')
    } catch {
      // 记不下来不影响采集
    }
    this.startedAt = new Date().toISOString()
    this.buffer = ''
    this.lastEventAt = Date.now()
    this.watchStall()
    if (external) this.probeLoaded(model)
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => this.onData(chunk))
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      const text = String(chunk).trim()
      if (text) this.lastError = text.slice(0, 400)
    })
    child.on('exit', () => {
      if (generation !== this.generation) return
      if (this.child === child) this.child = null
      if (this.disposed || !this.persisted.enabled) {
        this.phase = 'paused'
        return
      }
      this.restarts += 1
      if (this.restarts > 5) {
        this.phase = 'failed'
        this.message = this.lastError ? friendlyError(this.lastError) : '采集进程反复退出，已停止自动重启。'
        return
      }
      this.phase = 'starting'
      this.message = '采集中断，正在重新启动…'
      setTimeout(() => { void this.start() }, 2_000)
    })
  }

  /**
   * The audio tap can die on sleep/wake or a device switch while the process
   * stays alive and silent. The helper emits activity once a minute, so a long
   * silence means capture is gone even though nothing exited.
   */
  /**
   * 两种「没数据」要分开处理：
   *   1. 采集进程不吭声（心跳丢失）→ 进程死了或卡住，重启。
   *   2. 进程正常、也确实听到人说话，但久不出转写 → 转写链路哑了，同样重启。
   * 区分二者的意义：第 2 种以前完全静默，用户只会觉得「怎么没数据」。
   */

  /** 记一次中断，落盘 + 留在内存给面板看。 */
  private recordInterruption(cause: 'sleep' | 'device' | 'stall' | 'silent' | 'restart', seconds: number, detail?: string): void {
    const entry = { at: new Date().toISOString(), seconds: Math.max(0, Math.round(seconds)), cause }
    this.interruptions = [entry, ...this.interruptions].slice(0, 20)
    try {
      appendFileSync(path.join(this.home, 'heartbeat.jsonl'), `${JSON.stringify({ ...entry, ...(detail ? { detail } : {}) })}\n`, 'utf8')
    } catch {
      // 写不进去不影响采集
    }
  }

  /** 启动时把最近的中断读回来，面板不用等下一次故障才有内容。 */
  private loadInterruptions(): void {
    try {
      const text = readFileSync(path.join(this.home, 'heartbeat.jsonl'), 'utf8')
      const rows = text.trim().split('\n').slice(-20).reverse().flatMap((line) => {
        try {
          const row = JSON.parse(line) as { at?: string; seconds?: number; cause?: string }
          if (!row.at || typeof row.seconds !== 'number') return []
          const cause = row.cause === 'sleep' || row.cause === 'device' || row.cause === 'stall' || row.cause === 'silent' || row.cause === 'restart' ? row.cause : 'restart'
          return [{ at: row.at, seconds: row.seconds, cause: cause as 'sleep' | 'device' | 'stall' | 'silent' | 'restart' }]
        } catch {
          return []
        }
      })
      this.interruptions = rows
    } catch {
      this.interruptions = []
    }
  }


  /**
   * 睡眠检测：睡眠期间 setInterval 不触发。醒来后第一次 tick 的间隔会明显变长，
   * 据此判定「刚睡醒」，把中断归因为 sleep 而不是误报成「采集没有心跳」。
   */
  private startSleepWatch(): void {
    if (this.tickTimer) clearInterval(this.tickTimer)
    let last = Date.now()
    this.tickTimer = setInterval(() => {
      const now = Date.now()
      const gap = now - last
      last = now
      if (gap < 5_000) return
      if (!this.child) return
      // 睡醒：记一次 sleep，并把心跳计时归零，避免 watchdog 立刻判 stall
      this.recordInterruption('sleep', Math.round(gap / 1000))
      this.lastEventAt = now
      this.notice = null
    }, 1_000)
    this.tickTimer.unref?.()
  }

  private watchStall(): void {
    if (this.watchdog) clearInterval(this.watchdog)
    const restart = (reason: string, message: string): void => {
      this.lastRestartReason = reason
      this.lastError = `${reason}，已重启采集。`
      this.message = message
      this.stopChild()
      setTimeout(() => { void this.start() }, 1_000)
    }
    const check = (): void => {
      if (!this.child || this.disposed) return
      const silentFor = Date.now() - this.lastEventAt
      if (silentFor >= 180_000) {
        this.recordInterruption('stall', Math.round(silentFor / 1000))
        restart('采集进程三分钟没有心跳', '麦克风好像断了，正在重新接上…')
        return
      }
      // 听到人声却八分钟没有一条转写：转写链路出问题
      if (this.speechWithoutSnippetSec >= 20 && this.lastSnippetAt) {
        const since = Date.now() - Date.parse(this.lastSnippetAt)
        if (since > 120_000) {
          this.recordInterruption('silent', Math.round(since / 1000))
          restart('有语音但长时间没有转写', '转写好像卡住了，正在重连…')
        }
      } else if (this.speechWithoutSnippetSec >= 20 && !this.lastSnippetAt) {
        restart('有语音但一直没有转写', '转写好像卡住了，正在重连…')
      }
    }
    this.watchdog = setInterval(check, 30_000)
    this.watchdog.unref?.()
  }

  private onData(chunk: string): void {
    this.lastEventAt = Date.now()
    this.buffer += chunk
    const lines = this.buffer.split('\n')
    this.buffer = lines.pop() ?? ''
    for (const line of lines) {
      const text = line.trim()
      if (!text) continue
      let event: Record<string, unknown>
      try {
        event = JSON.parse(text) as Record<string, unknown>
      } catch {
        continue
      }
      this.apply(event)
    }
  }

  private apply(event: Record<string, unknown>): void {
    const type = String(event.type || '')
    if (type === 'status') {
      this.phase = 'running'
      this.mic = typeof event.mic === 'boolean' ? event.mic : this.mic
      this.system = typeof event.system === 'boolean' ? event.system : this.system
      if (typeof event.input === 'string') this.inputName = event.input
      this.message = this.system === false
        ? '正在听麦克风。系统声音还没开（需要屏幕录制权限）。'
        : '正在录音并转写。'
      this.restarts = 0
      return
    }
    if (type === 'error') {
      this.lastError = String(event.message || '采集出错')
      if (event.track === 'system') this.system = false
      if (event.track === 'mic') {
        this.phase = 'failed'
        this.message = friendlyError(this.lastError)
      } else if (this.phase !== 'failed') {
        this.message = friendlyError(this.lastError)
      }
      return
    }
    if (type === 'utt') {
      void this.transcribeUtt(event)
      return
    }
    if (type === 'warn') {
      const message = String(event.message || '').trim()
      if (message) this.notice = message
      // 钉住的设备没了：清掉固化配置，下次启动直接跟系统默认，避免天天无声
      if (event.fallback === true && this.persisted.input) {
        delete this.persisted.input
        writePersisted(this.home, this.persisted)
        this.recordInterruption('device', 0, String(event.lostUID ?? ''))
      }
      return
    }
    if (type === 'wake') {
      const slept = Number(event.sleptSeconds) || 0
      this.recordInterruption('sleep', slept)
      this.notice = null
      return
    }
    if (type === 'snippet') {
      const startAt = String(event.startAt || '')
      const endAt = String(event.endAt || startAt)
      const text = String(event.text || '').trim()
      if (!startAt || !text) return
      const track = this.persisted.mode === 'merged' ? 'merged' : String(event.track || 'mic')
      const day = dayKey(this.timeZone, new Date(startAt))
      const emb = typeof event.emb === 'string' && event.emb ? event.emb : ''
      const device = typeof event.input === 'string' ? event.input : ''
      // 先判定再落库：写进去的名字/分数是写这一行当时的快照，之后重算会更新旁边的分配表
      const hit = emb ? this.matchLive(track, emb, device) : null
      const line = appendSnippet(this.logRoot(), {
        day,
        startAt,
        endAt,
        track,
        text,
        ...(typeof event.audio === 'string' ? { audio: event.audio } : {}),
        ...(emb ? { emb } : {}),
        ...(event.split === true ? { split: true } : {}),
        ...(device ? { input: device } : {}),
        ...(hit ? { speaker: hit.name, speakerScore: hit.score } : {}),
      })
      this.snippetLine = line
      this.snippetsSinceStart += 1
      this.speechWithoutSnippetSec = 0
      // 用写入时返回的真实行号，避免跨天或重启后计数漂移导致名字对错行
      if (hit) this.writeAssignment(day, line, track, hit)
      this.lastSnippetAt = endAt
      return
    }
    if (type === 'activity') {
      const startAt = String(event.startAt || '')
      if (!startAt) return
      // 有语音却一直没转写，说明转写链路哑了（不是没说话）
      const speech = (Number(event.micSpeechSeconds) || 0) + (Number(event.systemSpeechSeconds) || 0)
      this.speechWithoutSnippetSec = speech > 0.5 ? this.speechWithoutSnippetSec + speech : this.speechWithoutSnippetSec
      appendActivity(this.logRoot(), {
        day: dayKey(this.timeZone, new Date(startAt)),
        startAt,
        micSpeechSeconds: Number(event.micSpeechSeconds) || 0,
        systemSpeechSeconds: Number(event.systemSpeechSeconds) || 0,
        micChars: Number(event.micChars) || 0,
        ...(Number.isFinite(Number(event.micBuffers)) ? { micBuffers: Number(event.micBuffers) } : {}),
        ...(Number.isFinite(Number(event.micPeak)) ? { micPeak: Number(event.micPeak) } : {}),
        ...(Number.isFinite(Number(event.systemBuffers)) ? { systemBuffers: Number(event.systemBuffers) } : {}),
        ...(Number.isFinite(Number(event.systemPeak)) ? { systemPeak: Number(event.systemPeak) } : {}),
        systemChars: Number(event.systemChars) || 0,
        snippetCount: Number(event.snippetCount) || 0,
      })
      if (Number.isFinite(Number(event.micBuffers))) {
        this.audioTicks = [...this.audioTicks, event].slice(-8)
        const health = audioHealthOf(this.audioTicks, this.system !== false)
        // 系统声音恢复后重新计数，避免以前失败过就一直不再自愈
        if (health.system !== 'dead') this.systemDeadAttempts = 0
        const systemDeadTooLong = health.system === 'dead' && this.systemDeadAttempts >= 5
        if (systemDeadTooLong) {
          this.message = '系统声音一直收不到，已停止自动重连。确认「屏幕录制」已授权后点「重启采集」。'
        } else if (audioNeedsRestart(health) && Date.now() - this.lastReconnectAt > 120_000) {
          this.reconnectForAudio(health.system === 'dead' ? 'system' : 'mic')
        } else if (health.mic === 'ok' && this.phase === 'running' && !this.lastError?.startsWith('麦克风收不到')) {
          this.message = '正在录音并转写。'
        }
      }
    }
  }

  /**
   * A muted or detached input keeps the process alive and keeps writing
   * heartbeats, so the stall watchdog never fires. Rebuild the audio engine.
   */
  private reconnectForAudio(reason: 'mic' | 'system' = 'mic'): void {
    this.lastReconnectAt = Date.now()
    this.audioRestarts += 1
    if (reason === 'system') this.systemDeadAttempts += 1
    this.audioTicks = []
    this.restarts = 0
    this.message = reason === 'system' ? '系统声音没有收到，正在重连…' : '麦克风没有收到声音，正在重连…'
    this.lastError = reason === 'system' ? '系统声音没有收到，已自动重连。' : '麦克风没有收到声音，已自动重连。'
    const model = this.models.selected()
    this.stopChild()
    if (!model) return
    setTimeout(() => {
      if (this.disposed || !this.persisted.enabled) return
      void this.start()
    }, 800).unref?.()
  }

  private async transcribeUtt(event: Record<string, unknown>): Promise<void> {
    const model = this.models.selected()
    const audio = typeof event.audio === 'string' ? event.audio : ''
    const startAt = String(event.startAt || '')
    const endAt = String(event.endAt || startAt)
    if (!model || !audio || !startAt) return
    try {
      let text = await transcribeWav(this.home, model.path, model.kind, audio, this.persisted.language, (child) => this.watchLoaded(model.id, child.pid))
      if (this.persisted.language === 'zhen' && kanaHeavy(text)) {
        const zh = await transcribeWav(this.home, model.path, model.kind, audio, 'zh', (child) => this.watchLoaded(model.id, child.pid))
        if (zh) text = zh
      }
      if (!text) return
      const track = this.persisted.mode === 'merged' ? 'merged' : String(event.track || 'mic')
      const line = appendSnippet(this.logRoot(), {
        day: dayKey(this.timeZone, new Date(startAt)),
        startAt,
        endAt,
        track,
        text,
        ...(this.persisted.mode === 'raw' ? { audio } : {}),
      })
      this.lastSnippetAt = endAt
      this.message = `正在用 ${model.name} 转写。`
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error)
      this.message = this.lastError
    }
  }

  private footprint(pid: number): Promise<MemoryParts | null> {
    return new Promise((resolve) => {
      const child = spawn('/usr/bin/footprint', ['-p', String(pid)], { stdio: ['ignore', 'pipe', 'ignore'] })
      let text = ''
      child.stdout?.setEncoding('utf8')
      child.stdout?.on('data', (chunk) => { text += chunk })
      child.on('error', () => resolve(null))
      child.on('exit', () => {
        if (!text.trim()) {
          resolve(null)
          return
        }
        resolve(parseFootprint(text, processRss(pid) ?? 0))
      })
    })
  }

  private async sampleMemory(pid: number): Promise<void> {
    const own = await this.footprint(pid)
    if (!own) return
    let parts = own
    const extra = spawn('pgrep', ['-f', 'sherpa-onnx-offline'], { stdio: ['ignore', 'pipe', 'ignore'] })
    const pids = await new Promise<number[]>((resolve) => {
      let text = ''
      extra.stdout?.setEncoding('utf8')
      extra.stdout?.on('data', (chunk) => { text += chunk })
      extra.on('error', () => resolve([]))
      extra.on('exit', () => resolve(text.split('\n').map(Number).filter((value) => Number.isFinite(value) && value > 0 && value !== pid)))
    })
    for (const extraPid of pids.slice(0, 2)) {
      const sampled = await this.footprint(extraPid)
      if (sampled) parts = addChargedModel(parts, sampled)
    }
    const model = this.models.selected()
    const held = model && this.loadedFor === model.id ? this.loadedFootprint : 0
    if (parts.footprint > held + 32 * 1024 * 1024 && model && model.kind !== 'coreml-sensevoice') {
      this.loadedFor = model.id
      this.loadedFootprint = parts.footprint
    }
    const occupied = applyMeasured(parts, held)
    // 程序堆连续三次超过 300MB 就给人一句提示（不再需要盯曲线）
    if (occupied.heap > 300 * 1024 * 1024) {
      this.highMemoryStrikes += 1
      if (this.highMemoryStrikes >= 3) {
        this.notice = `程序堆已连续 ${this.highMemoryStrikes} 次采样超过 300 MB（当前 ${Math.round(occupied.heap / 1024 / 1024)} MB），可能是模型或缓冲没有释放。`
      }
    } else if (this.highMemoryStrikes > 0) {
      this.highMemoryStrikes = 0
      if (this.notice?.startsWith('程序堆已连续')) this.notice = null
    }

    const sample = { at: new Date().toISOString(), ...occupied }
    this.memory = trimMemory([...this.memory, sample])
    this.appendMemorySample({
      at: sample.at,
      occupied: occupied.occupied,
      heap: occupied.heap,
      audio: occupied.audio,
      fixed: occupied.fixed,
      mapped: occupied.mapped,
    })
  }

  /** Sample a live loader until it exits. The number is the process footprint, not the file size. */
  private watchLoaded(modelId: string, pid: number | undefined): void {
    if (!pid) return
    const tick = (): void => {
      void this.footprint(pid).then((parts) => {
        if (!parts || parts.footprint < 32 * 1024 * 1024) return
        if (this.loadedFor !== modelId) this.loadedFootprint = 0
        this.loadedFor = modelId
        this.loadedFootprint = Math.max(this.loadedFootprint, parts.footprint)
        const latest = this.memory.at(-1)
        const base = latest ?? { at: new Date().toISOString(), rss: 0, footprint: 0, occupied: 0, model: 0, mapped: 0, audio: 0, heap: 0, fixed: 0 }
        const next = applyMeasured(base, this.loadedFootprint)
        this.memory = trimMemory([...this.memory, { ...next, at: new Date().toISOString() }])
      })
    }
    tick()
    const timer = setInterval(tick, 400)
    timer.unref?.()
    setTimeout(() => clearInterval(timer), 20_000).unref?.()
  }

  /** Load the selected external model once so the panel has a real reading before anyone speaks. */
  private probeLoaded(model: AsrModel): void {
    if (model.kind === 'coreml-sensevoice') return
    if (this.loadedFor === model.id && this.loadedFootprint > 0) return
    const wav = path.join(this.home, '.probe.wav')
    try {
      silenceWav(wav)
    } catch {
      return
    }
    const command = sherpaCommand(this.home, model.path, model.kind, wav)
    if (!command) return
    const child = spawn(command.bin, command.args, {
      env: { ...process.env, DYLD_LIBRARY_PATH: command.lib },
      stdio: ['ignore', 'ignore', 'ignore'],
    })
    this.watchLoaded(model.id, child.pid)
    setTimeout(() => {
      if (child.exitCode === null) child.kill('SIGKILL')
    }, 12_000).unref?.()
  }

  /** 每分钟落一条内存样本，供「当天 00:00–24:00」的曲线用。 */
  private appendMemorySample(sample: { at: string; occupied: number; heap: number; audio: number; fixed: number; mapped: number }): void {
    // 1 分钟一条：全天视图本来就按 5 分钟聚合，写更细只是浪费
    const key = sample.at.slice(0, 16)
    if (key === this.memorySampleKey) return
    this.memorySampleKey = key
    try {
      const file = path.join(this.home, 'memory.jsonl')
      appendFileSync(file, `${JSON.stringify(sample)}\n`, 'utf8')
      // 只留最近两天，避免文件无限长
      const lines = readFileSync(file, 'utf8').trim().split('\n')
      if (lines.length > 6000) {
        writeFileSync(file, `${lines.slice(-3000).join('\n')}\n`, 'utf8')
      }
    } catch {
      // 写不进去不影响采集
    }
  }


  /**
   * 查询（可选请求）麦克风与屏幕录制权限。
   * 屏幕录制的授权绑定在二进制签名上，所以面板要能随时看到当前真实状态。
   */
  async permissions(request = false): Promise<{ mic: 'authorized' | 'denied' | 'restricted' | 'notDetermined' | 'unknown'; screen: boolean; supported: boolean; helperPath: string; hostApp: string }> {
    const helper = this.helperFile()
    const hostApp = this.hostAppPath()
    if (!existsSync(helper)) return { mic: 'unknown', screen: false, supported: false, helperPath: helper, hostApp }
    return new Promise((resolve) => {
      const child = spawn(helper, ['permissions', ...(request ? ['--request'] : [])], { stdio: ['ignore', 'pipe', 'pipe'] })
      let out = ''
      child.stdout?.setEncoding('utf8')
      child.stdout?.on('data', (chunk: string) => { out += chunk })
      const timer = setTimeout(() => { try { child.kill('SIGKILL') } catch { /* 已退出 */ } }, 40_000)
      child.on('exit', () => {
        clearTimeout(timer)
        const line = out.split('\n').map((item) => item.trim()).filter(Boolean).pop() ?? ''
        try {
          const parsed = JSON.parse(line) as { mic?: string; screen?: boolean }
          const mic = parsed.mic === 'authorized' || parsed.mic === 'denied' || parsed.mic === 'restricted' || parsed.mic === 'notDetermined'
            ? parsed.mic : 'unknown'
          resolve({ mic, screen: Boolean(parsed.screen), supported: true, helperPath: helper, hostApp })
        } catch {
          resolve({ mic: 'unknown', screen: false, supported: false, helperPath: helper, hostApp })
        }
      })
      child.on('error', () => {
        clearTimeout(timer)
        resolve({ mic: 'unknown', screen: false, supported: false, helperPath: helper, hostApp })
      })
    })
  }

  /**
   * 屏幕录制没法在进程里"请求"出来：tccd 对这条链路一律
   * "does not allow prompting; returning denied"（CGRequestScreenCaptureAccess 和
   * ScreenCaptureKit 都一样），必须用户去系统设置手动加。这里直接把面板打开。
   */
  openPermissionSettings(): { opened: boolean; helperPath: string; hostApp: string } {
    const helperPath = this.helperFile()
    const hostApp = this.hostAppPath()
    if (process.platform !== 'darwin') return { opened: false, helperPath, hostApp }
    execFile('open', ['x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture'], () => {
      // 打不开也不报错：面板上还给了路径，用户可以自己找
    })
    return { opened: true, helperPath, hostApp }
  }

  helperFile(): string {
    return this.helperPath ?? path.join(this.home, 'bin', 'asr-helper')
  }

  /**
   * replayd（系统的屏幕捕获服务）会卡在「能启动、送不出帧」的状态，睡眠唤醒后常见：
   * 日志里是 SCRemoteQueue_EnqueueSampleBuffer: Cannot Enqueue on an invalid remoteQueue。
   * 重启它就能恢复，但会中断别的 app 正在进行的屏幕共享，所以只在用户点按钮时执行。
   */
  async repairSystemAudio(): Promise<{ ok: boolean; message: string }> {
    if (process.platform !== 'darwin') return { ok: false, message: '只有 macOS 需要这一步。' }
    await new Promise<void>((resolve) => {
      execFile('killall', ['replayd'], () => resolve())
    })
    await new Promise((resolve) => setTimeout(resolve, 1500))
    this.lastReconnectAt = 0
    this.systemDeadAttempts = 0
    this.audioRestarts = 0
    this.audioTicks = []
    const model = this.models.selected()
    this.stopChild()
    if (model && this.persisted.enabled) {
      setTimeout(() => {
        if (this.disposed || !this.persisted.enabled) return
        void this.start()
      }, 800).unref?.()
    }
    return { ok: true, message: '系统捕获服务已重启，正在重新开始采集。' }
  }

  /**
   * 让宿主自己去触发屏幕录制授权。
   * 插件拉起的子进程弹不出框（tccd 一律 "does not allow prompting"），
   * 但 DSH 自己是正常的 app 进程，它的 desktopCapturer 能弹出系统对话框，
   * 授权也记在 com.deepseek.dsh 名下，子进程跟着继承。
   */
  async requestScreenFromHost(): Promise<{ ok: boolean; granted: boolean; error?: string }> {
    try {
      const electron = await import('electron') as unknown as {
        desktopCapturer?: { getSources: (options: unknown) => Promise<unknown> }
        default?: { desktopCapturer?: { getSources: (options: unknown) => Promise<unknown> } }
      }
      const capturer = electron.desktopCapturer ?? electron.default?.desktopCapturer
      if (!capturer?.getSources) {
        return { ok: false, granted: false, error: '宿主里没有 desktopCapturer' }
      }
      await capturer.getSources({ types: ['screen'], thumbnailSize: { width: 1, height: 1 } })
      const after = await this.permissions(false)
      return { ok: true, granted: after.screen }
    } catch (error) {
      return { ok: false, granted: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  /**
   * 采集进程是 DSH 的子进程，tccd 把「负责进程」记成宿主 app（com.deepseek.dsh），
   * 屏幕录制的判定用宿主 app 的身份。所以用户要授权的是 DSH 本身，不是 helper。
   * 这里从可执行文件路径反推 .app 包。
   */
  hostAppPath(): string {
    const match = process.execPath.match(/^(.*?\.app)\/Contents\/MacOS\//)
    return match ? match[1] : ''
  }

  private watchMemory(): void {
    if (this.memoryTimer) clearInterval(this.memoryTimer)
    const tick = (): void => {
      const pid = this.child?.pid
      if (!pid) return
      void this.sampleMemory(pid)
    }
    tick()
    this.memoryTimer = setInterval(tick, 10_000)
    this.memoryTimer.unref?.()
  }

  private stopChild(): void {
    if (this.memoryTimer) {
      clearInterval(this.memoryTimer)
      this.memoryTimer = null
    }
    if (this.tickTimer) {
      clearInterval(this.tickTimer)
      this.tickTimer = null
    }
    if (this.watchdog) {
      clearInterval(this.watchdog)
      this.watchdog = null
    }
    this.generation += 1
    this.runningModelId = null
    const child = this.child
    this.child = null
    if (!child) return
    child.kill('SIGTERM')
    setTimeout(() => {
      if (child.exitCode === null) child.kill('SIGKILL')
    }, 1_500).unref?.()
  }

  private async ensureHelper(): Promise<string> {
    const nativeDir = path.join(this.root, 'native')
    const helperSource = path.join(nativeDir, 'asr-helper.swift')
    const splitterSource = path.join(nativeDir, 'splitter.swift')
    const bridgeHeader = path.join(nativeDir, 'bridge.h')
    if (!existsSync(helperSource)) throw new Error(`找不到采集助手源码：${helperSource}`)
    if (!existsSync(splitterSource)) throw new Error(`找不到声纹切分源码：${splitterSource}`)

    const outDir = path.join(this.home, 'bin')
    mkdirSync(outDir, { recursive: true })
    const binary = path.join(outDir, 'asr-helper')
    const metaFile = path.join(outDir, '.asr-helper.meta')

    const sherpaRoot = sherpaHome(this.home)
    const hasSherpa = sherpaCApiReady(sherpaRoot) && existsSync(bridgeHeader)
    const expectedMeta = `sherpa=${hasSherpa ? '1' : '0'}`

    const sourceTimes = [statSync(helperSource).mtimeMs, statSync(splitterSource).mtimeMs]
    if (hasSherpa) sourceTimes.push(statSync(bridgeHeader).mtimeMs)
    const latestSourceTime = Math.max(...sourceTimes)
    const binaryTime = existsSync(binary) ? statSync(binary).mtimeMs : 0
    const recordedMeta = existsSync(metaFile) ? readFileSync(metaFile, 'utf8').trim() : ''
    // 老版本通过 build-native.sh 编译的二进制没有 meta 文件，只要时间戳足够新仍继续沿用
    const metaMatches = !recordedMeta || recordedMeta === expectedMeta
    if (binaryTime >= latestSourceTime && metaMatches) {
      this.helperPath = binary
      return binary
    }

    const stamp = `${process.pid}-${Date.now()}`
    const mergedSource = path.join(os.tmpdir(), `dsh-asr-helper-${stamp}.swift`)
    const tmpBinary = path.join(os.tmpdir(), `dsh-asr-helper-${stamp}.bin`)
    try {
      const merged = `${readFileSync(splitterSource, 'utf8')}\n\n${readFileSync(helperSource, 'utf8')}`
      writeFileSync(mergedSource, merged, 'utf8')
      const args = buildHelperCompileArgs({
        mergedSource,
        outputBinary: tmpBinary,
        hasSherpa,
        bridgeHeader,
        sherpaRoot,
      })
      await new Promise<void>((resolve, reject) => {
        const compile = spawn('swiftc', args, { stdio: ['ignore', 'pipe', 'pipe'] })
        let err = ''
        compile.stderr?.on('data', (chunk) => { err += String(chunk) })
        compile.on('error', reject)
        compile.on('exit', (code) => {
          if (code === 0) resolve()
          else reject(new Error(err.trim().slice(0, 500) || `swiftc 退出 ${code}`))
        })
      })
      // macOS 按路径缓存代码签名：先对临时产物签名，复制到位后再签一次，避免 SIGKILL (137)
      const signIdentity = (process.env.MEETING_HELPER_SIGN_IDENTITY || '-').trim() || '-'
      try { execFileSync('codesign', ['--force', '--sign', signIdentity, tmpBinary], { stdio: 'ignore' }) } catch { /* ignore */ }
      copyFileSync(tmpBinary, binary)
      chmodSync(binary, 0o755)
      try { execFileSync('codesign', ['--force', '--sign', signIdentity, binary], { stdio: 'ignore' }) } catch { /* ignore */ }
      writeFileSync(metaFile, `${expectedMeta}\n`, 'utf8')
    } finally {
      for (const temp of [mergedSource, tmpBinary]) {
        try { if (existsSync(temp)) unlinkSync(temp) } catch { /* ignore */ }
      }
    }
    this.helperPath = binary
    return binary
  }
}

/** 判断 sherpa-onnx C API 头文件与动态库是否齐全（用于决定是否编译在线声纹支持）。 */
export function sherpaCApiReady(runtimeRoot: string): boolean {
  return existsSync(path.join(runtimeRoot, 'include', 'sherpa-onnx', 'c-api', 'c-api.h'))
    && existsSync(path.join(runtimeRoot, 'lib'))
}

/** 构造 swiftc 编译参数（与 scripts/build-native.sh 保持一致，纯函数便于单测）。 */
export function buildHelperCompileArgs(opts: {
  mergedSource: string
  outputBinary: string
  hasSherpa: boolean
  bridgeHeader: string
  sherpaRoot: string
}): string[] {
  const args = ['-O']
  if (opts.hasSherpa) {
    const incDir = path.join(opts.sherpaRoot, 'include')
    const libDir = path.join(opts.sherpaRoot, 'lib')
    args.push(
      '-DHAS_SHERPA',
      '-import-objc-header', opts.bridgeHeader,
      '-o', opts.outputBinary,
      opts.mergedSource,
      '-I', incDir,
      '-L', libDir,
      '-lsherpa-onnx-c-api',
      '-Xlinker', '-rpath', '-Xlinker', libDir,
    )
  } else {
    args.push('-o', opts.outputBinary, opts.mergedSource)
  }
  args.push(
    '-framework', 'AVFoundation',
    '-framework', 'CoreAudio',
    '-framework', 'CoreML',
    '-framework', 'ScreenCaptureKit',
    '-framework', 'CoreMedia',
    '-framework', 'AudioToolbox',
  )
  return args
}

/** 声纹模型默认借 voice-split 那份；可用 SPEAKER_EMBED_MODEL 覆盖。 */
export function resolveEmbedModel(home: string): string {
  const fromEnv = (process.env.SPEAKER_EMBED_MODEL || '').trim()
  if (fromEnv) return fromEnv
  void home
  const fallback = path.join(os.homedir(), '.dsh', 'voice-split', 'models', '3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx')
  return existsSync(fallback) ? fallback : ''
}

/** 追加前先数一遍行号，实时分配才能对上 snippets.jsonl 的行。 */
export function countSnippetLines(root: string, day: string): number {
  try {
    const text = readFileSync(path.join(root, day, 'snippets.jsonl'), 'utf8')
    return text.split('\n').filter((line) => line.trim()).length
  } catch {
    return 0
  }
}
