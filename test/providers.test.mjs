/**
 * SiliconFlow / OpenAI-compatible Embedding provider & graceful-fallback tests.
 * Run with: node test/providers.test.mjs
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createEngine } from '../lib/engine.js'
import { dispatch } from '../lib/http.js'
import { resolveEmbedConfig, SILICONFLOW_BASE_URL, DEFAULT_EMBED_MODEL } from '../lib/providers.js'

const dir = mkdtempSync(join(tmpdir(), 'dsh-providers-test-'))
let passed = 0

function test(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed += 1
      console.log(`ok ${passed} - ${name}`)
    })
    .catch((error) => {
      console.error(`not ok - ${name}`)
      throw error
    })
}

/** Deterministic 1024-dim toy semantic vector: maps synonyms to same basis axes. */
function fakeSemanticVector(text, dim = 1024) {
  const vec = new Array(dim).fill(0)
  const s = String(text || '')
  if (/(宵夜|夜宵|火锅|海底捞|烧烤)/.test(s)) vec[0] += 1
  if (/(发誓|立flag|倒立|承诺|保证)/i.test(s)) vec[1] += 1
  if (/(抽卡|沉船|非酋|歪了|七七)/.test(s)) vec[2] += 1
  if (vec[0] === 0 && vec[1] === 0 && vec[2] === 0) vec[10] = 1
  return vec
}

