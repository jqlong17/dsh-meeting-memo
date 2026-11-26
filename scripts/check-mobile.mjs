#!/usr/bin/env node
/**
 * 检查手机端页面：把每个内联 <script> 取出来做语法校验。
 *
 * 这个检查是为一个真实事故加的：模板字符串里写 `.join('\n')`，
 * 生成的 JS 里变成真实的换行，整块脚本解析失败——选文件、点上传都毫无反应，
 * 但服务端一切正常，极难从外面看出来。
 *
 * 用法：node scripts/check-mobile.mjs [url]
 */
import { writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import os from 'node:os'

const url = process.argv[2] ?? 'http://127.0.0.1:64769/dsh-meeting-memo/mobile'
const res = await fetch(url)
if (!res.ok) {
  console.log(`拿不到页面：HTTP ${res.status}`)
  process.exit(1)
}
const html = await res.text()
const blocks = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1])
if (!blocks.length) {
  console.log('页面里没有内联脚本')
  process.exit(0)
}
let bad = 0
blocks.forEach((body, index) => {
  const file = path.join(os.tmpdir(), `mobile-block-${index}.js`)
  writeFile(file, body)
  const r = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' })
  if (r.status !== 0) {
    bad += 1
    console.log(`块 ${index} 语法错误：`)
    console.log(String(r.stderr).split('\n').slice(0, 4).join('\n'))
  }
})
console.log(bad ? `${bad} 个脚本块有问题` : `${blocks.length} 个脚本块语法正常`)
process.exit(bad ? 1 : 0)

function writeFile(file, body) {
  writeFileSync(file, body, 'utf8')
}
