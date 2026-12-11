<template>
  <div class="settings-tools-stack" style="display:flex;flex-direction:column;gap:16px;">
    <!-- 1. 已安装工具（本地列表 + 打开/更新/卸载；开启开发者模式时显示发布与审核状态） -->
    <section class="p-panel-section" style="margin:0;">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:10px;">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
          <h3 class="p-panel-section__title" style="margin:0;">已安装工具</h3>
          <UiBadge v-if="updatableCount > 0" size="sm" variant="warning">
            可更新 {{ updatableCount }} 个
          </UiBadge>
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
          <span v-if="lastCheckedAtText" style="font-size:12px;color:var(--text-secondary);">
            上次检查：{{ lastCheckedAtText }}
          </span>
          <UiButton
            v-if="updatableCount > 0"
            size="sm"
            variant="primary"
            icon="fas fa-cloud-arrow-down"
            :loading="batchRunning"
            :disabled="batchRunning || loading"
            @click="updateAll"
          >
            全部更新
          </UiButton>
          <UiButton
            size="sm"
            variant="secondary"
            icon="fas fa-rotate"
            :loading="loading || submissionsLoading"
            :disabled="loading || submissionsLoading"
            @click="refreshAll"
          >
            检查更新
          </UiButton>
          <UiButton
            size="sm"
            variant="secondary"
            icon="fas fa-store"
            @click="emit('openStore')"
          >
            工具商店
          </UiButton>
        </div>
      </div>

      <UiBanner v-if="errorText" variant="danger" style="margin-bottom:10px;">
        <template #default>{{ errorText }}</template>
        <template #action>
          <UiButton size="sm" variant="ghost" @click="dismissError">关闭</UiButton>
        </template>
      </UiBanner>

      <div v-if="installedCards.length === 0" style="padding:20px 12px;text-align:center;color:var(--text-secondary);font-size:13px;">
        暂未安装任何工具，可在「工具中心 → 工具商店」获取官方工具或开启开发者模式导入本地包。
      </div>

      <div v-else class="settings-tools-installed-grid">
        <div
          v-for="item in installedWithDev"
          :key="'inst-' + item.card.id"
          style="padding:10px 12px;border-radius:10px;border:1px solid var(--border-light);background:var(--bg-sidebar);display:flex;flex-direction:column;gap:8px;"
        >
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
            <div style="display:flex;align-items:center;gap:8px;min-width:0;">
              <i :class="toolIcon(item.card)" aria-hidden="true"></i>
              <strong class="u-ellipsis" style="font-size:14px;">{{ item.card.name }}</strong>
              <span class="u-tabular-nums" style="font-size:12px;color:var(--text-secondary);">v{{ item.card.version }}</span>
            </div>
            <div style="display:flex;gap:4px;flex-shrink:0;flex-wrap:wrap;">
              <UiBadge size="sm" :variant="item.card.source === 'local' ? 'warning' : 'info'">
                {{ item.card.source === 'local' ? '本地导入' : '官方商店' }}
              </UiBadge>
              <UiBadge v-if="item.card.isRunningBackground" size="sm" variant="success">后台</UiBadge>
              <UiBadge v-if="devMode && item.submission" size="sm" :variant="submissionVariant(item.submission.status)">
                {{ submissionLabel(item.submission.status) }} (v{{ item.submission.version }})
              </UiBadge>
            </div>
          </div>

          <div style="font-size:12px;color:var(--text-secondary);display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
            <span>作者：{{ item.card.isOfficial ? '官方 (991)' : item.card.authorName }}</span>
            <span v-if="item.card.outdated" style="color:var(--warning);">线上最新 v{{ item.card.storeVersion }}</span>
          </div>

          <div v-if="devMode" style="font-size:12px;color:var(--text-secondary);display:flex;flex-direction:column;gap:2px;">
            <span>{{ item.hint }}</span>
            <span v-if="item.submission?.status === 'rejected' && item.submission?.reason" style="color:var(--danger);">
              驳回原因：{{ item.submission.reason }}
            </span>
          </div>

          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            <UiButton
              size="sm"
              variant="primary"
              icon="fas fa-folder-open"
              :disabled="!!item.card.busy"
              @click="openToolCard(item.card)"
            >
              打开
            </UiButton>
            <UiButton
              v-if="item.card.outdated"
              size="sm"
              variant="primary"
              icon="fas fa-arrow-up"
              :disabled="!!item.card.busy"
              @click="updateTool(item.card)"
            >
              更新
            </UiButton>
            <UiButton
              size="sm"
              variant="ghost"
              :disabled="!!item.card.busy"
              @click="askUninstall(item.card)"
            >
              卸载
            </UiButton>
            <UiButton
              v-if="devMode"
              size="sm"
              :variant="item.isUpdate ? 'secondary' : 'primary'"
              :disabled="!item.canSubmit"
              @click="submitTool(item.card.id, item.isUpdate)"
            >
              {{ item.isUpdate ? '提交更新' : '审核发布' }}
            </UiButton>
          </div>
        </div>
      </div>

      <!-- 仅展示尚未安装到本地的历史提交记录，避免重复列出已安装工具 -->
      <div v-if="devMode && uninstalledSubmissions.length > 0" style="margin-top:14px;padding-top:12px;border-top:1px solid var(--border-light);">
        <div style="font-size:12px;font-weight:600;color:var(--text-secondary);margin-bottom:8px;">
          其他提交记录（未在本地安装）
        </div>
        <div style="display:flex;flex-direction:column;gap:6px;">
          <div
            v-for="sub in uninstalledSubmissions"
            :key="sub.id + '-' + sub.version"
            style="padding:8px 10px;border-radius:8px;border:1px solid var(--border-light);font-size:12px;display:flex;flex-direction:column;gap:4px;"
          >
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
              <strong>{{ sub.name || sub.id }} v{{ sub.version }}</strong>
              <UiBadge size="sm" :variant="submissionVariant(sub.status)">
                {{ submissionLabel(sub.status) }}
              </UiBadge>
            </div>
            <div v-if="sub.status === 'rejected' && sub.reason" style="color:var(--danger);">
              驳回原因：{{ sub.reason }}
            </div>
          </div>
        </div>
      </div>
    </section>

    <!-- 2. 开发者操作（全局开关 + 导入本地包 + 查看协议） -->
    <section class="p-panel-section" style="margin:0;">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:10px;">
        <h3 class="p-panel-section__title" style="margin:0;">开发者操作</h3>
        <span v-if="devMode" style="font-size:12px;color:var(--text-secondary);">当前 UID：{{ selfUid || '未登录' }}</span>
      </div>

      <SettingRow
        label="启用开发者模式"
        description="开启后可导入本地工具包 (.zip)，并在上方已安装工具中直接提交审核/更新到官方商店。"
      >
        <UiSwitch
          :model-value="devMode"
          aria-label="开发者模式"
          @update:model-value="toggleDevMode"
        />
      </SettingRow>

      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:10px;">
        <UiButton
          variant="primary"
          size="sm"
          icon="fas fa-file-zipper"
          :disabled="!devMode"
          @click="importLocalTool"
        >
          导入本地工具包 (.zip)
        </UiButton>
        <UiButton
          v-if="devMode"
          variant="secondary"
          size="sm"
          icon="fas fa-book-open"
          @click="protocolOpen = true"
        >
          查看开发协议
        </UiButton>
        <span v-if="!devMode" style="font-size:12px;color:var(--text-secondary);">
          开启后可导入本地工具包、查看开发协议及提交商店审核
        </span>
      </div>
    </section>

    <!-- 卸载二次确认弹窗（默认保留工具数据） -->
    <UiModal
      :open="!!uninstallTarget"
      title="卸载工具"
      @update:open="!$event && (uninstallTarget = null)"
    >
      <div v-if="uninstallTarget" style="display:flex;flex-direction:column;gap:12px;font-size:13px;">
        <p style="margin:0;">确定卸载「{{ uninstallTarget.name || uninstallTarget.id }}」吗？卸载后可随时重新安装。</p>
        <UiCheckbox v-model="uninstallDeleteData">
          同时删除该工具的本地数据（设置、缓存等，删除后无法恢复）
        </UiCheckbox>
      </div>
      <template #footer>
        <div style="display:flex;gap:8px;justify-content:flex-end;">
          <UiButton variant="ghost" size="sm" @click="uninstallTarget = null">取消</UiButton>
          <UiButton variant="danger" size="sm" @click="confirmUninstall">确认卸载</UiButton>
        </div>
      </template>
    </UiModal>

    <!-- 工具开发协议弹窗 -->
    <UiModal
      :open="protocolOpen"
      title="7FA4-Chat 工具扩展开放协议规范"
      size="lg"
      @update:open="(v) => { if (!v) protocolOpen = false }"
    >
      <div class="protocol-md-body md-body" v-html="protocolHtml"></div>
      <template #footer>
        <div style="display:flex;gap:8px;justify-content:flex-end;">
          <UiButton variant="secondary" size="sm" @click="copyProtocolDoc">复制协议全文</UiButton>
          <UiButton variant="primary" size="sm" @click="protocolOpen = false">关闭</UiButton>
        </div>
      </template>
    </UiModal>
  </div>
