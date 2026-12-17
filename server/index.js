'use strict';

// Load and validate environment + persona config first — exits if keys missing
const config = require('./config');

const express = require('express');
const cors = require('cors');
const path = require('path');
const OpenAI = require('openai');
const { getDb } = require('./db/database');
const { startScheduler, runCycle } = require('./pipeline/scheduler');
const { getOpenRouterModels } = require('./utils/llmClient');

const app = express();
const isVercel = !!process.env.VERCEL;

// ─── Middleware ───────────────────────────────────────────────────────────────
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, '..', 'public')));

// ─── Routes (loaded after DB + config are valid) ──────────────────────────────
const apiRouter = require('./routes/api');
app.use('/api/agent', apiRouter);
app.get('/health', (_req, res) => res.json({ status: 'ok', persona: config.PERSONA.name }));

// ─── Startup Sequence ─────────────────────────────────────────────────────────
async function start() {
  // 1. Initialize database (creates tables if they don't exist)
  getDb();

  // 2. Mandatory startup log — proves in-process always-on runtime
  console.log('[INIT] Scheduler started — process is always-on');

  // 3. OpenRouter reachability ping (skip on Vercel — serverless has no persistent startup)
  if (!config.ALLOW_MOCK_MODE && !isVercel) {
    try {
      const client = new OpenAI({
        baseURL: 'https://openrouter.ai/api/v1',
        apiKey: config.OPENROUTER_API_KEY,
      });

      const candidates = getOpenRouterModels(config.GEMINI_MODEL);
      let pinged = false;
      for (const m of candidates) {
        try {
          const completion = await client.chat.completions.create({
            model: m,
            messages: [{ role: 'user', content: 'Say the single word: ready' }],
            max_tokens: m.includes(':free') ? 120 : 10,
          });
          const reply = completion?.choices?.[0]?.message?.content?.trim() || '(ok)';
          console.log(`[INIT] Model "${m}" reachable via OpenRouter — response: "${reply}"`);
          pinged = true;
          break;
        } catch (pingErr) {
          console.warn(`[INIT WARN] Model "${m}" failed (${pingErr.message}) — trying fallback...`);
        }
      }
      if (!pinged) {
        console.error('[INIT ERROR] No OpenRouter model responded at startup.');
      }
    } catch (err) {
      console.error(
        `[INIT ERROR] Gemini model "${config.GEMINI_MODEL}" is NOT reachable via OpenRouter.\n` +
          `Reason: ${err.message}\n` +
          `Check GEMINI_MODEL and OPENROUTER_API_KEY in .env before running the scheduler.`
      );
      // Don't exit on startup failure — let the server start and report errors via API
    }
  }

  // 4. Bind port & start autonomous scheduler (only in non-serverless environments)
  if (!isVercel) {
    startScheduler();
    app.listen(config.PORT, () => {
      console.log(`[INIT] Sable server listening on http://localhost:${config.PORT}`);
      try {
        const db = getDb();
        const row = db.prepare('SELECT COUNT(id) as cnt FROM posts WHERE agent_id = ?').get(config.PERSONA.id);
        if (!row || row.cnt === 0) {
          console.log('[INIT] Feed empty — triggering initial autonomous scan cycle...');
          runCycle(config.PERSONA.id).catch(e => console.error('[INIT] Initial cycle error:', e.message));
        }
      } catch (e) {
        console.error('[INIT] Could not check initial posts:', e.message);
      }
    });
  }
}

start();

// Export for Vercel serverless
module.exports = app;

