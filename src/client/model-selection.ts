import type { AsrModelsPayload } from '../types.ts'

/** 下载完成后只补空缺，不替换用户已选好的模型。路径来自运行服务的主机。 */
export function downloadedModelId(state: AsrModelsPayload | null): string | null {
  if (!state || state.models.some((item) => item.id === state.selectedId && item.usable)) return null
  for (const job of state.downloads ?? []) {
    if (job.status !== 'done') continue
    const offer = state.offers?.find((item) => item.id === job.id)
    if (!offer?.folder) continue
    const model = state.models.find((item) =>
      item.usable && item.path.split(/[\\/]+/).filter(Boolean).pop() === offer.folder,
    )
    if (model) return model.id
  }
  return null
}
