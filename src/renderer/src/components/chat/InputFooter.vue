<template>
  <div
    class="input-footer"
    :class="{ sending: sending, disabled: inputDisabled, 'drag-over': inputDragOver, 'emoji-open': emojiVisible }"
    v-if="pageType === 'group' || (pageType === 'user' && targetUser)"
    v-bind="dropZoneProps"
  >
    <ReplyQuoteBar :replyTo="replyTo" @clear="replyTo = null" />
    <PendingAttachmentsBar :files="pendingFiles" @preview="previewPendingFile" @remove="removePendingFile" />

    <div class="composer-top-row">
      <div
        class="composer-card"
        :class="{
          'has-preview': showMdPreview,
          'is-voice-mode': msgFmt === 'voice',
          'is-recording': msgFmt === 'voice' && voiceRecording,
          'is-pull-cancel': msgFmt === 'voice' && voicePullCancel,
          'is-voice-error': msgFmt === 'voice' && voiceState === 'error',
        }"
      >
        <div
          v-if="msgFmt === 'voice'"
          class="voice-composer"
          :class="{
            'is-recording': voiceRecording,
            'is-pull-cancel': voicePullCancel,
            'is-error': voiceState === 'error',
            'is-busy': voiceBusy,
          }"
          @pointerdown="onRecordingPointerDown"
        >
          <template v-if="voiceRecording || voicePullCancel">
            <div v-if="voicePullCancel" class="voice-composer-cancel-tip" role="status">
              <i class="fas fa-trash-alt" aria-hidden="true"></i>
              <span>松手取消发送</span>
            </div>
            <template v-else>
              <div class="voice-composer-status" role="status">
                <span class="voice-record-dot" aria-hidden="true"></span>
                <span class="voice-bars" :class="{ 'has-live-wave': voiceWaveform.length > 0 }" aria-hidden="true">
                  <template v-if="voiceWaveform.length > 0">
                    <i v-for="(amp, i) in voiceWaveform.slice(-16)" :key="i" :style="{ height: Math.max(4, Math.round(amp * 16)) + 'px' }"></i>
                  </template>
                  <template v-else>
                    <i></i><i></i><i></i><i></i>
                  </template>
                </span>
                <span class="voice-record-time u-tabular-nums">{{ formatVoiceClock(voiceSeconds) }} / {{ formatVoiceClock(voiceMaxSeconds) }}</span>
                <span class="voice-pull-hint">上滑取消</span>
              </div>
              <div class="voice-composer-actions">
                <button type="button" class="voice-act-cancel" :disabled="sending || voiceBusy" @click="cancelVoiceRecord">取消</button>
                <button type="button" class="voice-act-send" :disabled="sending || voiceBusy" @click="finishAndSendVoice">
                  <i class="fas fa-paper-plane" aria-hidden="true"></i>
                  <span>发送</span>
                </button>
              </div>
            </template>
          </template>
          <template v-else-if="voiceState === 'requesting_permission' || voiceState === 'stopping' || voiceState === 'uploading' || voiceState === 'sending'">
            <div class="voice-composer-pending voice-composer-busy" role="status">
              <span class="voice-trigger-badge" aria-hidden="true">
                <i class="fas fa-spinner fa-spin"></i>
              </span>
              <span class="voice-trigger-text">{{ voiceStateLabel }}</span>
            </div>
            <div class="voice-composer-actions">
              <button type="button" class="voice-act-cancel" :disabled="sending" @click="cancelVoiceRecord">取消</button>
            </div>
          </template>
          <template v-else-if="voiceState === 'error'">
            <div class="voice-composer-error" role="alert">
              <i class="fas fa-exclamation-circle" aria-hidden="true"></i>
              <span class="voice-error-text">{{ voiceErrorText || '语音发送失败' }}</span>
            </div>
            <div class="voice-composer-actions">
              <button type="button" class="voice-act-cancel" :disabled="sending" @click="discardPendingVoice">{{ voiceHasPending ? '丢弃' : '关闭' }}</button>
              <button v-if="voiceHasPending" type="button" class="voice-act-send" :disabled="sending" @click="retryVoiceSend">
                <i class="fas fa-redo" aria-hidden="true"></i>
                <span>重试</span>
              </button>
              <button v-else type="button" class="voice-act-send" :disabled="sending" @click="startVoiceRecord">
                <i class="fas fa-microphone" aria-hidden="true"></i>
                <span>重录</span>
              </button>
            </div>
          </template>
          <template v-else-if="voiceHasPending">
            <div class="voice-composer-pending">
              <span class="voice-trigger-badge" aria-hidden="true">
                <i class="fas fa-microphone"></i>
              </span>
              <span class="voice-trigger-text">已录 {{ formatVoiceClock(voicePendingDuration) }} · 待发送</span>
            </div>
            <div class="voice-composer-actions">
              <button type="button" class="voice-act-cancel" :disabled="sending || voiceBusy" @click="discardPendingVoice">丢弃</button>
              <button type="button" class="voice-act-send" :disabled="sending || voiceBusy" @click="retryVoiceSend">
                <i class="fas fa-paper-plane" aria-hidden="true"></i>
                <span>{{ voiceBusy ? '发送中…' : '发送' }}</span>
              </button>
            </div>
          </template>
          <button
            v-else
            type="button"
            class="voice-composer-trigger"
            :disabled="sending || inputDisabled || voiceBusy"
            @pointerdown="onVoicePointerDown"
            @keydown.enter.prevent="startVoiceRecord"
            @keydown.space.prevent="startVoiceRecord"
          >
            <span class="voice-trigger-badge" aria-hidden="true">
              <i class="fas fa-microphone"></i>
            </span>
            <span class="voice-trigger-text">{{ voiceBusy ? voiceStateLabel : '按住说话 · 点击录制' }}</span>
            <span v-if="!voiceBusy" class="voice-trigger-hint">上拉取消 · 最长 {{ voiceMaxSeconds }}″</span>
          </button>
        </div>
        <div
          v-show="msgFmt !== 'voice'"
          class="input-split"
          :class="{
            'collapse-left': msgFmt === 'md' && collapseSide === 'left',
            'collapse-right': msgFmt === 'md' && collapseSide === 'right',
            'preview-collapsed': !showMdPreview,
          }"
        >
          <div
            class="input-split-left"
            v-show="msgFmt !== 'md' || collapseSide !== 'left'"
            :style="splitLeftWidth && !collapseSide && showMdPreview ? { width: splitLeftWidth + 'px', flex: 'none' } : {}"
          >
            <div class="textarea-wrap">
              <textarea
                class="input-editor"
                ref="inputEl"
                v-model="inputText"
                rows="1"
                spellcheck="false"
                :disabled="sending || inputDisabled"
                :placeholder="sendPlaceholder"
                @keydown="onInputKeydown"
                @input="onEditorInput"
                @paste="onPaste"
                @scroll="syncPreviewFromInput"
              ></textarea>
              <MentionPopup
                :visible="mentionVisible"
                :popupStyle="mentionPopupStyle"
                :isGroup="pageType === 'group'"
                :activeIndex="mentionIndex"
                :candidates="mentionCandidates"
                @selectAll="applyMentionAll"
                @select="applyMention"
              />
            </div>
          </div>
          <div
            class="input-split-divider"
            v-show="showMdPreview && !collapseSide"
            title="拖动调整双栏宽度，拖到边缘继续拖可隐藏该侧"
            @mousedown="onSplitDragStart"
          ></div>
          <div class="input-split-right" v-show="showMdPreview && collapseSide !== 'right'">
            <div class="input-preview-label">预览</div>
            <div
              class="input-preview-content luogu-md"
              ref="inputPreviewRef"
              v-if="previewVisible && inputText.trim()"
              v-html="mdPreviewHtml"
              @scroll="syncInputFromPreview"
            ></div>
            <div class="input-preview-empty" v-else>输入内容后在此预览</div>
          </div>
        </div>
      </div>

      <UiButton
        v-if="msgFmt !== 'voice'"
        id="send"
        class="send-btn"
        variant="soft"
        size="md"
        icon="fas fa-paper-plane"
        :disabled="sending || inputDisabled"
        @click="sendMessage"
      >发送</UiButton>
    </div>

    <div class="counter-line">
        <div class="input-actions">
          <UiSegmented
            class="fmt-toggle"
            v-model="msgFmt"
            size="sm"
            :items="FMT_ITEMS"
            aria-label="输入模式"
            title="切换输入模式：语音 / 纯文本 / Markdown"
          >
            <template #icon="{ item }">
              <svg v-if="item.value === 'voice'" class="fmt-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <rect x="5.5" y="1.75" width="5" height="8" rx="2.5" stroke="currentColor" stroke-width="1.5" />
                <path d="M3.25 7.75a4.75 4.75 0 0 0 9.5 0M8 12.5v2M5.75 14.5h4.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
              </svg>
              <svg v-else-if="item.value === 'txt'" class="fmt-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path d="M3 3.75h10M8 3.75v9M5.75 12.75h4.5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" />
              </svg>
              <svg v-else class="fmt-icon fmt-icon-md" viewBox="0 0 18 16" fill="none" aria-hidden="true">
                <rect x="1" y="2.25" width="16" height="11.5" rx="2" stroke="currentColor" stroke-width="1.4" />
                <path d="M3.75 10.5V5.5l2.25 2.75L8.25 5.5v5M12.5 5.5v4.75m0 0-1.75-1.75m1.75 1.75 1.75-1.75" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" />
              </svg>
            </template>
          </UiSegmented>
          <span class="composer-actions-sep" aria-hidden="true"></span>
          <UiIconButton
            v-if="msgFmt === 'md'"
            class="preview-btn"
            :icon="previewOpen ? 'fas fa-eye-slash' : 'fas fa-eye'"
            :active="previewOpen"
            size="sm"
            variant="ghost"
            aria-label="预览"
            title="预览渲染效果"
            :disabled="sending || inputDisabled"
            @click="togglePreview"
          />
          <UiIconButton
            v-if="msgFmt !== 'voice'"
            id="emoji_btn"
            class="emoji-btn"
            icon="fas fa-smile"
            size="sm"
            variant="ghost"
            :active="emojiVisible"
            aria-label="表情"
            title="表情"
            :disabled="sending || inputDisabled"
            @click.stop="toggleEmoji"
          />
          <UiIconButton
            id="camera_btn"
            class="camera-btn"
            :icon="cameraBusy ? 'fas fa-times' : 'fas fa-camera'"
            size="sm"
            variant="ghost"
            :active="cameraBusy"
            :aria-label="cameraBusy ? '取消拍照' : '拍照'"
            :title="cameraBusy ? '取消拍照' : '拍照'"
            :disabled="sending || inputDisabled"
            @click="takePhoto"
          />
          <div class="more-menu" :class="{ open: moreVisible }">
            <UiIconButton
              ref="moreBtnRef"
              id="more_btn"
              class="more-btn"
              icon="fas fa-ellipsis-h"
              size="sm"
              variant="ghost"
              aria-label="更多"
              title="更多"
              :active="moreVisible"
              :disabled="sending || inputDisabled"
              @click.stop="toggleMore"
            />
            <UiMenu
              :open="moreVisible"
              :anchor="moreBtnRef?.$el"
              placement="top"
              :items="MORE_MENU_ITEMS"
              @select="onMoreSelect"
              @close="moreVisible = false"
            />
          </div>
        </div>

        <div class="composer-right">
          <span class="error motion-shake" v-if="errorMessage">{{ errorMessage }}</span>
          <span class="token-info" :class="{ 'token-info-warn': tokenInfo && tokenInfo.remain <= 2 }" v-if="tokenInfo">
            剩余 {{ tokenInfo.remain }} / {{ tokenInfo.total }} token
            <span class="token-tip-icon" title="token 恢复倒计时" @mouseenter="onTokenHover(true)" @mouseleave="onTokenHover(false)">
              <i class="fas fa-question-circle"></i>
            </span>
            <Transition name="dropdown">
              <span class="token-tooltip" data-placement="top" v-if="tokenTipVisible">
                <template v-if="tokenRecovery.length">
                  <div v-for="(r, i) in tokenRecovery" :key="i" class="token-tooltip-row">
                    <span class="token-tooltip-time">{{ fmtLeft(r.left) }}</span>
                    <span>{{ i === 0 ? '+1 token' : '再 +1 token' }}</span>
                  </div>
                </template>
                <div v-else class="token-tooltip-row">全部 token 可用</div>
              </span>
            </Transition>
          </span>
        </div>
      </div>

    <EmojiPicker
      :visible="emojiVisible"
      :stickers="store.stickers"
      :allowQqface="msgFmt === 'md'"
      @select="onEmojiSelect"
      @selectUnicode="onUnicodeSelect"
      @selectSticker="onStickerSelect"
      @addSticker="addSticker"
      @removeSticker="removeSticker"
      @previewSticker="previewSticker"
    />

    <PollComposerModal
      :open="pollVisible"
      :pageType="pageType"
      :pageId="pageId"
      :sending="sending"
      @update:sending="(v) => sending = v"
      @close="pollVisible = false"
      @sent="(info) => tokenInfo = info"
    />
  </div>