</template>

<script setup>
import { computed, onMounted, ref, watch } from 'vue'
import { UiBadge, UiBanner, UiButton, UiCheckbox, UiModal, UiSwitch } from '@/ui'
import SettingRow from '@/components/common/SettingRow.vue'
import { compareVersion } from '@/utils.js'
import { renderMarkdown } from '@/utils/message.js'
import { showToast } from '@/composables/useToast.js'
import { toolIcon, useToolsManager } from '@/composables/modals/useToolsManager.js'
import toolProtocolMd from '../../../../../docs/tools/工具开发协议.md?raw'

const props = defineProps({
  setting: { type: Object, required: true },
  self: { type: Object, default: () => ({}) },
})

const emit = defineEmits(['settingChange', 'openTool', 'openStore'])

const devMode = computed(() => props.setting?.toolsDevMode === true)
const selfUid = computed(() => Number(props.self?.uid || props.self?.id || 0))

const uninstallTarget = ref(null)
const uninstallDeleteData = ref(false)
const protocolOpen = ref(false)
const protocolHtml = computed(() => renderMarkdown(toolProtocolMd))

async function copyProtocolDoc() {
  try {
    if (window.api?.clipboardWriteText) {
      await window.api.clipboardWriteText(toolProtocolMd)
    } else if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(toolProtocolMd)
    }
    showToast('已复制工具开发协议全文', 'success')
  } catch {
    showToast('复制失败', 'error')
  }
}

