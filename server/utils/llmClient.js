'use strict';

const OpenAI = require('openai');

let paidCreditsExhaustedUntil = 0;

const FREE_FALLBACK_MODELS = [
  'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free',
  'nvidia/nemotron-3-ultra-550b-a55b:free',
  'nvidia/nemotron-3.5-super-vl:free',
  'google/gemma-4-31b-it:free',
];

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

function getOpenRouterModels(primaryModel = 'openai/gpt-4o-mini') {
  const skipPaid = Date.now() < paidCreditsExhaustedUntil;
  return Array.from(new Set([
    ...(skipPaid ? [] : [primaryModel, 'openai/gpt-4o-mini']),
    ...FREE_FALLBACK_MODELS,
  ])).filter(Boolean);
}

/**
 * Call OpenRouter with automatic 402/JSON/rate-limit fallback to `:free` models.
 * Returns { parsed, rawJson, usedModel, usage }.
 */
async function callOpenRouterJson({
  apiKey,
  systemPrompt,
  userPrompt,
  primaryModel = 'openai/gpt-4o-mini',
  temperature = 0,
  seed,
  paidMaxTokens = 1400,
  freeMaxTokens = 4000,
  logTag = 'LLM',
}) {
  const client = new OpenAI({
    baseURL: 'https://openrouter.ai/api/v1',
    apiKey,
  });

  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const modelsToTry = getOpenRouterModels(primaryModel);
  let lastErr = null;

  for (const modelName of modelsToTry) {
    try {
      const isFreeModel = modelName.includes(':free');
      const payload = {
        model: modelName,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
        temperature,
        max_tokens: isFreeModel ? freeMaxTokens : paidMaxTokens,
      };
      if (seed !== undefined) payload.seed = seed;
      if (isFreeModel) payload.reasoning = { max_tokens: 128 };

      console.log(`[${logTag}] Submitting to OpenRouter (${modelName})...`);
      const completion = await client.chat.completions.create(payload);
      if (!completion?.choices?.length) {
        throw new Error(`OpenRouter returned no choices for ${modelName}`);
      }

      const raw = completion.choices[0]?.message?.content?.trim() || '';
      const rawJson = extractFirstJsonObject(raw);
      const parsed = JSON.parse(rawJson);
      return {
        parsed,
        rawJson,
        usedModel: modelName,
        usage: completion.usage,
      };
    } catch (mErr) {
      lastErr = mErr;
      const msg = mErr.message || '';
      console.warn(`[${logTag} WARN] Model ${modelName} failed (${msg}) — falling back if available.`);
      if (!modelName.includes(':free') && (mErr.status === 402 || /maximum cost exceeds your available credits|add credits/i.test(msg))) {
        paidCreditsExhaustedUntil = Date.now() + 5 * 60_000;
      } else if (/in-flight requests|429/i.test(msg)) {
        await sleep(800);
      }
    }
  }

  throw lastErr || new Error('All OpenRouter models failed.');
}

module.exports = {
  callOpenRouterJson,
  extractFirstJsonObject,
  getOpenRouterModels,
};
