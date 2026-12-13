/**
 * DSH Pocket iOS「插件」面板里的页面。
 *
 * 两条路径，都在 MOBILE_CHANNEL 前缀下：
 *   POST <MOBILE_CHANNEL>/token   换 token（走 DSH 认证，App 带 cookie）
 *   GET  <MOBILE_CHANNEL>?mt=xxx  页面
 *
 * 两条硬规则（来自 dsh-plugin-panel 的接入文档）：
 *   1. token 只验格式，不自建 token 表——App 在每个插件之间共用同一个 token。
 *   2. 页面数据服务端直出，页面里不 fetch 自己的 RPC——WebView 没有 cookie。
 *
 * 模板和样式放在 resources/mobile/，每次请求重读，改文案不用重载插件。
 */
import { randomBytes, randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync, statSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readDayMap } from './speaker-assignments.ts'
import type { Context } from '@deepseek-ai/cordis'

import type { MeetingService } from './service.ts'
import type { ImportService } from './import-service.ts'
import { checkConnectionAuthRejection, type AdmissionRequest, type ConnectionLike } from './dsh-auth.ts'
import { formatClock } from './lifelog.ts'

/** 必须和 package.json 的 dsh.mobile.path 完全一致。 */
export const MOBILE_CHANNEL = '/dsh-meeting-memo/mobile'

/** App 统一签发 32 位 base64url，插件只验格式。 */
const TOKEN_RE = /^[A-Za-z0-9_-]{32}$/

/** 单文件上限：手机录音通常几十 MB，200MB 已经是很长的一段。 */
const MAX_UPLOAD_BYTES = 200 * 1024 * 1024

/** 允许的音频扩展名（与桌面端离线导入一致）。 */
const ALLOWED_EXT = ['.m4a', '.mp3', '.wav', '.mp4']

/** 打包后 __dirname 是 lib/，资源在 ../resources/mobile/。 */
const ASSET_DIR = new URL('../resources/mobile/', import.meta.url)

/** 读当天的说话人分配（缺失时返回空）；数据源已改成按天文件。 */
function readAssignments(home: string, day: string): Record<string, { speaker: string; name?: string }> {
  return readDayMap(home, day)
}

function asset(name: string): string {
  return readFileSync(new URL(name, ASSET_DIR), 'utf8')
}

function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}


