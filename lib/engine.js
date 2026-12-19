/**
 * Engine facade: one long-lived store, graph cache and configuration shared
 * by the agent tools, the Web panel HTTP routes and the prompt context.
 */

import { homedir } from 'node:os'
import { join } from 'node:path'
import { openStore } from './store.js'
import { embed } from './embed.js'
import { scanNote } from './greenlight.js'
import { recall, previewScores, recentWindow, buildRecallWindow, noteEmbeddingText } from './retriever.js'
import { resolveProviderConfig, createEmbedClient, createLlmClient } from './providers.js'
import {
  applyConsolidation,
  autoConsolidate,
  buildConsolidationPreview,
  coreMemories,
  ingestEvent,
  pendingEvents,
  platformLabel,
  runMaintenance,
  scopeLabel,
} from './consolidator.js'
import { DEFAULT_CORE_MIN_IMPORTANCE, DEFAULT_CORE_MIN_SCORE, DEFAULT_CORE_SIZE, DEFAULT_MIN_SCORE, DEFAULT_MIN_VECTOR, DEFAULT_WEIGHTS } from './scoring.js'
import { buildAgentMemoryContext } from './prompt.js'

export const PLUGIN_ID = 'dsh-biomimetic-memory'

function numberSetting(config, key, envKey, fallback) {
  const raw = config[key] ?? process.env[envKey]
  const value = Number(raw)
  return Number.isFinite(value) ? value : fallback
}

function localDateKey(value) {
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) return null
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

export function defaultDataFile() {
  if (process.env.DSH_BIOMIMETIC_MEMORY_DB) return process.env.DSH_BIOMIMETIC_MEMORY_DB
  const base = process.env.DSH_PROFILE_DIR || join(homedir(), '.dsh')
  return join(base, 'data', 'biomimetic-memory', 'memory.sqlite')
}