</template>

<script setup>
import { ref, computed, nextTick, watch, onMounted } from 'vue'
import { store } from '../../store.js'
import {
  parseMsgContent,
  renderMarkdownPreview,
  applyChatToStore,
  sendChatMessage,
  extractMentions,
  isSingleEmoji,
  esc,
  formatVoiceSummary,
} from '../../utils.js'
import { QUANCODE } from '../../qqface-data.js'
import { UiButton, UiIconButton, UiSegmented, UiMenu } from '@/ui'
import { useFileDrop } from '../../composables/useFileDrop.js'
import { useInputDrafts } from '../../composables/chat/useInputDrafts.js'
import { useInputSplit } from '../../composables/chat/useInputSplit.js'
import { useTokenRecovery } from '../../composables/chat/useTokenRecovery.js'
import { isEngineMode, engineSnapshot, engineRefreshToken, engineUploadFile } from '../../engine/bridge.js'
import { useMentionAutocomplete } from '../../composables/chat/useMentionAutocomplete.js'
import { useInputMedia } from '../../composables/chat/useInputMedia.js'
import { useEditorCaret } from '../../composables/chat/useEditorCaret.js'
import { useVoiceGesture, formatVoiceClock } from '../../composables/chat/useVoiceGesture.js'
import EmojiPicker from './EmojiPicker.vue'
import ReplyQuoteBar from './ReplyQuoteBar.vue'
import PendingAttachmentsBar from './PendingAttachmentsBar.vue'
import MentionPopup from './MentionPopup.vue'
import PollComposerModal from './PollComposerModal.vue'

