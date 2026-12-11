'use strict';

/* ═══════════════════════════════════════════════════════════════
   SABLE — GSAP-Powered AI Security Intelligence Controller
   - GSAP 3 + ScrollTrigger entrance & scroll choreography
   - gsap.quickTo physics cursor aura + 3D card tilt + magnetic buttons
   - Unified /api/agent/state + /tick snapshot sync (serverless-safe)
   - Session cache merge so Vercel cold starts never wipe feed/rejections
   - Live 45s auto-scan loop with countdown + toast notifications
═══════════════════════════════════════════════════════════════ */

const API_BASE         = '';
const POLL_MS          = 20_000;
const AUTO_SCAN_SECS   = 45;
const STORAGE_KEY      = 'sable_agent_id_v2';
const CACHE_PREFIX     = 'sable_cache_v1_';
const PERSONA          = { name: 'Sable', domain: 'AI Security' };

const CRITERIA_META = [
  { key: 'exploit_specificity',   label: 'Exploit Specificity',   weight: '30%' },
  { key: 'ai_security_relevance', label: 'AI Security Relevance', weight: '30%' },
  { key: 'practitioner_value',    label: 'Practitioner Value',    weight: '20%' },
  { key: 'technical_rigor',       label: 'Technical Rigor',       weight: '20%' },
];

let agentId        = null;
let pollTimer      = null;
let countdownTimer = null;
let countdownSecs  = AUTO_SCAN_SECS;
let isRefreshing   = false;
let isScanning     = false;

let currentState = {  
  posts: [],
  rejections: [],
  stats: { total_posts: 0, real_llm_posts: 0, total_rejected: 0, scheduler_status: 'running' },
};

// ── Boot ──────────────────────────────────────────────────────
async function boot() {
  if (window.lucide) window.lucide.createIcons();
  initGSAP();
  initCursor();
  initMagnetic();
  initCardTilt();

  setStatus('loading', 'Loading agent profiles…');
  await loadAgents();

  if (!agentId) {
    setStatus('error', 'No agent available');
    console.error('[SABLE] boot: agentId is null — cannot continue.');
    return;
  }

  setStatus('online', `agent/${agentId.slice(0, 8)}…`);

  el('agent-selector').addEventListener('change', async (e) => {
    const selected = e.target.value;
    if (selected && selected !== agentId) {
      agentId = selected;
      localStorage.setItem(STORAGE_KEY, agentId);
      setStatus('online', `agent/${agentId.slice(0, 8)}…`);
      currentState = { posts: [], rejections: [], stats: {} };
      hydrateFromCache();
      await syncState(true);
      await triggerInitialScanIfEmpty();
    }
  });

  // Render any cached session items immediately so UI is never blank on cold start
  hydrateFromCache();
  await syncState(true);
  await triggerInitialScanIfEmpty();

  startAutoTimers();
}

