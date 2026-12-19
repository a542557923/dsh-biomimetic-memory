/**
 * Optional OpenAI-compatible Embedding provider.
 *
 * Defaults are tailored for SiliconFlow's free `BAAI/bge-m3` (1024-dim,
 * multilingual) at https://api.siliconflow.cn/v1/embeddings.
 *
 * Zero third-party dependencies (Node's built-in fetch). When unconfigured, the
 * engine stays 100% local using the 512-dim hash embedder. Any remote error
 * degrades gracefully back to the local hash vector without breaking recall.
 */

export const SILICONFLOW_BASE_URL = 'https://api.siliconflow.cn/v1'
export const DEFAULT_EMBED_MODEL = 'BAAI/bge-m3'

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
 * Resolve optional remote Embedding settings from plugin config + env vars.
 * A SiliconFlow API key enables free BAAI/bge-m3 out of the box; URL/model can
 * also be overridden for local Ollama or any OpenAI-compatible /embeddings API.
 */
export function resolveEmbedConfig(config = {}, env = process.env) {
  const siliconflowKey = cleanStr(
    config.siliconflowApiKey ??
      config.siliconflow_api_key ??
      env.DSH_BIOMIMETIC_SILICONFLOW_API_KEY ??
      env.SILICONFLOW_API_KEY,
  )
  const apiKey = cleanStr(
    config.embedApiKey ??
      config.embed_api_key ??
      env.DSH_BIOMIMETIC_EMBED_API_KEY ??
      siliconflowKey,
  )
  const rawUrl = normalizeBaseUrl(
    config.embedApiUrl ??
      config.embed_api_url ??
      env.DSH_BIOMIMETIC_EMBED_API_URL,
  )
  const baseUrl = rawUrl || (apiKey ? SILICONFLOW_BASE_URL : '')
  const model =
    cleanStr(config.embedModel ?? config.embed_model ?? env.DSH_BIOMIMETIC_EMBED_MODEL) ||
    DEFAULT_EMBED_MODEL
  const disabled =
    config.embedEnabled === false ||
    config.embed_enabled === false ||
    env.DSH_BIOMIMETIC_EMBED_ENABLED === '0'
  const enabled = !disabled && Boolean(baseUrl)

  return {
    enabled,
    baseUrl,
    apiKey,
    model,
    timeoutMs: positiveInt(config.embedTimeoutMs ?? env.DSH_BIOMIMETIC_EMBED_TIMEOUT_MS, 10_000),
    profile: enabled ? `openai:${model}` : 'local-hash-512',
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
