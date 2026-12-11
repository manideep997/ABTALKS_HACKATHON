'use strict';

const cron = require('node-cron');
const config = require('../config');
const { getDb, logTrace } = require('../db/database');
const { discover, markTopicsSeen } = require('./discovery');
const { judgeCandidates } = require('./judgment');
const { getRollingMemory } = require('./memory');
const { generatePost } = require('./writer');
const { fetchWebContent } = require('../utils/webFetcher');
const { corroborateCandidate } = require('./corroborator');

let isCycleRunning = false;
let schedulerStatus = 'running';
let lastCycleAt = null;
let lastCycleResult = null;
let cronJob = null;

if (!config.ALLOW_MOCK_MODE && (!config.OPENROUTER_API_KEY || config.OPENROUTER_API_KEY.includes('placeholder'))) {
  schedulerStatus = 'blocked_no_key';
}

async function runCycle(agentId = 'sable') {
  if (isCycleRunning) {
    console.log('[SCHEDULER] Cycle skipped: another execution is currently in progress.');
    return { success: false, result: 'skipped_concurrency' };
  }

  isCycleRunning = true;
  lastCycleAt = new Date().toISOString();
  const runId = `run_${Date.now().toString(36)}`;

  if (!config.ALLOW_MOCK_MODE && (!config.OPENROUTER_API_KEY || config.OPENROUTER_API_KEY.includes('placeholder'))) {
    schedulerStatus = 'blocked_no_key';
    lastCycleResult = 'skipped_blocked';
    isCycleRunning = false;
    return { success: false, result: 'skipped_blocked' };
  }

  if (schedulerStatus === 'blocked_no_key') schedulerStatus = 'running';

  console.log(`[SCHEDULER] Starting cycle ${runId} at ${lastCycleAt} for agent "${agentId}"...`);
  const tStart = Date.now();

  try {
    // 1. Discover candidates across 6 security feeds
    const tDisc = Date.now();
    const candidates = await discover(agentId);
    logTrace(agentId, runId, 'DISCOVER', 'ok', `Found ${candidates.length} fresh unseen candidate(s) across feeds.`, Date.now() - tDisc);

    if (!candidates || candidates.length === 0) {
      lastCycleResult = 'skipped_no_candidates';
      isCycleRunning = false;
      return { success: true, result: 'skipped_no_candidates' };
    }

    // 2. Enrich top 3 candidates only when snippet is short (< 280 chars)
    const tEnrich = Date.now();
    const batch = candidates.slice(0, 3);
    let enrichedCount = 0;
    await Promise.allSettled(
      batch.map(async (c) => {
        if (c.snippet && c.snippet.trim().length >= 280) return;
        try {
          const content = await Promise.race([
            fetchWebContent(c.url, c.title),
            new Promise((resolve) => setTimeout(() => resolve(''), 4500)),
          ]);
          if (content && content.trim().length > 60) {
            c.fetchedContent = content.trim();
            enrichedCount++;
          }
        } catch (_e) {}
      })
    );
    logTrace(agentId, runId, 'ENRICH', 'ok', `Selected batch of ${batch.length}; fetched deep content for ${enrichedCount} short-snippet item(s).`, Date.now() - tEnrich);

    // 3. Editorial Judgment (with indirect prompt-injection guard)
    const judgmentResponse = await judgeCandidates(batch, agentId, runId);

    if (!judgmentResponse.success) {
      schedulerStatus = judgmentResponse.rateLimited ? 'rate_limited' : 'error';
      lastCycleResult = judgmentResponse.rateLimited ? 'skipped_rate_limited' : 'failed_error';
      isCycleRunning = false;
      return { success: false, result: lastCycleResult, error: judgmentResponse.error };
    }

    markTopicsSeen(agentId, batch);

    // 4. Select top accepted candidate
    const accepted = judgmentResponse.judgments.filter(j => j.verdict === 'accept');
    if (accepted.length === 0) {
      lastCycleResult = 'rejected_all';
      isCycleRunning = false;
      return { success: true, result: 'rejected_all' };
    }

    accepted.sort((a, b) => b.score - a.score);
    const topJudgment = accepted[0];
    const topCandidate = topJudgment.candidate;

    // 5. 2nd-Hop Corroboration & Novelty Check
    const tCorrob = Date.now();
    const corrob = await corroborateCandidate(topCandidate, agentId);
    logTrace(agentId, runId, 'CORROBORATE', 'ok', `Novelty ${corrob.noveltyScore}%${corrob.extraSources.length ? `; linked PoC: ${corrob.extraSources[0]}` : ''}`, Date.now() - tCorrob);

    // 6. Generate grounded brief + defenses
    const memory = getRollingMemory(agentId);
    const writerResponse = await generatePost(topCandidate, memory, agentId, {
      runId,
      judgment: topJudgment,
      extraSources: corrob.extraSources,
      corroborationNotes: corrob.corroborationNotes,
      noveltyScore: corrob.noveltyScore,
    });

    if (!writerResponse.success) {
      schedulerStatus = writerResponse.rateLimited ? 'rate_limited' : 'error';
      lastCycleResult = writerResponse.rateLimited ? 'skipped_rate_limited' : 'failed_error';
      isCycleRunning = false;
      return { success: false, result: lastCycleResult, error: writerResponse.error };
    }

    schedulerStatus = 'running';
    lastCycleResult = 'posted';
    isCycleRunning = false;
    logTrace(agentId, runId, 'CYCLE_DONE', 'ok', `Cycle complete — published 1 post, logged ${batch.length - accepted.length} rejections.`, Date.now() - tStart);
    return { success: true, result: 'posted', post: writerResponse.post };

  } catch (err) {
    console.error(`[SCHEDULER ERROR] Unexpected pipeline error: ${err.message}`);
    logTrace(agentId, runId, 'CYCLE_ERROR', 'error', err.message, Date.now() - tStart);
    schedulerStatus = 'error';
    lastCycleResult = 'failed_error';
    isCycleRunning = false;
    return { success: false, result: 'failed_error', error: err.message };
  }
}

function startScheduler() {
  if (cronJob) return;
  console.log(`[SCHEDULER] Registering in-process cron job with schedule: ${config.CRON_SCHEDULE}`);
  cronJob = cron.schedule(config.CRON_SCHEDULE, async () => {
    try {
      const db = getDb();
      const agents = db.prepare('SELECT id FROM agents').all();
      for (const agent of agents) {
        await runCycle(agent.id);
      }
    } catch (err) {
      console.error('[SCHEDULER] Background run cycle failed:', err);
    }
  });
}

function stopScheduler() {
  if (cronJob) {
    cronJob.stop();
    cronJob = null;
  }
}

function getSchedulerState() {
  return {
    isCycleRunning,
    schedulerStatus,
    lastCycleAt,
    lastCycleResult,
  };
}

module.exports = {
  runCycle,
  startScheduler,
  stopScheduler,
  getSchedulerState,
};