// ── GSAP Choreography & Page-to-Page Transitions ──────────────
function initGSAP() {
  if (!window.gsap) return;
  const gsap = window.gsap;
  if (window.ScrollTrigger) gsap.registerPlugin(ScrollTrigger);

  // Hero entrance timeline
  const tl = gsap.timeline({ defaults: { ease: 'power4.out' }, delay: 0.25 });
  tl.from('.hero-eyebrow', { y: 18, opacity: 0, duration: 0.6 })
    .from('.hero-line', { y: 42, opacity: 0, duration: 0.75, stagger: 0.1 }, '-=0.35')
    .from('.hero-sub', { y: 20, opacity: 0, duration: 0.6 }, '-=0.4')
    .from('.hero-actions > *', { y: 16, opacity: 0, duration: 0.5, stagger: 0.1 }, '-=0.35')
    .from('.hero-stats-panel .live-stat-card', { x: 28, opacity: 0, duration: 0.6, stagger: 0.1 }, '-=0.5');

  if (window.ScrollTrigger) {
    // Parallax grid inside hero
    gsap.to('.hero-bg-grid', {
      yPercent: 18,
      ease: 'none',
      scrollTrigger: { trigger: '.hero', start: 'top top', end: 'bottom top', scrub: true },
    });

    // Smooth section-to-section ("page-to-page") transitions on scroll
    gsap.utils.toArray('.reveal-section').forEach((section) => {
      const inner = section.querySelector('.container');
      if (inner) {
        gsap.from(inner, {
          y: 56,
          opacity: 0,
          scale: 0.975,
          duration: 0.85,
          ease: 'power3.out',
          clearProps: 'transform,opacity',
          scrollTrigger: {
            trigger: section,
            start: 'top 84%',
            once: true,
          },
        });
      }
    });

    // Subtle outgoing depth transition on hero as user scrolls down to page 2
    gsap.to('.hero-inner', {
      y: -40,
      opacity: 0.25,
      scale: 0.97,
      ease: 'none',
      scrollTrigger: { trigger: '.hero', start: 'center top', end: 'bottom top', scrub: true },
    });

    gsap.utils.toArray('.criteria-card').forEach((card, i) => {
      gsap.from(card, {
        y: 36,
        opacity: 0,
        duration: 0.65,
        delay: i * 0.08,
        ease: 'power3.out',
        clearProps: 'transform,opacity',
        scrollTrigger: { trigger: '.criteria-grid-4', start: 'top 84%', once: true },
      });
    });

    gsap.from('.console-form-card', {
      y: 40,
      scale: 0.98,
      opacity: 0,
      duration: 0.75,
      ease: 'power3.out',
      clearProps: 'transform,opacity',
      scrollTrigger: { trigger: '.console-section', start: 'top 80%', once: true },
    });

    gsap.from('.intel-card', {
      y: 30,
      opacity: 0,
      duration: 0.65,
      stagger: 0.12,
      ease: 'power3.out',
      clearProps: 'transform,opacity',
      scrollTrigger: { trigger: '.intel-grid', start: 'top 85%', once: true },
    });
  }

  initPageTransitions();
}

function initPageTransitions() {
  const curtain = el('page-transition-curtain');
  const links = document.querySelectorAll('a[href^="#"]');
  if (!links.length) return;

  links.forEach((link) => {
    link.addEventListener('click', (e) => {
      const targetId = link.getAttribute('href');
      if (!targetId || targetId === '#') return;
      const target = document.querySelector(targetId);
      if (!target) return;

      e.preventDefault();
      if (!window.gsap || !curtain) {
        target.scrollIntoView({ behavior: 'smooth' });
        return;
      }

      const gsap = window.gsap;
      const headerOffset = 64;
      const targetTop = target.getBoundingClientRect().top + window.scrollY - headerOffset;

      const tl = gsap.timeline();
      tl.set(curtain, { transformOrigin: 'bottom center' })
        .to(curtain, { scaleY: 1, duration: 0.3, ease: 'power3.inOut' })
        .add(() => {
          window.scrollTo({ top: Math.max(0, targetTop), behavior: 'instant' });
        })
        .set(curtain, { transformOrigin: 'top center' })
        .to(curtain, { scaleY: 0, duration: 0.42, ease: 'power3.out' }, '+=0.05');

      const inner = target.querySelector('.container');
      if (inner) {
        tl.fromTo(
          inner,
          { y: 28, opacity: 0 },
          { y: 0, opacity: 1, duration: 0.55, ease: 'power3.out', overwrite: 'auto', clearProps: 'transform,opacity' },
          '-=0.25'
        );
      }
    });
  });
}

