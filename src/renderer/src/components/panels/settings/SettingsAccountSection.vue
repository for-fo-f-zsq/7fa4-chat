<template>
  <div id="settings-sec-account" class="settings-group" data-cat="account" role="tabpanel" aria-labelledby="settings-tab-account">
    <section class="p-panel-section settings-account-section">
      <div class="settings-account-header">
        <h3 class="p-panel-section__title settings-theme-title">账号与安全</h3>
        <UiBadge v-if="isLoggedIn" variant="success" size="sm">已登录</UiBadge>
        <UiBadge v-else variant="neutral" size="sm">游客模式</UiBadge>
      </div>

      <div class="settings-account-card">
        <div class="settings-account-profile">
          <UiAvatar
            class="settings-account-avatar"
            :size="52"
            shape="rounded"
            :color="isLoggedIn ? avatarTint(selfUid) : ''"
            :name="isLoggedIn ? (selfDisplayName || '未登录') : '未登录'"
          >
            <span v-if="isLoggedIn && selfInitial" class="settings-account-initial">{{ selfInitial }}</span>
            <i v-else class="fas fa-user settings-account-fallback" aria-hidden="true"></i>
          </UiAvatar>

          <div class="settings-account-identity">
            <div class="settings-account-name-row">
              <span
                class="settings-account-name"
                :style="selfGradeColor ? { color: selfGradeColor } : undefined"
              >
                {{ isLoggedIn ? (selfDisplayName || '已登录用户') : '未登录账号' }}
              </span>
              <UiBadge
                v-if="selfGradeLabel"
                size="sm"
                :pill="false"
                :color="selfGradeColor"
              >
                {{ selfGradeLabel }}
              </UiBadge>
            </div>

            <p v-if="!isLoggedIn" class="settings-account-guest-hint">
              当前处于游客浏览模式，登录后可使用消息收发与同步功能
            </p>

            <div v-else-if="accountMetaItems.length" class="settings-account-meta">
              <div v-for="item in accountMetaItems" :key="item.key" class="settings-account-meta-item">
                <span class="settings-account-meta-key">{{ item.key }}</span>
                <span
                  class="settings-account-meta-val"
                  :class="{ mono: item.mono, 'u-tabular-nums': item.mono }"
                >
                  {{ item.value }}
                </span>
              </div>
            </div>
          </div>
        </div>

        <div class="settings-account-actions">
          <template v-if="isLoggedIn">
            <UiButton
              variant="secondary"
              size="sm"
              icon="fas fa-sync-alt"
              :disabled="accountActionBusy"
              title="退出当前会话并前往登录页切换或重新登录账号"
              @click="onAccountAction('relogin')"
            >
              重新登录
            </UiButton>
            <UiButton
              variant="danger"
              size="sm"
              icon="fas fa-sign-out-alt"
              :disabled="accountActionBusy"
              title="退出登录并清除本机保存的自动登录凭据"
              @click="onAccountAction('logout')"
            >
              退出登录
            </UiButton>
          </template>
          <UiButton
            v-else
            variant="primary"
            size="sm"
            icon="fas fa-sign-in-alt"
            :disabled="accountActionBusy"
            @click="onAccountAction('login')"
          >
            去登录
          </UiButton>
        </div>
      </div>
    </section>

    <section class="p-panel-section">
      <h3 class="p-panel-section__title">登录与凭据</h3>
      <p class="settings-section-desc">登录状态只保存在本机；关闭「保持登录」会清除已保存的凭据。</p>

      <SettingRow
        label="保持登录"
        description="在本机保存登录凭据以便下次自动登录；关闭会清除已保存的账号与密码，之后需要重新登录"
      >
        <UiSwitch
          :model-value="!!setting.keepLogin"
          :disabled="!setting.keepLogin"
          aria-label="保持登录"
          @update:model-value="onKeepLoginChange"
        />
      </SettingRow>
    </section>

    <section v-if="isLoggedIn" class="p-panel-section">
      <h3 class="p-panel-section__title">个人资料</h3>
      <p class="settings-section-desc">修改昵称、个性签名、邮箱或登录密码（调用 /user/:id/edit，兼容官方 OJ 与自建后端）。</p>

      <SettingRow label="昵称" description="最多 15 个字符（官方 OJ 有修改冷却期限制）">
        <input
          v-model="profileForm.nickname"
          type="text"
          maxlength="15"
          class="ui-input"
          placeholder="输入昵称"
          style="width:220px; height:32px; padding:0 10px; font-size:13px;"
        />
      </SettingRow>

      <SettingRow label="个性签名" description="展示在个人资料页">
        <input
          v-model="profileForm.information"
          type="text"
          maxlength="500"
          class="ui-input"
          placeholder="介绍一下自己"
          style="width:260px; height:32px; padding:0 10px; font-size:13px;"
        />
      </SettingRow>

      <SettingRow label="邮箱" description="可选">
        <input
          v-model="profileForm.email"
          type="email"
          class="ui-input"
          placeholder="name@example.com"
          style="width:220px; height:32px; padding:0 10px; font-size:13px;"
        />
      </SettingRow>

      <SettingRow label="修改密码" description="留空则不修改；修改后需要重新登录">
        <div style="display:flex; gap:6px; align-items:center; flex-wrap:wrap; justify-content:flex-end;">
          <input
            v-model="profileForm.oldPassword"
            type="password"
            class="ui-input"
            placeholder="旧密码"
            autocomplete="current-password"
            style="width:130px; height:32px; padding:0 10px; font-size:13px;"
          />
          <input
            v-model="profileForm.newPassword"
            type="password"
            class="ui-input"
            placeholder="新密码"
            autocomplete="new-password"
            style="width:130px; height:32px; padding:0 10px; font-size:13px;"
          />
        </div>
      </SettingRow>

      <div style="display:flex; justify-content:flex-end; margin-top:8px;">
        <UiButton
          variant="primary"
          size="sm"
          icon="fas fa-save"
          :disabled="profileSaving"
          @click="onSaveProfile"
        >
          {{ profileSaving ? '保存中…' : '保存资料' }}
        </UiButton>
      </div>
    </section>
  </div>
