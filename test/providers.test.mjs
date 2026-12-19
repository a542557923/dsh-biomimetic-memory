/**
 * SiliconFlow / OpenAI-compatible provider & graceful-fallback tests.
 * Run with: node test/providers.test.mjs
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createEngine } from '../lib/engine.js'
import { dispatch } from '../lib/http.js'
import { resolveProviderConfig, SILICONFLOW_BASE_URL, DEFAULT_EMBED_MODEL, DEFAULT_LLM_MODEL } from '../lib/providers.js'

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
  await test('resolveProviderConfig handles zero-config, single SiliconFlow key, DeepSeek override and Ollama', () => {
    const empty = resolveProviderConfig({}, {})
    assert.equal(empty.embed.enabled, false)
    assert.equal(empty.embed.profile, 'local-hash-512')
    assert.equal(empty.llm.enabled, false)
    assert.equal(empty.llm.profile, 'local-heuristic')

    const sf = resolveProviderConfig({}, { DSH_BIOMIMETIC_SILICONFLOW_API_KEY: 'sk-sf-test' })
    assert.equal(sf.embed.enabled, true)
    assert.equal(sf.embed.baseUrl, SILICONFLOW_BASE_URL)
    assert.equal(sf.embed.model, DEFAULT_EMBED_MODEL)
    assert.equal(sf.llm.enabled, true)
    assert.equal(sf.llm.baseUrl, SILICONFLOW_BASE_URL)
    assert.equal(sf.llm.model, DEFAULT_LLM_MODEL)

    const hybrid = resolveProviderConfig(
      {},
      {
        DSH_BIOMIMETIC_SILICONFLOW_API_KEY: 'sk-sf',
        DSH_BIOMIMETIC_LLM_API_URL: 'https://api.deepseek.com/v1',
        DSH_BIOMIMETIC_LLM_API_KEY: 'sk-ds',
      },
    )
    assert.equal(hybrid.embed.baseUrl, SILICONFLOW_BASE_URL)
    assert.equal(hybrid.embed.model, 'BAAI/bge-m3')
    assert.equal(hybrid.llm.baseUrl, 'https://api.deepseek.com/v1')
    assert.equal(hybrid.llm.model, 'deepseek-chat')

    const ollama = resolveProviderConfig({ embedApiUrl: 'http://127.0.0.1:11434/v1', embedModel: 'bge-m3' }, {})
    assert.equal(ollama.embed.enabled, true)
    assert.equal(ollama.embed.apiKey, '')
    assert.equal(ollama.llm.enabled, false)

    const disabled = resolveProviderConfig(
      { siliconflowApiKey: 'sk-sf', llmEnabled: false },
      { DSH_BIOMIMETIC_EMBED_ENABLED: '0' },
    )
    assert.equal(disabled.embed.enabled, false)
    assert.equal(disabled.llm.enabled, false)
  })

  await test('SiliconFlow LLM consolidation + 1024-dim semantic recall + synonym matching', async () => {
    const calls = []
    const fetchImpl = async (url, init) => {
      const body = JSON.parse(init.body)
      calls.push({ url, model: body.model, auth: init.headers.authorization })
      if (url.endsWith('/chat/completions')) {
        return Response.json({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  new_memories: [
                    {
                      content: '阿伟约大家周五晚上去吃海底捞，说好他请客。',
                      context_summary: '周五海底捞约饭',
                      related_user_ids: ['1001'],
                      keywords: ['海底捞', '周五'],
                      tags: ['投喂记录'],
                      entities: ['user_1001', '海底捞'],
                      importance: 8,
                    },
                  ],
                  profile_updates: [
                    {
                      user_id: '1001',
                      nickname: '阿伟',
                      bot_nickname_for_user: '请客王',
                      affection_delta: 3,
                      relationship_stage: '铁杆饭搭子',
                      facts_to_upsert: { 约饭: '周五请吃海底捞' },
                    },
                  ],
                }),
              },
            },
          ],
        })
      }
      if (url.endsWith('/embeddings')) {
        const inputs = Array.isArray(body.input) ? body.input : [body.input]
        return Response.json({
          data: inputs.map((text, index) => ({ index, embedding: fakeSemanticVector(text, 1024) })),
        })
      }
      throw new Error(`unexpected url ${url}`)
    }

    const dbFile = join(dir, 'sf-e2e', 'memory.sqlite')
    const engine = createEngine({
      dataFile: dbFile,
      autoConsolidate: false,
      siliconflowApiKey: 'sk-sf-mock',
      fetchImpl,
    })

    await engine.ingest({ platform: 'qq', scopeId: 'group_food', userId: '1001', nickname: '阿伟', content: '兄弟们周五晚上我请大家吃海底捞！' })
    const consolidated = await engine.consolidate({ platform: 'qq', scopeId: 'group_food', mode: 'auto' })
    assert.equal(consolidated.engineMode, 'llm')
    assert.equal(consolidated.created.length, 1)

    const store = await engine.ensureReady()
    const storedVec = store.getEmbedding(consolidated.created[0].id)
    assert.equal(storedVec.length, 1024, 'persisted vector must preserve 1024 dimensions')

    // Synonym query with zero literal character overlap ("吃宵夜" vs "海底捞")!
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
    assert.equal(stats.llmProvider, 'openai:deepseek-ai/DeepSeek-V3')
    assert.ok(calls.some((c) => c.url === 'https://api.siliconflow.cn/v1/chat/completions' && c.auth === 'Bearer sk-sf-mock'))
    assert.ok(calls.some((c) => c.url === 'https://api.siliconflow.cn/v1/embeddings' && c.model === 'BAAI/bge-m3'))
    await engine.close()
  })

  await test('legacy 512-dim store upgrades seamlessly via recall backfill and reindex action', async () => {
    const dbFile = join(dir, 'upgrade', 'memory.sqlite')
    // Step 1: create legacy 512-dim card with local engine
    const localEngine = createEngine({ dataFile: dbFile, autoConsolidate: false, embedEnabled: false, llmEnabled: false })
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

    // Step 2: reopen with SiliconFlow 1024-dim Embedding enabled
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
      llmEnabled: false,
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

  await test('remote API errors fall back gracefully without crashing or clobbering 1024-dim vectors', async () => {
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
      llmEnabled: false,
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

    // Recall must fall back to local 512-dim without overwriting persisted 1024-dim vector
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

    // Auto consolidate must fall back to local heuristic when LLM returns 503
    await broken.ingest({ platform: 'qq', scopeId: 'g_fb', userId: '2', nickname: '小美', content: '明天周末一起去爬泰山看日出吧' })
    const cons = await broken.consolidate({ platform: 'qq', scopeId: 'g_fb', mode: 'auto' })
    assert.equal(cons.engineMode, 'heuristic-fallback')
    assert.ok(cons.fallbackReason.includes('503'))
    assert.equal(cons.created.length, 1)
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
