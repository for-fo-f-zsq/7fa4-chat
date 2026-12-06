// QQ 表情库（QFace _index.v2.json）一致性与资源完整性单元测试
//   node tests/unit/test-qqface.mjs
// 资源规范（2026-11-30 起）：96x96（不放大）、12fps（原 24fps 隔帧保留、时长翻倍）、WebP q82，
// 用于把 312 个表情从 55.6MB 压到 ~25MB；构建产物见 out/<target>/qqface。
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { QQFACES, QUANCODE, qqfaceShortCode, qqfaceUrl } from '../../src/qqface-data.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const PUBLIC_QQFACE = path.join(ROOT, 'public', 'qqface')

const results = []
function chk(name, cond, detail = '') {
  results.push([name, !!cond, detail])
}

chk('数量：至少 300 个新版表情', QQFACES.length >= 300, String(QQFACES.length))

const seenIds = new Set()
const seenCodes = new Set()
const seenFiles = new Set()
const seenKeys = new Map()
let emptyFields = 0
let roundTripFail = []
let missingFiles = []
let badFormat = []
let oversizeCanvas = []
let animatedCount = 0
let totalBytes = 0
const seenHashes = new Map()
let dupHashes = []

// WebP 画布尺寸：RIFF....WEBP，VP8X chunk 在偏移 12，画布宽高为 24 字节起两位 24-bit（值 = 实际-1）
function webpCanvasSize(buf) {
  if (buf.toString('latin1', 12, 16) !== 'VP8X') return null
  const w = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16))
  const h = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16))
  return { w, h }
}

for (const f of QQFACES) {
  if (!Number.isInteger(f.id) || !f.code?.startsWith('/') || !f.name || !f.pinyin || !f.file) {
    emptyFields++
  }
  seenIds.add(f.id)
  seenCodes.add(f.code.toLowerCase())
  seenFiles.add(f.file)

  const keys = [f.code.toLowerCase(), ('/' + f.pinyin).toLowerCase(), ...f.alias.map((a) => ('/' + a).toLowerCase())]
  for (const k of keys) {
    if (seenKeys.has(k) && seenKeys.get(k) !== f.id) {
      chk(`无碰撞：${k}`, false, `id ${seenKeys.get(k)} vs ${f.id}`)
    }
    seenKeys.set(k, f.id)
    if (QUANCODE.get(k) !== f) {
      roundTripFail.push(`${f.id}:${k}`)
    }
  }

  const sc = qqfaceShortCode(f)
  if (!sc || QUANCODE.get(sc.toLowerCase()) !== f) {
    roundTripFail.push(`shortCode(${f.id})=${sc}`)
  }

  const fp = path.join(PUBLIC_QQFACE, f.file)
  if (!fs.existsSync(fp)) {
    missingFiles.push(f.file)
  } else {
    const buf = fs.readFileSync(fp)
    totalBytes += buf.length
    const isPng = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
    const isWebp = buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP'
    if (!isPng && !isWebp) badFormat.push(f.file)
    if (isWebp) {
      const size = webpCanvasSize(buf)
      if (size && Math.max(size.w, size.h) > 128) oversizeCanvas.push(`${f.file}:${size.w}x${size.h}`)
    }
    const sha = crypto.createHash('sha256').update(buf).digest('hex')
    if (seenHashes.has(sha)) {
      dupHashes.push(`${f.file}==${seenHashes.get(sha)}`)
    } else {
      seenHashes.set(sha, f.file)
    }
    const hasFrames = isPng
      ? buf.includes(Buffer.from('acTL'))
      : buf.includes(Buffer.from('ANIM')) && buf.includes(Buffer.from('ANMF'))
    if (hasFrames) animatedCount++
  }
}

chk('字段完整：无空 id/code/name/pinyin/file', emptyFields === 0, String(emptyFields))
chk('ID 唯一', seenIds.size === QQFACES.length, `${seenIds.size}/${QQFACES.length}`)
chk('code 唯一', seenCodes.size === QQFACES.length, `${seenCodes.size}/${QQFACES.length}`)
chk('file 唯一', seenFiles.size === QQFACES.length, `${seenFiles.size}/${QQFACES.length}`)
chk('快捷码与 shortCode 全部无碰撞往返', roundTripFail.length === 0, roundTripFail.slice(0, 5).join(', '))
chk('表情资源文件全部存在', missingFiles.length === 0, missingFiles.slice(0, 5).join(', '))
chk('文件头合法（PNG 或 RIFF/WEBP）', badFormat.length === 0, badFormat.slice(0, 5).join(', '))
chk('内容无重复图片', dupHashes.length === 0, dupHashes.slice(0, 5).join(', '))
chk('动态表情（APNG acTL / WebP ANIM+ANMF）≥ 265', animatedCount >= 265, `${animatedCount}/${QQFACES.length}`)
chk('画布不超过 128px（低损压缩基线 96px）', oversizeCanvas.length === 0, oversizeCanvas.slice(0, 5).join(', '))
chk('表情资源总量 ≤ 30MB（压缩后约 25MB）', totalBytes <= 30 * 1024 * 1024, `${(totalBytes / 1048576).toFixed(2)}MB`)

const diskFiles = fs.readdirSync(PUBLIC_QQFACE)
const extraFiles = diskFiles.filter((name) => !seenFiles.has(name))
chk('无旧版残留文件（s*.gif 等）', extraFiles.length === 0, extraFiles.slice(0, 5).join(', '))
chk('qqfaceUrl 路径正确', qqfaceUrl('14.webp') === '/qqface/14.webp?v=3')

const failed = results.filter(([, ok]) => !ok)
for (const [name, ok, detail] of results) {
  console.log((ok ? '  ok  ' : 'FAIL  ') + name + (ok || !detail ? '' : ' :: ' + detail))
}
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
if (failed.length) process.exit(1)