</template>

<script setup>
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import md5 from 'md5'
import { UiAvatar, UiBadge, UiButton, UiSwitch } from '@/ui'
import { store } from '@/store.js'
import { avatarTint, getGradeColor, getGradeLabel, localGradeColorKey, usersJson } from '@/utils.js'
import { showToast } from '@/composables/useToast.js'
import { engineEditProfile } from '@/engine/bridge.js'
import SettingRow from '@/components/common/SettingRow.vue'

const props = defineProps({
  self: { type: Object, default: () => ({}) },
  loggedIn: { type: Boolean, default: false },
  setting: Object,
})

const emit = defineEmits(['userAction', 'settingChange'])

const isLoggedIn = computed(() => Boolean(props.loggedIn))
const selfUid = computed(() => props.self?.uid ?? '')
const selfUname = computed(() => props.self?.username || '')
const selfRealName = computed(() => props.self?.realname || '')
const selfSchool = computed(() => props.self?.school || '')
const selfSeat = computed(() => props.self?.seat || '')
const selfDisplayName = computed(
  () => props.self?.nickname || props.self?.realname || props.self?.username || (selfUid.value !== '' ? `UID ${selfUid.value}` : '')
)
const selfInitial = computed(() => {
  const n = selfDisplayName.value
  return n ? n.charAt(0).toUpperCase() : ''
})
const selfGradeLabel = computed(() => {
  if (!isLoggedIn.value || !selfUid.value) return ''
  const key = localGradeColorKey(selfUid.value)
  if (!key || key === 'uk') return ''
  return getGradeLabel(selfUid.value) || ''
})
const selfGradeColor = computed(() => {
  if (!isLoggedIn.value || !selfUid.value) return ''
  return getGradeColor(selfUid.value) || ''
})
const accountMetaItems = computed(() => {
  if (!isLoggedIn.value) return []
  const items = []
  if (selfUid.value !== '') items.push({ key: 'UID', value: String(selfUid.value), mono: true })
  if (selfUname.value) items.push({ key: '用户名', value: `@${selfUname.value}` })
  if (selfRealName.value && selfRealName.value !== selfDisplayName.value) {
    items.push({ key: '真名', value: selfRealName.value })
  }
  if (selfSchool.value) items.push({ key: '学校', value: selfSchool.value })
  if (selfSeat.value) items.push({ key: '座位', value: selfSeat.value })
  return items
})