const {
  loading,
  errorText,
  installedCards,
  submissions,
  submissionsLoading,
  updatableCount,
  lastCheckedAtText,
  batchRunning,
  updateTool,
  updateAll,
  checkUpdates,
  removeTool,
  importLocalTool,
  refreshSubmissions,
  submitTool,
  openRemote,
  dismissError,
} = useToolsManager((payload) => emit('openTool', payload))

function toggleDevMode(val) {
  emit('settingChange', 'toolsDevMode', !!val)
}

function openToolCard(card) {
  if (card?.id) openRemote(card)
}

function askUninstall(card) {
  uninstallTarget.value = card
  uninstallDeleteData.value = false
}

async function confirmUninstall() {
  const target = uninstallTarget.value
  const deleteData = uninstallDeleteData.value
  uninstallTarget.value = null
  if (!target) return
  await removeTool(target, { deleteData, skipConfirm: true })
}

const submissionsById = computed(() => {
  const map = new Map()
  for (const sub of submissions.value) {
    if (sub && sub.id && !map.has(sub.id)) {
      map.set(sub.id, sub)
    }
  }
  return map
})

const installedWithDev = computed(() => {
  return installedCards.value.map((card) => {
    const submission = submissionsById.value.get(card.id) || null
    const pkgAuthor = Number(card.author || 0)
    if (!selfUid.value) {
      return { card, submission, canSubmit: false, isUpdate: false, hint: '请先登录 OJ 账号后才能提交发布' }
    }
    if (pkgAuthor && pkgAuthor !== selfUid.value) {
      return {
        card,
        submission,
        canSubmit: false,
        isUpdate: false,
        hint: `作者不符（包声明 ${pkgAuthor} ≠ 当前 ${selfUid.value}），仅可本地使用，不可发布`,
      }
    }
    if (card.storeTool) {
      const cmp = compareVersion(String(card.version || '0'), String(card.storeTool.version || '0'))
      if (cmp <= 0) {
        return {
          card,
          submission,
          canSubmit: false,
          isUpdate: true,
          hint: `版本号需高于线上 v${card.storeTool.version} 才能提交更新`,
        }
      }
      return {
        card,
        submission,
        canSubmit: true,
        isUpdate: true,
        hint: `线上当前 v${card.storeTool.version}，可提交更新`,
      }
    }
    return { card, submission, canSubmit: true, isUpdate: false, hint: '未上架，可发起首发审核' }
  })
})

const uninstalledSubmissions = computed(() => {
  const installedIds = new Set(installedCards.value.map((c) => c.id))
  return submissions.value.filter((s) => s && s.id && !installedIds.has(s.id))
})

function submissionVariant(status) {
  if (status === 'published') return 'success'
  if (status === 'rejected') return 'danger'
  return 'warning'
}

function submissionLabel(status) {
  if (status === 'published') return '已上架'
  if (status === 'rejected') return '已驳回'
  return '待审核'
}

async function refreshAll() {
  await Promise.allSettled([
    checkUpdates(),
    devMode.value ? refreshSubmissions() : Promise.resolve(),
  ])
}

watch(devMode, (on) => {
  if (on) refreshSubmissions()
})

onMounted(() => {
  refreshAll()
})
</script>

<style scoped>
.settings-tools-installed-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}

@media (max-width: 720px) {
  .settings-tools-installed-grid {
    grid-template-columns: 1fr;
  }
}
</style>