// ── Agents ────────────────────────────────────────────────────
async function loadAgents() {
  try {
    const list = (await get('/api/agent/list')) || [];
    const selector = el('agent-selector');
    selector.innerHTML = '';

    let storedId = localStorage.getItem(STORAGE_KEY);
    const exists = list.some(a => a.id === storedId);

    if (list.length === 0) {
      storedId = await initAgent();
      if (!storedId) throw new Error('Could not initialize initial agent');
      localStorage.setItem(STORAGE_KEY, storedId);
      list.push({ id: storedId, name: PERSONA.name, domain: PERSONA.domain });
    } else if (!storedId || !exists) {
      storedId = list[0].id;
      localStorage.setItem(STORAGE_KEY, storedId);
    }

    agentId = storedId;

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

async function initAgent() {
  try {
    const data = await post('/api/agent/init', { persona: PERSONA });
    return data.agentId || null;
  } catch (e) {
    console.error('[SABLE] init failed', e);
    return null;
  }
}

// ── Cache Helpers (prevents cold-start blanking on Vercel) ────
function getCacheKey() {
  return `${CACHE_PREFIX}${agentId || 'sable'}`;
}

function loadLocalCache() {
  try {
    const raw = localStorage.getItem(getCacheKey());
    if (!raw) return { posts: [], rejections: [] };
    const parsed = JSON.parse(raw);
    return {
      posts: Array.isArray(parsed.posts) ? parsed.posts : [],
      rejections: Array.isArray(parsed.rejections) ? parsed.rejections : [],
    };
  } catch {
    return { posts: [], rejections: [] };
  }
}

function saveLocalCache(posts, rejections) {
  try {
    localStorage.setItem(getCacheKey(), JSON.stringify({
      posts: posts.slice(0, 40),
      rejections: rejections.slice(0, 40),
    }));
  } catch { /* ignore quota errors */ }
}

function mergeByKey(primary, secondary, keyFn) {
  const map = new Map();
  for (const item of primary) {
    const k = keyFn(item);
    if (k && !map.has(k)) map.set(k, item);
  }
  for (const item of secondary) {
    const k = keyFn(item);
    if (k && !map.has(k)) map.set(k, item);
  }
  return Array.from(map.values());
}

function hydrateFromCache() {
  const cached = loadLocalCache();
  if (cached.posts.length > 0 || cached.rejections.length > 0) {
    applySnapshot({
      posts: cached.posts,
      rejections: cached.rejections,
      stats: {
        total_posts: cached.posts.length,
        real_llm_posts: cached.posts.filter(p => !p.isMock).length,
        total_rejected: cached.rejections.length,
        scheduler_status: 'running',
      },
    }, false);
  }
}

// ── Unified State Sync ────────────────────────────────────────
async function syncState(showSpinner = false) {
  if (!agentId || isRefreshing) return;
  isRefreshing = true;
  if (showSpinner && currentState.posts.length === 0) setFeedState('loading');
  if (showSpinner) setRefreshSpin(true);

  try {
    const snap = await get(`/api/agent/state?agentId=${encodeURIComponent(agentId)}`);
    applySnapshot(snap, true);
    el('last-updated').textContent = 'Updated ' + nowTime();
  } catch (e) {
    console.warn('[SABLE] syncState failed:', e.message);
    if (currentState.posts.length === 0) setFeedState('empty');
  } finally {
    isRefreshing = false;
    setRefreshSpin(false);
  }
}

function applySnapshot(snap, notifyNew = false) {
  if (!snap) return;
  const prevPostIds = new Set(currentState.posts.map(p => p.id));
  const prevRejKeys = new Set(currentState.rejections.map(r => (r.title || r.id || '').toLowerCase()));

  const cached = loadLocalCache();
  const mergedPosts = mergeByKey(snap.posts || [], cached.posts, p => p.id || p.text?.slice(0, 60));
  mergedPosts.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));

  const mergedRejections = mergeByKey(
    snap.rejections || [],
    cached.rejections,
    r => (r.title || r.id || '').toLowerCase()
  );
  mergedRejections.sort((a, b) => new Date(b.scored_at || 0) - new Date(a.scored_at || 0));

  saveLocalCache(mergedPosts, mergedRejections);

  const serverStats = snap.stats || {};
  const stats = {
    total_posts: Math.max(serverStats.total_posts || 0, mergedPosts.length),
    real_llm_posts: Math.max(serverStats.real_llm_posts || 0, mergedPosts.filter(p => !p.isMock).length),
    total_rejected: Math.max(serverStats.total_rejected || 0, mergedRejections.length),
    scheduler_status: serverStats.scheduler_status || 'running',
    last_cycle_at: serverStats.last_cycle_at || currentState.stats.last_cycle_at || null,
    is_cycle_running: Boolean(serverStats.is_cycle_running),
  };

  const newPosts = mergedPosts.filter(p => !prevPostIds.has(p.id));
  const newRejs = mergedRejections.filter(r => !prevRejKeys.has((r.title || r.id || '').toLowerCase()));

  currentState = { posts: mergedPosts, rejections: mergedRejections, stats };

  // Render feed
  if (mergedPosts.length === 0) {
    setFeedState('empty');
  } else {
    const prevCount = el('feed-posts').children.length;
    if (newPosts.length > 0 || prevCount !== mergedPosts.length) {
      renderPosts(mergedPosts, prevPostIds);
    }
    setFeedState('posts');
  }

  // Render stats
  renderStats(stats);

  // Render rejections (without hiding existing list on background polls!)
  renderRejections(mergedRejections, prevRejKeys);

  if (notifyNew && prevPostIds.size > 0 && newPosts.length > 0) {
    showToast('New Intelligence Published', `${newPosts.length} verified AI security post added to the live feed.`);
  } else if (notifyNew && prevRejKeys.size > 0 && newRejs.length > 0) {
    showToast('Filter Log Updated', `${newRejs.length} candidate paper(s) filtered out by editorial criteria.`, true);
  }
}