const accountActionBusy = ref(false)
let accountBusyTimer = null
function onAccountAction(kind) {
  if (accountActionBusy.value) return
  accountActionBusy.value = true
  emit('userAction', kind)
  if (accountBusyTimer) clearTimeout(accountBusyTimer)
  accountBusyTimer = setTimeout(() => {
    accountBusyTimer = null
    accountActionBusy.value = false
  }, 800)
}

onBeforeUnmount(() => {
  if (accountBusyTimer) {
    clearTimeout(accountBusyTimer)
    accountBusyTimer = null
  }
})

function onKeepLoginChange(checked) {
  if (!checked) emit('settingChange', { keepLogin: false, loginUsername: '', loginPassword: '' })
}

const profileSaving = ref(false)
const profileForm = ref({
  nickname: '',
  information: '',
  email: '',
  oldPassword: '',
  newPassword: '',
})

watch(
  () => [
    store.self?.uid,
    store.self?.nickname,
    store.self?.information,
    store.self?.email,
    usersJson[store.self?.uid]?.information,
    usersJson[store.self?.uid]?.email,
  ],
  () => {
    const uid = store.self?.uid
    const info = uid ? usersJson[uid] : null
    profileForm.value.nickname = String(store.self?.nickname ?? info?.nickname ?? '')
    profileForm.value.information = String(store.self?.information ?? info?.information ?? '')
    profileForm.value.email = String(store.self?.email ?? info?.email ?? '')
  },
  { immediate: true },
)

async function onSaveProfile() {
  const uid = Number(store.self?.uid || 0)
  if (!uid) {
    showToast('请先登录账号', 'warning')
    return
  }
  const newPwd = profileForm.value.newPassword
  const oldPwd = profileForm.value.oldPassword
  if (newPwd && !oldPwd) {
    showToast('修改密码请填写旧密码', 'warning')
    return
  }
  profileSaving.value = true
  try {
    const payload = {
      uid,
      nickname: profileForm.value.nickname.trim(),
      information: profileForm.value.information.trim(),
      email: profileForm.value.email.trim(),
    }
    if (newPwd) {
      payload.oldPasswordHash = md5(oldPwd + 'syzoj2_xxx')
      payload.newPasswordHash = md5(newPwd + 'syzoj2_xxx')
    }
    const r = await engineEditProfile(payload)
    if (!r || !r.success) {
      showToast((r && (r.error || r.message)) || '保存资料失败', 'error')
      return
    }
    if (store.self) {
      store.self.nickname = payload.nickname || store.self.nickname
      store.self.information = payload.information
      store.self.email = payload.email
    }
    if (usersJson[uid]) {
      usersJson[uid] = {
        ...usersJson[uid],
        nickname: payload.nickname,
        information: payload.information,
        email: payload.email,
      }
    }
    profileForm.value.oldPassword = ''
    profileForm.value.newPassword = ''
    if (r.passwordChanged) {
      showToast('密码已修改，请重新登录', 'success')
      onAccountAction('relogin')
    } else {
      showToast('资料已保存', 'success')
    }
  } catch (e) {
    showToast(e?.message || '保存资料失败', 'error')
  } finally {
    profileSaving.value = false
  }
}
</script>
