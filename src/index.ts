/**
 * dsh-meeting-memo — Host half.
 *
 * Consumes notta-input's LifeLog day folders (VAD minute density + SenseVoice
 * transcripts) and exposes:
 * - the right-sidebar panel RPC (`/dsh-mm/rpc`);
 * - Agent tools to read a day/range and to write timeline minutes locally.
 *
 * The plugin never writes into the notta log root. Minutes live under
 * `$DSH_HOME/meeting-memo/minutes/<day>.{json,md}`.
 */
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'

import { AsrModelRegistry } from './asr-models.ts'
import { ModelDownloads } from './model-download.ts'
import { registerMobile } from './mobile.ts'
import { AsrRuntime } from './asr-service.ts'
import { resolveConfig } from './config.ts'
import { PACKAGE_NAME } from './about.ts'
import { updateTick } from './update.ts'
import { PLUGIN_VERSION } from './version.ts'
import { MinutesJobStore } from './jobs.ts'
import { join } from 'node:path'

import { registerMeetingRoutes } from './rpc.ts'
import type { ConnectionLike } from './dsh-auth.ts'
import { ImportService } from './import-service.ts'
import { MeetingError, MeetingService } from './service.ts'

export const name = 'dsh-meeting-memo'
/** Weak dependencies: the Host must load even without a web UI or tools. */
export const inject: string[] = []

const output = {
  schema: { type: 'object', additionalProperties: true },
  render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }],
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function failure(error: unknown): Record<string, unknown> {
  if (error instanceof MeetingError) {
    return { ok: false, error: { code: error.code, message: error.message, ...(error.hint ? { hint: error.hint } : {}) } }
  }
  return { ok: false, error: { code: 'ERROR', message: error instanceof Error ? error.message : String(error) } }
}

const SESSIONS_SCHEMA = {
  type: 'array' as const,
  description: '时间线段落数组，按时间线从早到晚。',
  items: {
    type: 'object' as const,
    additionalProperties: true,
    properties: {
      start: { type: 'string' as const, description: '开始时间，HH:mm（本地时间）。', required: true },
      end: { type: 'string' as const, description: '结束时间，HH:mm；省略时按 start+30 分钟。' },
      topic: { type: 'string' as const, description: '主题，一句话，例如「插件面板与时间轴」。', required: true },
      content: {
        type: 'string' as const,
        description: '这场会议的全部正文，一段 Markdown：先「> 💡 **本场背景与目标**」，再「### 核心结论」「### TODO」「### 相关链接与资源」。',
        required: true,
      },
    },
  },
}

