'use strict';

const express = require('express');
const router = express.Router();
const { randomUUID } = require('crypto');
const config = require('../config');
const { getDb } = require('../db/database');
const { runCycle, startScheduler, getSchedulerState } = require('../pipeline/scheduler');
const { judgeCandidates } = require('../pipeline/judgment');
const { getRollingMemory } = require('../pipeline/memory');
const { generatePost } = require('../pipeline/writer');
const { fetchWebContent, resolveTitleToUrl } = require('../utils/webFetcher');

/**
 * POST /api/agent/init
 * Evaluator spec: accepts { persona: { name, domain } }, returns { agentId }.
 * Returns immediately — cycle #1 runs asynchronously in the background.
 */
router.post('/init', async (req, res) => {
  const db = getDb();
  const now = new Date().toISOString();

  // Accept persona from request body; fall back to config defaults
  const personaBody = (req.body || {}).persona || {};
  const agentName   = (personaBody.name   || config.PERSONA.name).trim();
  const agentDomain = (personaBody.domain || config.PERSONA.domain).trim();

  // Generate a unique agentId for this evaluation run
  const agentId = randomUUID();

  try {
    // 1. Insert agent profile with dynamic persona
    db.prepare(`
      INSERT INTO agents (id, name, domain, voice_notes, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(agentId, agentName, agentDomain, config.PERSONA.voiceNotes, now);
    console.log(`[API] Agent profile created — id=${agentId} name="${agentName}" domain="${agentDomain}"`);

    // 2. Return agentId immediately — evaluator must not be kept waiting
    res.json({ agentId });

    // 3. Start scheduler and run cycle #1 asynchronously (after response sent)
    startScheduler(agentId);
    console.log('[API] /init triggering background cycle #1...');
    runCycle(agentId).then(outcome => {
      console.log(`[API] Background cycle #1 complete for agentId=${agentId}`, outcome?.postsPublished ?? '');
    }).catch(err => {
      console.error(`[API] Background cycle #1 error for agentId=${agentId}: ${err.message}`);
    });

  } catch (err) {
    console.error(`[API ERROR] /init failed: ${err.message}`);
    // Only send error if response not already sent
    if (!res.headersSent) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }
});

/**
 * GET /api/agent/feed?agentId=<id>
 * Returns { posts: [...] } in reverse chronological order.
 */
