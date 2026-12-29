// FFmpeg f32le 输出的流块可能从一个浮点样本中间断开。
export const sampleRate = 16000

/** 每次保留最多 20 秒，按实际样本数计时，不把尾段补齐到 20 秒。 */
export async function* pcmBlocks(chunks) {
  const bytes = sampleRate * 20 * Float32Array.BYTES_PER_ELEMENT
  let block = Buffer.alloc(bytes)
  let used = 0
  for await (const chunk of chunks) {
    let offset = 0
    while (offset < chunk.length) {
      const copied = chunk.copy(block, used, offset)
      used += copied
      offset += copied
      if (used === bytes) {
        yield new Float32Array(block.buffer)
        block = Buffer.alloc(bytes)
        used = 0
      }
    }
  }
  if (used % Float32Array.BYTES_PER_ELEMENT) throw new Error('解码得到的音频样本不完整')
  if (used) yield new Float32Array(block.buffer, 0, used / Float32Array.BYTES_PER_ELEMENT)
}
