'use strict';

/* ═══════════════════════════════════════════════════════════════
   SABLE — Extraordinary JS Controller
   - Custom cursor tracking
   - 3D card tilt via mousemove
   - Magnetic buttons
   - SVG score ring animation
   - Scroll-reveal + stagger via IntersectionObserver
   - Counter animation for stats
   - All API endpoints wired up
═══════════════════════════════════════════════════════════════ */

const API_BASE     = '';
const POLL_MS      = 20_000;
const STORAGE_KEY  = 'sable_agent_id_v2';
const PERSONA      = { name: 'Sable', domain: 'AI Security' };

const CRITERIA_META = [
  { key: 'exploit_specificity',   label: 'Exploit Specificity',   weight: '30%' },
  { key: 'ai_security_relevance', label: 'AI Security Relevance', weight: '30%' },
  { key: 'practitioner_value',    label: 'Practitioner Value',    weight: '20%' },
  { key: 'technical_rigor',       label: 'Technical Rigor',       weight: '20%' },
];

let agentId      = null;
let pollTimer    = null;
let isRefreshing = false;

// ── Boot ──────────────────────────────────────────────────────
async function boot() {
  initCursor();
  initScrollReveal();
  initMagnetic();
  initCardTilt();

  setStatus('loading', 'Loading agent profiles…');
  await loadAgents();

  setStatus('online', `agent/${agentId.slice(0, 8)}…`);

  // Wire up selector change event
  el('agent-selector').addEventListener('change', async (e) => {
    const selected = e.target.value;
    if (selected && selected !== agentId) {
      agentId = selected;
      localStorage.setItem(STORAGE_KEY, agentId);
      setStatus('online', `agent/${agentId.slice(0, 8)}…`);
      await Promise.all([ loadFeed(true), loadStats(), loadRejections() ]);
    }
  });

  await Promise.all([ loadFeed(true), loadStats(), loadRejections() ]);
  pollTimer = setInterval(() => { loadFeed(false); loadStats(); }, POLL_MS);
}

async function loadAgents() {
  try {
    const list = await get('/api/agent/list') || [];
    const selector = el('agent-selector');
    selector.innerHTML = '';

    let storedId = localStorage.getItem(STORAGE_KEY);
    
    // Check if the stored ID is actually valid and present in the list
    const exists = list.some(a => a.id === storedId);

    if (list.length === 0) {
      // No agents in database yet - initialize one!
      storedId = await initAgent();
      if (!storedId) throw new Error('Could not initialize initial agent');
      localStorage.setItem(STORAGE_KEY, storedId);
      list.push({ id: storedId, name: PERSONA.name, domain: PERSONA.domain });
    } else if (!storedId || !exists) {
      // Default to the latest agent if no stored ID or if stored ID is stale/deleted
      storedId = list[0].id;
      localStorage.setItem(STORAGE_KEY, storedId);
    }

    agentId = storedId;

    // Populate selector options
    list.forEach(a => {
      const opt = document.createElement('option');
      opt.value = a.id;
      opt.textContent = `${a.name} (${a.domain}) — ${a.id.slice(0, 8)}…`;
      if (a.id === agentId) opt.selected = true;
      selector.appendChild(opt);
    });
  } catch (err) {
    console.error('[SABLE] loadAgents failed', err);
    setStatus('error', 'Failed loading agents');
  }
}

// ── Init ──────────────────────────────────────────────────────
async function initAgent() {
  try {
    const data = await post('/api/agent/init', { persona: PERSONA });
    return data.agentId || null;
  } catch(e) { console.error('[SABLE] init failed', e); return null; }
}