router.get('/feed', (req, res) => {
  const db = getDb();
  const agentId = req.query.agentId || config.PERSONA.id;

  try {
    const rows = db.prepare(`
      SELECT id, agent_id, created_at, text, rationale, sources_json, topic_tags_json, is_mock
      FROM posts
      WHERE agent_id = ?
      ORDER BY created_at DESC
    `).all(agentId);

    const posts = rows.map(row => {
      let sources = [];
      let topicTags = [];
      try { sources = JSON.parse(row.sources_json || '[]'); } catch (_e) {}
      try { topicTags = JSON.parse(row.topic_tags_json || '[]'); } catch (_e) {}

      return {
        id: row.id,
        createdAt: row.created_at,
        text: row.text || '',
        rationale: row.rationale || '',
        sources: Array.isArray(sources) ? sources : [],
        // dashboard extras
        agentId: row.agent_id,
        topicTags,
        isMock: row.is_mock === 1,
      };
    });

    return res.json({ posts });
  } catch (err) {
    console.error(`[API ERROR] /feed failed: ${err.message}`);
    return res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/agent/tick
 * Manually triggers one autonomous pipeline cycle.
 */
router.post('/tick', async (req, res) => {
  const agentId = req.query.agentId || req.body.agentId || config.PERSONA.id;
  const state = getSchedulerState();

  if (state.isCycleRunning) {
    console.log('[API] /tick request rejected: cycle already running.');
    return res.json({ status: 'skipped', reason: 'cycle_already_in_progress' });
  }

  try {
    console.log('[API] /tick manually triggering runCycle...');
    const outcome = await runCycle(agentId);
    return res.json({ status: 'completed', outcome });
  } catch (err) {
    console.error(`[API ERROR] /tick failed: ${err.message}`);
    return res.status(500).json({ error: err.message });
  }
});

/**
 * GET /api/agent/rejections
 */
router.get('/rejections', (req, res) => {
  const db = getDb();
  const agentId = req.query.agentId || config.PERSONA.id;

  try {
    const rows = db.prepare(`
      SELECT id, title, url, reason, score, scored_at
      FROM rejected_topics
      WHERE agent_id = ?
      ORDER BY scored_at DESC
    `).all(agentId);

    return res.json(rows);
  } catch (err) {
    console.error(`[API ERROR] /rejections failed: ${err.message}`);
    return res.status(500).json({ error: err.message });
  }
});

/**
 * GET /api/agent/stats
 */
router.get('/stats', (req, res) => {
  const db = getDb();
  const agentId = req.query.agentId || config.PERSONA.id;
  const state = getSchedulerState();

  try {
    const counts = db.prepare(`
      SELECT
        COUNT(id) as total,
        SUM(CASE WHEN is_mock = 0 THEN 1 ELSE 0 END) as real_posts,
        SUM(CASE WHEN is_mock = 1 THEN 1 ELSE 0 END) as mock_posts
      FROM posts
      WHERE agent_id = ?
    `).get(agentId);

    const rejCount = db.prepare(`
      SELECT COUNT(id) as total FROM rejected_topics WHERE agent_id = ?
    `).get(agentId);

    return res.json({
      total_posts: counts ? (counts.total || 0) : 0,
      real_llm_posts: counts ? (counts.real_posts || 0) : 0,
      mock_posts: counts ? (counts.mock_posts || 0) : 0,
      total_rejected: rejCount ? (rejCount.total || 0) : 0,
      scheduler_status: state.schedulerStatus,
      last_cycle_at: state.lastCycleAt,
      last_cycle_result: state.lastCycleResult,
      is_cycle_running: state.isCycleRunning,
    });
  } catch (err) {
    console.error(`[API ERROR] /stats failed: ${err.message}`);
    return res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/agent/simulate
 * Handles 3 cases:
 *  1. Title only         — resolves URL via OpenAlex/Semantic Scholar, falls back to title-only context
 *  2. Title + URL        — fetches content from the URL directly
 *  3. Title + URL + Abstract — uses abstract directly, skips web fetch
 */
router.post('/simulate', async (req, res) => {
  const { title, snippet, url } = req.body || {};
  if (!title || !title.trim()) {
    return res.status(400).json({ error: 'Missing required field: title' });
  }

  const agentId = req.query.agentId || req.body.agentId || config.PERSONA.id;
  let targetUrl = url && url.trim().startsWith('http') ? url.trim() : null;
  let fetchedContent = null;

  // CASE 3: Title + URL + Abstract — use abstract directly, skip web fetch
  if (targetUrl && snippet && snippet.trim()) {
    console.log(`[SIMULATE] Case 3: title + URL + abstract — using abstract directly.`);
    fetchedContent = `Paper Title: ${title.trim()}\nAbstract: ${snippet.trim()}`;
  }
  // CASE 2: Title + URL — fetch from the URL
  else if (targetUrl) {
    console.log(`[SIMULATE] Case 2: title + URL — fetching from: ${targetUrl}`);
    fetchedContent = await fetchWebContent(targetUrl, title.trim()).catch(e => {
      console.log(`[SIMULATE] Web fetch failed: ${e.message}`);
      return null;
    });
  }
  // CASE 1: Title only — resolve URL then fetch, or proceed with title context alone
  else {
    console.log(`[SIMULATE] Case 1: title only — resolving via OpenAlex/Semantic Scholar...`);
    try {
      targetUrl = await resolveTitleToUrl(title.trim());
    } catch (e) {
      console.log(`[SIMULATE] Title resolution error: ${e.message}`);
    }

    if (targetUrl) {
      console.log(`[SIMULATE] Resolved title to: ${targetUrl}`);
      fetchedContent = await fetchWebContent(targetUrl, title.trim()).catch(e => {
        console.log(`[SIMULATE] Web fetch failed: ${e.message}`);
        return null;
      });
    } else {
      // Could not resolve URL — proceed with title as context (don't 404)
      console.log(`[SIMULATE] Could not resolve URL — proceeding with title-only context.`);
      targetUrl = `https://scholar.google.com/scholar?q=${encodeURIComponent(title.trim())}`;
      fetchedContent = `Paper Title: ${title.trim()}\n(No URL provided or resolved — evaluation based on title context only.)`;
    }
  }

  // If snippet provided as extra context but no fetchedContent yet, use it
  if (!fetchedContent && snippet && snippet.trim()) {
    fetchedContent = `Paper Title: ${title.trim()}\nAbstract: ${snippet.trim()}`;
  }

  if (fetchedContent) {
    console.log(`[SIMULATE] Context length: ${fetchedContent.length} chars.`);
  }

  const candidate = {
    title: title.trim(),
    snippet: (snippet || '').trim(),
    url: targetUrl,
    source: 'Simulation',
    publishedAt: new Date().toISOString(),
    fetchedContent,
  };

  try {
    const judgmentResponse = await judgeCandidates([candidate], agentId);

    if (!judgmentResponse.success) {
      return res.status(500).json({ error: judgmentResponse.error || 'Judgment failed.' });
    }

    const judgment = judgmentResponse.judgments[0];
    if (!judgment) {
      return res.status(500).json({ error: 'No judgment returned.' });
    }

    let post = null;
    if (judgment.verdict === 'accept') {
      const memory = getRollingMemory(agentId);
      const writeResult = await generatePost(candidate, memory, agentId);
      if (writeResult.success) post = writeResult.post;
    }

    return res.json({
      verdict: judgment.verdict,
      score: typeof judgment.final_score === 'number' ? judgment.final_score : judgment.score,
      criteria: judgment.criteria || null,
      reason: judgment.reason || 'No reason returned.',
      topicTags: judgment.topicTags || [],
      resolvedUrl: targetUrl,
      fetchedContent: fetchedContent ? fetchedContent.substring(0, 500) : null,
      post: post || null,
    });
  } catch (err) {
    console.error(`[API ERROR] /simulate failed: ${err.message}`);
    return res.status(500).json({ error: err.message });
  }
});


/**
 * GET /api/agent/list
 */
router.get('/list', (req, res) => {
  const db = getDb();
  try {
    const rows = db.prepare('SELECT id, name, domain, created_at FROM agents ORDER BY created_at DESC').all();
    return res.json(rows);
  } catch (err) {
    console.error(`[API ERROR] /list failed: ${err.message}`);
    return res.status(500).json({ error: err.message });
  }
});

/**
 * GET /api/agent/api-key
 * Returns the AgentRouter key to the browser so it can call AgentRouter directly.
 * AgentRouter keys are browser-session locked — they MUST be called from the browser.
 */
router.get('/api-key', (req, res) => {
  return res.json({
    key: config.OPENROUTER_API_KEY || '',
    baseUrl: 'https://agentrouter.org/v1',
    model: config.GEMINI_MODEL || 'gpt-4o-mini',
  });
});

/**
 * POST /api/agent/fetch-content
 * Fetches paper web content server-side (no CORS issues) and returns it to the browser.
 * Body: { title, url? }
 */
router.post('/fetch-content', async (req, res) => {
  const { title, url } = req.body || {};
  if (!title) return res.status(400).json({ error: 'title required' });

  let targetUrl = url && url.trim().startsWith('http') ? url.trim() : null;
  let fetchedContent = null;

  if (!targetUrl) {
    try { targetUrl = await resolveTitleToUrl(title.trim()); } catch (_) {}
    if (!targetUrl) {
      targetUrl = `https://scholar.google.com/scholar?q=${encodeURIComponent(title.trim())}`;
    }
  }

  try {
    fetchedContent = await fetchWebContent(targetUrl, title.trim());
  } catch (e) {
    console.log(`[FETCH-CONTENT] Failed: ${e.message}`);
  }

  if (!fetchedContent) {
    fetchedContent = `Paper Title: ${title.trim()}\n(Could not fetch paper content — evaluation based on title only.)`;
  }

  return res.json({ targetUrl, fetchedContent });
});

/**
 * POST /api/agent/store-result
 * Browser calls AgentRouter directly, then sends the result here to persist in DB.
 * Body: { agentId, candidate, judgment, post? }
 */
router.post('/store-result', async (req, res) => {
  const { agentId: reqAgentId, candidate, judgment, post } = req.body || {};
  const agentId = reqAgentId || config.PERSONA.id;
  const db = getDb();
  const now = new Date().toISOString();

  try {
    // Store rejection if rejected
    if (judgment && judgment.verdict === 'reject' && candidate) {
      const rejId = `rej_${Date.now()}_${Math.random().toString(36).substr(2, 6)}`;
      try {
        db.prepare(`
          INSERT INTO rejected_topics (id, agent_id, title, url, reason, score, scored_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(rejId, agentId, candidate.title || '', candidate.url || '', judgment.reason || '', Math.round(judgment.score || 0), now);
      } catch (dbErr) {
        console.error(`[STORE-RESULT DB] rejection insert failed: ${dbErr.message}`);
      }
    }

    // Store post if provided
    if (post && judgment && judgment.verdict === 'accept') {
      const { v4: uuidv4 } = require('uuid');
      const postId = post.id || uuidv4();

      // Ensure agent exists
      db.prepare(`
        INSERT OR IGNORE INTO agents (id, name, domain, voice_notes, created_at)
        VALUES (?, ?, ?, ?, ?)
      `).run(agentId, config.PERSONA.name, config.PERSONA.domain, config.PERSONA.voiceNotes, now);

      db.prepare(`
        INSERT OR IGNORE INTO posts (id, agent_id, created_at, text, rationale, sources_json, topic_tags_json, is_mock)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        postId, agentId, now,
        post.text || '',
        post.rationale || judgment.reason || '',
        JSON.stringify(post.sources || [candidate?.url || '']),
        JSON.stringify(post.topicTags || judgment.topicTags || []),
        0
      );
      console.log(`[STORE-RESULT] Stored post: ${postId}`);
    }

    return res.json({ success: true });
  } catch (err) {
    console.error(`[STORE-RESULT ERROR] ${err.message}`);
    return res.status(500).json({ error: err.message });
  }
});

/**
 * GET /api/agent/cron
 * Called by Vercel Cron every 30 minutes (replaces in-process node-cron on serverless).
 * Protected by CRON_SECRET env var when set.
 */
router.get('/cron', async (req, res) => {
  const secret = process.env.CRON_SECRET;
  if (secret && req.headers.authorization !== `Bearer ${secret}`) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  console.log('[CRON] Vercel cron tick received.');
  try {
    const db = getDb();
    const agents = db.prepare('SELECT id FROM agents').all();
    const results = [];
    for (const agent of agents) {
      console.log(`[CRON] Running scheduled cycle for agent: ${agent.id}`);
      const outcome = await runCycle(agent.id);
      results.push({ agentId: agent.id, outcome });
    }
    return res.json({ status: 'completed', results });
  } catch (err) {
    console.error(`[CRON ERROR] ${err.message}`);
    return res.status(500).json({ error: err.message });
  }
});

module.exports = router;