// ── Live Autonomous Scan ──────────────────────────────────────
async function triggerInitialScanIfEmpty() {
  if (!agentId || isScanning) return;
  if (currentState.posts.length === 0 || currentState.rejections.length === 0) {
    await runLiveScan(true);
  }
}

async function runLiveScan(silent = false) {
  if (!agentId || isScanning) return;
  isScanning = true;
  countdownSecs = AUTO_SCAN_SECS;
  updateCountdownLabel();

  const scanBtn = el('btn-scan-now');
  const scanTxt = el('scan-btn-text');
  if (scanBtn) scanBtn.disabled = true;
  if (scanTxt) scanTxt.textContent = 'Scanning…';

  setStatus('loading', 'Scanning live sources…');
  if (currentState.posts.length === 0) setFeedState('loading');
  setRefreshSpin(true);

  try {
    const resp = await post(`/api/agent/tick?agentId=${encodeURIComponent(agentId)}`, {});
    if (resp && resp.snapshot) {
      applySnapshot(resp.snapshot, !silent);
      el('last-updated').textContent = 'Updated ' + nowTime();
    } else {
      await syncState(false);
    }

    const result = resp?.outcome?.result;
    if (!silent) {
      if (result === 'posted') {
        showToast('Live Scan Complete', 'Published a new verified AI security analysis and logged rejections.');
      } else if (result === 'rejected_all') {
        showToast('Live Scan Complete', 'All scanned papers scored below 6.0/10 — added to rejection log.', true);
      } else if (result === 'skipped_no_candidates') {
        showToast('Live Scan Complete', 'No unseen candidates left in current feed window.');
      } else if (resp?.outcome?.error) {
        showToast('Scan Error', resp.outcome.error, true);
      }
    }
    setStatus('online', `agent/${agentId.slice(0, 8)}…`);
  } catch (e) {
    console.warn('[SABLE] Live scan failed:', e.message);
    setStatus('error', 'Scan failed');
    if (!silent) showToast('Scan Failed', e.message || 'Could not complete live scan.', true);
    if (currentState.posts.length === 0) setFeedState('empty');
  } finally {
    isScanning = false;
    if (scanBtn) scanBtn.disabled = false;
    if (scanTxt) scanTxt.textContent = 'Scan Live Sources';
    setRefreshSpin(false);
    countdownSecs = AUTO_SCAN_SECS;
    updateCountdownLabel();
  }
}