/** 纪要正文是 Markdown，手机上只取开头几行做摘要。 */
function summarize(markdown: string, max = 120): string {
  const plain = markdown
    .split('\n')
    .map((line) => line.replace(/^>\s?/, '').replace(/^[-*]\s+/, '').trim())
    // 标题行和 💡 那行只是结构，摘要里读起来是噪音
    .filter((line) => line && !line.startsWith('#') && !line.startsWith('💡'))
    .join(' ')
    .replace(/\*\*/g, '')
    .replace(/^[-*]\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim()
  return plain.length > max ? `${plain.slice(0, max)}…` : plain
}

interface MobileItem {
  day: string
  when: string
  topic: string
  summary: string
}

function renderStats(stats: { captureMinutes: number; speechMinutes: number; segments: number }): string {
  const cell = (value: string, label: string): string =>
    `<div class="stat"><b>${escapeHtml(value)}</b><span>${escapeHtml(label)}</span></div>`
  return `<section class="stats">${
    cell(String(Math.round(stats.captureMinutes)), '今天已采集')
  }${cell(String(Math.round(stats.speechMinutes)), '语音分钟')
  }${cell(String(stats.segments), '转写片段')}</section>`
}

function renderItems(items: MobileItem[]): string {
  if (!items.length) {
    return `<p class="empty"><strong>还没有纪要</strong>在 DSH 桌面端的「会议纪要」里选一段时间，生成之后这里就能看。</p>`
  }
  const groups = new Map<string, MobileItem[]>()
  for (const item of items) {
    const list = groups.get(item.day) ?? []
    list.push(item)
    groups.set(item.day, list)
  }
  const parts: string[] = []
  for (const [day, list] of groups) {
    parts.push(`<h2 class="day">${escapeHtml(day)}</h2>`)
    for (const item of list) {
      parts.push(
        `<article class="item"><h3><span class="when">${escapeHtml(item.when)}</span>${escapeHtml(item.topic)}</h3>`
        + (item.summary ? `<p>${escapeHtml(item.summary)}</p>` : '')
        + '</article>',
      )
    }
  }
  return parts.join('\n')
}

/**
 * 今日的密度时间轴。
 *
 * 柱子和刻度确实需要跟着缩放变，所以这里只负责把「每分钟的语音秒数」交给前端，
 * 由页面脚本按可视窗口绘制——仍然不请求服务端，数据在 HTML 里。
 */
function renderTimeline(buckets: Array<{ m: number; s: number }>, windowStart: number, windowEnd: number): string {
  const points = buckets
    .filter((bucket) => bucket.m >= windowStart && bucket.m < windowEnd && bucket.s > 0)
    .map((bucket) => [bucket.m, Math.round(bucket.s * 10) / 10])
  const data = JSON.stringify({ start: windowStart, end: windowEnd, buckets: points })
  return `<div class="timeline" id="tl" data-start="${windowStart}" data-end="${windowEnd}">`
    + '<div class="plot" id="plot">'
    + '<svg id="tlSvg" viewBox="0 0 1000 120" width="100%" height="120" preserveAspectRatio="none"></svg>'
    + '<div class="sel" id="sel"></div>'
    + '</div>'
    + '<div class="ticks" id="ticks"></div>'
    + '</div>'
    + `<script>window.__MM__ = ${data};</script>`
}

/** 倒序转写：最新的在最前，带时间、说话人和正文。 */
function renderTranscript(
  segments: Array<{ s: number; e: number; track: string; text: string; line?: number; lines?: number[] }>,
  assignments: Record<string, { speaker: string; name?: string }>,
  limit = 4000,
): string {
  // 一整天也就几百段，整份给出来，手机端选区过滤才有意义。
  const rows = [...segments].reverse().slice(0, limit)
  if (!rows.length) return '<p class="empty">这段时间还没有转写。</p>'
  const html = rows.map((segment) => {
    const line = segment.line ?? segment.lines?.[0]
    const assigned = line ? assignments[String(line)] : undefined
    const speaker = assigned?.name ? assigned.name.split(/[（(]/)[0] : ''
    const track = segment.track === 'system' ? '系统' : segment.track === 'mic' ? '麦克风' : '合并'
    return `<article class="row" data-s="${segment.s}" data-e="${segment.e}">
  <div class="meta"><span class="time">${escapeHtml(formatClock(segment.s, true))}</span>`
      + `<span class="tag">${escapeHtml(track)}</span>`
      + (speaker ? `<span class="tag spk">${escapeHtml(speaker)}</span>` : '')
      + `</div>
  <p>${escapeHtml(segment.text)}</p>
</article>`
  }).join('\n')
  return html + (segments.length > limit ? `<p class="empty" id="more">只显示最近 ${limit} 条</p>` : '')
}

/** 秒 -> mm:ss */
function clockShort(sec: number): string {
  const total = Math.max(0, Math.round(sec))
  const m = Math.floor(total / 60)
  const s = total % 60
  return `${m}:${String(s).padStart(2, '0')}`
}

/**
 * 「已导入的录音」列表。
 *
 * 数据在服务端直出（规则 2：页面里不 fetch RPC）。点击某一项时页面再带 mt token
 * 去请求 `/imports/<id>` 拿全文——那个端点是我们自己的、只验 mt 格式，
 * 不经过 DSH 的 requestRejection，所以 WebView 里能取到。
 */
function renderImportList(importService: ImportService | undefined): string {
  if (!importService) {
    return '<p class="empty"><strong>离线导入未就绪</strong>在桌面端确认插件已启用。</p>'
  }
  let items: ReturnType<ImportService['list']> = []
  try {
    items = importService.list()
  } catch (error) {
    return `<p class="empty"><strong>读取失败</strong>${escapeHtml(error instanceof Error ? error.message : String(error))}</p>`
  }
  if (!items.length) {
    return '<p class="empty">还没有导入过录音。上面选一个文件就能开始。</p>'
  }
  const rows = items.slice(0, 30).map((item) => {
    const when = String(item.createdAt ?? '').slice(11, 16)
    const label = (item as { fileName?: string }).fileName || `录音 ${when}`
    const statusText = item.status === 'done' ? '已转写'
      : item.status === 'running' ? '转写中'
        : item.status === 'failed' ? '失败'
          : '排队中'
    const statusClass = item.status === 'done' ? 'ok' : item.status === 'failed' ? 'error' : ''
    return `<li class="rec" data-id="${escapeHtml(item.id)}">
  <div class="rec-head">
    <span class="rec-name">${escapeHtml(label)}</span>
    <span class="rec-status ${statusClass}">${statusText}</span>
  </div>
  <div class="rec-meta">${escapeHtml(when)} · ${clockShort(item.durationSec ?? 0)} · ${Number(item.snippets ?? 0)} 段</div>
</li>`
  }).join('\n')
  return `<ul class="rec-list">${rows}</ul>
<div class="rec-detail" id="recDetail" hidden>
  <div class="rec-detail-head">
    <b id="recTitle"></b>
    <span class="rec-actions">
      <button type="button" id="recCopy">复制</button>
      <button type="button" id="recClose">收起</button>
    </span>
  </div>
  <div id="recBody"></div>
</div>`
}

/**
 * 「导入录音」面板。
 *
 * 说明为什么强调「先存储到文件」：语音备忘录不直接出现在 input[type=file]
 * 的数据源里，iOS 只允许从「文件」App 里选。不写清这两步，用户会以为是网页坏了。
 */
function renderImportPanel(token: string, importListHtml = ''): string {
  return `<section class="import">
  <h2 class="group">导入录音</h2>
  <p class="hint">从「语音备忘录」→ 选中录音 → 分享 → <b>存储到「文件」</b>，再回到这里选择它。</p>
  <input type="file" id="audioFile" accept="audio/*,.m4a,.mp3,.wav,.mp4">
  <button type="button" id="uploadBtn">上传并转写</button>
  <p class="status" id="uploadStatus"></p>
  <p class="hint small">上传的录音作为独立任务处理，<b>不会混进「今日」的时间线</b>，可以单独看转写和生成纪要。</p>
  <h2 class="group">已导入的录音</h2>
  ${importListHtml}
</section>
<script>
(function () {
  var TOKEN = ${JSON.stringify(token)};
  var detail = document.getElementById('recDetail');
  var detailBody = document.getElementById('recBody');
  var detailTitle = document.getElementById('recTitle');

  var currentText = '';

  function showDetail(id, label) {
    if (!detail || !detailBody) return;
    currentText = '';
    detail.hidden = false;
    if (detailTitle) detailTitle.textContent = label;
    detailBody.innerHTML = '<p class="hint">读取中…</p>';
    fetch('/dsh-meeting-memo/mobile/imports/' + encodeURIComponent(id) + '?mt=' + encodeURIComponent(TOKEN))
      .then(function (r) { return r.json(); })
      .then(function (data) {
        var rows = (data && data.snippets) || [];
        if (!rows.length) {
          detailBody.innerHTML = '<p class="hint">这段录音还没有转写内容。</p>';
          return;
        }
        currentText = rows.map(function (row) {
          return '[' + clock(row.startSec) + '] ' + row.text;
        }).join('\\n');
        detailBody.innerHTML = rows.map(function (row) {
          return '<article class="row"><div class="meta"><span class="time">'
            + esc(clock(row.startSec)) + '</span></div><p>' + esc(row.text) + '</p></article>';
        }).join('');
      })
      .catch(function () { detailBody.innerHTML = '<p class="hint">读取失败，稍后再试。</p>'; });
  }

  function clock(sec) {
    var t = Math.max(0, Math.round(Number(sec) || 0));
    return Math.floor(t / 60) + ':' + String(t % 60).padStart(2, '0');
  }
  function esc(text) {
    return String(text == null ? '' : text)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  [].forEach.call(document.querySelectorAll('.rec'), function (li) {
    li.addEventListener('click', function () {
      var name = li.querySelector('.rec-name');
      showDetail(li.getAttribute('data-id'), name ? name.textContent : '');
    });
  });
  var closeBtn = document.getElementById('recClose');
  if (closeBtn && detail) closeBtn.addEventListener('click', function () { detail.hidden = true; });

  var copyBtn = document.getElementById('recCopy');
  if (copyBtn) {
    copyBtn.addEventListener('click', function () {
      if (!currentText) { copyBtn.textContent = '无内容'; return; }
      function done(ok) {
        copyBtn.textContent = ok ? '已复制' : '复制失败';
        setTimeout(function () { copyBtn.textContent = '复制'; }, 1500);
      }
      // WKWebView 里 navigator.clipboard 常因「非安全上下文」不可用，
      // 所以失败时退回 textarea + execCommand（老 API，但在 WebView 里稳）。
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(currentText).then(function () { done(true); }, fallback);
      } else {
        fallback();
      }
      function fallback() {
        try {
          var ta = document.createElement('textarea');
          ta.value = currentText;
          ta.setAttribute('readonly', '');
          ta.style.position = 'fixed';
          ta.style.opacity = '0';
          document.body.appendChild(ta);
          ta.select();
          ta.setSelectionRange(0, currentText.length);
          var ok = document.execCommand('copy');
          document.body.removeChild(ta);
          done(ok);
        } catch (e) {
          done(false);
        }
      }
    });
  }

  var fileInput = document.getElementById('audioFile');
  if (fileInput) {
    fileInput.addEventListener('change', function () {
      var picked = fileInput.files && fileInput.files[0];
      var statusEl = document.getElementById('uploadStatus');
      if (!picked || !statusEl) return;
      statusEl.textContent = '已选择 ' + picked.name + '（' + Math.round(picked.size / 1024 / 1024 * 10) / 10 + ' MB），点上面的按钮开始转写';
      statusEl.className = 'status ok';
    });
  }
  var btn = document.getElementById('uploadBtn');
  var status = document.getElementById('uploadStatus');
  if (!fileInput || !btn || !status) return;

  function setStatus(text, kind) {
    status.textContent = text;
    status.className = 'status' + (kind ? ' ' + kind : '');
  }

  btn.addEventListener('click', function () {
    try {
    var file = fileInput.files && fileInput.files[0];
    if (!file) { setStatus('先选一个录音文件'); return; }
    // 先在页面上给出「已开始」，避免大文件上传时看起来像没反应
    setStatus('准备上传 ' + file.name + '（' + Math.round(file.size / 1024 / 1024 * 10) / 10 + ' MB）…');
    if (file.size > 200 * 1024 * 1024) {
      setStatus('文件 ' + Math.round(file.size / 1024 / 1024) + ' MB，超过 200 MB 上限：先用「快捷指令」把视频导出成音频再传。', 'error');
      return;
    }
    btn.disabled = true;

    var url = '/dsh-meeting-memo/mobile/upload?mt=' + encodeURIComponent(TOKEN)
            + '&name=' + encodeURIComponent(file.name);
    var xhr = new XMLHttpRequest();
    xhr.open('POST', url);
    xhr.setRequestHeader('content-type', 'application/octet-stream');

    xhr.upload.onprogress = function (event) {
      if (!event.lengthComputable) return;
      var pct = Math.round((event.loaded / event.total) * 100);
      setStatus('上传中 ' + pct + '%');
    };

    xhr.onload = function () {
      btn.disabled = false;
      var payload = null;
      try { payload = JSON.parse(xhr.responseText); } catch (e) {}
      if (xhr.status === 200 && payload && payload.ok) {
        if (payload.duplicated) setStatus('这段录音之前导入过，已跳到已有任务', 'ok');
        else setStatus('已开始转写，完成后会出现在「离线导入」列表里', 'ok');
        fileInput.value = '';
        return;
      }
      var message = (payload && payload.message) || ('上传失败（' + xhr.status + '）');
      setStatus(message, 'error');
    };
    xhr.onerror = function () { btn.disabled = false; setStatus('网络中断，重试即可', 'error'); };
    xhr.ontimeout = function () { btn.disabled = false; setStatus('上传超时：文件大或网络慢，重试或先导出成音频', 'error'); };
    xhr.timeout = 10 * 60 * 1000;
    xhr.send(file);
    } catch (error) {
      btn.disabled = false;
      setStatus('上传没启动：' + (error && error.message ? error.message : String(error)), 'error');
    }
  });
})();
</script>`
}

function renderPage(sections: { today: string; minutes: string; import: string }, token: string): string {
  const page = asset('page.html')
  const style = asset('style.css')
  return page
    .replaceAll('{{TITLE}}', '会议纪要')
    .replaceAll('{{HINT}}', '本机录音与本地转写')
    .replaceAll('{{STYLE}}', style)
    .replaceAll('{{IMPORT}}', sections.import)
    .replaceAll('{{TODAY}}', sections.today)
    .replaceAll('{{MINUTES}}', sections.minutes)
    .replaceAll('{{TOKEN}}', JSON.stringify(token))
}

/** 最近几天的纪要，新的在前；没有纪要的日期直接跳过。 */
function collectItems(service: MeetingService, days: string[], limitDays = 6, limitSessions = 12): MobileItem[] {
  const items: MobileItem[] = []
  let filledDays = 0
  for (const day of days) {
    if (filledDays >= limitDays || items.length >= limitSessions) break
    let sessions: Array<{ start: number; end: number; topic: string; content: string }> = []
    try {
      sessions = service.minutesForDay(day).sessions
    } catch {
      continue
    }
    if (!sessions.length) continue
    for (const session of sessions) {
      if (items.length >= limitSessions) break
      items.push({
        day,
        when: `${formatClock(session.start)}–${formatClock(session.end)}`,
        topic: session.topic,
        summary: summarize(session.content ?? ''),
      })
    }
    filledDays += 1
  }
  return items
}

/**
 * 处理手机端上传：落盘到 tmp → 交给现有的 ImportService.start。
 *
 * 为什么用 `asr-import-` 前缀：ImportService.sweepTempFiles() 每次启动会清掉
 * /tmp 下 24 小时前的同前缀文件。沿用这个前缀，崩溃/取消留下的残留会被自动回收，
 * 不需要为「手机上传」再写一套清理逻辑。
 *
 * 为什么复用 ImportService 而不是自己起转写：内容哈希查重、临时目录、子进程管理、
 * 错误码（NO_MODEL 等）都已经在里面了。自己写第二套必然和桌面端行为分叉。
 */
async function handleUpload(
  req: { method?: string; headers?: Record<string, string | string[] | undefined>; url?: string; on?: Function },
  token: string,
  importService: ImportService | undefined,
  fileName: string | undefined,
): Promise<{ status: number; body: string; type?: string }> {
  if (req.method !== 'POST') return { status: 405, body: 'method not allowed' }
  if (!importService) return { status: 503, body: '离线导入还没就绪' }

  const ext = (fileName ?? '').toLowerCase().match(/\.[a-z0-9]+$/)?.[0] ?? ''
  if (!ALLOWED_EXT.includes(ext)) {
    return { status: 415, body: `不支持的格式「${ext || '未知'}」，请用 m4a / mp3 / wav / mp4` }
  }

  // 读完整个请求体（移动端文件一般几十 MB，内存里过一遍可接受；
  // 真正的大文件由 MAX_UPLOAD_BYTES 拦下）
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req as unknown as AsyncIterable<Buffer>) {
    total += chunk.length
    if (total > MAX_UPLOAD_BYTES) {
      return { status: 413, body: `文件超过 ${MAX_UPLOAD_BYTES / 1024 / 1024}MB` }
    }
    chunks.push(chunk)
  }
  if (!total) return { status: 400, body: '请求体是空的' }

  const tmp = join(tmpdir(), `asr-import-${randomUUID()}${ext}`)
  writeFileSync(tmp, Buffer.concat(chunks))

  try {
    const result = importService.start(tmp)
    return {
      status: 200,
      body: JSON.stringify({
        ok: true,
        duplicated: result.duplicated,
        meta: { ...result.meta, fileName: fileName ?? '' },
      }),
      type: 'application/json; charset=utf-8',
    }
  } catch (error) {
    // ImportError 的 code 直接透给前端，页面据此给出「去下载模型」这类具体指引
    const code = (error as { code?: string }).code ?? 'IMPORT_FAILED'
    const message = error instanceof Error ? error.message : String(error)
    return { status: 422, body: JSON.stringify({ ok: false, code, message }), type: 'application/json; charset=utf-8' }
  }
}

/**
 * 注册移动端路由。
 * @returns 取消注册的函数；宿主没有 webServer 时返回空操作。
 */
export function registerMobile(
  ctx: Context,
  service: MeetingService,
  importService?: ImportService,
  getAuthConnection?: () => ConnectionLike | undefined,
): () => void {
  const webServer = (ctx as unknown as { webServer?: { register?: (spec: unknown) => () => void } }).webServer
  if (!webServer || typeof webServer.register !== 'function') return () => {}
  const home = service.config.home
  const resolveConnection = getAuthConnection ?? (() => (ctx as unknown as { connection?: ConnectionLike }).connection)

  return webServer.register({
    kind: 'prefix',
    path: MOBILE_CHANNEL,
    handler: async (req: AdmissionRequest, res: {
      writeHead: (status: number, headers: Record<string, string>) => void
      end: (body?: string) => void
    }) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const send = (status: number, body: string, type = 'text/plain; charset=utf-8'): void => {
        res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' })
        res.end(body)
      }

      // ① 换 token：这条要过 DSH 认证，App 的 URLSession 带 cookie
      if (url.pathname === `${MOBILE_CHANNEL}/token`) {
        if (req.method !== 'POST') return send(405, 'method not allowed')
        let rejection: number | undefined
        try {
          rejection = checkConnectionAuthRejection(resolveConnection(), req)
        } catch {
          rejection = 403
        }
        if (rejection !== undefined) return send(rejection, 'unauthorized')
        const minted = mintToken(home)
        return send(
          200,
          JSON.stringify({ token: minted.token, issuedAt: minted.issuedAt, expiresAt: minted.expiresAt, expiresIn: Math.floor(TOKEN_TTL_MS / 1000) }),
          'application/json; charset=utf-8',
        )
      }

      // ② 以下所有读取/上传都必须带上**由本服务签发且未过期**的令牌。
      //    只验格式曾经是个真问题：格式对的任意串都能读到转写和纪要。
      const token = url.searchParams.get('mt') ?? ''
      if (!verifyToken(home, token)) return send(401, '链接已失效，请从 DSH Pocket App 重新打开')

      // ③ 上传：手机录音 -> ImportService.start
      if (url.pathname === `${MOBILE_CHANNEL}/upload`) {
        const fileName = url.searchParams.get('name') ?? ''
        const result = await handleUpload(
          req as unknown as Parameters<typeof handleUpload>[0],
          token,
          importService,
          fileName,
        )
        return send(result.status, result.body, result.type ?? 'text/plain; charset=utf-8')
      }

      // ④ 单个导入任务的转写全文（页面点开某一项时取）
      const detailMatch = url.pathname.match(/^\/dsh-meeting-memo\/mobile\/imports\/([0-9]{8}-[0-9]{4}-[0-9a-f]{8})$/)
      if (detailMatch) {
        if (!importService) return send(503, JSON.stringify({ ok: false, message: '离线导入未就绪' }), 'application/json; charset=utf-8')
        try {
          const payload = importService.get(detailMatch[1])
          return send(200, JSON.stringify({
            ok: true,
            meta: payload.meta,
            snippets: payload.snippets.map((row) => ({ startSec: row.startSec, endSec: row.endSec, text: row.text })),
          }), 'application/json; charset=utf-8')
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          return send(404, JSON.stringify({ ok: false, message }), 'application/json; charset=utf-8')
        }
      }

      if (url.pathname !== MOBILE_CHANNEL) return send(404, 'not found')

      let sections: { today: string; minutes: string; import: string }
      try {
        const payload = service.dayPayload(undefined)
        const assignments = readAssignments(service.config.home, payload.day)
        const recent = collectItems(service, [...payload.days].reverse())
        sections = {
          today: `${renderStats(payload.stats)}`
            + renderTimeline(payload.buckets, payload.window.start, payload.window.end)
            + '<div class="tl-bar">'
            + '<span id="selText"></span>'
            + '<button type="button" data-zoom="in" aria-label="放大">＋</button>'
            + '<button type="button" data-zoom="out" aria-label="缩小">－</button>'
            + '<button type="button" data-quick="last2h">最近 2 小时</button>'
            + '<button type="button" data-quick="all">全天</button>'
            + '</div>'
            + `<h2 class="group">转写</h2>${renderTranscript(payload.segments, assignments)}`,
          minutes: `<h2 class="group">最近纪要</h2>${renderItems(recent)}`,
          import: renderImportPanel(token, renderImportList(importService)),
        }
      } catch (error) {
        // 数据读不出来也要让人看懂发生了什么，而不是白屏。
        const message = error instanceof Error ? error.message : String(error)
        const broken = `<p class="empty"><strong>读取失败</strong>${escapeHtml(message)}<br>在桌面端确认「转写服务」和纪要文件都正常。</p>`
        sections = { today: broken, minutes: broken, import: renderImportPanel(token) }
      }
      return send(200, renderPage(sections, token), 'text/html; charset=utf-8')
    },
  })
}