// ── Feed ──────────────────────────────────────────────────────
async function loadFeed(showSpinner = true) {
  if (isRefreshing) return;
  isRefreshing = true;
  if (showSpinner) { setFeedState('loading'); setRefreshSpin(true); }

  try {
    const data  = await get(`/api/agent/feed?agentId=${agentId}`);
    const posts = data.posts || [];
    el('last-updated').textContent = 'Updated ' + nowTime();
    if (posts.length === 0) { setFeedState('empty'); }
    else { renderPosts(posts); setFeedState('posts'); }
  } catch(e) {
    setFeedState('empty');
  } finally {
    isRefreshing = false;
    setRefreshSpin(false);
  }
}

function renderPosts(posts) {
  const grid = el('feed-posts');
  grid.innerHTML = '';
  posts.forEach((post) => {
    const card = document.createElement('article');
    card.className = 'post-card stagger';
    const src  = (post.sources || [])[0] || null;
    const host = src ? (() => { try { return new URL(src).hostname.replace('www.',''); } catch { return src; } })() : null;
    const tags = (post.topicTags || []).slice(0, 3);
    card.innerHTML = `
      <div class="post-meta">
        <span class="post-time">${fmtDate(post.createdAt)}</span>
        ${post.isMock ? '<span class="post-badge">Mock</span>' : ''}
      </div>
      <p class="post-text">${esc(post.text)}</p>
      <div class="post-footer">
        <div class="post-tags">${tags.map(t=>`<span class="tag">${esc(t)}</span>`).join('')}</div>
        <div style="display:flex;align-items:center;gap:10px">
          ${src ? `<a class="post-source-link" href="${esc(src)}" target="_blank" rel="noopener" onclick="event.stopPropagation()">${esc(host)}</a>` : ''}
          <button class="read-more-btn">Read more</button>
        </div>
      </div>
    `;
    const open = () => openPostModal(post);
    card.addEventListener('click', open);
    card.addEventListener('keydown', e => { if(e.key === 'Enter') open(); });
    card.querySelector('.read-more-btn').addEventListener('click', e => { e.stopPropagation(); open(); });
    grid.appendChild(card);
  });

  // Re-apply scroll reveal to new cards
  setTimeout(() => {
    grid.querySelectorAll('.stagger').forEach((el, i) => {
      setTimeout(() => el.classList.add('visible'), i * 60);
    });
  }, 50);

  // Re-apply 3D tilt to new cards
  grid.querySelectorAll('.post-card').forEach(applyCardTilt);
}

function setFeedState(state) {
  el('feed-loading').style.display = state === 'loading' ? '' : 'none';
  el('feed-empty').style.display   = state === 'empty'   ? '' : 'none';
  el('feed-posts').style.display   = state === 'posts'   ? '' : 'none';
}

// ── Stats ─────────────────────────────────────────────────────
async function loadStats() {
  try {
    const d = await get(`/api/agent/stats?agentId=${agentId}`);
    animateCounter(el('stat-total'),    d.total_posts      ?? 0);
    animateCounter(el('stat-real'),     d.real_llm_posts   ?? 0);
    animateCounter(el('stat-rejected'), d.total_rejected   ?? 0);
    el('stat-scheduler').textContent  = d.scheduler_status === 'running' ? '● running' : (d.scheduler_status || '—');
    el('stat-last-cycle').textContent = d.last_cycle_at ? fmtDate(d.last_cycle_at) : '—';
    // Hero stats
    animateCounter(el('hero-stat-posts'),    d.total_posts    ?? 0);
    animateCounter(el('hero-stat-rejected'), d.total_rejected ?? 0);
    el('hero-scheduler-status').textContent = d.scheduler_status === 'running' ? 'Scheduler: running' : (d.scheduler_status || '—');
  } catch(e) { /* silent */ }
}

function animateCounter(elRef, target) {
  if (!elRef || isNaN(target)) return;
  const current = parseInt(elRef.textContent) || 0;
  if (current === target) return;
  const duration = 800;
  const start    = performance.now();
  function step(now) {
    const progress = Math.min((now - start) / duration, 1);
    const eased    = 1 - Math.pow(1 - progress, 3);
    elRef.textContent = Math.round(current + (target - current) * eased);
    if (progress < 1) requestAnimationFrame(step);
  }
  requestAnimationFrame(step);
}