function startAutoTimers() {
  if (pollTimer) clearInterval(pollTimer);
  if (countdownTimer) clearInterval(countdownTimer);

  // Sync state from server every 20s
  pollTimer = setInterval(() => {
    if (!document.hidden && !isScanning) {
      syncState(false);
    }
  }, POLL_MS);

  // Auto-scan countdown every 1s (triggers a real discovery+judgment cycle every 45s when tab is active)
  countdownTimer = setInterval(() => {
    if (document.hidden || isScanning) return;
    countdownSecs -= 1;
    if (countdownSecs <= 0) {
      runLiveScan(false);
    } else {
      updateCountdownLabel();
    }
  }, 1000);
}

function updateCountdownLabel() {
  const badge = el('scan-countdown');
  if (!badge) return;
  badge.textContent = isScanning ? 'Scanning arXiv & HN…' : `Auto-scan: ${countdownSecs}s`;
}

// ── Renderers ─────────────────────────────────────────────────
function renderPosts(posts, prevPostIds = new Set()) {
  const grid = el('feed-posts');
  grid.innerHTML = '';
  const newCards = [];

  posts.forEach((post) => {
    const card = document.createElement('article');
    card.className = 'post-card';
    card.tabIndex = 0;
    const src  = (post.sources || [])[0] || null;
    const host = src ? (() => { try { return new URL(src).hostname.replace('www.', ''); } catch { return src; } })() : null;
    const tags = (post.topicTags || []).slice(0, 3);
    card.innerHTML = `
      <div class="post-meta">
        <span class="post-time">${fmtDate(post.createdAt)}</span>
        ${post.isMock ? '<span class="post-badge">Mock</span>' : '<span class="post-badge">Verified</span>'}
      </div>
      <p class="post-text">${esc(post.text)}</p>
      <div class="post-footer">
        <div class="post-tags">${tags.map(t => `<span class="tag">${esc(t)}</span>`).join('')}</div>
        <div style="display:flex;align-items:center;gap:10px">
          ${src ? `<a class="post-source-link" href="${esc(src)}" target="_blank" rel="noopener" onclick="event.stopPropagation()">${esc(host)}</a>` : ''}
          <button class="read-more-btn">Read more</button>
        </div>
      </div>
    `;
    const open = () => openPostModal(post);
    card.addEventListener('click', open);
    card.addEventListener('keydown', e => { if (e.key === 'Enter') open(); });
    card.querySelector('.read-more-btn').addEventListener('click', e => { e.stopPropagation(); open(); });
    grid.appendChild(card);

    if (!prevPostIds.has(post.id)) newCards.push(card);
  });

  if (window.gsap && newCards.length > 0) {
    window.gsap.from(newCards, {
      y: 22,
      opacity: 0,
      duration: 0.5,
      stagger: 0.06,
      ease: 'power3.out',
      clearProps: 'transform,opacity',
    });
  }

  grid.querySelectorAll('.post-card').forEach(applyCardTilt);
}

function setFeedState(state) {
  el('feed-loading').style.display = state === 'loading' ? '' : 'none';
  el('feed-empty').style.display   = state === 'empty'   ? '' : 'none';
  el('feed-posts').style.display   = state === 'posts'   ? '' : 'none';
}

function renderStats(d) {
  animateCounter(el('stat-total'),    d.total_posts    ?? 0);
  animateCounter(el('stat-real'),     d.real_llm_posts ?? 0);
  animateCounter(el('stat-rejected'), d.total_rejected ?? 0);
  el('stat-scheduler').textContent  = isScanning || d.is_cycle_running ? '● scanning…' : (d.scheduler_status === 'running' ? '● running' : (d.scheduler_status || '—'));
  el('stat-last-cycle').textContent = d.last_cycle_at ? fmtDate(d.last_cycle_at) : '—';

  animateCounter(el('hero-stat-posts'),    d.total_posts    ?? 0);
  animateCounter(el('hero-stat-rejected'), d.total_rejected ?? 0);
  el('hero-scheduler-status').textContent = isScanning || d.is_cycle_running ? 'Scanning live sources…' : (d.scheduler_status === 'running' ? 'Scheduler: running' : (d.scheduler_status || '—'));
}