export function apply(ctx: Context, rawConfig?: unknown): void {
  const service = new MeetingService(resolveConfig(rawConfig))
  const jobs = new MinutesJobStore(service.config.home, async (job, signal) => {
    const result = await service.generateMinutes(job.day, job.start, job.end, undefined, job.backgroundIds, signal, job.skillId, job.supplements)
    const topic = result.sessions.find((session) => session.end > job.start && session.start < job.end)?.topic
    return {
      added: result.added,
      model: `${result.model.provider}/${result.model.model}`,
      ...(topic ? { topic } : {}),
      elapsedMs: result.elapsedMs,
    }
  })
  const asrModels = new AsrModelRegistry(service.config.home)
  const downloads = new ModelDownloads(asrModels)
  const asr = new AsrRuntime(service.config.home, service.config.timeZone)
  ctx.effect(() => {
    void asr.start()
    return () => {
      jobs.dispose()
      asr.dispose()
    }
  }, 'meeting-minutes: jobs')

  // 每天查一次新版本；装了 npm 版会自动升到最新，重启后生效
  ctx.effect(() => {
    const run = (): void => {
      void updateTick({
        home: service.config.home,
        name: PACKAGE_NAME,
        current: PLUGIN_VERSION,
        profileDir: process.env.DSH_PROFILE_DIR,
        profile: process.env.DSH_PROFILE,
        autoUpdate: service.config.autoUpdate,
      }).catch(() => {
        // 检查失败不影响录音
      })
    }
    const boot = setTimeout(run, 60_000)
    const timer = setInterval(run, 6 * 60 * 60 * 1000)
    return () => {
      clearTimeout(boot)
      clearInterval(timer)
    }
  }, 'meeting-minutes: update')

  ctx.inject(['llm'], (scope: Context) => {
    const llm = (scope as unknown as { llm?: Record<string, unknown> }).llm
    if (!llm) return
    const readSelection = (): unknown => {
      try {
        const owner = (scope as unknown as { get?: (name: string) => unknown }).get?.('agentDefaultModel')
        const selection = owner && typeof owner === 'object' ? (owner as { currentSelection?: () => unknown }).currentSelection : undefined
        return typeof selection === 'function' ? selection.call(owner) : null
      } catch {
        return null
      }
    }
    service.attachLlm({
      stream: (options) => (llm.stream as (options: Record<string, unknown>) => AsyncIterable<unknown>)(options),
      listProviders: () => (llm.listProviders as () => Array<{ id: string; name?: string }>)(),
      listModels: (provider) => (llm.listModels as (provider: string) => Promise<Array<{ id: string }>>)(provider),
      currentSelection: readSelection,
    })
  })

  ctx.inject(['connection', 'webServer'], (scope: Context) => {
    // DSH 0.2.3+ / 0.3.0 中 connection.admit(facts) 内部会读取 connection.authentication。
    // 不能写进顶层必选 inject（旧版 DSH ≤0.2.2 无此服务会整插件不加载），
    // 用独立子作用域按需注入：有此服务时把带权限的 scope.connection 交给 admit()。
    let authConnection: ConnectionLike | undefined = (scope as unknown as { connection?: ConnectionLike }).connection
    try {
      scope.inject(['connection', 'connection.authentication'], (authScope: Context) => {
        authConnection = (authScope as unknown as { connection?: ConnectionLike }).connection
      })
    } catch {
      // 旧版宿主无 connection.authentication 时沿用 scope.connection
    }
    const getAuthConnection = (): ConnectionLike | undefined => authConnection

    // 离线导入：复用同一个 helper 与当前选中的模型；helper 路径按运行态解析
    // 启动时把上次取消/崩溃留下的临时音轨清掉
    ImportService.sweepTempFiles()
    ImportService.sweepTrash(service.config.home)
    const importService = new ImportService(
      service,
      join(service.config.home, 'bin', 'asr-helper'),
      () => asrModels.selected()?.path ?? '',
      () => asr.status().language ?? 'zhen',
    )
    scope.effect(
      () => registerMeetingRoutes(scope, service, jobs, { models: asrModels, runtime: asr, downloads, imports: importService }, getAuthConnection),
      'meeting-minutes: panel rpc',
    )
    scope.effect(() => registerMobile(scope, service, importService, getAuthConnection), 'meeting-minutes: mobile page')
  })

  ctx.inject(['tools'], (scope: Context) => {
    const tools = (scope as unknown as { tools?: { register?: (definition: unknown) => () => void } }).tools
    if (!tools?.register) return

    scope.effect(() => tools.register(defineTool({
      name: 'meeting_minutes_today',
      description: '查看本地「会议纪要」插件的当日情况：语音密度（每小时捕获分钟数、语音分钟数、字数）、当前选中的时间区间、可用日期，以及已保存记录的路径。不返回逐句转写；要看转写用 meeting_minutes_transcript。',
      parameters: {
        day: { type: 'string', description: '日期 yyyy-MM-dd；不传取最近一天。' },
      },
      output,
      async execute(args: unknown) {
        try {
          return service.summary(asRecord(args).day as string | undefined)
        } catch (error) {
          return failure(error)
        }
      },
    })), 'meeting-minutes: today')

    scope.effect(() => tools.register(defineTool({
      name: 'meeting_minutes_transcript',
      description: '读取某个时段的 SenseVoice 转写（notta 生活日志 snippets）：按 [HH:mm:ss] 说话人(相似度)：文本 逐行返回；认不出人时用〔麦克风〕〔系统〕标采集设备，它们是设备不是人名，不要写进纪要的负责人。相似度 0-1，越高越确定。区间默认 00:00–24:00；maxChars 控制返回长度，超出会标记 truncated。写纪要前先用它取原文。',
      parameters: {
        day: { type: 'string', description: '日期 yyyy-MM-dd；不传取最近一天。' },
        start: { type: 'string', description: '开始时间 HH:mm，默认 00:00。' },
        end: { type: 'string', description: '结束时间 HH:mm，默认 24:00。' },
        maxChars: { type: 'integer', description: '返回文本上限，默认 24000。' },
      },
      output,
      async execute(args: unknown) {
        const input = asRecord(args)
        try {
          return service.transcript(input.day as string | undefined, input.start, input.end, Number(input.maxChars) || 24_000)
        } catch (error) {
          return failure(error)
        }
      },
    })), 'meeting-minutes: transcript')

    scope.effect(() => tools.register(defineTool({
      name: 'meeting_minutes_generate',
      description: '用 Host 当前模型（可在插件配置指定 provider/model）把某区间的 SenseVoice 转写整理成记录并写入本地。默认整段算一段，只产出一条；只有转写里出现明确换段标志时才拆成多条。会替换该区间内已有条目。',
      parameters: {
        day: { type: 'string', description: '日期 yyyy-MM-dd；不传取最近一天。' },
        start: { type: 'string', description: '开始时间 HH:mm；不传用插件里保存的选区起点。' },
        end: { type: 'string', description: '结束时间 HH:mm；不传用选区终点。' },
        backgroundIds: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：要用到的背景卡片 id（先用 meeting_minutes_today 查看 backgrounds.items）。',
        },
      },
      timeoutMs: 120_000,
      output,
      async execute(args: unknown) {
        const input = asRecord(args)
        try {
          return await service.generateMinutes(input.day as string | undefined, input.start, input.end, undefined, input.backgroundIds)
        } catch (error) {
          return failure(error)
        }
      },
    })), 'meeting-minutes: generate')

    scope.effect(() => tools.register(defineTool({
      name: 'meeting_minutes_save',
      description: '把整理好的记录写成本地文件：每个时段含时间点、主题、正文、TODO。默认 merge：按时间区间替换同一时段的旧条目；mode=replace 覆盖当天全部。写完后返回 Markdown 路径，面板「纪要」标签会刷新显示。',
      parameters: {
        day: { type: 'string', description: '日期 yyyy-MM-dd；不传取最近一天。' },
        sessions: SESSIONS_SCHEMA,
        mode: { type: 'string', enum: ['merge', 'replace'], description: '默认 merge（按区间替换）；replace 覆盖当天。' },
        title: { type: 'string', description: '可选：当天纪要标题。' },
      },
      output,
      async execute(args: unknown) {
        const input = asRecord(args)
        try {
          return service.saveSessions(
            input.day as string | undefined,
            input.sessions,
            {
              mode: input.mode === 'replace' ? 'replace' : 'merge',
              title: typeof input.title === 'string' ? input.title : undefined,
              source: 'agent',
            },
          )
        } catch (error) {
          return failure(error)
        }
      },
    })), 'meeting-minutes: save')

    scope.effect(() => tools.register(defineTool({
      name: 'meeting_minutes_read',
      description: '读取某天已保存的记录（JSON + Markdown 文本）。用于接着上次的内容继续补写，避免重复整理同一时段。',
      parameters: {
        day: { type: 'string', description: '日期 yyyy-MM-dd；不传取最近一天。' },
      },
      output,
      async execute(args: unknown) {
        try {
          return service.readMinutes(asRecord(args).day as string | undefined)
        } catch (error) {
          return failure(error)
        }
      },
    })), 'meeting-minutes: read')
  })
}