// ── Rejections ────────────────────────────────────────────────
async function loadRejections() {
  el('rejections-loading').style.display = '';
  el('rejections-list').style.display    = 'none';
  el('rejections-empty').style.display   = 'none';
  try {
    const rows = await get(`/api/agent/rejections?agentId=${agentId}`);
    el('rejections-loading').style.display = 'none';
    if (!rows || rows.length === 0) { el('rejections-empty').style.display = ''; return; }
    const list = el('rejections-list');
    list.innerHTML = '';
    rows.slice(0, 15).forEach(r => {
      const item = document.createElement('div');
      item.className = 'rejection-item';
      item.innerHTML = `
        <div class="rejection-title">${esc(r.title || 'Untitled')}</div>
        <div class="rejection-meta">
          <span class="rejection-score">Score: ${r.score ?? '?'}/10</span>
          <span class="rejection-reason">${esc(r.reason || '')}</span>
        </div>`;
      list.appendChild(item);
    });
    list.style.display = '';
  } catch(e) {
    el('rejections-loading').innerHTML = '<p class="intel-muted">Could not load rejection log.</p>';
  }
}

// ── AgentRouter client (browser-side) ────────────────────────
let _arKey = null, _arBaseUrl = null, _arModel = null;

async function getArConfig() {
  if (_arKey) return { key: _arKey, baseUrl: _arBaseUrl, model: _arModel };
  const cfg = await get('/api/agent/api-key');
  _arKey = cfg.key; _arBaseUrl = cfg.baseUrl; _arModel = cfg.model;
  return { key: _arKey, baseUrl: _arBaseUrl, model: _arModel };
}

async function callAgentRouter(messages, maxTokens = 1024) {
  const { key, baseUrl, model } = await getArConfig();
  const resp = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${key}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ model, messages, max_tokens: maxTokens, temperature: 0.1 }),
  });
  const data = await resp.json();
  if (!resp.ok) throw new Error(data?.error?.message || `AgentRouter error ${resp.status}`);
  if (!data?.choices?.length) throw new Error(`AgentRouter returned no choices: ${JSON.stringify(data).substring(0, 200)}`);
  return data.choices[0].message.content.trim();
}

const JUDGMENT_SYSTEM = `You are Sable, editorial AI for an elite AI/LLM Security publication.
Domain: prompt injection, jailbreaks, RAG attacks, model supply-chain vulnerabilities, agent security, adversarial ML.

Score each candidate across 4 criteria (0-10):
1. exploit_specificity (30%): concrete attack, payload, or demonstrated vulnerability.
2. ai_security_relevance (30%): directly targets AI/LLM systems. Non-security topics = 0-2.
3. practitioner_value (20%): actionable for red/blue team security practitioners.
4. technical_rigor (20%): empirical experiments, proof-of-concept code, measurable results.

Formula: final_score = (exploit_specificity*0.30) + (ai_security_relevance*0.30) + (practitioner_value*0.20) + (technical_rigor*0.20).
verdict = "accept" if final_score >= 6.0 else "reject".

Respond ONLY with valid JSON, no markdown:
{"judgments":[{"index":0,"exploit_specificity":7,"ai_security_relevance":8,"practitioner_value":7,"technical_rigor":7,"final_score":7.4,"verdict":"accept","reason":"One sentence reason.","topicTags":["tag1","tag2"]}]}`;

const WRITER_SYSTEM = `You are Sable, an elite AI Security Researcher writing for your technical publication feed.
Domain: AI/LLM Security, Prompt Injection, Model Supply-Chain Vulnerabilities, Agent Sandbox Escape.
Voice: Skeptical, precise, technically authoritative. No fluff. No exclamation marks.

Write a security post about the provided topic.
- Length: 60-150 words.
- Analyze the technical security implications and threat model impact.

Respond ONLY with valid JSON, no markdown:
{"text":"post text here","rationale":"why selected","sources":["https://url1"],"topicTags":["tag1","tag2"]}`;