function animateCounter(elRef, target) {
  if (!elRef || isNaN(target)) return;
  const rawText = elRef.textContent.trim();
  const current = /^\d+$/.test(rawText) ? parseInt(rawText, 10) : null;
  if (current === target) return;

  if (window.gsap) {
    const obj = { val: current ?? 0 };
    window.gsap.to(obj, {
      val: target,
      duration: 0.7,
      ease: 'power2.out',
      onUpdate: () => { elRef.textContent = Math.round(obj.val); },
    });
  } else {
    elRef.textContent = target;
  }
}

function renderRejections(rows, prevRejKeys = new Set()) {
  el('rejections-loading').style.display = 'none';
  const badge = el('rejections-count-badge');
  if (badge) badge.textContent = rows ? rows.length : 0;

  if (!rows || rows.length === 0) {
    el('rejections-list').style.display = 'none';
    el('rejections-empty').style.display = '';
    return;
  }

  el('rejections-empty').style.display = 'none';
  const list = el('rejections-list');
  list.innerHTML = '';
  const newItems = [];

  rows.slice(0, 20).forEach(r => {
    const item = document.createElement('div');
    item.className = 'rejection-item';
    const safeUrl = r.url && String(r.url).startsWith('http') ? r.url : null;
    item.innerHTML = `
      <div class="rejection-title">${esc(r.title || 'Untitled')}</div>
      <div class="rejection-meta">
        <span class="rejection-score">Score: ${r.score ?? '?'}/10</span>
        <span class="rejection-reason">${esc(r.reason || '')}</span>
        ${safeUrl ? `<a class="rejection-link" href="${esc(safeUrl)}" target="_blank" rel="noopener">↗ src</a>` : ''}
      </div>`;
    list.appendChild(item);

    const k = (r.title || r.id || '').toLowerCase();
    if (!prevRejKeys.has(k)) newItems.push(item);
  });

  list.style.display = '';
  if (window.gsap && newItems.length > 0 && prevRejKeys.size > 0) {
    window.gsap.from(newItems, {
      x: -14,
      opacity: 0,
      duration: 0.4,
      stagger: 0.04,
      ease: 'power2.out',
      clearProps: 'transform,opacity',
    });
  }
}

// ── Toast Notifications ───────────────────────────────────────
function showToast(title, message, isWarn = false) {
  const container = el('toast-container');
  if (!container) return;
  const toast = document.createElement('div');
  toast.className = `toast${isWarn ? ' toast-warn' : ''}`;
  toast.innerHTML = `
    <div class="toast-title">${esc(title)}</div>
    <div class="toast-msg">${esc(message)}</div>
  `;
  container.appendChild(toast);

  if (window.gsap) {
    window.gsap.fromTo(toast, { y: 18, opacity: 0, scale: 0.96 }, { y: 0, opacity: 1, scale: 1, duration: 0.35, ease: 'back.out(1.4)' });
    setTimeout(() => {
      window.gsap.to(toast, { y: 10, opacity: 0, duration: 0.3, onComplete: () => toast.remove() });
    }, 4200);
  } else {
    setTimeout(() => toast.remove(), 4200);
  }
}

// ── Editorial Console Simulation ──────────────────────────────
async function runSimulation() {
  let title   = el('sim-title').value.trim();
  let url     = el('sim-url').value.trim();
  const snippet = el('sim-abstract').value.trim();

  if (!url && /^https?:\/\//i.test(title)) {
    url = title;
    title = '';
  }
  if (!title && !url) { el('sim-title').focus(); return; }

  const btn = el('btn-simulate');
  btn.disabled = true;
  el('sim-btn-text').style.display    = 'none';
  el('sim-btn-loading').style.display = '';
  el('sim-result').style.display      = 'none';

  try {
    const body = { title: title || undefined, url: url || undefined, snippet: snippet || undefined };
    if (agentId) body.agentId = agentId;

    const data = await post('/api/agent/simulate', body);
    if (!title && data.resolvedTitle) {
      el('sim-title').value = data.resolvedTitle;
    }

    renderSimResult({
      verdict:     data.verdict,
      score:       data.score,
      criteria:    data.criteria || null,
      reason:      data.reason || 'No reason returned.',
      topicTags:   data.topicTags || [],
      resolvedUrl: data.resolvedUrl || url || '',
      post:        data.post || null,
    }, data.resolvedUrl || url || '');

    if (data.snapshot) {
      applySnapshot(respSnapshotSafe(data.snapshot), false);
    } else {
      await syncState(false);
    }

    showToast(
      data.verdict === 'accept' ? 'Paper Accepted & Published' : 'Paper Filtered Out',
      `Score ${typeof data.score === 'number' ? data.score.toFixed(1) : '—'}/10 — updated live feed & rejection log.`,
      data.verdict !== 'accept'
    );
  } catch (e) {
    renderSimError(e.message || 'Evaluation failed');
  } finally {
    btn.disabled = false;
    el('sim-btn-text').style.display    = '';
    el('sim-btn-loading').style.display = 'none';
  }
}

