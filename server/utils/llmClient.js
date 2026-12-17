'use strict';

const crypto = require('crypto');
const OpenAI = require('openai');
const config = require('../config');

// Per-key cooldown maps keyed by sha256(provider + ':' + apiKey)
const keyCooldowns = new Map();       // full key cooldown (401/403/429/exhausted)
const paidModelCooldowns = new Map(); // OpenRouter paid-credit cooldown (402)

const OPENROUTER_FREE_MODELS = [
  'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free',
  'nvidia/nemotron-3-ultra-550b-a55b:free',
  'nvidia/nemotron-3.5-super-vl:free',
  'google/gemma-4-31b-it:free',
];

const NVIDIA_MODELS = [
  'qwen/qwen4-35b-a3b',
  'nvidia/nemotron-3-ultra-550b-a55b',
  'nvidia/nemotron-3.5-lightning-30b-a3b',
];

const GEMINI_MODELS = [
  'gemini-2.0-flash',
  'gemini-2.5-flash',
];

const GROQ_MODELS = ['llama-3.3-70b-versatile'];
const OPENAI_MODELS = ['gpt-4o-mini'];

function hashKey(provider, key) {
  return crypto.createHash('sha256').update(`${provider}:${key}`).digest('hex').slice(0, 16);
}

function maskKey(key) {
  if (!key || key.length < 10) return '***';
  return `${key.slice(0, 8)}...${key.slice(-4)}`;
}

function isCooling(map, id) {
  const rec = map.get(id);
  if (!rec) return false;
  if (Date.now() >= rec.until) {
    map.delete(id);
    return false;
  }
  return true;
}

function markCooldown(map, id, durationMs, reason) {
  map.set(id, { until: Date.now() + durationMs, reason: String(reason || '').slice(0, 120) });
}

function extractFirstJsonObject(raw) {
  const str = String(raw || '');
  const start = str.indexOf('{');
  if (start === -1) return str;
  let depth = 0;
  let inStr = false;
  let escape = false;
  for (let i = start; i < str.length; i++) {
    const ch = str[i];
    if (escape) { escape = false; continue; }
    if (ch === '\\') { escape = true; continue; }
    if (ch === '"') { inStr = !inStr; continue; }
    if (!inStr) {
      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) return str.slice(start, i + 1);
      }
    }
  }
  const m = str.match(/\{[\s\S]*\}/);
  return m ? m[0] : str;
}

function classifyErrorCooldown(err) {
  const status = err?.status || err?.response?.status;
  const msg = String(err?.message || '').toLowerCase();

  if (status === 401 || status === 403 || msg.includes('invalid api key') || msg.includes('unauthorized')) {
    return { scope: 'full', ms: 30 * 60_000, label: 'auth_error' };
  }
  if (status === 402 || msg.includes('exceed your available credits') || msg.includes('add credits') || msg.includes('insufficient_quota')) {
    if (msg.includes('in-flight')) return { scope: 'paid', ms: 15_000, label: 'inflight_credit_lock' };
    return { scope: 'paid', ms: 10 * 60_000, label: 'credits_exhausted' };
  }
  if (status === 429 || msg.includes('rate limit') || msg.includes('resource_exhausted') || msg.includes('quota')) {
    return { scope: 'full', ms: 3 * 60_000, label: 'rate_limit' };
  }
  return { scope: 'none', ms: 0, label: 'transient_error' };
}

/**
 * Build ordered execution plan across ALL configured API keys and providers:
 * 1. Healthy OpenRouter keys on paid model (stops per-key on 402 and moves to next key)
 * 2. Healthy NVIDIA NIM, Google Gemini, Groq, OpenAI keys
 * 3. Healthy OpenRouter keys on `:free` models (cost $0)
 */
