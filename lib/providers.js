/**
 * Optional OpenAI-compatible Embedding & Consolidation LLM providers.
 *
 * Defaults are tailored for SiliconFlow (https://api.siliconflow.cn/v1):
 *   - Embedding: BAAI/bge-m3 (free tier on SiliconFlow, 1024-dim, multilingual)
 *   - Consolidator LLM: deepseek-ai/DeepSeek-V3 (or deepseek-chat when pointing
 *     at https://api.deepseek.com/v1)
 *
 * Zero third-party dependencies (Node's built-in fetch). When unconfigured, the
 * engine stays 100% local using the 512-dim hash embedder and heuristic
 * consolidation. Any remote error degrades gracefully back to local fallbacks.
 */

export const SILICONFLOW_BASE_URL = 'https://api.siliconflow.cn/v1'
export const DEFAULT_EMBED_MODEL = 'BAAI/bge-m3'
export const DEFAULT_LLM_MODEL = 'deepseek-ai/DeepSeek-V3'
export const DEFAULT_DEEPSEEK_LLM_MODEL = 'deepseek-chat'

function cleanStr(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function normalizeBaseUrl(url) {
  return cleanStr(url).replace(/\/+$/, '')
}

function positiveInt(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}

function l2Normalize(values) {
  const vec = new Float32Array(values.length)
  let norm = 0
  for (let i = 0; i < values.length; i += 1) {
    const v = Number(values[i]) || 0
    vec[i] = v
    norm += v * v
  }
  norm = Math.sqrt(norm)
  if (norm > 0) {
    for (let i = 0; i < vec.length; i += 1) vec[i] /= norm
  }
  return vec
}

/**
 * Resolve optional remote provider settings from plugin config + env vars.
 * A single SiliconFlow key unlocks both BAAI/bge-m3 and DeepSeek-V3 out of the
 * box, while embed/llm URL, key and model can each be overridden independently.
 */
export function resolveProviderConfig(config = {}, env = process.env) {
  const siliconflowKey = cleanStr(
    config.siliconflowApiKey ??
      config.siliconflow_api_key ??
      env.DSH_BIOMIMETIC_SILICONFLOW_API_KEY ??
      env.SILICONFLOW_API_KEY,
  )

  const embedApiKey = cleanStr(
    config.embedApiKey ??
      config.embed_api_key ??
      env.DSH_BIOMIMETIC_EMBED_API_KEY ??
      siliconflowKey,
  )
  const rawEmbedUrl = normalizeBaseUrl(
    config.embedApiUrl ??
      config.embed_api_url ??
      env.DSH_BIOMIMETIC_EMBED_API_URL,
  )
  const embedApiUrl = rawEmbedUrl || (embedApiKey ? SILICONFLOW_BASE_URL : '')
  const embedModel =
    cleanStr(config.embedModel ?? config.embed_model ?? env.DSH_BIOMIMETIC_EMBED_MODEL) ||
    DEFAULT_EMBED_MODEL
  const embedFlagOff =
    config.embedEnabled === false ||
    config.embed_enabled === false ||
    env.DSH_BIOMIMETIC_EMBED_ENABLED === '0'
  const embedEnabled = !embedFlagOff && Boolean(embedApiUrl)

  const llmApiKey = cleanStr(
    config.llmApiKey ??
      config.llm_api_key ??
      env.DSH_BIOMIMETIC_LLM_API_KEY ??
      siliconflowKey,
  )
  const rawLlmUrl = normalizeBaseUrl(
    config.llmApiUrl ??
      config.llm_api_url ??
      env.DSH_BIOMIMETIC_LLM_API_URL,
  )
  const llmApiUrl = rawLlmUrl || (llmApiKey ? SILICONFLOW_BASE_URL : '')
  const defaultLlmModel = /api\.deepseek\.com/i.test(llmApiUrl)
    ? DEFAULT_DEEPSEEK_LLM_MODEL
    : DEFAULT_LLM_MODEL
  const llmModel =
    cleanStr(config.llmModel ?? config.llm_model ?? env.DSH_BIOMIMETIC_LLM_MODEL) ||
    defaultLlmModel
  const llmFlagOff =
    config.llmEnabled === false ||
    config.llm_enabled === false ||
    env.DSH_BIOMIMETIC_LLM_ENABLED === '0'
  const llmEnabled = !llmFlagOff && Boolean(llmApiUrl)

  return {
    embed: {
      enabled: embedEnabled,
      baseUrl: embedApiUrl,
      apiKey: embedApiKey,
      model: embedModel,
      timeoutMs: positiveInt(config.embedTimeoutMs ?? env.DSH_BIOMIMETIC_EMBED_TIMEOUT_MS, 10_000),
      profile: embedEnabled ? `openai:${embedModel}` : 'local-hash-512',
    },
    llm: {
      enabled: llmEnabled,
      baseUrl: llmApiUrl,
      apiKey: llmApiKey,
      model: llmModel,
      timeoutMs: positiveInt(config.llmTimeoutMs ?? env.DSH_BIOMIMETIC_LLM_TIMEOUT_MS, 45_000),
      profile: llmEnabled ? `openai:${llmModel}` : 'local-heuristic',
    },
  }
}

function buildHeaders(apiKey) {
  const headers = { 'content-type': 'application/json', accept: 'application/json' }
  if (apiKey) headers.authorization = `Bearer ${apiKey}`
  return headers
}

/**
 * OpenAI-compatible /embeddings client with a small in-memory query cache.
 */
export function createEmbedClient(embedConfig, { fetchImpl = globalThis.fetch } = {}) {
  if (!embedConfig?.enabled) return null
  const cache = new Map()
  const MAX_CACHE = 128

  function remember(key, vec) {
    if (cache.size >= MAX_CACHE) {
      const oldest = cache.keys().next().value
      if (oldest !== undefined) cache.delete(oldest)
    }
    cache.set(key, vec)
  }

  async function embedBatch(texts) {
    const list = (Array.isArray(texts) ? texts : [texts]).map((item) => String(item || '').trim())
    if (list.length === 0) return []
    const nonEmptyIndices = []
    const inputs = []
    const results = new Array(list.length).fill(null)

    for (let i = 0; i < list.length; i += 1) {
      const text = list[i]
      if (!text) continue
      const cached = cache.get(text)
      if (cached) {
        results[i] = cached
      } else {
        nonEmptyIndices.push(i)
        inputs.push(text.slice(0, 6000))
      }
    }

    if (inputs.length === 0) return results

    const endpoint = `${embedConfig.baseUrl}/embeddings`
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: buildHeaders(embedConfig.apiKey),
      body: JSON.stringify({
        model: embedConfig.model,
        input: inputs,
        encoding_format: 'float',
      }),
      signal: AbortSignal.timeout(embedConfig.timeoutMs),
    })

    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      throw new Error(`Embedding API HTTP ${response.status}: ${detail.slice(0, 200)}`)
    }

    const payload = await response.json()
    const rows = Array.isArray(payload?.data) ? payload.data : []
    if (rows.length !== inputs.length) {
      throw new Error(`Embedding API returned ${rows.length} vectors for ${inputs.length} inputs`)
    }

    const ordered = rows.slice().sort((a, b) => Number(a.index ?? 0) - Number(b.index ?? 0))
    for (let j = 0; j < ordered.length; j += 1) {
      const raw = ordered[j]?.embedding
      if (!Array.isArray(raw) || raw.length === 0) {
        throw new Error('Embedding API returned an empty vector')
      }
      const vec = l2Normalize(raw)
      const originalIndex = nonEmptyIndices[j]
      results[originalIndex] = vec
      remember(list[originalIndex], vec)
    }
    return results
  }

  async function embedOne(text) {
    const [vec] = await embedBatch([text])
    return vec
  }

  return {
    config: embedConfig,
    profile: embedConfig.profile,
    embedBatch,
    embedOne,
  }
}

/**
 * OpenAI-compatible /chat/completions client for background sleep consolidation.
 */
export function createLlmClient(llmConfig, { fetchImpl = globalThis.fetch } = {}) {
  if (!llmConfig?.enabled) return null

  async function consolidate({ systemPrompt, userPrompt }) {
    const endpoint = `${llmConfig.baseUrl}/chat/completions`
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: buildHeaders(llmConfig.apiKey),
      body: JSON.stringify({
        model: llmConfig.model,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
        temperature: 0.3,
        stream: false,
      }),
      signal: AbortSignal.timeout(llmConfig.timeoutMs),
    })

    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      throw new Error(`Consolidator LLM HTTP ${response.status}: ${detail.slice(0, 200)}`)
    }

    const payload = await response.json()
    const content = payload?.choices?.[0]?.message?.content
    if (typeof content !== 'string' || !content.trim()) {
      throw new Error('Consolidator LLM returned empty message content')
    }
    return content
  }

  return {
    config: llmConfig,
    profile: llmConfig.profile,
    consolidate,
  }
}
