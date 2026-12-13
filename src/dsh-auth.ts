/**
 * DSH 宿主请求鉴权兼容层（纯逻辑，零副作用，可单测）。
 *
 * 背景（Issue #1 / #2，DSH 0.2.3+ / 0.3.0 兼容）：
 * - DSH <= 0.2.2：`connection.requestRejection(req)` 返回 HTTP 状态码或 undefined；
 * - DSH >= 0.2.3：移除 `requestRejection`，改为 `connection.admit(facts)`，返回
 *   `{ peer }` 或 `{ rejection: 401 | 403 | 503 }`（且需要绝对 URL 与按需注入
 *   `connection.authentication`）。
 * - 两者都不可用或 `admit()` 返回 undefined 时一律 fail-closed 返回 403，避免静默绕过鉴权。
 */

export interface AdmissionRequest {
  method?: string
  url?: string
  headers?: Record<string, string | string[] | undefined>
  socket?: unknown
}

export interface ConnectionLike {
  requestRejection?: (req: unknown) => number | undefined
  admit?: (facts: unknown) => { peer?: unknown; rejection?: number } | undefined
}

function buildAdmissionFacts(req: AdmissionRequest): {
  method: string
  headers: Record<string, string | string[] | undefined>
  socket: unknown
  url: string
} {
  const headers = req.headers ?? {}
  const rawHost = headers.host
  const host = (Array.isArray(rawHost) ? rawHost[0] : rawHost) || 'localhost'
  const rawUrl = req.url ?? '/'
  let absUrl: string
  if (/^https?:\/\//i.test(rawUrl)) {
    absUrl = rawUrl
  } else {
    try {
      absUrl = new URL(rawUrl, `http://${host}`).href
    } catch {
      absUrl = new URL('/', 'http://localhost').href
    }
  }
  return {
    method: req.method ?? 'GET',
    headers,
    socket: req.socket,
    url: absUrl,
  }
}

/**
 * 校验请求的 DSH 连接准入状态。
 * @returns 被拒绝时返回 HTTP 状态码（401 / 403 / 503），放行返回 undefined。
 */
export function checkConnectionAuthRejection(
  connection: ConnectionLike | undefined | null,
  req: AdmissionRequest,
): number | undefined {
  if (!connection) return 403
  if (typeof connection.requestRejection === 'function') {
    return connection.requestRejection(req)
  }
  if (typeof connection.admit === 'function') {
    const answer = connection.admit(buildAdmissionFacts(req))
    if (answer === undefined) return 403
    return typeof answer.rejection === 'number' ? answer.rejection : undefined
  }
  return 403
}