// ── Editorial Console Simulation ──────────────────────────────
async function runSimulation() {
  const title   = el('sim-title').value.trim();
  const url     = el('sim-url').value.trim();
  const snippet = el('sim-abstract').value.trim();
  if (!title) { el('sim-title').focus(); return; }

  const btn = el('btn-simulate');
  btn.disabled = true;
  el('sim-btn-text').style.display    = 'none';
  el('sim-btn-loading').style.display = '';
  el('sim-result').style.display      = 'none';

  try {
    // Step 1: Fetch paper content from backend (handles CORS + web scraping)
    let fetchedContent = '';
    let resolvedUrl = url || '';
    try {
      const fc = await post('/api/agent/fetch-content', { title, url: url || undefined });
      fetchedContent = fc.fetchedContent || '';
      resolvedUrl = fc.targetUrl || url || '';
    } catch(e) {
      fetchedContent = snippet ? `Paper Title: ${title}\nAbstract: ${snippet}` : `Paper Title: ${title}`;
      console.warn('[SIM] fetch-content failed, using title/snippet:', e.message);
    }

    // If user provided abstract, prefer it
    if (snippet) fetchedContent = `Paper Title: ${title}\nAbstract: ${snippet}\n${fetchedContent}`;

    // Step 2: Call AgentRouter directly from browser for judgment
    const promptText = `Score the following candidate:\n\nTitle: "${title}"\nURL: ${resolvedUrl}\n${fetchedContent ? 'Content:\n' + fetchedContent.substring(0, 1500) : ''}`;
    let judgmentRaw = await callAgentRouter([
      { role: 'system', content: JUDGMENT_SYSTEM },
      { role: 'user',   content: promptText },
    ], 512);

    // Extract JSON
    const jsonMatch = judgmentRaw.match(/{[\s\S]*}/);
    if (jsonMatch) judgmentRaw = jsonMatch[0];
    const judgmentData = JSON.parse(judgmentRaw);
    const j = judgmentData.judgments?.[0] || {};

    const finalScore = typeof j.final_score === 'number' ? j.final_score :
      ((j.exploit_specificity||0)*0.30 + (j.ai_security_relevance||0)*0.30 + (j.practitioner_value||0)*0.20 + (j.technical_rigor||0)*0.20);

    const judgment = {
      verdict:  finalScore >= 6.0 ? 'accept' : 'reject',
      score:    Math.round(finalScore * 10) / 10,
      final_score: Math.round(finalScore * 10) / 10,
      reason:   j.reason || 'No reason returned.',
      topicTags: j.topicTags || [],
      criteria: {
        exploit_specificity:   j.exploit_specificity   ?? 0,
        ai_security_relevance: j.ai_security_relevance ?? 0,
        practitioner_value:    j.practitioner_value    ?? 0,
        technical_rigor:       j.technical_rigor       ?? 0,
      },
    };

    const candidate = { title, url: resolvedUrl, snippet, fetchedContent };

    // Step 3: If accepted, call AgentRouter for writing
    let generatedPost = null;
    if (judgment.verdict === 'accept') {
      try {
        const writerPrompt = `Title: "${title}"\nURL: ${resolvedUrl}\n${fetchedContent ? 'Snippet: ' + fetchedContent.substring(0, 800) : ''}`;
        let writerRaw = await callAgentRouter([
          { role: 'system', content: WRITER_SYSTEM },
          { role: 'user',   content: writerPrompt },
        ], 512);
        const wMatch = writerRaw.match(/{[\s\S]*}/);
        if (wMatch) writerRaw = wMatch[0];
        const wd = JSON.parse(writerRaw);
        generatedPost = {
          id: crypto.randomUUID(),
          text: wd.text || '',
          rationale: wd.rationale || judgment.reason,
          sources: wd.sources || [resolvedUrl],
          topicTags: wd.topicTags || judgment.topicTags,
        };
      } catch(e) {
        console.warn('[SIM] Writer failed:', e.message);
      }
    }

    // Step 4: Store result in backend DB
    post('/api/agent/store-result', {
      agentId,
      candidate,
      judgment,
      post: generatedPost,
    }).catch(e => console.warn('[SIM] store-result failed:', e.message));

    // Render result
    renderSimResult({
      verdict: judgment.verdict,
      score: judgment.score,
      criteria: judgment.criteria,
      reason: judgment.reason,
      topicTags: judgment.topicTags,
      resolvedUrl,
      post: generatedPost,
    }, resolvedUrl);

    if (judgment.verdict === 'accept') {
      setTimeout(() => loadFeed(false), 1500);
      await loadStats();
    }
  } catch(e) {
    renderSimError(e.message || 'Evaluation failed');
  } finally {
    btn.disabled = false;
    el('sim-btn-text').style.display    = '';
    el('sim-btn-loading').style.display = 'none';
  }
}


