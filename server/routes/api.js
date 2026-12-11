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
const { fetchWebContent, resolveTitleToUrl, normalizeArxivUrl } = require('../utils/webFetcher');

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
 * Helper: collect posts, rejections, and stats for an agent in one snapshot
 * (avoids Vercel multi-container split-brain across parallel GET requests).
 */
function getAgentSnapshot(db, agentId) {
  const state = getSchedulerState();

  const postRows = db.prepare(`
    SELECT id, agent_id, created_at, text, rationale, sources_json, topic_tags_json, is_mock
    FROM posts
    WHERE agent_id = ?
    ORDER BY created_at DESC
  `).all(agentId);

  const posts = postRows.map(row => {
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
      agentId: row.agent_id,
      topicTags,
      isMock: row.is_mock === 1,
    };
  });

  const rejections = db.prepare(`
    SELECT id, title, url, reason, score, scored_at
    FROM rejected_topics
    WHERE agent_id = ?
    ORDER BY scored_at DESC
    LIMIT 30
  `).all(agentId);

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

  return {
    posts,
    rejections,
    stats: {
      total_posts: counts ? (counts.total || 0) : 0,
      real_llm_posts: counts ? (counts.real_posts || 0) : 0,
      mock_posts: counts ? (counts.mock_posts || 0) : 0,
      total_rejected: rejCount ? (rejCount.total || 0) : 0,
      scheduler_status: state.schedulerStatus,
      last_cycle_at: state.lastCycleAt,
      last_cycle_result: state.lastCycleResult,
      is_cycle_running: state.isCycleRunning,
    },
  };
}

/**
 * GET /api/agent/state?agentId=<id>
 * Unified snapshot returning { posts, rejections, stats } in a single call.
 */