function respSnapshotSafe(snap) {
  return snap && typeof snap === 'object' ? snap : null;
}

function renderSimResult(data, fallbackUrl) {
  const verdict  = data.verdict || 'reject';
  const score    = typeof data.score === 'number' ? data.score : 0;
  const scoreStr = score.toFixed(1);
  const criteria = data.criteria || {};
  const reason   = data.reason   || '';
  const srcUrl   = data.resolvedUrl || fallbackUrl || '';

  el('sim-verdict-icon').textContent = verdict === 'accept' ? '✓' : '✗';
  const vtxt = el('sim-verdict-text');
  vtxt.className = `sim-verdict-text ${verdict}`;
  vtxt.textContent = verdict === 'accept' ? 'ACCEPTED' : 'REJECTED';

  const scoreEl = el('sim-score-number');
  if (window.gsap) {
    const obj = { val: 0 };
    window.gsap.to(obj, {
      val: score,
      duration: 1.0,
      ease: 'power3.out',
      onUpdate: () => { scoreEl.textContent = obj.val.toFixed(1); },
    });
  } else {
    scoreEl.textContent = scoreStr;
  }

  const circle = el('score-circle');
  const circumference = 327;
  const offset = circumference - (score / 10) * circumference;
  if (window.gsap) {
    window.gsap.fromTo(circle, { strokeDashoffset: circumference }, { strokeDashoffset: offset, duration: 1.1, ease: 'power3.out' });
  } else {
    setTimeout(() => { circle.style.strokeDashoffset = offset; }, 100);
  }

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

  if (window.gsap) {
    window.gsap.to(barsEl.querySelectorAll('.crit-fill'), {
      width: (_i, target) => `${target.dataset.target}%`,
      duration: 0.85,
      stagger: 0.08,
      ease: 'power3.out',
    });
  } else {
    requestAnimationFrame(() => requestAnimationFrame(() => {
      barsEl.querySelectorAll('.crit-fill').forEach(f => { f.style.width = f.dataset.target + '%'; });
    }));
  }

  const srcLink = el('sim-source-link');
  if (srcUrl) {
    srcLink.href = srcUrl;
    srcLink.textContent = '↗ ' + (srcUrl.length > 60 ? srcUrl.substring(0, 60) + '…' : srcUrl);
    srcLink.style.display = '';
  } else {
    srcLink.style.display = 'none';
  }

  el('sim-reason-text').textContent = reason;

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

  const resEl = el('sim-result');
  resEl.style.display = '';
  if (window.gsap) {
    window.gsap.fromTo(resEl, { y: 24, opacity: 0, scale: 0.98 }, { y: 0, opacity: 1, scale: 1, duration: 0.5, ease: 'power3.out' });
  }
  setTimeout(() => resEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' }), 80);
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
      ${tags.map(t => `<span class="tag">${esc(t)}</span>`).join('')}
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
        try { host = new URL(s).hostname.replace('www.', ''); } catch {}
        return `<a class="modal-source-link" href="${esc(s)}" target="_blank" rel="noopener">
          <span class="modal-source-arrow">↗</span>
          <span>${esc(host)} — ${esc(s)}</span>
        </a>`;
      }).join('')}
    </div>` : ''}
  `;
  const modal = el('post-modal');
  modal.style.display = 'flex';
  modal.setAttribute('aria-hidden', 'false');
  document.body.style.overflow = 'hidden';
  if (window.gsap) {
    window.gsap.fromTo('.modal-card', { y: 24, opacity: 0, scale: 0.96 }, { y: 0, opacity: 1, scale: 1, duration: 0.35, ease: 'back.out(1.4)' });
  }
}

