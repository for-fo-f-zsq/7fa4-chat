import { computed, ref } from 'vue'
import { officialSiteUrl } from '../../utils.js'

/**
 * 赞赏码加载、放大开关与赞助者名单拉取。
 *
 * 数据全部来自 7FA4 站点后台（`/7fa4-chat/api/sponsors`、`/7fa4-chat/api/donate-qr`），
 * 不再回退 GitLab(9080) 仓库文件——赞助名单与赞赏码已完全由站点后台维护，
 * GitLab 上旧的 assets/sponsors.json、assets/donate-qr.jpg 可以删除。
 */
export function useDonateQr() {
  const donateSrc = computed(() => `${officialSiteUrl()}api/donate-qr`)
  const donateZoom = ref(false)
  const qrError = ref(false)
  const sponsors = ref([])

  function onQrImgError() {
    qrError.value = true
  }

  async function loadSponsors() {
    try {
      const r = await window.api.fetchSponsors()
      if (r && r.success && Array.isArray(r.list)) sponsors.value = r.list
    } catch {
      /* ignore */
    }
  }

  return {
    donateSrc,
    donateZoom,
    qrError,
    sponsors,
    onQrImgError,
    loadSponsors,
  }
}
