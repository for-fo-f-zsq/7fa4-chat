// Sync, backfill, initial crawl, and periodic refresh routines for web-engine.

import {
  LIMITS,
  isDue,
  eventKindOf,
  baselineKey,
  parseBaselineKey,
} from '../core/protocol.js'
import {
  collectChanges,
  mergeChats,
  maxSendTime,
  takeNewChats,
  extractTargetIds,
  noticesFingerprint,
  restoreBaselines,
  enqueueBackfill,
  dequeueBackfill,
} from '../core/sync-state.js'

const NOTICES_EVERY_ROUNDS = LIMITS.NOTICES_EVERY_ROUNDS // 2 (round % 2 === 1)

export function createWebSync({ state, client, now, emit, emitError, status, baselines, isFullStrategy }) {
  const { noteSuccess, noteNetworkError, noteSessionInvalid, applyInfo, applyToken } = status

  async function refreshInfoQuiet() {
    const t0 = now()
    const r = await client.fetchInfo()
    if (!r.ok) {
      if (r.code === 'session_invalid') noteSessionInvalid(r.message, 'info')
      else noteNetworkError(r.message)
      return null
    }
    applyInfo(r.data)
    noteSuccess(now() - t0)
    return r.data
  }

  async function refreshTokenQuiet() {
    const r = await client.refreshToken()
    if (!r.ok) {
      if (r.code === 'session_invalid') noteSessionInvalid(r.message, 'token')
      else noteNetworkError(r.message)
      return null
    }
    applyToken(r.token)
    return r.token
  }

  function applyNoticesList(list, { forceEmit = false } = {}) {
    const notices = Array.isArray(list) ? list : []
    state.lastNoticesAt = now()
    const sig = noticesFingerprint(notices)
    const changed = sig !== state.noticesSig
    state.notices = notices
    if (changed) {
      state.noticesSig = sig
      state.noticesUpdatedAt = now()
    }
    if (changed || forceEmit) {
      emit('oj-notices', { notices, updatedAt: new Date(state.noticesUpdatedAt || now()).toISOString() })
    }
    return notices
  }

  async function refreshNoticesQuiet() {
    const r = await client.fetchNotices()
    if (!r.ok) {
      if (r.code === 'session_invalid') noteSessionInvalid(r.message, 'notices')
      else {
        noteNetworkError(r.message)
        emitError('notices', r.code === 'network' ? 'network' : 'bad_response', r.message)
      }
      return null
    }
    return applyNoticesList(r.notices)
  }

  async function fetchTimesForCurrentInfo(info) {
    const root = info || state.infoRaw
    if (!root) return { ok: true, users: {}, groups: {} }
    const { userIds, groupIds } = extractTargetIds(root)
    return client.fetchTargetTimes(userIds, groupIds)
  }

  async function pullTarget(kindName, id, sec) {
    const full = isFullStrategy()
    const kinds = kindName === 'group' ? ['group'] : ['user', 'send_user']
    const collected = []
    let done = true
    const endMs = Math.max(0, Number(sec) || 0) * 1000
    for (const k of kinds) {
      const r = await client.collectMessages({
        kind: k,
        cid: id,
        endMs: endMs || now(),
        take: LIMITS.WEB_PULL_TAKE,
        allowPage: true,
        maxPages: full ? LIMITS.MAX_PAGES : LIMITS.WEB_PULL_MAX_PAGES,
        nextTake: full ? LIMITS.PAGE_TAKE : LIMITS.WEB_PULL_TAKE,
      })
      if (!r.ok) return { error: r }
      collected.push(r.chats)
      if (r.hasMore) done = false
    }
    const chats = mergeChats(collected)
    if (chats.length) {
      emit('oj-chats', {
        seq: ++state.seq,
        kind: eventKindOf(kindName),
        id: 0,
        chats,
        page: 'new',
        initial: false,
      })
    }
    return { error: null, chats, done, maxSeen: maxSendTime(chats) }
  }

  async function applyTimes(changes) {
    const times = []
    let pulledCount = 0
    for (const change of changes) {
      if (!state.running || state.disposed) return false
      const kindName = change.kind
      const active = state.active
      const isActive = !!active && active.kind === kindName && Number(active.id) === Number(change.id)
      const key = change.key || baselineKey(kindName, change.id)

      if (!isFullStrategy() && !isActive) {
        state.lastSendTimes.set(key, change.sec)
        dequeueBackfill(state.backfill, key)
        times.push({ kind: eventKindOf(kindName), id: change.id, sec: change.sec })
        continue
      }

      if (pulledCount >= LIMITS.MAX_PULLS_PER_TICK) {
        enqueueBackfill(state.backfill, key)
        state.forceTick = true
        continue
      }

      pulledCount += 1
      const pulled = await pullTarget(kindName, change.id, change.sec)
      if (pulled.error) {
        const err = pulled.error
        if (err.code === 'session_invalid') noteSessionInvalid(err.message, 'chats')
        else {
          noteNetworkError(err.message)
          emitError('chats', err.code === 'network' ? 'network' : 'bad_response', err.message)
        }
        return false
      }
      const caughtUp = pulled.done || (pulled.maxSeen > 0 && pulled.maxSeen >= change.sec)
      if (caughtUp) {
        state.lastSendTimes.set(key, change.sec)
        dequeueBackfill(state.backfill, key)
      } else {
        if (pulled.maxSeen > (Number(state.lastSendTimes.get(key)) || 0)) {
          state.lastSendTimes.set(key, pulled.maxSeen)
        }
        enqueueBackfill(state.backfill, key)
      }
      noteSuccess(0)
    }
    if (times.length) emit('oj-times', { times })
    return true
  }

  async function backfillStep() {
    if (!state.backfill.size) return
    let budget = LIMITS.BACKFILL_BUDGET
    for (const key of [...state.backfill]) {
      if (budget <= 0) break
      if (!state.running || state.disposed) return
      const parsed = parseBaselineKey(key)
      if (!parsed) {
        dequeueBackfill(state.backfill, key)
        continue
      }
      if (!isFullStrategy()) {
        const active = state.active
        const isActive = !!active && active.kind === parsed.kind && Number(active.id) === parsed.id
        if (!isActive) {
          dequeueBackfill(state.backfill, key)
          continue
        }
      }
      budget -= 1
      const since = Number(state.lastSendTimes.get(key)) || 0
      const pulled = await pullTarget(parsed.kind, parsed.id, Math.floor(now() / 1000))
      if (pulled.error) {
        const err = pulled.error
        if (err.code === 'session_invalid') {
          noteSessionInvalid(err.message, 'chats')
          return
        }
        emitError('chats', err.code === 'network' ? 'network' : 'bad_response', err.message)
        continue
      }
      if (pulled.maxSeen > since) state.lastSendTimes.set(key, pulled.maxSeen)
      if (pulled.done) dequeueBackfill(state.backfill, key)
    }
  }

  async function runInitialSync() {
    const t0 = now()
    const infoRes = await client.fetchInfo()
    if (!infoRes.ok) {
      if (infoRes.code === 'session_invalid') {
        noteSessionInvalid(infoRes.message, 'init')
      } else {
        noteNetworkError(infoRes.message)
        emitError('init', infoRes.code === 'network' ? 'network' : 'bad_response', infoRes.message)
      }
      state.pendingInitial = true
      state.initialDone = false
      emit('oj-initial-done', { ok: false, totalFetched: 0 })
      return
    }
    applyInfo(infoRes.data)
    noteSuccess(now() - t0)

    const uid = state.selfUid || 0
    let hadBaselines = false
    if (state.forceFull) {
      state.forceFull = false
      hadBaselines = false
      state.lastSendTimes.clear()
      state.sameSecond.clear()
      state.backfill.clear()
      if (uid) await baselines.clear(uid)
    } else if (baselines.hasStorage() && uid && isFullStrategy()) {
      const saved = await baselines.load(uid)
      if (saved) {
        restoreBaselines(state, saved)
        hadBaselines = state.lastSendTimes.size > 0
      }
    }

    const times = await fetchTimesForCurrentInfo(infoRes.data)
    if (times.ok) {
      const changes = collectChanges({
        lastSendTimes: state.lastSendTimes,
        sameSecond: state.sameSecond,
        users: times.users,
        groups: times.groups,
        seed: !hadBaselines,
      })
      if (hadBaselines && changes.length) {
        await applyTimes(changes)
        await baselines.persist()
        state.lastInfoAt = state.lastInfoAt == null ? now() : state.lastInfoAt
        state.initialDone = true
        state.pendingInitial = false
        emit('oj-initial-done', { ok: true, totalFetched: state.initialFetchCount })
        return
      }
    } else if (times.code === 'session_invalid') {
      noteSessionInvalid(times.message, 'init')
    } else {
      noteNetworkError(times.message)
      emitError('init', times.code === 'network' ? 'network' : 'bad_response', times.message)
    }

    if (isFullStrategy()) {
      let allOk = true
      const crawlKinds = [
        ['user', 'user'],
        ['send_user', 'user'],
        ['group', 'group'],
      ]
      for (const [chatKind, eventKind] of crawlKinds) {
        const r = await client.collectMessages({
          kind: chatKind,
          cid: null,
          endMs: now(),
          take: LIMITS.INITIAL_TAKE,
          allowPage: true,
          onPage(list) {
            const fresh = takeNewChats(state.delivered, list)
            if (!fresh.length) return
            state.initialFetchCount += fresh.length
            emit('oj-chats', {
              seq: ++state.seq,
              kind: eventKind,
              id: 0,
              chats: fresh,
              page: 'new',
              initial: true,
              totalFetched: state.initialFetchCount,
            })
          },
        })
        if (!r.ok) {
          if (r.code === 'session_invalid') {
            noteSessionInvalid(r.message, 'init')
            state.pendingInitial = true
            state.initialDone = false
            emit('oj-initial-done', { ok: false, totalFetched: state.initialFetchCount })
            return
          }
          allOk = false
          noteNetworkError(r.message)
          emitError('init', r.code === 'network' ? 'network' : 'bad_response', r.message)
        }
      }
      if (allOk) {
        await baselines.persist()
      } else {
        state.lastSendTimes.clear()
        state.sameSecond.clear()
        state.backfill.clear()
        if (uid) await baselines.clear(uid)
      }
      state.lastInfoAt = state.lastInfoAt == null ? now() : state.lastInfoAt
      state.initialDone = true
      state.pendingInitial = false
      emit('oj-initial-done', { ok: allOk, totalFetched: state.initialFetchCount })
      return
    }

    // web-lite: emit initial target times for list sorting without crawling message history.
    const timeList = []
    for (const [key, sec] of state.lastSendTimes.entries()) {
      const parsed = parseBaselineKey(key)
      if (!parsed) continue
      timeList.push({ kind: parsed.kind, id: parsed.id, sec: Number(sec) })
    }
    if (timeList.length) emit('oj-times', { times: timeList })
    state.lastInfoAt = state.lastInfoAt == null ? now() : state.lastInfoAt
    state.initialDone = true
    state.pendingInitial = false
    emit('oj-initial-done', { ok: true, totalFetched: 0 })
  }

  async function runTick() {
    if (!state.running || state.disposed) return
    if (state.pendingInitial) {
      try {
        await runInitialSync()
      } catch (e) {
        console.warn('[web-engine] 首屏同步失败：', e)
        emitError('init', 'network', (e && e.message) || '首屏同步异常')
        state.pendingInitial = false
        state.initialDone = true
        emit('oj-initial-done', { ok: false, totalFetched: 0 })
      }
      return
    }
    state.round += 1
    state.forceTick = false

    // 1) Incremental target-times pull
    if (state.infoRaw) {
      const t0 = now()
      const times = await fetchTimesForCurrentInfo(state.infoRaw)
      if (times.ok) {
        noteSuccess(now() - t0)
        const changes = collectChanges({
          lastSendTimes: state.lastSendTimes,
          sameSecond: state.sameSecond,
          users: times.users,
          groups: times.groups,
          seed: false,
        })
        if (changes.length && !(await applyTimes(changes))) return
      } else if (times.code === 'session_invalid') {
        noteSessionInvalid(times.message, 'chats')
        return
      } else {
        noteNetworkError(times.message)
        emitError('chats', times.code === 'network' ? 'network' : 'bad_response', times.message)
        return
      }
    }

    // 2) Drain backfill queue for overflowed / incomplete targets
    await backfillStep()
    if (state.forceTick) return

    // 3) Periodic info (every 5 rounds), token (every 15s), notices (every 2 rounds: round % 2 === 1)
    if (
      state.failCount >= LIMITS.FAIL_COUNT_THRESHOLD
      || !state.infoRaw
      || state.infoNeedsRetry
      || state.round % LIMITS.INFO_EVERY_ROUNDS === 0
    ) {
      state.infoNeedsRetry = (await refreshInfoQuiet()) == null
    }
    if (state.failCount < LIMITS.FAIL_COUNT_THRESHOLD && isDue(state.lastTokenAt, LIMITS.TOKEN_INTERVAL_MS, now())) {
      await refreshTokenQuiet()
    }
    if (state.failCount < LIMITS.FAIL_COUNT_THRESHOLD && state.round % NOTICES_EVERY_ROUNDS === 1) {
      await refreshNoticesQuiet()
    }
    if (isFullStrategy() && state.round % LIMITS.BASELINES_SAVE_EVERY_ROUNDS === 0) {
      await baselines.persist()
    }
  }

  return {
    refreshInfoQuiet,
    refreshTokenQuiet,
    applyNoticesList,
    refreshNoticesQuiet,
    fetchTimesForCurrentInfo,
    pullTarget,
    applyTimes,
    backfillStep,
    runInitialSync,
    runTick,
  }
}
