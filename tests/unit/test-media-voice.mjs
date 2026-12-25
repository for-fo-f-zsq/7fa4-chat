// Voice & media utilities unit tests
//   node tests/unit/test-media-voice.mjs
import assert from 'node:assert/strict'
import * as esbuild from 'esbuild'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

// Minimal Blob / URL mocks to inspect the exact MIME type passed to new Blob(...)
const createdBlobs = []
class MockBlob {
  constructor(parts, opts = {}) {
    this.parts = parts
    this.type = opts.type || ''
    this.size = parts.reduce((n, p) => n + (p?.byteLength ?? p?.length ?? 0), 0)
    createdBlobs.push(this)
  }
}
globalThis.Blob = MockBlob
globalThis.URL = {
  ...globalThis.URL,
  createObjectURL: (blob) => `blob:mock/${createdBlobs.indexOf(blob)}/${blob.type}`,
  revokeObjectURL: () => {},
}

const outfile = path.join(os.tmpdir(), `test-media-voice-${process.pid}-${Date.now()}.mjs`)
await esbuild.build({
  stdin: {
    contents: `
      export { mediaUrlFromData } from './src/renderer/src/utils/media.js'
      export { getMessagePlainText, formatVoiceSummary, parseContent } from './src/renderer/src/utils/message.js'
      export {
        pickVoiceMime,
        cleanVoiceMime,
        extFromVoiceMime,
        downsampleWaveform,
        classifyMicError,
        computeVoiceBudget,
        VOICE_MIME_CANDIDATES,
        VOICE_ERROR_MESSAGES,
      } from './src/renderer/src/composables/chat/useVoiceRecorder.js'
    `,
    resolveDir: ROOT,
    sourcefile: 'test-media-voice-entry.js',
    loader: 'js',
  },
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  outfile,
  alias: { '@': path.join(ROOT, 'src/renderer/src') },
  logLevel: 'silent',
})

const mod = await import(pathToFileURL(outfile).href)
try { fs.rmSync(outfile, { force: true }) } catch {}

const results = []
function test(name, fn) {
  try {
    fn()
    results.push({ name, ok: true })
  } catch (err) {
    results.push({ name, ok: false, err })
  }
}

// 1. mediaUrlFromData MIME preservation
test('mediaUrlFromData preserves audio/webm MIME', () => {
  createdBlobs.length = 0
  const url = mod.mediaUrlFromData('AAAA', 'audio/webm', 'v-webm')
  assert.ok(url.startsWith('blob:mock/'))
  assert.equal(createdBlobs[0].type, 'audio/webm')
})

test('mediaUrlFromData strips codecs parameter for audio/webm;codecs=opus', () => {
  createdBlobs.length = 0
  mod.mediaUrlFromData('AAAB', 'audio/webm;codecs=opus', 'v-opus')
  assert.equal(createdBlobs[0].type, 'audio/webm')
})

test('mediaUrlFromData preserves audio/mp4 and audio/ogg and video/mp4', () => {
  createdBlobs.length = 0
  mod.mediaUrlFromData('AAAC', 'audio/mp4', 'v-mp4')
  mod.mediaUrlFromData('AAAD', 'audio/ogg', 'v-ogg')
  mod.mediaUrlFromData('AAAE', 'video/mp4', 'v-vid')
  assert.equal(createdBlobs[0].type, 'audio/mp4')
  assert.equal(createdBlobs[1].type, 'audio/ogg')
  assert.equal(createdBlobs[2].type, 'video/mp4')
})

test('mediaUrlFromData falls back to image/png for empty/unknown MIME', () => {
  createdBlobs.length = 0
  mod.mediaUrlFromData('AAAF', '', 'v-empty')
  mod.mediaUrlFromData('AAAG', 'application/octet-stream', 'v-bin')
  assert.equal(createdBlobs[0].type, 'image/png')
  assert.equal(createdBlobs[1].type, 'image/png')
})

// 2. Codec & extension mapping
test('pickVoiceMime chooses first supported candidate across platforms', () => {
  assert.equal(mod.pickVoiceMime((m) => m === 'audio/mp4' || m === 'audio/aac'), 'audio/mp4')
  assert.equal(mod.pickVoiceMime((m) => m === 'audio/ogg;codecs=opus'), 'audio/ogg;codecs=opus')
  assert.equal(mod.pickVoiceMime(() => false), '')
  assert.equal(mod.pickVoiceMime(null), '')
  assert.deepEqual(mod.VOICE_MIME_CANDIDATES, [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/ogg;codecs=opus',
    'audio/mp4',
    'audio/aac',
  ])
})

test('extFromVoiceMime and cleanVoiceMime map accurately', () => {
  assert.equal(mod.cleanVoiceMime('audio/webm;codecs=opus'), 'audio/webm')
  assert.equal(mod.cleanVoiceMime(''), 'audio/webm')
  assert.equal(mod.extFromVoiceMime('audio/webm;codecs=opus'), 'webm')
  assert.equal(mod.extFromVoiceMime('audio/ogg;codecs=opus'), 'ogg')
  assert.equal(mod.extFromVoiceMime('audio/mp4'), 'm4a')
  assert.equal(mod.extFromVoiceMime('audio/aac'), 'aac')
  assert.equal(mod.extFromVoiceMime('audio/mpeg'), 'mp3')
  assert.equal(mod.extFromVoiceMime('audio/wav'), 'wav')
})