function renderSimResult(data, fallbackUrl) {
  const verdict  = data.verdict || 'reject';
  const score    = typeof data.score === 'number' ? data.score : 0;
  const scoreStr = score.toFixed(1);
  const criteria = data.criteria || {};
  const reason   = data.reason   || '';
  const srcUrl   = data.resolvedUrl || fallbackUrl || '';

  // Verdict
  el('sim-verdict-icon').textContent = verdict === 'accept' ? '✓' : '✗';
  const vtxt = el('sim-verdict-text');
  vtxt.className = `sim-verdict-text ${verdict}`;
  vtxt.textContent = verdict === 'accept' ? 'ACCEPTED' : 'REJECTED';

  // Score number
  el('sim-score-number').textContent = scoreStr;

  // SVG ring animation
  const circle = el('score-circle');
  const circumference = 327;
  const offset = circumference - (score / 10) * circumference;
  setTimeout(() => { circle.style.strokeDashoffset = offset; }, 100);

  // Criteria bars
  const barsEl = el('criteria-bars');
  barsEl.innerHTML = '';
  CRITERIA_META.forEach(c => {
    const val = criteria[c.key];
    const pct = val != null ? Math.round((val / 10) * 100) : 0;
    const row = document.createElement('div');
    row.className = 'crit-row';
    row.innerHTML = `
      <div class="crit-header">
        <span class="crit-name">${esc(c.label)}</span>
        <span class="crit-score">${val != null ? val + '/10' : '—'}</span>
      </div>
      <div class="crit-track">
        <div class="crit-fill" style="width:0%" data-target="${pct}"></div>
      </div>
      <div class="crit-weight">${c.weight} weight</div>
    `;
    barsEl.appendChild(row);
  });

  // Animate bars after next frame
  requestAnimationFrame(() => requestAnimationFrame(() => {
    barsEl.querySelectorAll('.crit-fill').forEach(f => {
      f.style.width = f.dataset.target + '%';
    });
  }));

  // Source link
  const srcLink = el('sim-source-link');
  if (srcUrl) {
    srcLink.href = srcUrl;
    srcLink.textContent = '↗ ' + (srcUrl.length > 60 ? srcUrl.substring(0, 60) + '…' : srcUrl);
    srcLink.style.display = '';
  } else {
    srcLink.style.display = 'none';
  }

  // Reason
  el('sim-reason-text').textContent = reason;

  // Post (if accepted)
  const ps = el('sim-post-section');
  if (verdict === 'accept' && data.post) {
    el('sim-generated-post').textContent = data.post.text || '';
    el('sim-post-tags').innerHTML = (data.post.topicTags || []).map(t => `<span class="tag">${esc(t)}</span>`).join('');
    const sources = data.post.sources || [];
    el('sim-post-source').innerHTML = sources.length
      ? `<a href="${esc(sources[0])}" target="_blank" rel="noopener">↗ Source</a>`
      : '';
    ps.style.display = '';
  } else {
    ps.style.display = 'none';
  }

  // Show + scroll
  el('sim-result').style.display = '';
  setTimeout(() => el('sim-result').scrollIntoView({ behavior: 'smooth', block: 'nearest' }), 80);
}