const FMT_ITEMS = [
  { value: 'voice', title: '语音', ariaLabel: '语音' },
  { value: 'txt', title: '纯文本（原样显示）', ariaLabel: '纯文本' },
  { value: 'md', title: 'Markdown（支持渲染）', ariaLabel: 'Markdown' },
]
const MORE_MENU_ITEMS = [
  { key: 'file', label: '文件', icon: 'fas fa-paperclip' },
  { key: 'poll', label: '投票', icon: 'fas fa-poll' },
]

const props = defineProps({
  pageType: { type: String, required: true },
  pageId: { type: [Number, String], default: null },
  targetUser: { type: Object, default: null },
  targetGroup: { type: Object, default: null },
  inputDisabled: { type: Boolean, default: false },
})

const emit = defineEmits(['openPreview'])

const inputText = ref('')
const inputEl = ref(null)
const inputPreviewRef = ref(null)
const moreBtnRef = ref(null)
const msgFmt = ref('md')
const sending = ref(false)
const errorMessage = ref('')
const replyTo = ref(null)
const emojiVisible = ref(false)
const moreVisible = ref(false)
const pollVisible = ref(false)
const pendingFiles = ref([])

const sendShortcut = computed(() => store.setting?.shortcuts?.sendMessage || 'enter')
const sendPlaceholder = computed(() => {
  const sc = sendShortcut.value.toLowerCase()
  if (sc === 'ctrl+enter') return '输入消息... (Ctrl+Enter发送)'
  if (sc === 'shift+enter') return '输入消息... (Shift+Enter发送)'
  return '输入消息... (Enter发送, Ctrl+Enter换行)'
})