function buildFailoverAttempts(primaryModel = config.GEMINI_MODEL || 'openai/gpt-4o-mini') {
  const attempts = [];
  const orKeys = config.OPENROUTER_KEYS || [];
  const nvKeys = config.NVIDIA_KEYS || [];
  const gmKeys = config.GEMINI_KEYS || [];
  const gqKeys = config.GROQ_KEYS || [];
  const oaKeys = config.OPENAI_KEYS || [];

  const paidModels = Array.from(new Set([primaryModel, 'openai/gpt-4o-mini'])).filter(m => m && !m.includes(':free'));

  // Tier 1: OpenRouter Paid Keys (if not in full cooldown or paid cooldown)
  orKeys.forEach((key, idx) => {
    const id = hashKey('openrouter', key);
    if (isCooling(keyCooldowns, id) || isCooling(paidModelCooldowns, id)) return;
    paidModels.forEach(model => {
      attempts.push({ provider: 'openrouter', key, keyLabel: `OR#${idx + 1}(${maskKey(key)})`, keyHash: id, model, isFree: false });
    });
  });

  // Tier 2a: NVIDIA NIM Keys
  nvKeys.forEach((key, idx) => {
    const id = hashKey('nvidia', key);
    if (isCooling(keyCooldowns, id)) return;
    NVIDIA_MODELS.forEach(model => {
      attempts.push({ provider: 'nvidia', key, keyLabel: `NV#${idx + 1}(${maskKey(key)})`, keyHash: id, model, isFree: true });
    });
  });

  // Tier 2b: Google Gemini Keys
  gmKeys.forEach((key, idx) => {
    const id = hashKey('gemini', key);
    if (isCooling(keyCooldowns, id)) return;
    GEMINI_MODELS.forEach(model => {
      attempts.push({ provider: 'gemini', key, keyLabel: `GM#${idx + 1}(${maskKey(key)})`, keyHash: id, model, isFree: false });
    });
  });

  // Tier 2c: Groq / OpenAI direct keys if supplied
  gqKeys.forEach((key, idx) => {
    const id = hashKey('groq', key);
    if (isCooling(keyCooldowns, id)) return;
    GROQ_MODELS.forEach(model => {
      attempts.push({ provider: 'groq', key, keyLabel: `GQ#${idx + 1}(${maskKey(key)})`, keyHash: id, model, isFree: false });
    });
  });

  oaKeys.forEach((key, idx) => {
    const id = hashKey('openai', key);
    if (isCooling(keyCooldowns, id)) return;
    OPENAI_MODELS.forEach(model => {
      attempts.push({ provider: 'openai', key, keyLabel: `OA#${idx + 1}(${maskKey(key)})`, keyHash: id, model, isFree: false });
    });
  });

  // Tier 3: OpenRouter Free Models across non-rate-limited OpenRouter keys
  orKeys.forEach((key, idx) => {
    const id = hashKey('openrouter', key);
    if (isCooling(keyCooldowns, id)) return;
    OPENROUTER_FREE_MODELS.forEach(model => {
      attempts.push({ provider: 'openrouter', key, keyLabel: `OR#${idx + 1}(${maskKey(key)})`, keyHash: id, model, isFree: true });
    });
  });

  // Emergency last-resort: if ALL keys were cooling, still retry first available keys once
  if (attempts.length === 0) {
    orKeys.forEach((key, idx) => {
      attempts.push({ provider: 'openrouter', key, keyLabel: `OR#${idx + 1}`, keyHash: hashKey('openrouter', key), model: OPENROUTER_FREE_MODELS[0], isFree: true });
    });
    nvKeys.forEach((key, idx) => {
      attempts.push({ provider: 'nvidia', key, keyLabel: `NV#${idx + 1}`, keyHash: hashKey('nvidia', key), model: NVIDIA_MODELS[0], isFree: true });
    });
    gmKeys.forEach((key, idx) => {
      attempts.push({ provider: 'gemini', key, keyLabel: `GM#${idx + 1}`, keyHash: hashKey('gemini', key), model: GEMINI_MODELS[0], isFree: false });
    });
  }

  return attempts;
}

async function invokeSingleAttempt(att, { systemPrompt, userPrompt, temperature, seed, paidMaxTokens, freeMaxTokens }) {
  if (att.provider === 'gemini') {
    const { GoogleGenAI } = await import('@google/genai');
    const ai = new GoogleGenAI({ apiKey: att.key });
    const res = await ai.models.generateContent({
      model: att.model,
      contents: `${systemPrompt}\n\n${userPrompt}`,
      generationConfig: { responseMimeType: 'application/json', temperature },
    });
    const raw = (res.text || res.candidates?.[0]?.content?.parts?.[0]?.text || '').trim();
    const rawJson = extractFirstJsonObject(raw);
    const parsed = JSON.parse(rawJson);
    return { parsed, rawJson, usage: null };
  }

  const baseURL =
    att.provider === 'openrouter' ? 'https://openrouter.ai/api/v1' :
    att.provider === 'nvidia'     ? 'https://integrate.api.nvidia.com/v1' :
    att.provider === 'groq'       ? 'https://api.groq.com/openai/v1' :
    'https://api.openai.com/v1';

  const client = new OpenAI({ baseURL, apiKey: att.key });
  const payload = {
    model: att.model,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
    temperature,
    max_tokens: att.isFree ? freeMaxTokens : paidMaxTokens,
  };
  if (seed !== undefined && att.provider === 'openrouter') payload.seed = seed;
  if (att.isFree && /reasoning/i.test(att.model)) {
    payload.reasoning = { max_tokens: 128 };
  }

  const completion = await client.chat.completions.create(payload);
  if (!completion?.choices?.length) {
    throw new Error(`${att.provider} returned no choices for ${att.model}`);
  }
  const raw = completion.choices[0]?.message?.content?.trim() || '';
  const rawJson = extractFirstJsonObject(raw);
  const parsed = JSON.parse(rawJson);
  return { parsed, rawJson, usage: completion.usage || null };
}