try {
  await test('resolveEmbedConfig handles zero-config, SiliconFlow key, Ollama and disable flag', () => {
    const empty = resolveEmbedConfig({}, {})
    assert.equal(empty.enabled, false)
    assert.equal(empty.profile, 'local-hash-512')

    const sf = resolveEmbedConfig({}, { DSH_BIOMIMETIC_SILICONFLOW_API_KEY: 'sk-sf-test' })
    assert.equal(sf.enabled, true)
    assert.equal(sf.baseUrl, SILICONFLOW_BASE_URL)
    assert.equal(sf.model, DEFAULT_EMBED_MODEL)

    const ollama = resolveEmbedConfig({ embedApiUrl: 'http://127.0.0.1:11434/v1', embedModel: 'bge-m3' }, {})
    assert.equal(ollama.enabled, true)
    assert.equal(ollama.apiKey, '')
    assert.equal(ollama.profile, 'openai:bge-m3')

    const disabled = resolveEmbedConfig({ siliconflowApiKey: 'sk-sf' }, { DSH_BIOMIMETIC_EMBED_ENABLED: '0' })
    assert.equal(disabled.enabled, false)
  })

  await test('SiliconFlow 1024-dim bge-m3 semantic recall matches synonyms without literal keyword overlap', async () => {
    const calls = []
    const fetchImpl = async (url, init) => {
      const body = JSON.parse(init.body)
      calls.push({ url, model: body.model, auth: init.headers.authorization })
      assert.ok(url.endsWith('/embeddings'), `must only call /embeddings, got ${url}`)
      const inputs = Array.isArray(body.input) ? body.input : [body.input]
      return Response.json({
        data: inputs.map((text, index) => ({ index, embedding: fakeSemanticVector(text, 1024) })),
      })
    }

    const dbFile = join(dir, 'sf-e2e', 'memory.sqlite')
    const engine = createEngine({
      dataFile: dbFile,
      autoConsolidate: false,
      siliconflowApiKey: 'sk-sf-mock',
      fetchImpl,
    })

    const created = await engine.consolidate({
      platform: 'qq',
      scopeId: 'group_food',
      mode: 'apply',
      payload: {
        new_memories: [
          {
            content: '阿伟约大家周五晚上去吃海底捞，说好他请客。',
            context_summary: '周五海底捞约饭',
            related_user_ids: ['1001'],
            keywords: ['海底捞', '周五'],
            tags: ['投喂记录'],
            importance: 8,
          },
        ],
      },
    })
    assert.equal(created.created.length, 1)

    const store = await engine.ensureReady()
    const storedVec = store.getEmbedding(created.created[0].id)
    assert.equal(storedVec.length, 1024, 'persisted vector must preserve 1024 dimensions')

    // Synonym query with zero literal character overlap ("吃宵夜" vs "海底捞")
    const recalled = await engine.recallFor({
      platform: 'qq',
      scopeId: 'group_food',
      query: '今晚去哪里吃宵夜呀',
      includeRecent: false,
      reinforce: false,
    })
    assert.equal(recalled.embedProvider, 'openai:BAAI/bge-m3')
    assert.equal(recalled.items.length, 1, 'semantic 1024-dim vector must match synonym without literal keyword overlap')
    assert.ok(recalled.items[0].score.vector_score > 0.99)

    const stats = await engine.stats()
    assert.equal(stats.embedProvider, 'openai:BAAI/bge-m3')
    assert.ok(calls.every((c) => c.url === 'https://api.siliconflow.cn/v1/embeddings' && c.model === 'BAAI/bge-m3' && c.auth === 'Bearer sk-sf-mock'))
    await engine.close()
  })

  await test('legacy 512-dim store upgrades seamlessly via recall backfill and reindex action', async () => {
    const dbFile = join(dir, 'upgrade', 'memory.sqlite')
    const localEngine = createEngine({ dataFile: dbFile, autoConsolidate: false, embedEnabled: false })
    const created = await localEngine.consolidate({
      platform: 'qq',
      scopeId: 'g1',
      mode: 'apply',
      payload: {
        new_memories: [{ content: '老卡片：阿伟抽卡沉船歪了七七', keywords: ['七七'], importance: 7 }],
      },
    })
    const cardId = created.created[0].id
    const localStore = await localEngine.ensureReady()
    assert.equal(localStore.getEmbedding(cardId).length, 512)
    await localEngine.close()

    const fetchImpl = async (url, init) => {
      const body = JSON.parse(init.body)
      const inputs = Array.isArray(body.input) ? body.input : [body.input]
      return Response.json({
        data: inputs.map((text, index) => ({ index, embedding: fakeSemanticVector(text, 1024) })),
      })
    }
    const remoteEngine = createEngine({
      dataFile: dbFile,
      autoConsolidate: false,
      siliconflowApiKey: 'sk-sf-mock',
      fetchImpl,
    })
    const recalled = await remoteEngine.recallFor({
      platform: 'qq',
      scopeId: 'g1',
      query: '今天当非酋好难受',
      includeRecent: false,
      reinforce: false,
    })
    assert.equal(recalled.items.length, 1, 'legacy 512-dim card should auto-upgrade to 1024-dim and match synonym')
    const remoteStore = await remoteEngine.ensureReady()
    assert.equal(remoteStore.getEmbedding(cardId).length, 1024)

    const reindexed = await dispatch(remoteEngine, 'reindex', {})
    assert.equal(reindexed.provider, 'openai:BAAI/bge-m3')
    assert.equal(reindexed.updated, 1)
    await remoteEngine.close()
  })

  await test('Embedding API outage falls back gracefully without clobbering persisted 1024-dim vectors', async () => {
    const dbFile = join(dir, 'fallback', 'memory.sqlite')
    const okFetch = async (url, init) => {
      const body = JSON.parse(init.body)
      const inputs = Array.isArray(body.input) ? body.input : [body.input]
      return Response.json({
        data: inputs.map((text, index) => ({ index, embedding: fakeSemanticVector(text, 1024) })),
      })
    }
    const seeded = createEngine({
      dataFile: dbFile,
      autoConsolidate: false,
      siliconflowApiKey: 'sk-ok',
      fetchImpl: okFetch,
    })
    const res = await seeded.consolidate({
      platform: 'qq',
      scopeId: 'g_fb',
      mode: 'apply',
      payload: {
        new_memories: [{ content: '阿伟承诺不出金就倒立洗头', keywords: ['倒立洗头'], importance: 8 }],
      },
    })
    const cardId = res.created[0].id
    await seeded.close()

    const failingFetch = async () => new Response('upstream outage', { status: 503 })
    const broken = createEngine({
      dataFile: dbFile,
      autoConsolidate: false,
      siliconflowApiKey: 'sk-broken',
      fetchImpl: failingFetch,
    })

    const recalled = await broken.recallFor({
      platform: 'qq',
      scopeId: 'g_fb',
      query: '倒立洗头',
      includeRecent: false,
      reinforce: false,
    })
    assert.equal(recalled.embedProvider, 'local-hash-512')
    assert.equal(recalled.items.length, 1)
    const store = await broken.ensureReady()
    assert.equal(store.getEmbedding(cardId).length, 1024, 'fallback recall must NOT overwrite persisted 1024-dim vector')
    await broken.close()
  })
} finally {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  } catch {
    console.warn(`(cleanup skipped for ${dir})`)
  }
}

console.log(`\n${passed} provider tests passed`)
