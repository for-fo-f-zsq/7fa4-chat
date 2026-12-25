// Optional KV baselineStorage adapter (load / persist / clear) for web-engine.

import { serializeBaselines } from '../core/sync-state.js'

export function createBaselinesAdapter({ state, baselineStorage }) {
  const storage = baselineStorage && typeof baselineStorage === 'object' ? baselineStorage : null

  function hasStorage() {
    return !!storage
  }

  async function load(uid) {
    if (!storage || typeof storage.loadBaselines !== 'function' || !uid) return null
    try {
      return await storage.loadBaselines(uid)
    } catch {
      return null
    }
  }

  async function persist() {
    if (!storage || typeof storage.saveBaselines !== 'function' || !state.selfUid) return
    try {
      await storage.saveBaselines(
        state.selfUid,
        serializeBaselines(state.lastSendTimes, state.sameSecond),
      )
    } catch {
      /* baseline persistence is best-effort */
    }
  }

  async function clear(uid) {
    if (!storage || typeof storage.clearBaselines !== 'function' || !uid) return
    try {
      await storage.clearBaselines(uid)
    } catch {
      /* ignore */
    }
  }

  return {
    hasStorage,
    load,
    persist,
    clear,
  }
}