router.get('/state', (req, res) => {
  const db = getDb();
  const agentId = req.query.agentId || config.PERSONA.id;
  try {
    return res.json(getAgentSnapshot(db, agentId));
  } catch (err) {
    console.error(`[API ERROR] /state failed: ${err.message}`);
    return res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/agent/tick
 * Triggers one autonomous pipeline cycle with cooldown guard to avoid burning tokens.
 * Pass ?force=true (manual Scan Now button) to bypass the 5-minute auto cooldown (still keeps 30s burst guard).
 */
router.post('/tick', async (req, res) => {
  const agentId = req.query.agentId || (req.body || {}).agentId || config.PERSONA.id;
  const force = req.query.force === 'true' || (req.body || {}).force === true;
  const state = getSchedulerState();
  const db = getDb();

  if (state.isCycleRunning) {
    console.log('[API] /tick request rejected: cycle already running.');
    return res.json({ status: 'skipped', reason: 'cycle_already_in_progress', snapshot: getAgentSnapshot(db, agentId) });
  }

  if (state.lastCycleAt) {
    const elapsedMs = Date.now() - new Date(state.lastCycleAt).getTime();
    const cooldownMs = force ? 30_000 : 5 * 60_000;
    if (elapsedMs >= 0 && elapsedMs < cooldownMs) {
      const waitSec = Math.ceil((cooldownMs - elapsedMs) / 1000);
      console.log(`[API] /tick skipped due to cooldown (${waitSec}s remaining, force=${force}).`);
      return res.json({ status: 'skipped', reason: 'cooldown_active', retryAfterSec: waitSec, snapshot: getAgentSnapshot(db, agentId) });
    }
  }

  try {
    console.log('[API] /tick manually triggering runCycle...');
    const outcome = await runCycle(agentId);
    return res.json({ status: 'completed', outcome, snapshot: getAgentSnapshot(db, agentId) });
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

function extractCanonicalTitle(content, fallbackTitle) {
  if (content) {
    const m = content.match(/^(?:Paper Title|Title|GitHub Repository|Advisory):\s*(.+)$/im);
    if (m && m[1]) {
      const cleaned = m[1].replace(/^Title:\s*/i, '').trim();
      if (cleaned.length > 3 && !/^https?:\/\//i.test(cleaned)) return cleaned;
    }
  }
  return fallbackTitle || '';
}

function snippetMatchesContent(snippet, content) {
  if (!snippet || !content) return false;
  const norm = s => s.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
  const ns = norm(snippet);
  const nc = norm(content);
  if (!ns || !nc) return false;
  if (nc.includes(ns.slice(0, Math.min(80, ns.length)))) return true;
  const words = ns.split(' ').filter(w => w.length > 4);
  if (words.length === 0) return true;
  const hits = words.filter(w => nc.includes(w)).length;
  return (hits / words.length) >= 0.55;
}

/**
 * POST /api/agent/simulate
 * Handles all input combinations consistently:
 *  1. URL only               — fetches paper, extracts canonical title + content
 *  2. Title only             — resolves canonical URL, fetches paper content
 *  3. Title + URL            — normalizes URL, fetches canonical paper content
 *  4. Title + URL + Abstract — normalizes & fetches paper content; avoids duplicate abstract skew
 */
router.post('/simulate', async (req, res) => {
  const rawBody = req.body || {};
  let userTitle = (rawBody.title || '').trim();
  let rawUrl = (rawBody.url || '').trim();
  const userSnippet = (rawBody.snippet || '').trim();

  // Handle user pasting a URL into the Title box when URL box is empty
  if (!rawUrl && /^https?:\/\//i.test(userTitle)) {
    rawUrl = userTitle;
    userTitle = '';
  }

  if (!userTitle && !rawUrl) {
    return res.status(400).json({ error: 'Provide at least a Paper Title or a Direct URL.' });
  }

  const agentId = req.query.agentId || rawBody.agentId || config.PERSONA.id;
  let targetUrl = rawUrl && /^https?:\/\//i.test(rawUrl) ? normalizeArxivUrl(rawUrl) : null;
  let webContent = '';

  // Resolve URL from title if only title was supplied
  if (!targetUrl && userTitle) {
    console.log(`[SIMULATE] Resolving title via OpenAlex/Semantic Scholar: "${userTitle}"`);
    try {
      const resolved = await resolveTitleToUrl(userTitle);
      if (resolved) targetUrl = normalizeArxivUrl(resolved);
    } catch (e) {
      console.log(`[SIMULATE] Title resolution error: ${e.message}`);
    }
  }

  // Always fetch canonical web content whenever we have a URL
  if (targetUrl) {
    console.log(`[SIMULATE] Fetching canonical content from: ${targetUrl}`);
    webContent = (await fetchWebContent(targetUrl, userTitle).catch(e => {
      console.log(`[SIMULATE] Web fetch failed: ${e.message}`);
      return '';
    })) || '';
  }

  const canonicalTitle = extractCanonicalTitle(webContent, userTitle || targetUrl);

  // Build canonical evaluation context so URL-only, Title+URL, and Title+URL+Abstract produce consistent input
  let fetchedContent = '';
  let effectiveSnippet = '';

  if (webContent && webContent.trim().length > 60) {
    fetchedContent = webContent.trim();
    // Only append userSnippet if it adds genuinely new/custom information not already in the fetched abstract
    if (userSnippet && !snippetMatchesContent(userSnippet, fetchedContent)) {
      fetchedContent += `\nAdditional Abstract Context: ${userSnippet}`;
      effectiveSnippet = userSnippet;
    }
  } else if (userSnippet) {
    fetchedContent = `Paper Title: ${canonicalTitle}\nAbstract: ${userSnippet}`;
    effectiveSnippet = userSnippet;
  } else {
    if (!targetUrl) {
      targetUrl = `https://scholar.google.com/scholar?q=${encodeURIComponent(canonicalTitle)}`;
    }
    fetchedContent = `Paper Title: ${canonicalTitle}\n(No URL content resolved — evaluation based on title context only.)`;
  }

  const candidate = {
    title: canonicalTitle,
    snippet: effectiveSnippet,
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

    const db = getDb();
    return res.json({
      verdict: judgment.verdict,
      score: typeof judgment.final_score === 'number' ? judgment.final_score : judgment.score,
      criteria: judgment.criteria || null,
      reason: judgment.reason || 'No reason returned.',
      topicTags: judgment.topicTags || [],
      resolvedTitle: canonicalTitle,
      resolvedUrl: targetUrl,
      fetchedContent: fetchedContent ? fetchedContent.substring(0, 500) : null,
      post: post || null,
      snapshot: getAgentSnapshot(db, agentId),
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
 * Returns the Gemini API key to the browser so it can call Gemini directly.
 */
router.get('/api-key', (req, res) => {
  return res.json({
    key: process.env.GEMINI_API_KEY || config.GEMINI_API_KEY || '',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    model: process.env.GEMINI_MODEL || config.GEMINI_MODEL || 'gemini-3.6-flash',
  });
});

/**
 * POST /api/agent/fetch-content
 * Fetches paper web content server-side (no CORS issues) and returns it to the browser.
 * Body: { title, url? }
 *
 * Priority:
 *  1. User-provided URL → direct scrape
 *  2. Title → resolve via OpenAlex/Semantic Scholar → scrape
 *  3. Title → Semantic Scholar API (returns real abstract, no scraping)
 *  4. Title-only fallback (never Google Scholar — it returns UI garbage)
 */
router.post('/fetch-content', async (req, res) => {
  const { title, url } = req.body || {};
  if (!title) return res.status(400).json({ error: 'title required' });

  const axios = require('axios');
  let targetUrl = url && url.trim().startsWith('http') ? url.trim() : null;
  let fetchedContent = null;

  // PATH 1 & 2: URL provided OR resolve title → scrape
  if (!targetUrl) {
    try { targetUrl = await resolveTitleToUrl(title.trim()); } catch (_) {}
  }

  if (targetUrl) {
    try {
      fetchedContent = await fetchWebContent(targetUrl, title.trim());
      // Discard if we got Google Scholar / search engine UI garbage
      if (fetchedContent && /google scholar|scholar\.google|search results|sign in|enable javascript/i.test(fetchedContent.substring(0, 500))) {
        console.log('[FETCH-CONTENT] Discarding Google Scholar / search page scrape.');
        fetchedContent = null;
      }
    } catch (e) {
      console.log(`[FETCH-CONTENT] URL scrape failed: ${e.message}`);
    }
  }

  // PATH 3: Semantic Scholar API — returns real title + abstract without scraping
  if (!fetchedContent) {
    try {
      const s2Url = `https://api.semanticscholar.org/graph/v1/paper/search?query=${encodeURIComponent(title.trim())}&limit=1&fields=title,abstract,authors,year,venue,externalIds`;
      const s2Resp = await axios.get(s2Url, { timeout: 7000, headers: { 'User-Agent': 'Sable-Bot/1.0' } });
      const paper = s2Resp.data?.data?.[0];
      if (paper && paper.title) {
        const authors = (paper.authors || []).slice(0, 5).map(a => a.name).join(', ');
        const lines = [
          `Paper Title: ${paper.title}`,
          authors ? `Authors: ${authors}` : '',
          paper.year ? `Year: ${paper.year}` : '',
          paper.venue ? `Venue: ${paper.venue}` : '',
          paper.abstract ? `Abstract: ${paper.abstract}` : '',
        ].filter(Boolean);
        if (lines.length > 1) {
          fetchedContent = lines.join('\n');
          if (!targetUrl && paper.externalIds?.ArXiv) {
            targetUrl = `https://arxiv.org/abs/${paper.externalIds.ArXiv}`;
          }
          console.log(`[FETCH-CONTENT] Semantic Scholar API returned ${fetchedContent.length} chars.`);
        }
      }
    } catch (e) {
      console.log(`[FETCH-CONTENT] Semantic Scholar API failed: ${e.message}`);
    }
  }

  // PATH 4: Title-only fallback — never use Google Scholar
  if (!fetchedContent) {
    fetchedContent = `Paper Title: ${title.trim()}\n(No full content available — evaluate based on title and domain knowledge.)`;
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