function closeModal() {
  el('post-modal').style.display = 'none';
  el('post-modal').setAttribute('aria-hidden', 'true');
  document.body.style.overflow = '';
}

// ── GSAP Physics Cursor Aura ──────────────────────────────────
function initCursor() {
  const cursor = el('cursor');
  const dot    = el('cursor-dot');
  if (!cursor || !dot) return;

  if (window.gsap) {
    const xTo  = window.gsap.quickTo(cursor, 'left', { duration: 0.25, ease: 'power3.out' });
    const yTo  = window.gsap.quickTo(cursor, 'top',  { duration: 0.25, ease: 'power3.out' });
    const dxTo = window.gsap.quickTo(dot, 'left',    { duration: 0.08, ease: 'power2.out' });
    const dyTo = window.gsap.quickTo(dot, 'top',     { duration: 0.08, ease: 'power2.out' });
    document.addEventListener('mousemove', e => {
      xTo(e.clientX); yTo(e.clientY);
      dxTo(e.clientX); dyTo(e.clientY);
    });
  } else {
    document.addEventListener('mousemove', e => {
      dot.style.left    = e.clientX + 'px';
      dot.style.top     = e.clientY + 'px';
      cursor.style.left = e.clientX + 'px';
      cursor.style.top  = e.clientY + 'px';
    });
  }
}

// ── 3D Card Tilt ──────────────────────────────────────────────
function initCardTilt() {
  document.querySelectorAll('.post-card, .live-stat-card, .criteria-card').forEach(applyCardTilt);
}

function applyCardTilt(card) {
  if (card.dataset.tiltBound) return;
  card.dataset.tiltBound = '1';
  card.addEventListener('mousemove', e => {
    const rect = card.getBoundingClientRect();
    const x = ((e.clientX - rect.left) / rect.width  - 0.5) * 10;
    const y = ((e.clientY - rect.top)  / rect.height - 0.5) * -10;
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
      const dx = (e.clientX - rect.left - rect.width  / 2) * 0.28;
      const dy = (e.clientY - rect.top  - rect.height / 2) * 0.28;
      if (window.gsap) {
        window.gsap.to(btn, { x: dx, y: dy, duration: 0.25, ease: 'power2.out' });
      } else {
        btn.style.transform = `translate(${dx}px, ${dy}px)`;
      }
    });
    btn.addEventListener('mouseleave', () => {
      if (window.gsap) {
        window.gsap.to(btn, { x: 0, y: 0, duration: 0.5, ease: 'elastic.out(1, 0.4)' });
      } else {
        btn.style.transform = '';
      }
    });
  });
}

// ── Events ────────────────────────────────────────────────────
function wireEvents() {
  el('btn-refresh').addEventListener('click', () => syncState(true));
  el('btn-refresh-feed').addEventListener('click', () => syncState(true));
  el('btn-refresh-empty').addEventListener('click', () => runLiveScan(false));
  if (el('btn-scan-now')) el('btn-scan-now').addEventListener('click', () => runLiveScan(false));

  el('btn-stats-refresh').addEventListener('click', async () => {
    el('btn-stats-refresh').classList.add('spinning');
    await syncState(false);
    el('btn-stats-refresh').classList.remove('spinning');
  });

  el('btn-rejections-refresh').addEventListener('click', async () => {
    el('btn-rejections-refresh').classList.add('spinning');
    await syncState(false);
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
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function nowTime() {
  return new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function fmtDate(iso) {
  if (!iso) return '—';
  try {
    const d = new Date(iso);
    return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;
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