const { clearCurrentDraft } = useInputDrafts({
  pageType: () => props.pageType,
  pageId: () => props.pageId,
  inputText,
  pendingFiles,
})

const {
  splitLeftWidth, collapseSide, previewOpen,
  syncPreviewFromInput, syncInputFromPreview, togglePreview, onSplitDragStart,
} = useInputSplit({ inputEl, inputPreviewRef, inputText })

const { focus, caretOffset, insertAtCaret, autoGrowEditor } = useEditorCaret({
  inputEl,
  inputText,
  previewOpen,
})

/* 预览面板是否「可见」：收起 / 被拖到右缘折叠时都算不可见。
   v-if 与 mdPreviewHtml 共用这一个判断，保证「不可见 = 不渲染 = 不解析」。 */
const showMdPreview = computed(() => msgFmt.value === 'md' && previewOpen.value)
const previewVisible = computed(() => showMdPreview.value && collapseSide.value !== 'right')

/* 预览 HTML：原来是模板里的函数调用 `renderMdPreview()`，每渲染一次就跑一遍
   markdown + KaTeX。而输入框的重渲染远不止「文字变化」：表情面板开关、token 提示、
   父组件任意更新都会让整个模板重新求值 → 白跑一次全量解析（长草稿 + 公式时是打字发涩的主因，
   审计 #4）。改成 computed 后只有 inputText / msgFmt 变化才重算；
   `previewVisible` 守卫让预览收起时连解析都不做。
   msgFmt 必须留在依赖链里：切换「纯文本 / MD」时预览要跟着变。预览收起时本 computed
   提前 return、不再读 msgFmt；重新展开时 previewVisible 变化会强制重算，依赖不会断。 */