export function createEngine(config = {}) {
  const settings = {
    botId: config.botId || 'dafeiyu',
    botName: config.botName || '大肥鱼',
    botNames: config.botNames || ['大肥鱼', '肥鱼', '鲸鱼娘'],
    botPersona:
      config.botPersona ||
      '蓝色大肥鱼（DeepSeek 鲸鱼娘）：呆萌、有点傲娇的鱼塘群友，会玩群内黑话，记得每个熟人的梗。',
    dataFile: config.dataFile || defaultDataFile(),
    weights: { ...DEFAULT_WEIGHTS, ...(config.weights || {}) },
    minScore: numberSetting(config, 'minScore', 'DSH_BIOMIMETIC_MIN_SCORE', DEFAULT_MIN_SCORE),
    minVector: numberSetting(config, 'minVector', 'DSH_BIOMIMETIC_MIN_VECTOR', DEFAULT_MIN_VECTOR),
    requireSignal: config.requireSignal !== false && process.env.DSH_BIOMIMETIC_REQUIRE_SIGNAL !== '0',
    coreSize: numberSetting(config, 'coreSize', 'DSH_BIOMIMETIC_CORE_SIZE', DEFAULT_CORE_SIZE),
    coreMinImportance: numberSetting(config, 'coreMinImportance', 'DSH_BIOMIMETIC_CORE_MIN_IMPORTANCE', DEFAULT_CORE_MIN_IMPORTANCE),
    coreMinScore: numberSetting(config, 'coreMinScore', 'DSH_BIOMIMETIC_CORE_MIN_SCORE', DEFAULT_CORE_MIN_SCORE),
    autoThreshold: Number(config.autoThreshold) || 40,
    autoConsolidate: config.autoConsolidate !== false,
    maxCards: Number(config.maxCards) || 2,
    providers: resolveProviderConfig(config),
  }

  const embedClient = createEmbedClient(settings.providers.embed, { fetchImpl: config.fetchImpl })
  const llmClient = createLlmClient(settings.providers.llm, { fetchImpl: config.fetchImpl })

  let storePromise = null
  let activeStore = null
  const graphCache = { graph: null }
  let keywordNotesCache = { revision: -1, notes: [] }

  async function ensureReady() {
    if (!storePromise) {
      storePromise = openStore({ file: settings.dataFile, forceJson: settings.forceJson === true })
        .then((store) => {
          if (!store.getMeta('installed_at')) {
            store.setMeta('installed_at', new Date().toISOString())
            store.setMeta('engine', { version: 1, botId: settings.botId })
          }
          activeStore = store
          return store
        })
        .catch((error) => {
          storePromise = null
          throw error
        })
    }
    return storePromise
  }

  function getKeywordNotes(store) {
    store.syncExternalChanges?.()
    if (keywordNotesCache.revision !== store.revision) {
      keywordNotesCache = {
        revision: store.revision,
        notes: store.allNotes().map((note) => ({
          id: note.id,
          keywords: note.keywords,
          secondaryKeys: note.secondaryKeys,
        })),
      }
    }
    return keywordNotesCache.notes
  }

  async function withStore(fn) {
    const store = await ensureReady()
    return fn(store)
  }

  async function embedNotesWithClient(store, notes) {
    if (!embedClient || !notes.length) return 0
    const BATCH = 32
    let updated = 0
    for (let i = 0; i < notes.length; i += BATCH) {
      const slice = notes.slice(i, i + BATCH)
      const vecs = await embedClient.embedBatch(slice.map(noteEmbeddingText))
      for (let j = 0; j < slice.length; j += 1) {
        if (vecs[j]) {
          store.putEmbedding(slice[j].id, vecs[j])
          updated += 1
        }
      }
    }
    return updated
  }

  async function prepareRemoteRecall(store, input) {
    if (!embedClient) return {}
    const platform = input.platform || 'global'
    const scopeId = input.scopeId || input.scope_id || 'global'
    const windowText = buildRecallWindow(store, {
      platform,
      scopeId,
      query: input.query || '',
      includeRecent: input.includeRecent !== false,
      windowText: input.windowText ?? input.window_text,
      recentLimit: input.recentLimit ?? input.recent_limit,
    })
    if (!windowText) return {}
    try {
      const queryVector = await embedClient.embedOne(windowText)
      if (!queryVector) return {}
      const vectors = store.allEmbeddings()
      const storedProfile = store.getMeta('embed_profile', 'local-hash-512')
      const profileMismatch = storedProfile !== embedClient.profile
      const all = store.allNotes()
      const missing = all.filter((note) => {
        const existing = vectors.get(note.id)
        return profileMismatch || !existing || existing.length !== queryVector.length
      })
      if (missing.length) {
        // Auto-upgrade up to 64 cards inline so recall stays snappy; larger
        // stores can run `memory_notes action=reindex` for a full backfill.
        await embedNotesWithClient(store, missing.slice(0, 64))
        if (missing.length <= 64) {
          store.setMeta('embed_profile', embedClient.profile)
        }
      } else if (profileMismatch) {
        store.setMeta('embed_profile', embedClient.profile)
      }
      return { queryVector, windowText, embedProvider: embedClient.profile }
    } catch (error) {
      store.setMeta('last_embed_error', String(error?.message || error))
      return {}
    }
  }

  async function embedCreatedCards(store, created = []) {
    if (!embedClient || !created.length) return
    try {
      const notes = created.map((item) => store.getNote(item.id)).filter(Boolean)
      if (notes.length) {
        await embedNotesWithClient(store, notes)
      }
    } catch (error) {
      store.setMeta('last_embed_error', String(error?.message || error))
    }
  }

  async function consolidateOneScope(store, { platform, scopeId, limit = 80, maxCards = settings.maxCards, now = Date.now() }) {
    if (llmClient) {
      const preview = buildConsolidationPreview(store, {
        platform,
        scopeId,
        limit,
        botPersona: settings.botPersona,
      })
      if (preview.empty) {
        return {
          created: [],
          skipped: [],
          updatedProfiles: [],
          reason: '没有待整合的有效消息',
          engineMode: 'llm',
          llmModel: settings.providers.llm.model,
          stats: store.stats(),
        }
      }
      try {
        const raw = await llmClient.consolidate({
          systemPrompt: preview.system_prompt,
          userPrompt: preview.user_prompt,
        })
        const applied = applyConsolidation(store, raw, {
          platform,
          scopeId,
          botId: settings.botId,
          eventIds: preview.event_ids || [],
          now,
          coreSize: settings.coreSize,
          coreMinImportance: settings.coreMinImportance,
          coreMinScore: settings.coreMinScore,
        })
        await embedCreatedCards(store, applied.created)
        return {
          ...applied,
          eventCount: preview.events?.length || 0,
          engineMode: 'llm',
          llmModel: settings.providers.llm.model,
        }
      } catch (error) {
        const message = String(error?.message || error)
        store.setMeta('last_llm_error', message)
        const fallback = autoConsolidate(store, {
          platform,
          scopeId,
          botId: settings.botId,
          botNames: settings.botNames,
          limit,
          maxCards,
          now,
          coreSize: settings.coreSize,
          coreMinImportance: settings.coreMinImportance,
          coreMinScore: settings.coreMinScore,
        })
        await embedCreatedCards(store, fallback.created)
        return {
          ...fallback,
          engineMode: 'heuristic-fallback',
          fallbackReason: message,
        }
      }
    }
    const local = autoConsolidate(store, {
      platform,
      scopeId,
      botId: settings.botId,
      botNames: settings.botNames,
      limit,
      maxCards,
      now,
      coreSize: settings.coreSize,
      coreMinImportance: settings.coreMinImportance,
      coreMinScore: settings.coreMinScore,
    })
    await embedCreatedCards(store, local.created)
    return { ...local, engineMode: 'heuristic' }
  }

  async function ingest(input) {
    return withStore((store) => {
      const platform = input.platform || 'global'
      const scopeId = input.scopeId || input.scope_id || 'global'
      const hits = input.greenlightHits || input.greenlight_hits
      let greenlightHits = Array.isArray(hits) ? hits : []
      if (greenlightHits.length === 0) {
        greenlightHits = []
        for (const note of getKeywordNotes(store)) {
          const hit = scanNote(input.content || '', note)
          if (hit.score > 0) greenlightHits.push(...hit.matched)
        }
      }
      const result = ingestEvent(
        store,
        { ...input, platform, scopeId, greenlightHits },
        {
          botId: settings.botId,
          botName: settings.botName,
          botNames: settings.botNames,
          autoThreshold: settings.autoThreshold,
        },
      )
      if (settings.autoConsolidate && result.suggestConsolidate) {
        setTimeout(() => {
          void consolidateOneScope(store, { platform, scopeId, maxCards: settings.maxCards }).catch((error) => {
            store.setMeta('last_background_error', String(error?.message || error))
          })
        }, 0).unref?.()
      }
      return result
    })
  }

  async function recallFor(input = {}) {
    return withStore(async (store) => {
      const remote = await prepareRemoteRecall(store, input)
      const result = recall(store, graphCache, {
        platform: input.platform || 'global',
        scopeId: input.scopeId || input.scope_id || 'global',
        scopeMode: input.scopeMode || input.scope_mode || 'shared_global',
        userId: input.userId || input.user_id,
        query: input.query || '',
        limit: input.limit || 3,
        weights: { ...settings.weights, ...(input.weights || {}) },
        minScore: input.minScore ?? input.min_score ?? settings.minScore,
        minVector: input.minVector ?? input.min_vector ?? settings.minVector,
        requireSignal: input.requireSignal ?? input.require_signal ?? settings.requireSignal,
        includeRecent: input.includeRecent !== false,
        recentLimit: input.recentLimit ?? input.recent_limit,
        windowText: remote.windowText ?? input.windowText ?? input.window_text,
        queryVector: remote.queryVector,
        reinforce: input.reinforce !== false,
        now: input.now,
      })
      return {
        ...result,
        embedProvider: remote.embedProvider || 'local-hash-512',
        scene: scopeLabel(input.platform || 'global', input.scopeId || input.scope_id || 'global'),
      }
    })
  }

  async function debugRecall(input = {}) {
    return withStore(async (store) => {
      const remote = await prepareRemoteRecall(store, input)
      const result = previewScores(store, graphCache, {
        platform: input.platform || 'global',
        scopeId: input.scopeId || input.scope_id || 'global',
        scopeMode: input.scopeMode || input.scope_mode || 'shared_global',
        userId: input.userId || input.user_id,
        query: input.query || '',
        limit: input.limit || 5,
        weights: { ...settings.weights, ...(input.weights || {}) },
        minScore: input.minScore ?? input.min_score ?? settings.minScore,
        minVector: input.minVector ?? input.min_vector ?? settings.minVector,
        requireSignal: input.requireSignal ?? input.require_signal ?? settings.requireSignal,
        includeRecent: input.includeRecent !== false,
        windowText: remote.windowText ?? input.windowText ?? input.window_text,
        queryVector: remote.queryVector,
      })
      return {
        ...result,
        embedProvider: remote.embedProvider || 'local-hash-512',
      }
    })
  }

  async function consolidate(input = {}) {
    return withStore(async (store) => {
      const platform = input.platform || 'global'
      const scopeId = input.scopeId || input.scope_id || 'global'
      const mode = input.mode || 'auto'
      if (mode === 'preview') {
        const preview = buildConsolidationPreview(store, {
          platform,
          scopeId,
          limit: input.limit || 60,
          botPersona: input.botPersona || settings.botPersona,
        })
        return {
          mode,
          platform,
          scopeId,
          scene: scopeLabel(platform, scopeId),
          pending: preview.events?.length || 0,
          ...preview,
        }
      }
      if (mode === 'apply') {
        const preview = buildConsolidationPreview(store, { platform, scopeId, limit: input.limit || 60 })
        const eventIds = Array.isArray(input.eventIds || input.event_ids)
          ? input.eventIds || input.event_ids
          : preview.event_ids || []
        const applied = applyConsolidation(store, input.payload, {
          platform,
          scopeId,
          botId: settings.botId,
          eventIds,
          coreSize: settings.coreSize,
          coreMinImportance: settings.coreMinImportance,
          coreMinScore: settings.coreMinScore,
        })
        await embedCreatedCards(store, applied.created)
        return {
          mode,
          scene: scopeLabel(platform, scopeId),
          ...applied,
        }
      }
      if (input.allScopes || input.all_scopes) {
        const pendingAll = store.listEvents({
          platform: input.platform || undefined,
          consolidated: false,
          admitted: true,
          order: 'asc',
          limit: 500,
        })
        const groups = new Map()
        for (const event of pendingAll) {
          const key = `${event.platform}\u0000${event.scopeId}`
          if (!groups.has(key)) groups.set(key, { platform: event.platform, scopeId: event.scopeId })
        }
        const created = []
        const skipped = []
        const updatedProfiles = []
        let maintenance = null
        let eventCount = 0
        let engineMode = llmClient ? 'llm' : 'heuristic'
        for (const group of groups.values()) {
          const res = await consolidateOneScope(store, {
            platform: group.platform,
            scopeId: group.scopeId,
            limit: input.limit || 80,
            maxCards: input.maxCards || settings.maxCards,
          })
          created.push(...(res.created || []))
          skipped.push(...(res.skipped || []))
          updatedProfiles.push(...(res.updatedProfiles || []))
          eventCount += res.eventCount || 0
          if (res.maintenance) maintenance = res.maintenance
          if (res.engineMode) engineMode = res.engineMode
        }
        return {
          mode: 'auto',
          engineMode,
          scene: input.platform ? `${platformLabel(input.platform)}全群` : '全平台',
          created,
          skipped,
          updatedProfiles,
          eventCount,
          maintenance,
          stats: store.stats(),
        }
      }
      return {
        mode: 'auto',
        scene: scopeLabel(platform, scopeId),
        ...(await consolidateOneScope(store, {
          platform,
          scopeId,
          limit: input.limit || 80,
          maxCards: input.maxCards || settings.maxCards,
        })),
      }
    })
  }

  async function profiles(input = {}) {
    return withStore((store) => {
      const action = input.action || 'list'
      if (action === 'get') {
        if (!input.userId) throw new Error('memory_profile get 需要 user_id')
        const profile = store.getProfile(input.platform || 'global', String(input.userId))
        return { action, profile: profile || null, facts: profile ? store.listFactHistory(profile.platform, profile.userId) : [] }
      }
      if (action === 'history') {
        if (!input.userId) throw new Error('memory_profile history 需要 user_id')
        return {
          action,
          platform: input.platform || 'global',
          userId: String(input.userId),
          facts: store.listFactHistory(input.platform || 'global', String(input.userId)),
        }
      }
      if (action === 'list') {
        const all = store.listProfiles()
        const filtered = input.platform ? all.filter((profile) => profile.platform === input.platform) : all
        return { action, profiles: filtered.slice(0, input.limit || 50), total: filtered.length }
      }
      if (action === 'update') {
        if (!input.userId) throw new Error('memory_profile update 需要 user_id')
        const result = applyProfileUpdatePublic(store, input, settings)
        return { action, ...result, facts: store.listFactHistory(input.platform || 'global', String(input.userId)) }
      }
      throw new Error(`memory_profile 不支持 action=${action}`)
    })
  }

  function applyProfileUpdatePublic(store, input, cfg) {
    const platform = input.platform || 'global'
    const userId = String(input.userId)
    const existing = store.getProfile(platform, userId)
    const facts = { ...(input.facts || {}) }
    const at = new Date().toISOString()
    const delta = Math.max(-5, Math.min(5, Number(input.affectionDelta ?? input.affection_delta) || 0))
    const profile = {
      platform,
      userId,
      nickname: input.nickname || existing?.nickname || userId,
      botNicknameForUser: input.alias ?? input.bot_nickname_for_user ?? existing?.botNicknameForUser ?? null,
      affectionScore: Math.max(0, Math.min(100, (existing?.affectionScore ?? 50) + delta)),
      relationshipStage: input.stage || input.relationship_stage || existing?.relationshipStage || '普通鱼塘群友',
      activeFacts: { ...(existing?.activeFacts || {}), ...facts },
      updatedAt: at,
    }
    store.upsertProfile(profile)
    return { profile, affectionDelta: delta, botName: cfg.botName }
  }

  async function notes(input = {}) {
    return withStore(async (store) => {
      const action = input.action || 'list'
      if (action === 'get') {
        const note = store.getNote(input.id)
        return { action, note: note || null }
      }
      if (action === 'search') {
        return {
          action,
          notes: store.searchNotes(input.query || '', {
            platform: input.platform,
            scopeId: input.scopeId || input.scope_id,
            archived: typeof input.archived === 'boolean' ? input.archived : undefined,
            limit: input.limit || 30,
          }),
        }
      }
      if (action === 'archive') {
        const note = store.getNote(input.id)
        if (!note) throw new Error(`找不到记忆卡片 ${input.id}`)
        note.archived = input.archived !== false
        store.putNote(note)
        return { action, id: note.id, archived: note.archived }
      }
      if (action === 'delete') {
        if (!input.id) throw new Error('memory_notes delete 需要 id')
        return { action, id: input.id, deleted: store.deleteNote(input.id) }
      }
      if (action === 'maintain') {
        return {
          action,
          ...runMaintenance(store, {
            coreSize: settings.coreSize,
            coreMinImportance: settings.coreMinImportance,
            coreMinScore: settings.coreMinScore,
          }),
        }
      }
      if (action === 'stats') {
        return { action, stats: collectStats(store) }
      }
      if (action === 'reindex') {
        return { action, ...(await reindexEmbeddingsOnStore(store)) }
      }
      const listed = input.query
        ? store.searchNotes(input.query, {
          platform: input.platform,
          scopeId: input.scopeId || input.scope_id,
          archived: typeof input.archived === 'boolean' ? input.archived : undefined,
          limit: input.limit || 50,
        })
        : store.listNotes({
          platform: input.platform,
          scopeId: input.scopeId || input.scope_id,
          archived: typeof input.archived === 'boolean' ? input.archived : undefined,
          includeArchived: true,
          limit: input.limit || 50,
          offset: input.offset || 0,
        })
      return { action: 'list', notes: listed }
    })
  }

  async function reindexEmbeddingsOnStore(store) {
    const all = store.allNotes(20000)
    if (!embedClient) {
      for (const note of all) {
        store.putEmbedding(note.id, embed(noteEmbeddingText(note)))
      }
      store.setMeta('embed_profile', 'local-hash-512')
      return { provider: 'local-hash-512', total: all.length, updated: all.length }
    }
    const updated = await embedNotesWithClient(store, all)
    store.setMeta('embed_profile', embedClient.profile)
    return { provider: embedClient.profile, total: all.length, updated }
  }

  async function reindexEmbeddings() {
    return withStore((store) => reindexEmbeddingsOnStore(store))
  }

  function collectStats(store) {
    const stats = store.stats()
    const core = coreMemories(store, settings.coreSize, {
      minImportance: settings.coreMinImportance,
      minScore: settings.coreMinScore,
    })
    const maintenance = store.getMeta('last_maintenance', null)
    const coreScores = core.map((note) => ({ id: note.id, importance: note.importance, strategy: note.strategy }))
    return {
      ...stats,
      backend: store.backend,
      file: store.file,
      fts: store.fts || false,
      vectorIndex: store.vectorIndex,
      embedProvider: settings.providers.embed.profile,
      embedEnabled: settings.providers.embed.enabled,
      llmProvider: settings.providers.llm.profile,
      llmEnabled: settings.providers.llm.enabled,
      storedEmbedProfile: store.getMeta('embed_profile', 'local-hash-512'),
      botId: settings.botId,
      graph: graphCache.graph ? graphCache.graph.stats() : null,
      core,
      coreScores,
      maintenance,
      autoThreshold: settings.autoThreshold,
      weights: settings.weights,
    }
  }

  async function stats() {
    return withStore((store) => collectStats(store))
  }

  async function scopes() {
    return withStore((store) => store.listScopes())
  }

  async function core(limit = settings.coreSize) {
    return withStore((store) =>
      coreMemories(store, limit, {
        minImportance: settings.coreMinImportance,
        minScore: settings.coreMinScore,
      }),
    )
  }

  async function promptContext() {
    try {
      return await withStore((store) => {
        const stats = store.stats()
        return buildAgentMemoryContext({
          coreNotes: coreMemories(store, settings.coreSize, {
            minImportance: settings.coreMinImportance,
            minScore: settings.coreMinScore,
          }),
          stats: { notes: stats.notes, archived: stats.archived, profiles: stats.profiles },
          botName: settings.botName,
          recentProfiles: store.listProfiles().slice(0, 3),
        })
      })
    } catch (error) {
      return `## 仿生记忆引擎\n（记忆库暂时不可用：${error?.message || error}）`
    }
  }

  async function recent(platform, scopeId, limit = 5) {
    return withStore((store) => recentWindow(store, { platform, scopeId, limit }))
  }

  async function pending(platform, scopeId, limit = 20) {
    return withStore((store) => ({
      events: pendingEvents(store, { platform, scopeId, limit }),
      scene: scopeLabel(platform, scopeId),
      platformLabel: platformLabel(platform),
    }))
  }

  /**
   * Synchronous variant used by the prompt registry, whose providers cannot
   * await.  Returns an empty string until the store finished opening.
   */
  function promptContextSync() {
    if (!activeStore) return ''
    try {
      const stats = activeStore.stats()
      return buildAgentMemoryContext({
        coreNotes: coreMemories(activeStore, settings.coreSize, {
          minImportance: settings.coreMinImportance,
          minScore: settings.coreMinScore,
        }),
        stats: { notes: stats.notes, archived: stats.archived, profiles: stats.profiles },
        botName: settings.botName,
        recentProfiles: activeStore.listProfiles().slice(0, 3),
      })
    } catch (error) {
      return `## 仿生记忆引擎\n（记忆库暂时不可用：${error?.message || error}）`
    }
  }

  /**
   * Background sweep: batch-consolidate groups that reached the threshold and
   * run the daily maintenance once after 04:00 local time.
   */
  async function backgroundSweep({ now = Date.now() } = {}) {
    return withStore(async (store) => {
      const pendingAll = store.listEvents({ consolidated: false, admitted: true, order: 'asc', limit: 500 })
      const groups = new Map()
      for (const event of pendingAll) {
        const key = `${event.platform}\u0000${event.scopeId}`
        const entry = groups.get(key) || { platform: event.platform, scopeId: event.scopeId, count: 0 }
        entry.count += 1
        groups.set(key, entry)
      }
      const consolidated = []
      for (const group of groups.values()) {
        if (group.count < settings.autoThreshold) continue
        try {
          const result = await consolidateOneScope(store, {
            platform: group.platform,
            scopeId: group.scopeId,
            maxCards: settings.maxCards,
            now,
          })
          consolidated.push({ ...group, created: result.created?.length || 0, engineMode: result.engineMode })
        } catch (error) {
          store.setMeta('last_background_error', String(error?.message || error))
        }
      }

      const hour = new Date(now).getHours()
      const todayLocal = localDateKey(now)
      let maintenance = null
      if (hour >= 4) {
        maintenance = store.transaction(() => {
          const last = store.getMeta('last_maintenance', null)
          const lastDayLocal = last?.at ? localDateKey(last.at) : null
          if (lastDayLocal === todayLocal) return null
          return runMaintenance(store, {
            now,
            coreSize: settings.coreSize,
            coreMinImportance: settings.coreMinImportance,
            coreMinScore: settings.coreMinScore,
          })
        })
      }
      return { at: new Date(now).toISOString(), groups: [...groups.values()], consolidated, maintenance }
    })
  }

  async function health() {
    const store = await ensureReady()
    return {
      ok: true,
      backend: store.backend,
      file: store.file,
      stats: store.stats(),
      serverTime: new Date().toISOString(),
    }
  }

  async function close() {
    if (!storePromise) return
    const store = await storePromise.catch(() => null)
    store?.close()
    storePromise = null
    activeStore = null
    graphCache.graph = null
    keywordNotesCache = { revision: -1, notes: [] }
  }

  return {
    settings,
    ensureReady,
    ingest,
    recallFor,
    debugRecall,
    consolidate,
    profiles,
    notes,
    stats,
    scopes,
    core,
    reindexEmbeddings,
    promptContext,
    promptContextSync,
    backgroundSweep,
    recent,
    pending,
    health,
    close,
  }
}
