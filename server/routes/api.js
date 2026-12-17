'use strict';

const express = require('express');
const router = express.Router();
const { randomUUID } = require('crypto');
const config = require('../config');
const { getDb, logTrace } = require('../db/database');
const { runCycle, startScheduler, getSchedulerState } = require('../pipeline/scheduler');
const { judgeCandidates } = require('../pipeline/judgment');
const { getRollingMemory } = require('../pipeline/memory');
const { generatePost } = require('../pipeline/writer');
const { fetchWebContent, fetchPaperWithReport, resolveTitleToUrl, normalizeArxivUrl } = require('../utils/webFetcher');
const { validateExternalUrl } = require('../utils/urlValidator');
const { corroborateCandidate } = require('../pipeline/corroborator');
const { runBenchmarkSuite } = require('../pipeline/benchmark');
const { getKeyPoolStatus } = require('../utils/llmClient');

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

function safeJsonArray(str) {
  try {
    const parsed = JSON.parse(str || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function mapPostRow(row) {
  return {
    id: row.id,
    createdAt: row.created_at,
    title: row.title || '',
    text: row.text || '',
    rationale: row.rationale || '',
    sources: safeJsonArray(row.sources_json),
    agentId: row.agent_id,
    topicTags: safeJsonArray(row.topic_tags_json),
    isMock: row.is_mock === 1,
    confidence: row.confidence ?? 0.85,
    severity: row.severity || 'high',
    owaspTags: safeJsonArray(row.owasp_tags_json),
    atlasTags: safeJsonArray(row.atlas_tags_json),
    evidenceQuotes: safeJsonArray(row.evidence_quotes_json),
    stackMatches: safeJsonArray(row.stack_matches_json),
    defenses: safeJsonArray(row.defenses_json),
    groundingScore: row.grounding_score ?? 85,
    noveltyScore: row.novelty_score ?? 100,
  };
}

/**
 * GET /api/agent/feed?agentId=<id>
 * Returns { posts: [...] } in reverse chronological order.
 */
router.get('/feed', (req, res) => {
  const db = getDb();
  const agentId = req.query.agentId || config.PERSONA.id;

  try {
    const rows = db.prepare(`
      SELECT *
      FROM posts
      WHERE agent_id = ?
      ORDER BY created_at DESC
    `).all(agentId);

    const posts = rows.map(mapPostRow);
    return res.json({ posts });
  } catch (err) {
    console.error(`[API ERROR] /feed failed: ${err.message}`);
    return res.status(500).json({ error: err.message });
  }
});

function buildAnalytics(posts, rejections, db, agentId) {
  const owaspCounts = {};
  const atlasCounts = {};
  const severityCounts = { critical: 0, high: 0, medium: 0, low: 0 };
  const sourceCounts = {};
  const stackCounts = {};

  for (const p of posts) {
    const sev = severityCounts[p.severity] != null ? p.severity : 'medium';
    severityCounts[sev]++;

    for (const o of (p.owaspTags || [])) owaspCounts[o] = (owaspCounts[o] || 0) + 1;
    for (const a of (p.atlasTags || [])) atlasCounts[a] = (atlasCounts[a] || 0) + 1;
    for (const st of (p.stackMatches || [])) stackCounts[st] = (stackCounts[st] || 0) + 1;

    const firstSrc = (p.sources || [])[0] || '';
    let srcLabel = 'Web';
    if (firstSrc.includes('arxiv.org')) srcLabel = 'arXiv';
    else if (firstSrc.includes('github.com/advisories')) srcLabel = 'GHSA';
    else if (firstSrc.includes('github.com')) srcLabel = 'GitHub';
    else if (firstSrc.includes('nvd.nist.gov')) srcLabel = 'NVD-CVE';
    else if (firstSrc.includes('trailofbits')) srcLabel = 'TrailOfBits';
    else if (firstSrc.includes('ycombinator')) srcLabel = 'HackerNews';
    sourceCounts[srcLabel] = (sourceCounts[srcLabel] || 0) + 1;
  }

  const totalEvaluated = posts.length + rejections.length;
  const acceptanceRate = totalEvaluated > 0 ? Math.round((posts.length / totalEvaluated) * 100) : 0;

  const dayAgoIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const analyzed24h =
    posts.filter(p => (p.createdAt || '') >= dayAgoIso).length +
    rejections.filter(r => (r.scored_at || '') >= dayAgoIso).length;

  let tokensTotal = 0;
  let costUsd = 0;
  try {
    const tok = db.prepare(`
      SELECT SUM(prompt_tokens + completion_tokens) as total_tok, SUM(cost_usd) as total_cost
      FROM token_usage WHERE agent_id = ?
    `).get(agentId);
    tokensTotal = tok?.total_tok || 0;
    costUsd = Math.round((tok?.total_cost || 0) * 10000) / 10000;
  } catch (_e) {}

  return {
    acceptanceRate,
    analyzed24h,
    tokensTotal,
    costUsd,
    severityCounts,
    owaspCounts,
    atlasCounts,
    sourceCounts,
    stackCounts,
  };
}

/**
 * Helper: collect posts, rejections, stats, execution traces, and analytics in one snapshot.
 */
function getAgentSnapshot(db, agentId) {
  const state = getSchedulerState();

  const postRows = db.prepare(`
    SELECT *
    FROM posts
    WHERE agent_id = ?
    ORDER BY created_at DESC
  `).all(agentId);

  const posts = postRows.map(mapPostRow);

  const rejections = db.prepare(`
    SELECT id, title, url, reason, score, scored_at
    FROM rejected_topics
    WHERE agent_id = ?
    ORDER BY scored_at DESC
    LIMIT 30
  `).all(agentId);

  const traces = db.prepare(`
    SELECT id, run_id, step, status, detail, duration_ms, tokens_used, cost_usd, created_at
    FROM execution_logs
    WHERE agent_id = ?
    ORDER BY created_at DESC
    LIMIT 25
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

  const analytics = buildAnalytics(posts, rejections, db, agentId);

  return {
    posts,
    rejections,
    traces,
    analytics,
    stats: {
      total_posts: counts ? (counts.total || 0) : 0,
      real_llm_posts: counts ? (counts.real_posts || 0) : 0,
      mock_posts: counts ? (counts.mock_posts || 0) : 0,
      total_rejected: rejCount ? (rejCount.total || 0) : 0,
      scheduler_status: state.schedulerStatus,
      last_cycle_at: state.lastCycleAt,
      last_cycle_result: state.lastCycleResult,
      is_cycle_running: state.isCycleRunning,
      analyzed_24h: analytics.analyzed24h,
      acceptance_rate: analytics.acceptanceRate,
      tokens_total: analytics.tokensTotal,
      cost_usd: analytics.costUsd,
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
  if (targetUrl) {
    const check = await validateExternalUrl(targetUrl);
    if (!check.valid) {
      return res.status(400).json({ error: `Invalid or blocked URL: ${check.reason}` });
    }
  }
  let webContent = '';
  let sourceReport = null;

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

  // Always fetch canonical web content + truthful Source Retrieval Report whenever we have a URL
  let retriedRetrieval = false;
  if (targetUrl) {
    console.log(`[SIMULATE] Fetching canonical content & full-text report from: ${targetUrl}`);
    const fetched = await fetchPaperWithReport(targetUrl, userTitle).catch(e => {
      console.log(`[SIMULATE] Paper report fetch failed: ${e.message}`);
      return null;
    });
    if (fetched) {
      webContent = fetched.content || '';
      sourceReport = fetched.sourceReport || null;
    }
  }

  // Low-confidence recovery: retry retrieval via title resolution/database search when URL retrieval was empty or sparse
  if ((!webContent || webContent.trim().length < 120) && userTitle) {
    retriedRetrieval = true;
    logTrace(agentId, `sim_retry_${Date.now().toString(36)}`, 'RETRY_RETRIEVAL', 'warn', `Sparse initial retrieval for "${userTitle.slice(0, 60)}" — retrying academic metadata search.`);
    try {
      const altUrl = await resolveTitleToUrl(userTitle);
      if (altUrl && normalizeArxivUrl(altUrl) !== targetUrl) {
        const cleanAlt = normalizeArxivUrl(altUrl);
        const checkAlt = await validateExternalUrl(cleanAlt);
        if (checkAlt.valid) {
          const retryRes = await fetchPaperWithReport(cleanAlt, userTitle);
          if (retryRes && retryRes.content && retryRes.content.length > webContent.length) {
            targetUrl = cleanAlt;
            webContent = retryRes.content;
            sourceReport = retryRes.sourceReport;
          }
        }
      } else if (!webContent) {
        const fallbackMeta = await fetchWebContent('', userTitle).catch(() => '');
        if (fallbackMeta && fallbackMeta.length > 60) {
          webContent = fallbackMeta;
        }
      }
    } catch (_e) {}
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

  const runId = `sim_${Date.now().toString(36)}`;
  try {
    const judgmentResponse = await judgeCandidates([candidate], agentId, runId);

    if (!judgmentResponse.success) {
      return res.status(500).json({ error: judgmentResponse.error || 'Judgment failed.' });
    }

    const judgment = judgmentResponse.judgments[0];
    if (!judgment) {
      return res.status(500).json({ error: 'No judgment returned.' });
    }

    // Finalize truthful Source Retrieval Report reflecting only sections actually extracted AND analyzed by LLM
    const sentPromptBody = fetchedContent.substring(0, 5500);
    const hasSectionTags = /\[SECTION:/i.test(sentPromptBody);
    const finalizedSourceReport = sourceReport
      ? {
          fullTextStatus: sourceReport.fullTextStatus,
          pagesRetrieved: sourceReport.pagesRetrieved,
          pagesTotal: sourceReport.pagesTotal,
          pagesDisplay: sourceReport.pagesDisplay,
          sections: hasSectionTags
            ? {
                abstract: sourceReport.extractedSections?.abstract && sentPromptBody.includes('[SECTION: ABSTRACT]') ? 'Analyzed' : (userSnippet ? 'Analyzed' : 'Not found'),
                relatedWork: sourceReport.extractedSections?.relatedWork && sentPromptBody.includes('[SECTION: RELATED WORK]') ? 'Analyzed' : 'Not found',
                methodology: sourceReport.extractedSections?.methodology && sentPromptBody.includes('[SECTION: MAIN METHODOLOGY]') ? 'Analyzed' : 'Not found',
                empiricalResults: sourceReport.extractedSections?.empiricalResults && sentPromptBody.includes('[SECTION: EMPIRICAL RESULTS]') ? 'Analyzed' : 'Not found',
                appendix: sourceReport.extractedSections?.appendix && sentPromptBody.includes('[SECTION: APPENDIX]') ? 'Analyzed' : 'Not found',
              }
            : {
                abstract: sourceReport.extractedSections?.abstract || userSnippet ? 'Analyzed' : 'Not found',
                relatedWork: sourceReport.extractedSections?.relatedWork ? 'Analyzed' : 'Not found',
                methodology: sourceReport.extractedSections?.methodology ? 'Analyzed' : 'Not found',
                empiricalResults: sourceReport.extractedSections?.empiricalResults ? 'Analyzed' : 'Not found',
                appendix: sourceReport.extractedSections?.appendix ? 'Analyzed' : 'Not found',
              },
          sourceVerification: sourceReport.sourceVerification,
          doi: sourceReport.doi || null,
          pdfUrl: sourceReport.pdfUrl || null,
        }
      : {
          fullTextStatus: userSnippet ? 'Abstract only (User input)' : 'Failed',
          pagesRetrieved: 0,
          pagesTotal: 0,
          pagesDisplay: userSnippet ? 'User text' : 'N/A',
          sections: {
            abstract: userSnippet ? 'Analyzed' : 'Not found',
            relatedWork: 'Not found',
            methodology: 'Not found',
            empiricalResults: 'Not found',
            appendix: 'Not found',
          },
          sourceVerification: userSnippet ? 'User provided' : 'Title-only (Unverified)',
          doi: null,
          pdfUrl: null,
        };

    const corrob = await corroborateCandidate(candidate, agentId);
    let post = null;
    if (judgment.verdict === 'accept') {
      const memory = getRollingMemory(agentId);
      const writeResult = await generatePost(candidate, memory, agentId, {
        runId,
        judgment,
        extraSources: corrob.extraSources,
        corroborationNotes: corrob.corroborationNotes,
        noveltyScore: corrob.noveltyScore,
      });
      if (writeResult.success) post = writeResult.post;
    }

    const db = getDb();
    return res.json({
      verdict: judgment.verdict,
      needsReview: Boolean(judgment.needsReview),
      researchType: judgment.researchType || 'attack',
      adaptiveWeights: judgment.adaptiveWeights || null,
      score: typeof judgment.final_score === 'number' ? judgment.final_score : judgment.score,
      severity: judgment.severity || 'medium',
      confidence: judgment.confidence ?? 0.85,
      citationAccuracy: judgment.citationAccuracy ?? 100,
      owaspTags: judgment.owaspTags || [],
      atlasTags: judgment.atlasTags || [],
      affectedStack: judgment.affectedStack || [],
      evidenceQuotes: judgment.evidenceQuotes || [],
      noveltyScore: corrob.noveltyScore,
      isDuplicate: Boolean(corrob.isDuplicate),
      duplicateOf: corrob.duplicateOf || null,
      relatedDiscoveries: corrob.relatedDiscoveries || [],
      corroborationNotes: corrob.corroborationNotes,
      criteria: judgment.criteria || null,
      reason: judgment.reason || 'No reason returned.',
      topicTags: judgment.topicTags || [],
      resolvedTitle: canonicalTitle,
      resolvedUrl: targetUrl,
      sourceReport: { ...finalizedSourceReport, retriedRetrieval },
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
 * Helper to resolve a single paper input ({ title?, url? }) into a candidate object.
 */
async function resolvePaperInput(input) {
  let uTitle = (input?.title || '').trim();
  let rUrl = (input?.url || '').trim();
  if (!rUrl && /^https?:\/\//i.test(uTitle)) {
    rUrl = uTitle;
    uTitle = '';
  }
  let targetUrl = rUrl && /^https?:\/\//i.test(rUrl) ? normalizeArxivUrl(rUrl) : null;
  if (targetUrl) {
    const check = await validateExternalUrl(targetUrl);
    if (!check.valid) throw new Error(`Blocked URL (${check.reason})`);
  }
  if (!targetUrl && uTitle) {
    try {
      const resolved = await resolveTitleToUrl(uTitle);
      if (resolved) targetUrl = normalizeArxivUrl(resolved);
    } catch (_e) {}
  }
  let content = '';
  if (targetUrl) {
    content = (await fetchWebContent(targetUrl, uTitle).catch(() => '')) || '';
  }
  const canonicalTitle = extractCanonicalTitle(content, uTitle || targetUrl);
  return {
    title: canonicalTitle,
    url: targetUrl || '',
    snippet: '',
    source: 'Compare',
    publishedAt: new Date().toISOString(),
    fetchedContent: content || `Paper Title: ${canonicalTitle}`,
  };
}

/**
 * POST /api/agent/compare (Sable Compare)
 * Compares 2 papers/URLs side-by-side using the 4-criteria matrix + OWASP/ATLAS + novelty.
 */
router.post('/compare', async (req, res) => {
  const { paperA, paperB, agentId: reqAgentId } = req.body || {};
  const agentId = req.query.agentId || reqAgentId || config.PERSONA.id;
  if ((!paperA?.title && !paperA?.url) || (!paperB?.title && !paperB?.url)) {
    return res.status(400).json({ error: 'Provide both Paper A and Paper B (title or URL).' });
  }

  try {
    const [candA, candB] = await Promise.all([resolvePaperInput(paperA), resolvePaperInput(paperB)]);
    const runId = `cmp_${Date.now().toString(36)}`;
    const jResp = await judgeCandidates([candA, candB], agentId, runId);
    if (!jResp.success) {
      return res.status(500).json({ error: jResp.error || 'Comparison failed.' });
    }
    const [jA, jB] = jResp.judgments;
    const scoreA = jA?.score ?? 0;
    const scoreB = jB?.score ?? 0;
    const winner = Math.abs(scoreA - scoreB) < 0.2 ? 'tie' : (scoreA > scoreB ? 'A' : 'B');

    logTrace(agentId, runId, 'COMPARE', 'ok', `Compared "${candA.title.slice(0, 35)}" (${scoreA}) vs "${candB.title.slice(0, 35)}" (${scoreB}) -> winner: ${winner}`);

    return res.json({
      winner,
      paperA: { ...jA, title: candA.title, url: candA.url },
      paperB: { ...jB, title: candB.title, url: candB.url },
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/agent/benchmark (Sable Lab Evaluation Benchmark)
 * Evaluates precision, recall, F1, and indirect prompt-injection resistance on 8 curated cases.
 */
router.post('/benchmark', async (req, res) => {
  const agentId = req.query.agentId || (req.body || {}).agentId || config.PERSONA.id;
  try {
    const report = await runBenchmarkSuite(agentId);
    if (!report.success) return res.status(500).json({ error: report.error });
    logTrace(
      agentId,
      `bench_${Date.now().toString(36)}`,
      'BENCHMARK',
      'ok',
      `Precision ${report.metrics.precision}%, Recall ${report.metrics.recall}%, F1 ${report.metrics.f1}%, Injection Defense ${report.metrics.injectionDefenseRate}%`,
      report.durationMs
    );
    return res.json(report);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

/**
 * GET /api/agent/analytics?agentId=<id>
 */
router.get('/analytics', (req, res) => {
  const db = getDb();
  const agentId = req.query.agentId || config.PERSONA.id;
  try {
    const snap = getAgentSnapshot(db, agentId);
    return res.json({ analytics: snap.analytics, traces: snap.traces });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

/**
 * GET /api/agent/graph?agentId=<id>
 * Returns security knowledge graph nodes + provenance-backed edges (every edge cites evidence & source URL).
 */
router.get('/graph', (req, res) => {
  const db = getDb();
  const agentId = req.query.agentId || config.PERSONA.id;
  try {
    const snap = getAgentSnapshot(db, agentId);
    const posts = (snap.posts || []).slice(0, 6);
    const nodes = [];
    const edges = [];

    const briefNodes = posts.map((p, i) => ({
      id: `p_${i}`,
      type: 'brief',
      label: (p.title || p.text || 'Brief').slice(0, 26),
      fullTitle: p.title || p.text || 'Security Brief',
      url: (p.sources || [])[0] || '',
      evidence: (p.evidenceQuotes || [])[0] || p.rationale || p.text.slice(0, 140),
    }));
    nodes.push(...briefNodes);

    const threatSet = Array.from(new Set(posts.flatMap(p => (p.owaspTags && p.owaspTags.length) ? p.owaspTags : ['AI Security']))).slice(0, 5);
    const stackSet = Array.from(new Set(posts.flatMap(p => (p.stackMatches && p.stackMatches.length) ? p.stackMatches : ['LLM Systems']))).slice(0, 5);

    const threatNodes = threatSet.map((t, i) => ({ id: `t_${i}`, type: 'threat', label: t, query: t.split(':')[0] }));
    const stackNodes = stackSet.map((s, i) => ({ id: `s_${i}`, type: 'stack', label: s, query: s.split(' ')[0] }));
    nodes.push(...threatNodes, ...stackNodes);

    posts.forEach((p, idx) => {
      const bId = `p_${idx}`;
      const srcUrl = (p.sources || [])[0] || '';
      const srcTitle = p.title || p.text.slice(0, 65);
      const quote = (p.evidenceQuotes || [])[0] || p.rationale || p.text.slice(0, 140);
      const pThreats = (p.owaspTags && p.owaspTags.length) ? p.owaspTags : ['AI Security'];
      const pStacks = (p.stackMatches && p.stackMatches.length) ? p.stackMatches : ['LLM Systems'];

      for (const t of pThreats) {
        const tNode = threatNodes.find(x => x.label === t);
        if (!tNode) continue;
        edges.push({
          id: `e_${bId}_${tNode.id}`,
          from: bId,
          to: tNode.id,
          relation: 'CLASSIFIED_UNDER',
          evidence: quote,
          sourceTitle: srcTitle,
          sourceUrl: srcUrl,
        });
        for (const s of pStacks) {
          const sNode = stackNodes.find(x => x.label === s);
          if (!sNode) continue;
          edges.push({
            id: `e_${tNode.id}_${sNode.id}_${idx}`,
            from: tNode.id,
            to: sNode.id,
            relation: 'AFFECTS_STACK',
            evidence: `${s} referenced in "${srcTitle.slice(0, 48)}": "${quote.slice(0, 100)}"`,
            sourceTitle: srcTitle,
            sourceUrl: srcUrl,
          });
        }
      }
    });

    return res.json({ nodes, edges });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});


/**
 * GET /api/agent/list
 */
router.get('/keys-status', (_req, res) => {
  return res.json(getKeyPoolStatus());
});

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
    const check = await validateExternalUrl(targetUrl);
    if (!check.valid) {
      return res.status(400).json({ error: `Blocked URL: ${check.reason}` });
    }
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