// 3. Waveform downsampling
test('downsampleWaveform returns bounded array of requested length', () => {
  const raw = [0, 0.2, 0.5, 1.5, -0.3, 0.8, 0.1, 0.4]
  const bars = mod.downsampleWaveform(raw, 4)
  assert.equal(bars.length, 4)
  for (const b of bars) {
    assert.ok(b >= 0.12 && b <= 1, `bar out of range: ${b}`)
  }
  assert.equal(bars[1], 1)
  assert.deepEqual(mod.downsampleWaveform([], 8), [])
})

// 4. Error classification
test('classifyMicError maps DOMException names accurately', () => {
  assert.equal(mod.classifyMicError({ name: 'SecurityError' }), 'insecure_context')
  assert.equal(mod.classifyMicError({ name: 'NotAllowedError' }), 'permission_denied')
  assert.equal(mod.classifyMicError({ name: 'NotFoundError' }), 'no_device')
  assert.equal(mod.classifyMicError({ name: 'NotSupportedError' }), 'unsupported')
  assert.ok(mod.VOICE_ERROR_MESSAGES.insecure_context)
  assert.ok(mod.VOICE_ERROR_MESSAGES.permission_denied)
  assert.ok(mod.VOICE_ERROR_MESSAGES.no_device)
  assert.ok(mod.VOICE_ERROR_MESSAGES.unsupported)
  assert.ok(mod.VOICE_ERROR_MESSAGES.too_short)
  assert.ok(mod.VOICE_ERROR_MESSAGES.upload_failed)
  assert.ok(mod.VOICE_ERROR_MESSAGES.send_failed)
})

// 5. getMessagePlainText & formatVoiceSummary
test('getMessagePlainText formats audio messages with duration', () => {
  const msgWithDur = JSON.stringify({
    type: 'file',
    name: 'voice_123.webm',
    mime: 'audio/webm',
    duration: 5.4,
    data: 'AAAA',
  })
  assert.equal(mod.getMessagePlainText(msgWithDur), '🎤 语音 5″')

  const msgNoDur = JSON.stringify({
    type: 'file',
    name: 'voice_124.m4a',
    mime: 'audio/mp4',
    data: 'AAAA',
  })
  assert.equal(mod.getMessagePlainText(msgNoDur), '🎤 语音')

  const msgFile = JSON.stringify({
    type: 'file',
    name: 'notes.pdf',
    mime: 'application/pdf',
    data: 'AAAA',
  })
  assert.equal(mod.getMessagePlainText(msgFile), '📄 notes.pdf')
})

test('parseContent emits audio-msg metadata attributes and waveform bars', () => {
  const raw = JSON.stringify({
    type: 'file',
    name: 'voice_9.m4a',
    mime: 'audio/mp4',
    duration: 7,
    data: 'AAAA',
    waveform: [0.2, 0.5, 0.9, 0.4],
  })
  const html = mod.parseContent(raw, 1, 'msg-99')
  assert.ok(html.includes('class="audio-msg'), 'missing audio-msg class')
  assert.ok(html.includes('data-audio-mime="audio/mp4"'), 'missing data-audio-mime')
  assert.ok(html.includes('data-audio-dur="7"'), 'missing data-audio-dur')
  assert.ok(html.includes('data-audio-waveform='), 'missing data-audio-waveform')
  assert.ok(html.includes('aria-label="播放语音 7″"'), 'missing aria-label')
})

// 6. Voice budget math
test('computeVoiceBudget calculates inline UTF-8 budget and upload limit', () => {
  const inline = mod.computeVoiceBudget({ lengthLimit: 102400, fileUpload: false, mime: 'audio/webm' })
  assert.equal(inline.mode, 'inline')
  assert.ok(inline.maxBytes > 70000 && inline.maxBytes < 77000, `unexpected inline maxBytes: ${inline.maxBytes}`)
  assert.ok(inline.maxSeconds >= 35 && inline.maxSeconds <= 39, `unexpected inline maxSeconds: ${inline.maxSeconds}`)

  const upload = mod.computeVoiceBudget({ fileUpload: true, fileLimit: 10 * 1024 * 1024 })
  assert.equal(upload.mode, 'upload')
  assert.equal(upload.maxSeconds, 300)
  assert.ok(upload.maxBytes > 10 * 1024 * 1024 - 70000)

  const tinyUpload = mod.computeVoiceBudget({ fileUpload: true, fileLimit: 100 * 1024 })
  assert.ok(tinyUpload.maxSeconds >= 1 && tinyUpload.maxSeconds < 30)
})

let failed = 0
for (const r of results) {
  if (r.ok) {
    console.log(`  ok   ${r.name}`)
  } else {
    failed++
    console.log(` FAIL  ${r.name}: ${r.err?.message || r.err}`)
  }
}
console.log(`\n[test-media-voice] ${results.length} tests, ${failed} failed`)
process.exit(failed ? 1 : 0)