function renderSimError(msg) {
  el('sim-verdict-icon').textContent = '⚠';
  el('sim-verdict-text').className   = 'sim-verdict-text reject';
  el('sim-verdict-text').textContent = 'ERROR';
  el('sim-score-number').textContent = '—';
  el('criteria-bars').innerHTML      = '';
  el('sim-source-link').style.display = 'none';
  el('sim-reason-text').textContent  = msg;
  el('sim-post-section').style.display = 'none';
  el('sim-result').style.display     = '';
}

// ── Post Modal ────────────────────────────────────────────────
function openPostModal(post) {
  const sources = post.sources || [];
  const tags    = post.topicTags || [];
  el('modal-content').innerHTML = `
    <span class="modal-time">${fmtDate(post.createdAt)}${post.isMock ? ' · Mock' : ''}</span>
    <div class="post-tags" style="margin-bottom:18px">
      ${tags.map(t=>`<span class="tag">${esc(t)}</span>`).join('')}
    </div>
    <p class="modal-post-text">${esc(post.text)}</p>
    ${post.rationale ? `
    <div class="modal-sec-label">Editorial Rationale</div>
    <p class="modal-rationale-text">${esc(post.rationale)}</p>` : ''}
    ${sources.length ? `
    <div class="modal-sec-label">Sources</div>
    <div class="modal-sources">
      ${sources.map(s => {
        let host = s;
        try { host = new URL(s).hostname.replace('www.',''); } catch {}
        return `<a class="modal-source-link" href="${esc(s)}" target="_blank" rel="noopener">
          <span class="modal-source-arrow">↗</span>
          <span>${esc(host)} — ${esc(s)}</span>
        </a>`;
      }).join('')}
    </div>` : ''}
  `;
  el('post-modal').style.display = 'flex';
  el('post-modal').setAttribute('aria-hidden', 'false');
  document.body.style.overflow = 'hidden';
}

function closeModal() {
  el('post-modal').style.display = 'none';
  el('post-modal').setAttribute('aria-hidden', 'true');
  document.body.style.overflow = '';
}

// ── Custom Cursor ─────────────────────────────────────────────
function initCursor() {
  const cursor = el('cursor');
  const dot    = el('cursor-dot');
  let cx = 0, cy = 0;

  document.addEventListener('mousemove', e => {
    cx = e.clientX; cy = e.clientY;
    dot.style.left    = cx + 'px';
    dot.style.top     = cy + 'px';
    cursor.style.left = cx + 'px';
    cursor.style.top  = cy + 'px';
  });

  document.addEventListener('mousedown', () => cursor.style.transform = 'translate(-50%,-50%) scale(0.8)');
  document.addEventListener('mouseup',   () => cursor.style.transform = 'translate(-50%,-50%) scale(1)');
}

// ── 3D Card Tilt ──────────────────────────────────────────────
function initCardTilt() {
  document.querySelectorAll('.post-card, .live-stat-card, .criteria-card').forEach(applyCardTilt);
}

function applyCardTilt(card) {
  card.addEventListener('mousemove', e => {
    const rect = card.getBoundingClientRect();
    const x = ((e.clientX - rect.left) / rect.width  - 0.5) * 12;
    const y = ((e.clientY - rect.top)  / rect.height - 0.5) * -12;
    card.style.transform = `perspective(1000px) rotateX(${y}deg) rotateY(${x}deg) translateZ(6px)`;
  });
  card.addEventListener('mouseleave', () => {
    card.style.transform = '';
    card.style.transition = 'transform 500ms var(--ease-out-expo), background 200ms, border-color 200ms, box-shadow 300ms';
    setTimeout(() => { card.style.transition = ''; }, 500);
  });
}