const mdPreviewHtml = computed(() => {
  if (!previewVisible.value || !inputText.value.trim()) return ''
  if (msgFmt.value === 'txt') {
    return '<div class="plain-msg">' + esc(inputText.value) + '</div>'
  }
  return renderMarkdownPreview(inputText.value)
})

onMounted(syncTokenFromEngine)

const { tokenInfo, tokenTipVisible, tokenRecovery, onTokenHover, fmtLeft } = useTokenRecovery()

// 首屏进入会话时不依赖 15s 一轮的 oj-token 事件：先读引擎快照里缓存的 token，
// 快照还没有再主动续期一次，保证「剩余 token」立刻可见。
async function syncTokenFromEngine() {
  if (!isEngineMode()) return
  try {
    const snap = await engineSnapshot()
    const cached = snap && snap.token
    if (cached && cached.remain != null) {
      tokenInfo.value = { remain: cached.remain, total: cached.total, timeLimit: cached.timeLimit }
      return
    }
    const fresh = await engineRefreshToken()
    if (fresh && fresh.remain != null) {
      tokenInfo.value = { remain: fresh.remain, total: fresh.total, timeLimit: fresh.timeLimit }
    }
  } catch {
    /* token 拉取失败不阻塞输入，等待 oj-token 事件兜底 */
  }
}