/**
 * Call any healthy API key + model across configured OpenRouter, NVIDIA NIM, Gemini, Groq, and OpenAI keys.
 * Automatically puts exhausted/rate-limited/broken keys into cooldown and rotates to backup keys.
 */
async function callLlmWithAutoFailover({
  systemPrompt,
  userPrompt,
  primaryModel = config.GEMINI_MODEL || 'openai/gpt-4o-mini',
  temperature = 0,
  seed,
  paidMaxTokens = 1400,
  freeMaxTokens = 4000,
  logTag = 'LLM',
}) {
  const attempts = buildFailoverAttempts(primaryModel);
  if (!attempts.length) {
    throw new Error('No LLM API keys configured.');
  }

  const rotations = [];
  let lastErr = null;
  const skippedKeysInCall = new Set();

  for (const att of attempts) {
    if (skippedKeysInCall.has(att.keyHash) && !att.isFree) continue;
    if (isCooling(keyCooldowns, att.keyHash)) continue;

    try {
      console.log(`[${logTag}] Trying ${att.keyLabel} -> ${att.model}...`);
      const out = await invokeSingleAttempt(att, {
        systemPrompt,
        userPrompt,
        temperature,
        seed,
        paidMaxTokens,
        freeMaxTokens,
      });
      return {
        parsed: out.parsed,
        rawJson: out.rawJson,
        usedModel: `${att.provider}:${att.model}`,
        usedKey: att.keyLabel,
        usage: out.usage,
        rotations,
      };
    } catch (err) {
      lastErr = err;
      const cd = classifyErrorCooldown(err);
      const msg = String(err.message || '').slice(0, 140);
      console.warn(`[${logTag} ROTATE] ${att.keyLabel} (${att.model}) failed [${cd.label}]: ${msg}`);
      rotations.push(`${att.keyLabel}:${att.model}->${cd.label}`);

      if (cd.scope === 'full') {
        markCooldown(keyCooldowns, att.keyHash, cd.ms, cd.label);
        skippedKeysInCall.add(att.keyHash);
      } else if (cd.scope === 'paid' && att.provider === 'openrouter') {
        markCooldown(paidModelCooldowns, att.keyHash, cd.ms, cd.label);
      } else if (cd.scope === 'paid') {
        markCooldown(keyCooldowns, att.keyHash, cd.ms, cd.label);
        skippedKeysInCall.add(att.keyHash);
      }
    }
  }

  throw lastErr || new Error('All configured API keys and fallback models failed.');
}

function getKeyPoolStatus() {
  const summarize = (provider, keys) => keys.map((k, idx) => {
    const id = hashKey(provider, k);
    const fullCd = keyCooldowns.get(id);
    const paidCd = paidModelCooldowns.get(id);
    return {
      slot: `${provider.toUpperCase()}#${idx + 1}`,
      masked: maskKey(k),
      status: (fullCd && Date.now() < fullCd.until)
        ? `cooldown (${fullCd.reason})`
        : (paidCd && Date.now() < paidCd.until)
          ? `free-only (${paidCd.reason})`
          : 'active',
    };
  });

  const openrouter = summarize('openrouter', config.OPENROUTER_KEYS || []);
  const nvidia = summarize('nvidia', config.NVIDIA_KEYS || []);
  const gemini = summarize('gemini', config.GEMINI_KEYS || []);
  const groq = summarize('groq', config.GROQ_KEYS || []);
  const openai = summarize('openai', config.OPENAI_KEYS || []);

  const all = [...openrouter, ...nvidia, ...gemini, ...groq, ...openai];
  return {
    totalKeys: all.length,
    activeKeys: all.filter(k => k.status === 'active' || k.status.startsWith('free-only')).length,
    pools: { openrouter, nvidia, gemini, groq, openai },
  };
}

// Keep backward-compatible helper alias
function getOpenRouterModels(primaryModel = 'openai/gpt-4o-mini') {
  return buildFailoverAttempts(primaryModel)
    .filter(a => a.provider === 'openrouter')
    .map(a => a.model);
}

module.exports = {
  callLlmWithAutoFailover,
  buildFailoverAttempts,
  extractFirstJsonObject,
  getKeyPoolStatus,
  getOpenRouterModels,
};