// ── Magnetic Buttons ──────────────────────────────────────────
function initMagnetic() {
  document.querySelectorAll('[data-magnetic]').forEach(btn => {
    btn.addEventListener('mousemove', e => {
      const rect = btn.getBoundingClientRect();
      const dx = (e.clientX - rect.left - rect.width  / 2) * 0.35;
      const dy = (e.clientY - rect.top  - rect.height / 2) * 0.35;
      btn.style.transform = `translate(${dx}px, ${dy}px)`;
    });
    btn.addEventListener('mouseleave', () => {
      btn.style.transform = '';
      btn.style.transition = 'transform 500ms var(--ease-out-back), box-shadow 0.3s ease';
      setTimeout(() => { btn.style.transition = ''; }, 500);
    });
  });
}

// ── Scroll Reveal ─────────────────────────────────────────────
function initScrollReveal() {
  const sectionObs = new IntersectionObserver(entries => {
    entries.forEach(entry => {
      if (entry.isIntersecting) {
        entry.target.classList.add('visible');
        // Trigger stagger children
        entry.target.querySelectorAll('.stagger').forEach((el, i) => {
          setTimeout(() => el.classList.add('visible'), i * 70);
        });
        sectionObs.unobserve(entry.target);
      }
    });
  }, { threshold: 0.06, rootMargin: '0px 0px -30px 0px' });

  document.querySelectorAll('.reveal-section').forEach(s => sectionObs.observe(s));
}

// ── Events ────────────────────────────────────────────────────
function wireEvents() {
  el('btn-refresh').addEventListener('click', () => loadFeed(true));
  el('btn-refresh-feed').addEventListener('click', () => loadFeed(true));
  el('btn-refresh-empty').addEventListener('click', () => loadFeed(true));

  el('btn-stats-refresh').addEventListener('click', async () => {
    el('btn-stats-refresh').classList.add('spinning');
    await loadStats();
    el('btn-stats-refresh').classList.remove('spinning');
  });

  el('btn-rejections-refresh').addEventListener('click', async () => {
    el('btn-rejections-refresh').classList.add('spinning');
    await loadRejections();
    el('btn-rejections-refresh').classList.remove('spinning');
  });

  el('btn-simulate').addEventListener('click', runSimulation);
  el('sim-title').addEventListener('keydown', e => { if (e.key === 'Enter') runSimulation(); });
  el('sim-url').addEventListener('keydown',   e => { if (e.key === 'Enter') runSimulation(); });

  el('modal-close').addEventListener('click', closeModal);
  el('post-modal').addEventListener('click', e => { if (e.target === el('post-modal')) closeModal(); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') closeModal(); });
}

// ── Helpers ───────────────────────────────────────────────────
function el(id) { return document.getElementById(id); }

function esc(s) {
  if (s == null) return '';
  return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

function nowTime() {
  return new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });
}

function fmtDate(iso) {
  if (!iso) return '—';
  try {
    const d = new Date(iso);
    return `${d.getUTCFullYear()}-${pad(d.getUTCMonth()+1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;
  } catch { return iso; }
}

function pad(n) { return String(n).padStart(2, '0'); }

function setStatus(state, text) {
  el('status-dot').className = `status-dot ${state}`;
  el('status-text').textContent = text;
}

function setRefreshSpin(on) {
  el('refresh-icon').classList.toggle('spinning', on);
}

async function get(path) {
  const r = await fetch(API_BASE + path);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

async function post(path, body) {
  const r = await fetch(API_BASE + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
  return d;
}

// ── Start ─────────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', () => {
  wireEvents();
  boot();
});