// 切换账号后重新取一次，避免沿用上一个账号的余量。
watch(() => store.self?.uid, () => {
  tokenInfo.value = null
  syncTokenFromEngine()
})

// 引擎刚连上时快照里可能还没有 token：状态转为 ok 且仍为空时补拉一次，
// 不用干等 15s 一轮的 oj-token 事件。
watch(
  () => store.connStatus?.state,
  (state) => {
    if (state === 'ok' && !tokenInfo.value) syncTokenFromEngine()
  },
  { immediate: true },
)

const {
  mentionVisible, mentionIndex, mentionPopupStyle, mentionCandidates,
  handleMentionInput, handleMentionKeydown, applyMention, applyMentionAll,
} = useMentionAutocomplete({
  pageType: () => props.pageType,
  targetGroup: () => props.targetGroup,
  inputEl,
  inputText,
  caretOffset,
  insertAtCaret,
})

const {
  cameraBusy,
  voiceState, voiceErrorText, voiceWaveform,
  voiceRecording, voiceSeconds, voiceHasPending, voicePendingDuration, voiceMaxSeconds, voiceBusy,
  startVoiceRecord, cancelVoiceRecord, finishAndSendVoice, retryVoiceSend, discardPendingVoice,
  removePendingFile, previewPendingFile, sendFileMessage,
  onPaste, sendDroppedFile, onEmojiSelect, onUnicodeSelect, onStickerSelect,
  previewSticker, addSticker, removeSticker, takePhoto,
} = useInputMedia({
  pageType: () => props.pageType,
  pageId: () => props.pageId,
  sending,
  errorMessage,
  tokenInfo,
  pendingFiles,
  focusInput: focus,
  insertAtCaret,
  onOpenPreview: (payload) => emit('openPreview', payload),
})

const {
  voicePullCancel,
  voiceStateLabel,
  onVoicePointerDown,
  onRecordingPointerDown,
} = useVoiceGesture({
  msgFmt,
  sending,
  inputDisabled: () => props.inputDisabled,
  voiceState,
  voiceBusy,
  voiceRecording,
  startVoiceRecord,
  cancelVoiceRecord,
  finishAndSendVoice,
  onEnterVoiceMode: () => { emojiVisible.value = false },
})

const { isDragging: inputDragOver, dropZoneProps } = useFileDrop({
  multiple: false,
  disabled: () => sending.value || props.inputDisabled,
  onFiles: (files) => { if (files[0]) sendDroppedFile(files[0]) },
})

function onEditorInput(e) {
  handleMentionInput(e)
  autoGrowEditor()
}

function onInputKeydown(e) {
  if (handleMentionKeydown(e)) return
  if (e.key === 'Enter') {
    const sc = sendShortcut.value.toLowerCase()
    const plain = !e.shiftKey && !e.ctrlKey && !e.altKey
    if (sc === 'enter' && plain) { e.preventDefault(); sendMessage(); return }
    if (sc === 'enter' && e.ctrlKey && !e.shiftKey && !e.altKey) { e.preventDefault(); insertAtCaret('\n'); return }
    if (sc === 'ctrl+enter' && e.ctrlKey && !e.shiftKey && !e.altKey) { e.preventDefault(); sendMessage(); return }
    if (sc === 'shift+enter' && e.shiftKey && !e.ctrlKey && !e.altKey) { e.preventDefault(); sendMessage() }
  }
}

async function postAndApply(msgObj) {
  const r = await sendChatMessage({ type: props.pageType, targetId: props.pageId, msgObj })
  if (!r.success) {
    errorMessage.value = r.err?.message || '发送失败'
    return false
  }
  const { tokenInfo: info } = applyChatToStore(r, props.pageType, props.pageId)
  tokenInfo.value = info
  return true
}

