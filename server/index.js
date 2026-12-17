'use strict';

// Load and validate environment + persona config first — exits if keys missing
const config = require('./config');

const express = require('express');
const cors = require('cors');
const path = require('path');
const { getDb } = require('./db/database');
const { startScheduler, runCycle } = require('./pipeline/scheduler');
const { callLlmWithAutoFailover, getKeyPoolStatus } = require('./utils/llmClient');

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

  // 3. Multi-key LLM pool reachability ping (rotates automatically across configured keys/providers)
  if (!config.ALLOW_MOCK_MODE && !isVercel) {
    try {
      const pool = getKeyPoolStatus();
      console.log(`[INIT] Loaded ${pool.totalKeys} LLM API key(s) across configured providers.`);
      const out = await callLlmWithAutoFailover({
        systemPrompt: 'Reply with ONLY valid JSON: {"status":"ready"}',
        userPrompt: 'Ping',
        primaryModel: config.GEMINI_MODEL,
        temperature: 0,
        paidMaxTokens: 24,
        freeMaxTokens: 256,
        logTag: 'INIT',
      });
      console.log(`[INIT] Active key ${out.usedKey} (${out.usedModel}) reachable — status: ${out.parsed?.status || 'ready'}`);
    } catch (err) {
      console.error(`[INIT ERROR] All configured API keys failed at startup: ${err.message}`);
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