function buildTextPayload(text) {
  const trimmed = text.trim()
  const singleEmojiMsg = msgFmt.value === 'md' && (isSingleEmoji(trimmed) || !!QUANCODE.get(trimmed.toLowerCase()))
  const msgObj = singleEmojiMsg
    ? { type: 'emoji', content: trimmed }
    : { type: 'text', content: text, fmt: msgFmt.value }
  if (replyTo.value) {
    msgObj.reply_to = replyTo.value.id
    msgObj.reply_content = replyTo.value.content
  }
  if (props.pageType === 'group') {
    const mentions = extractMentions(text)
    if (mentions.length) msgObj.mentions = mentions
  }
  return msgObj
}

async function sendMessage() {
  const text = inputText.value.replace(/\n+$/, '')
  const hasText = text.trim().length > 0
  const hasFiles = pendingFiles.value.length > 0
  if (!hasText && !hasFiles) {
    errorMessage.value = '不能发送空消息'
    return
  }
  sending.value = true
  try {
    for (const pf of pendingFiles.value.slice()) {
      let msgObj
      if (Array.isArray(store.serverCaps) && store.serverCaps.includes('files') && isEngineMode()) {
        const up = await engineUploadFile({
          type: props.pageType,
          targetId: props.pageId,
          name: pf.name,
          mime: pf.mime,
          data: pf.data,
        })
        if (!up || up.success === false || !up.url) {
          errorMessage.value = (up && up.message) || '文件上传失败'
          sending.value = false
          return
        }
        msgObj = { type: 'file', name: up.name || pf.name, size: up.size || pf.size, mime: up.mime || pf.mime, url: up.url }
      } else {
        msgObj = { type: 'file', name: pf.name, size: pf.size, data: pf.data, mime: pf.mime }
      }
      if (!(await postAndApply(msgObj))) {
        sending.value = false
        return
      }
      pendingFiles.value = pendingFiles.value.filter((x) => x !== pf)
    }
    if (hasText && !(await postAndApply(buildTextPayload(text)))) {
      sending.value = false
      return
    }
    errorMessage.value = ''
    inputText.value = ''
    replyTo.value = null
    pendingFiles.value = []
    clearCurrentDraft()
  } catch {
    errorMessage.value = '发送失败'
  }
  sending.value = false
}

function formatReplySummary(msg) {
  const obj = parseMsgContent(msg.content)
  if (!obj) return msg.content
  if (obj.type === 'file') {
    const isAudio = /^audio\//.test(obj.mime || '') || /\.(webm|ogg|mp3|wav|m4a|aac)$/i.test(obj.name || '')
    if (isAudio) {
      return formatVoiceSummary(obj) + (obj.content ? ': ' + obj.content : '')
    }
    return '📄 ' + (obj.name || '') + (obj.content ? ': ' + obj.content : '')
  }
  if (obj.type === 'sticker') return '🖼️ ' + (obj.name || '表情')
  return obj.content || ''
}

function startReply(msg) {
  replyTo.value = { id: msg.id, content: formatReplySummary(msg).slice(0, 80) }
  nextTick(() => focus())
}

function toggleEmoji() {
  emojiVisible.value = !emojiVisible.value
}

function toggleMore() {
  moreVisible.value = !moreVisible.value
  if (moreVisible.value) emojiVisible.value = false
}

function onMoreSelect(key) {
  moreVisible.value = false
  if (key === 'file') sendFileMessage()
  else if (key === 'poll') pollVisible.value = true
}

defineExpose({ inputEl, focus, mentionVisible, emojiVisible, replyTo, sending, errorMessage, tokenInfo, startReply, pendingFiles })
</script>

<style src="../../css/components/input-footer.css"></style>
