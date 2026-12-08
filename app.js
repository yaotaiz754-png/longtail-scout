/* LongTail Scout — autonomous due-diligence agent for Solana long-tail markets.
   Data: CoinGecko API (public REST + onchain endpoints). With a CoinGecko API key
   configured in config.js, onchain token endpoints switch to the Pro API host.
   Solana account data (mint/freeze authority, largest holders, wallet balances)
   comes from the public Solana JSON-RPC. No keys are bundled with this app. */
'use strict';

/* ---------------- Config ---------------- */
const CFG = Object.assign({
  COINGECKO_API_KEY: '',            // optional: paste a Demo/Analyst key in config.js
  SOLANA_RPC: 'https://api.mainnet-beta.solana.com',
  SCAN_INTERVAL_MS: 60000,
}, window.LTS_CONFIG || {});

const CG = 'https://api.coingecko.com/api/v3';
const CG_PRO = 'https://pro-api.coingecko.com/api/v3';
const GT = 'https://api.geckoterminal.com/api/v2'; // CoinGecko onchain dataset (public mirror)

/* ---------------- Utils ---------------- */
const $ = (s) => document.querySelector(s);
const fmtUSD = (n, d = 2) => {
  if (n == null || isNaN(n)) return '—';
  const a = Math.abs(Number(n));
  const maxF = a >= 1 ? d : a >= 0.01 ? 4 : 6;
  return '$' + Number(n).toLocaleString('en-US', { maximumFractionDigits: maxF, minimumFractionDigits: Math.min(2, maxF) });
};
const fmtBig = (n) => {
  if (n == null || isNaN(n)) return '—';
  const a = Math.abs(n);
  if (a >= 1e12) return '$' + (n / 1e12).toFixed(2) + 'T';
  if (a >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
  if (a >= 1e6) return '$' + (n / 1e6).toFixed(2) + 'M';
  if (a >= 1e3) return '$' + (n / 1e3).toFixed(1) + 'K';
  return fmtUSD(n);
};
const fmtPct = (n) => (n == null || isNaN(n)) ? '—' : (n >= 0 ? '+' : '') + Number(n).toFixed(2) + '%';
const pctClass = (n) => (n == null || isNaN(n)) ? '' : (n >= 0 ? 'up' : 'down');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const timeNow = () => new Date().toLocaleTimeString('en-GB');
const isMint = (s) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(s || '').trim());

/* ---------------- Data layer (cache + graceful fallback) ---------------- */
const cache = new Map(); // url -> {t, data}
let demoMode = false;

async function fetchJSON(url, { ttl = 45000, headers = {} } = {}) {
  const hit = cache.get(url);
  if (hit && Date.now() - hit.t < ttl) return hit.data;
  const res = await fetch(url, { headers: { Accept: 'application/json', ...headers } });
  if (!res.ok) throw new Error('HTTP ' + res.status + ' for ' + url.split('?')[0]);
  const data = await res.json();
  cache.set(url, { t: Date.now(), data });
  return data;
}
function cgHeaders() {
  return CFG.COINGECKO_API_KEY ? { 'x-cg-demo-api-key': CFG.COINGECKO_API_KEY } : {};
}
async function cg(path, opts) { return fetchJSON(CG + path, { headers: cgHeaders(), ...opts }); }

/* Onchain token detail: Pro host when a key is configured, else the public
   CoinGecko onchain dataset mirror (GeckoTerminal), same underlying data. */
async function onchainToken(mint) {
  if (CFG.COINGECKO_API_KEY) {
    return fetchJSON(`${CG_PRO}/onchain/networks/solana/tokens/${mint}`,
      { headers: { 'x-cg-pro-api-key': CFG.COINGECKO_API_KEY } });
  }
  return fetchJSON(`${GT}/networks/solana/tokens/${mint}`);
}
async function onchainTokenInfo(mint) {
  if (CFG.COINGECKO_API_KEY) {
    return fetchJSON(`${CG_PRO}/onchain/networks/solana/tokens/${mint}/info`,
      { headers: { 'x-cg-pro-api-key': CFG.COINGECKO_API_KEY } });
  }
  return fetchJSON(`${GT}/networks/solana/tokens/${mint}/info`);
}
async function onchainTokenPools(mint) {
  if (CFG.COINGECKO_API_KEY) {
    return fetchJSON(`${CG_PRO}/onchain/networks/solana/tokens/${mint}/pools?page=1`,
      { headers: { 'x-cg-pro-api-key': CFG.COINGECKO_API_KEY } });
  }
  return fetchJSON(`${GT}/networks/solana/tokens/${mint}/pools?page=1`);
}
/* Pool lists with token metadata included (names, symbols, images). */
async function onchainPools(kind) {
  if (CFG.COINGECKO_API_KEY) {
    return fetchJSON(`${CG_PRO}/onchain/networks/solana/${kind}?include=base_token,quote_token,dex`,
      { headers: { 'x-cg-pro-api-key': CFG.COINGECKO_API_KEY } });
  }
  return fetchJSON(`${GT}/networks/solana/${kind}?include=base_token,quote_token,dex`);
}

/* Solana JSON-RPC */
async function rpc(method, params, attempt = 0) {
  const res = await fetch(CFG.SOLANA_RPC, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  if (!res.ok) throw new Error('RPC HTTP ' + res.status);
  const j = await res.json();
  if (j.error) {
    // Public RPC rate-limits heavy calls (e.g. getTokenLargestAccounts): back off once.
    if (j.error.code === 429 && attempt < 1) {
      await new Promise((r) => setTimeout(r, 2500));
      return rpc(method, params, attempt + 1);
    }
    throw new Error('RPC: ' + (j.error.message || 'error'));
  }
  return j.result;
}

/* ---------------- State ---------------- */
const state = {
  tab: 'coins',
  coins: [],          // long-tail coins (markets pages 3-5 merged, top-100 excluded)
  trendingPools: [],  // normalized pool rows
  newPools: [],
  watchlist: JSON.parse(localStorage.getItem('lts_watchlist') || '[]'),
  lastPrices: {},     // id -> price, for agent move detection
  agentPaused: false,
  nextScanAt: 0,
  scanTimer: null,
  currentReport: null,
};

function setDataMode(demo) {
  demoMode = demo;
  const el = $('#data-mode');
  el.textContent = demo ? '⚠️ Demo data (API unreachable)' : (CFG.COINGECKO_API_KEY ? 'Live data · API key' : 'Live data · public API');
  el.style.borderColor = demo ? 'var(--amber)' : '';
  el.style.color = demo ? 'var(--amber)' : '';
}

/* ---------------- Normalizers ---------------- */
function poolRow(p, included) {
  const a = p.attributes || {};
  const baseId = p.relationships?.base_token?.data?.id || '';
  const base = (included || []).find((i) => i.id === baseId);
  const mint = base?.attributes?.address || baseId.replace('solana_', '');
  return {
    kind: 'pool',
    id: p.id,
    mint,
    name: base?.attributes?.name || (a.name || '').split('/')[0].trim() || 'Unknown',
    symbol: base?.attributes?.symbol || (a.name || '').split('/')[0].trim(),
    image: base?.attributes?.image_url || '',
    price: parseFloat(a.base_token_price_usd),
    change24: parseFloat(a.price_change_percentage?.h24),
    change1h: parseFloat(a.price_change_percentage?.h1),
    volume24: parseFloat(a.volume_usd?.h24),
    liquidity: parseFloat(a.reserve_in_usd),
    mcap: parseFloat(a.market_cap_usd) || parseFloat(a.fdv_usd),
    fdv: parseFloat(a.fdv_usd),
    poolCreated: a.pool_created_at,
    dex: p.relationships?.dex?.data?.id || '',
    txns24: (a.transactions?.h24?.buys || 0) + (a.transactions?.h24?.sells || 0),
  };
}
function coinRow(c) {
  return {
    kind: 'coin',
    id: c.id, coinId: c.id,
    mint: c.platforms?.solana || '',
    name: c.name, symbol: (c.symbol || '').toUpperCase(), image: c.image,
    price: c.current_price, change24: c.price_change_percentage_24h,
    change7d: c.price_change_percentage_7d_in_currency,
    volume24: c.total_volume, liquidity: null,
    mcap: c.market_cap, fdv: c.fully_diluted_valuation, rank: c.market_cap_rank,
    sparkline: c.sparkline_in_7d?.price || [],
  };
}

/* Quick safety heuristic for screener badges (full model runs in the report). */
function quickSafety(r) {
  let s = 60;
  if (r.liquidity != null) {
    if (r.liquidity < 10000) s -= 30; else if (r.liquidity < 50000) s -= 18;
    else if (r.liquidity < 250000) s -= 8; else if (r.liquidity > 1000000) s += 12;
  }
  if (r.mcap && r.volume24 != null) {
    const ratio = r.volume24 / r.mcap;
    if (ratio > 2) s -= 12; else if (ratio < 0.005) s -= 10; else if (ratio > 0.05 && ratio < 0.6) s += 8;
  }
  if (r.fdv && r.mcap && r.fdv / r.mcap > 4) s -= 12;
  if (r.poolCreated) {
    const ageH = (Date.now() - new Date(r.poolCreated)) / 36e5;
    if (ageH < 24) s -= 15; else if (ageH < 24 * 7) s -= 6;
  }
  if (r.rank && r.rank <= 300) s += 10;
  return Math.max(2, Math.min(98, Math.round(s)));
}
const riskBand = (s) => (s >= 65 ? 'low' : s >= 40 ? 'med' : 'high');
const riskLabel = (s) => (s >= 65 ? 'Low risk' : s >= 40 ? 'Med risk' : 'High risk');

/* ---------------- Screener ---------------- */
async function loadScreener() {
  try {
    if (new URLSearchParams(location.search).has('demo')) throw new Error('demo mode requested');
    const [p3, p4, p5, tp, np] = await Promise.all([
      cg('/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=50&page=3&sparkline=true&price_change_percentage=24h,7d'),
      cg('/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=50&page=4&sparkline=true&price_change_percentage=24h,7d'),
      cg('/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=50&page=5&sparkline=true&price_change_percentage=24h,7d'),
      onchainPools('trending_pools'),
      onchainPools('new_pools'),
    ]);
    state.coins = [...p3, ...p4, ...p5].map(coinRow);
    state.trendingPools = (tp.data || []).map((p) => poolRow(p, tp.included));
    state.newPools = (np.data || []).map((p) => poolRow(p, np.included));
    setDataMode(false);
  } catch (e) {
    const f = window.FALLBACK_DATA;
    if (f) {
      state.coins = (f.markets || []).map(coinRow);
      state.trendingPools = (f.trending_pools || []).map((p) => poolRow(p, f.trending_included));
      state.newPools = (f.new_pools || []).map((p) => poolRow(p, f.new_included));
      setDataMode(true);
      feed('warn', `Live API unreachable (${esc(e.message)}). Showing bundled sample snapshot from ${f.captured_at}; the agent will keep retrying.`, 'fallback');
    } else {
      $('#screener-body').innerHTML = `<tr><td colspan="8" class="muted">Could not load data: ${esc(e.message)}. Check your connection and press “Scan now”.</td></tr>`;
      return;
    }
  }
  renderScreener();
}

function currentRows() {
  let rows = state.tab === 'coins' ? state.coins : state.tab === 'trending' ? state.trendingPools : state.newPools;
  const q = $('#filter-search').value.trim().toLowerCase();
  const minLiq = parseFloat($('#filter-liq').value) || 0;
  const minMove = parseFloat($('#filter-move').value) || 0;
  const risk = $('#filter-risk').value;
  const sort = $('#sort-by').value;
  rows = rows.map((r) => ({ ...r, safety: quickSafety(r) }));
  rows = rows.filter((r) => {
    if (q && !(r.name.toLowerCase().includes(q) || (r.symbol || '').toLowerCase().includes(q))) return false;
    if (minLiq && (r.liquidity == null || r.liquidity < minLiq)) return false;
    if (minMove && Math.abs(r.change24 || 0) < minMove) return false;
    if (risk && riskBand(r.safety) !== risk) return false;
    return true;
  });
  const key = { mcap: 'mcap', change24: 'change24', volume: 'volume24', liq: 'liquidity', safety: 'safety' }[sort];
  rows.sort((a, b) => (b[key] ?? -Infinity) - (a[key] ?? -Infinity));
  return rows;
}

function renderScreener() {
  const rows = currentRows();
  const body = $('#screener-body');
  if (!rows.length) { body.innerHTML = '<tr><td colspan="8" class="muted">No tokens match these filters.</td></tr>'; }
  else {
    body.innerHTML = rows.slice(0, 60).map((r) => {
      const watched = state.watchlist.some((w) => w.id === r.id);
      return `<tr data-id="${esc(r.id)}" data-kind="${r.kind}">
        <td><div class="tok">${r.image ? `<img src="${esc(r.image)}" alt="" loading="lazy" onerror="this.style.display='none'">` : ''}<div>${esc(r.name)}<div class="sym">${esc(r.symbol)}${r.rank ? ' · #' + r.rank : ''}${r.dex ? ' · ' + esc(r.dex) : ''}</div></div></div></td>
        <td>${fmtUSD(r.price, 4)}</td>
        <td class="${pctClass(r.change24)}">${fmtPct(r.change24)}</td>
        <td>${fmtBig(r.mcap)}</td>
        <td>${fmtBig(r.volume24)}</td>
        <td>${r.liquidity != null ? fmtBig(r.liquidity) : '—'}</td>
        <td><span class="badge badge-${riskBand(r.safety)}">${r.safety} · ${riskLabel(r.safety)}</span></td>
        <td><button class="star ${watched ? 'on' : ''}" data-watch="${esc(r.id)}" title="Toggle watchlist">★</button></td>
      </tr>`;
    }).join('');
  }
  const notes = {
    coins: 'Long-tail coins = CoinGecko market-cap ranks ~101–250 (pages 3–5). Click a row for a full due-diligence report.',
    trending: 'Solana pools trending now on CoinGecko onchain data. Safety badge is a quick heuristic; the report runs the full model.',
    new: 'Newest Solana pools. Most new pools are high risk — the agent flags thin liquidity and live mint authority automatically.',
  };
  $('#screener-note').textContent = notes[state.tab] + (demoMode ? ' (Demo snapshot shown.)' : '');
  body.querySelectorAll('tr[data-id]').forEach((tr) => tr.addEventListener('click', (ev) => {
    if (ev.target.closest('[data-watch]')) return;
    const rowsAll = [...state.coins, ...state.trendingPools, ...state.newPools];
    const row = rowsAll.find((r) => r.id === tr.dataset.id);
    if (row) openReport(row);
  }));
  body.querySelectorAll('[data-watch]').forEach((b) => b.addEventListener('click', () => toggleWatch(b.dataset.watch)));
}

/* ---------------- Watchlist ---------------- */
function saveWatch() { localStorage.setItem('lts_watchlist', JSON.stringify(state.watchlist)); renderWatch(); renderScreener(); }
function toggleWatch(id) {
  const rowsAll = [...state.coins, ...state.trendingPools, ...state.newPools];
  const row = rowsAll.find((r) => r.id === id);
  const i = state.watchlist.findIndex((w) => w.id === id);
  if (i >= 0) { state.watchlist.splice(i, 1); feed('info', `Removed ${esc(row?.symbol || id)} from watchlist.`, 'watchlist'); }
  else if (row) {
    state.watchlist.push({ id: row.id, kind: row.kind, coinId: row.coinId || '', mint: row.mint || '', name: row.name, symbol: row.symbol });
    feed('good', `Now watching ${esc(row.symbol)} (${esc(row.name)}). The agent will alert on ±10% moves and liquidity drops.`, 'watchlist');
  }
  saveWatch();
}
function renderWatch() {
  const el = $('#watchlist');
  if (!state.watchlist.length) { el.innerHTML = '<p class="muted small">Empty. Star a token in the screener and the agent will monitor it.</p>'; return; }
  el.innerHTML = state.watchlist.map((w) => {
    const row = [...state.coins, ...state.trendingPools, ...state.newPools].find((r) => r.id === w.id);
    return `<div class="watch-row" data-watch-open="${esc(w.id)}"><span><strong>${esc(w.symbol)}</strong> <span class="muted">${esc(w.name)}</span></span>
      <span class="${pctClass(row?.change24)}">${row ? fmtUSD(row.price, 4) + ' · ' + fmtPct(row.change24) : '—'}</span>
      <button class="rm" data-watch-rm="${esc(w.id)}" title="Remove">✕</button></div>`;
  }).join('');
  el.querySelectorAll('[data-watch-open]').forEach((d) => d.addEventListener('click', (ev) => {
    if (ev.target.closest('[data-watch-rm]')) return;
    const w = state.watchlist.find((x) => x.id === d.dataset.watchOpen);
    if (w) openReport(w);
  }));
  el.querySelectorAll('[data-watch-rm]').forEach((b) => b.addEventListener('click', () => toggleWatch(b.dataset.watchRm)));
}

/* ---------------- Agent console ---------------- */
function feed(kind, html, src) {
  const el = $('#agent-feed');
  const div = document.createElement('div');
  div.className = 'feed-item ' + kind;
  div.innerHTML = `<span class="t">${timeNow()}</span> ${html}${src ? `<span class="src">${esc(src)}</span>` : ''}`;
  el.prepend(div);
  while (el.children.length > 40) el.lastChild.remove();
}

async function agentScan(manual = false) {
  if (state.agentPaused && !manual) return;
  $('#agent-status-text').textContent = 'Agent scanning…';
  try {
    await loadScreener();
    renderWatch();
    const movers = state.trendingPools.filter((p) => Math.abs(p.change24 || 0) >= 20);
    movers.slice(0, 3).forEach((p) => feed(p.change24 > 0 ? 'good' : 'alert',
      `<strong>${esc(p.symbol)}</strong> moved ${fmtPct(p.change24)} in 24h (liquidity ${fmtBig(p.liquidity)}, volume ${fmtBig(p.volume24)}). Click it in Trending pools for a full report.`,
      'onchain/trending_pools'));
    const thin = state.newPools.filter((p) => (p.liquidity || 0) < 10000);
    if (thin.length) feed('warn', `${thin.length} of the newest Solana pools have under $10K liquidity — treat as high risk until depth builds.`, 'onchain/new_pools');
    // watchlist alerts
    state.watchlist.forEach((w) => {
      const row = [...state.coins, ...state.trendingPools, ...state.newPools].find((r) => r.id === w.id);
      if (!row || row.price == null) return;
      const prev = state.lastPrices[w.id];
      if (prev && Math.abs((row.price / prev - 1) * 100) >= 10) {
        feed('alert', `Watchlist alert: <strong>${esc(w.symbol)}</strong> moved ${fmtPct((row.price / prev - 1) * 100)} since the last scan (now ${fmtUSD(row.price, 4)}).`, 'watchlist');
      }
      state.lastPrices[w.id] = row.price;
    });
    if (!movers.length && !thin.length) feed('info', 'Scan complete. No extreme movers in trending pools; long-tail screener refreshed.', 'coins/markets');
    $('#agent-status-text').textContent = state.agentPaused ? 'Agent paused' : 'Agent scanning';
  } catch (e) {
    feed('warn', `Scan hit a snag (${esc(e.message)}). Will retry on the next cycle.`, 'agent');
  }
  scheduleNext();
}
function scheduleNext() {
  clearTimeout(state.scanTimer);
  if (state.agentPaused) { $('#next-scan').textContent = ''; return; }
  state.nextScanAt = Date.now() + CFG.SCAN_INTERVAL_MS;
  state.scanTimer = setTimeout(() => agentScan(), CFG.SCAN_INTERVAL_MS);
}
setInterval(() => {
  if (state.agentPaused) return;
  const s = Math.max(0, Math.round((state.nextScanAt - Date.now()) / 1000));
  $('#next-scan').textContent = `next scan in ${s}s`;
}, 1000);

/* ---------------- Due-diligence report ---------------- */
async function gatherDD(row) {
  const d = { row, sources: [] };
  const mint = row.mint && isMint(row.mint) ? row.mint : '';
  // Coin-level data (when a CoinGecko coin id is known or resolvable)
  let coinId = row.coinId || '';
  if (mint && !coinId) {
    try {
      const t = await onchainToken(mint);
      d.token = t.data?.attributes || {};
      coinId = d.token.coingecko_coin_id || '';
      d.sources.push('CoinGecko onchain: token');
    } catch (e) { d.tokenError = e.message; }
  }
  if (mint) {
    try {
      const info = await onchainTokenInfo(mint);
      d.tokenInfo = info.data?.attributes || {};
      if (!d.token) d.token = d.tokenInfo;
      d.sources.push('CoinGecko onchain: token info');
    } catch (e) { /* optional */ }
    try {
      const pools = await onchainTokenPools(mint);
      d.pools = (pools.data || []).map((p) => poolRow(p, pools.included));
      d.sources.push('CoinGecko onchain: token pools');
    } catch (e) { /* optional */ }
    // Solana RPC: mint/freeze authority + holder concentration
    try {
      const acc = await rpc('getAccountInfo', [mint, { encoding: 'jsonParsed' }]);
      const info = acc?.value?.data?.parsed?.info;
      if (info) {
        d.mintAuthority = info.mintAuthority || null;
        d.freezeAuthority = info.freezeAuthority || null;
        d.supply = parseFloat(info.supply) / Math.pow(10, info.decimals || 0);
        d.sources.push('Solana RPC: getAccountInfo (mint)');
      }
    } catch (e) { d.rpcFailed = true; }
    try {
      const largest = await rpc('getTokenLargestAccounts', [mint]);
      const accs = largest?.value || [];
      if (accs.length && d.supply) {
        const top10 = accs.slice(0, 10).reduce((s, a) => s + (a.uiAmount || 0), 0);
        d.top10Share = top10 / d.supply;
        d.top1Share = (accs[0]?.uiAmount || 0) / d.supply;
        d.sources.push('Solana RPC: getTokenLargestAccounts');
      }
    } catch (e) { /* optional */ }
  }
  if (coinId) {
    d.coinId = coinId;
    try {
      const c = await cg(`/coins/${coinId}?localization=false&tickers=false&market_data=true&community_data=false&developer_data=false`);
      d.coin = c;
      d.sources.push(`CoinGecko: coins/${coinId}`);
      const cat = (c.categories || [])[0];
      if (cat) {
        try {
          const cats = await cg('/coins/categories?order=market_cap_change_24h_desc');
          d.category = cats.find((x) => x.name === cat) || { name: cat };
          d.sources.push('CoinGecko: coins/categories');
        } catch (e) { /* optional */ }
      }
    } catch (e) { d.coinError = e.message; }
    try {
      const mc = await cg(`/coins/${coinId}/market_chart?vs_currency=usd&days=7`);
      d.chart = mc;
      d.sources.push(`CoinGecko: coins/${coinId}/market_chart`);
    } catch (e) { /* optional */ }
  }
  if (!d.chart && d.pools?.length) {
    // Onchain OHLCV for tokens without a CoinGecko coin page (true long tail).
    try {
      const poolId = d.pools[0].id.replace('solana_', '');
      const url = CFG.COINGECKO_API_KEY
        ? `${CG_PRO}/onchain/networks/solana/pools/${poolId}/ohlcv/hour?limit=168`
        : `${GT}/networks/solana/pools/${poolId}/ohlcv/hour?limit=168`;
      const o = await fetchJSON(url, CFG.COINGECKO_API_KEY ? { headers: { 'x-cg-pro-api-key': CFG.COINGECKO_API_KEY } } : {});
      const list = (o.data?.attributes?.ohlcv_list || []).slice().reverse();
      if (list.length > 1) {
        d.chart = { prices: list.map((c) => [c[0] * 1000, c[4]]), total_volumes: list.map((c) => [c[0] * 1000, c[5]]) };
        d.sources.push('CoinGecko onchain: pool OHLCV (hourly, 7d)');
      }
    } catch (e) { /* optional */ }
  }
  if (!d.chart && row.sparkline?.length) {
    d.chart = { prices: row.sparkline.map((p, i) => [Date.now() - (row.sparkline.length - i) * 36e5, p]), total_volumes: [] };
  }
  if (demoMode && mint && window.FALLBACK_DATA) {
    const f = window.FALLBACK_DATA;
    const fbPools = [...(f.trending_pools || []).map((p) => poolRow(p, f.trending_included)),
                     ...(f.new_pools || []).map((p) => poolRow(p, f.new_included))];
    const mine = fbPools.filter((p) => p.mint === mint);
    if (mine.length) {
      d.pools = mine;
      row.name = mine[0].name; row.symbol = mine[0].symbol; row.price = mine[0].price;
      row.change24 = mine[0].change24; row.volume24 = mine[0].volume24;
      row.mcap = mine[0].mcap; row.fdv = mine[0].fdv; row.image = mine[0].image;
      d.sources.push('Demo snapshot: onchain pools');
    }
  }
  if (!d.chart && demoMode && window.FALLBACK_DATA?.chart && (d.coinId === 'solana' || row.coinId === 'solana')) {
    d.chart = window.FALLBACK_DATA.chart;
  }
  // Comparables: same-category or nearest market-cap peers from loaded coins
  const mcap = d.coin?.market_data?.market_cap?.usd || row.mcap;
  if (mcap) {
    d.comparables = state.coins
      .filter((c) => c.id !== coinId && c.mcap)
      .sort((a, b) => Math.abs(Math.log(a.mcap / mcap)) - Math.abs(Math.log(b.mcap / mcap)))
      .slice(0, 4);
  }
  return d;
}

/* Transparent safety model: 0–100, higher = safer. Every factor is shown. */
function safetyModel(d) {
  const row = d.row;
  const md = d.coin?.market_data || {};
  const liquidity = d.pools?.length ? d.pools.reduce((s, p) => s + (p.liquidity || 0), 0) : row.liquidity;
  const volume24 = md.total_volume?.usd ?? row.volume24;
  const mcap = md.market_cap?.usd ?? row.mcap;
  const fdv = md.fully_diluted_valuation?.usd ?? row.fdv;
  const factors = [];
  const add = (name, score, weight, note) => factors.push({ name, score: Math.max(0, Math.min(100, Math.round(score))), weight, note });

  if (liquidity != null) {
    const s = liquidity < 5000 ? 5 : liquidity < 20000 ? 20 : liquidity < 100000 ? 45 : liquidity < 500000 ? 65 : liquidity < 2000000 ? 82 : 95;
    add('Liquidity depth', s, 25, `${fmtBig(liquidity)} across ${d.pools?.length || 1} pool(s). Thin liquidity means exits move the price.`);
  } else add('Liquidity depth', 50, 25, 'No onchain pool data available for this asset.');

  if (d.top10Share != null) {
    const s = d.top10Share > 0.8 ? 8 : d.top10Share > 0.6 ? 25 : d.top10Share > 0.4 ? 50 : d.top10Share > 0.25 ? 70 : 88;
    add('Holder concentration', s, 20, `Top 10 accounts hold ${(d.top10Share * 100).toFixed(1)}% of supply (largest single: ${((d.top1Share || 0) * 100).toFixed(1)}%). Note: pool and exchange wallets inflate this figure.`);
  } else add('Holder concentration', 50, 20, d.row.mint ? 'Holder data unavailable right now (Solana RPC unreachable or rate-limited).' : 'Holder data unavailable (needs a Solana mint address).');

  if (d.mintAuthority !== undefined) {
    let s = 90; const notes = [];
    if (d.mintAuthority) { s -= 45; notes.push('mint authority is still active — supply can be inflated'); } else notes.push('mint authority revoked');
    if (d.freezeAuthority) { s -= 25; notes.push('freeze authority is active — accounts can be frozen'); } else notes.push('freeze authority revoked');
    add('Authority safety', s, 20, notes.join('; ') + '.');
  } else add('Authority safety', 55, 20, d.row.mint ? 'Mint account could not be read right now (Solana RPC unreachable or rate-limited).' : 'Mint account not checked (no Solana mint address).');

  if (volume24 != null && liquidity) {
    const r = volume24 / liquidity;
    const s = r > 5 ? 25 : r > 2 ? 45 : r > 0.3 ? 80 : r > 0.05 ? 65 : 40;
    add('Volume authenticity', s, 15, `24h volume / liquidity = ${r.toFixed(2)}. Extreme ratios can signal wash trading or a fragile book.`);
  } else if (volume24 != null && mcap) {
    const r = volume24 / mcap;
    add('Volume authenticity', r > 1 ? 35 : r > 0.05 ? 75 : 55, 15, `24h volume is ${(r * 100).toFixed(1)}% of market cap.`);
  } else add('Volume authenticity', 50, 15, 'Volume data unavailable.');

  const created = d.pools?.[0]?.poolCreated || row.poolCreated;
  if (created) {
    const ageD = (Date.now() - new Date(created)) / 864e5;
    add('Track record', ageD < 1 ? 10 : ageD < 7 ? 35 : ageD < 30 ? 60 : ageD < 180 ? 80 : 92, 10,
      `Oldest tracked pool is ${ageD < 1 ? Math.round(ageD * 24) + 'h' : Math.round(ageD) + 'd'} old. New pools carry the highest rug risk.`);
  } else if (row.rank) add('Track record', row.rank <= 150 ? 85 : 65, 10, `CoinGecko market-cap rank #${row.rank}.`);
  else add('Track record', 50, 10, 'Age data unavailable.');

  if (fdv && mcap) {
    const r = fdv / mcap;
    add('Valuation stretch (FDV/MCap)', r > 5 ? 20 : r > 3 ? 40 : r > 1.5 ? 65 : 88, 10,
      `FDV is ${r.toFixed(2)}× market cap. High multiples mean heavy future unlock dilution.`);
  } else add('Valuation stretch (FDV/MCap)', 55, 10, 'FDV data unavailable.');

  const totalW = factors.reduce((s, f) => s + f.weight, 0);
  const score = Math.round(factors.reduce((s, f) => s + f.score * f.weight, 0) / totalW);
  return { score, factors, liquidity, volume24, mcap, fdv };
}

function whyMoved(d) {
  const out = [];
  const row = d.row;
  const md = d.coin?.market_data || {};
  const ch24 = md.price_change_percentage_24h ?? row.change24;
  if (ch24 != null) out.push(`Price moved <strong>${fmtPct(ch24)}</strong> in 24h${md.price_change_percentage_7d != null ? ` and ${fmtPct(md.price_change_percentage_7d)} over 7d` : ''}.<span class="src">coins/${esc(d.coinId || 'markets')}</span>`);
  if (d.category?.market_cap_change_24h != null && ch24 != null) {
    const rel = ch24 - d.category.market_cap_change_24h;
    out.push(`Its category “${esc(d.category.name)}” moved ${fmtPct(d.category.market_cap_change_24h)} in 24h — this token ${rel >= 0 ? 'outperformed' : 'lagged'} the category by ${Math.abs(rel).toFixed(1)} pts, so the move looks ${Math.abs(rel) < 3 ? 'sector-driven' : 'token-specific'}.<span class="src">coins/categories</span>`);
  }
  const vols = d.chart?.total_volumes || [];
  if (vols.length > 8) {
    const last = vols[vols.length - 1][1];
    const avg = vols.slice(0, -1).reduce((s, v) => s + v[1], 0) / (vols.length - 1);
    if (avg > 0) out.push(`Latest 24h volume is <strong>${(last / avg).toFixed(2)}×</strong> the 7-day average — ${last / avg > 1.8 ? 'a clear volume spike behind the move' : last / avg < 0.6 ? 'the move happened on thin volume, treat with caution' : 'volume is in line with recent days'}.<span class="src">market_chart</span>`);
  }
  if (d.pools?.length) {
    const p = d.pools[0];
    out.push(`Top pool (${esc(p.dex || 'DEX')}) shows ${p.txns24 || 0} trades in 24h and ${fmtPct(p.change1h)} in the last hour.<span class="src">onchain/token pools</span>`);
  }
  if (state.trendingPools.some((p) => p.mint && p.mint === row.mint)) out.push(`The token is currently in Solana's trending pools — attention is elevated right now.<span class="src">onchain/trending_pools</span>`);
  if (!out.length) out.push('Not enough live data to explain the move yet. Add a CoinGecko API key in config.js for deeper history.');
  return out;
}

function buildMemo(d, model) {
  const row = d.row;
  const md = d.coin?.market_data || {};
  const price = md.current_price?.usd ?? row.price;
  const name = d.coin?.name || row.name;
  const sym = (d.coin?.symbol || row.symbol || '').toUpperCase();
  const L = [];
  L.push(`# Due-Diligence Memo — ${name} (${sym})`);
  L.push(`Generated by LongTail Scout · ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC · Data provided by [CoinGecko API](https://www.coingecko.com/en/api/)`);
  L.push('');
  L.push(`## Verdict`);
  L.push(`Safety score **${model.score}/100** (${riskLabel(model.score)}). ` +
    (model.score >= 65 ? 'Liquidity and structure look comparatively sound for a long-tail asset; standard position sizing still applies.' :
     model.score >= 40 ? 'Mixed picture: some structural risks are present. Size small and verify the flagged factors before acting.' :
     'Multiple structural red flags. Treat as speculative at best; most long-tail losses come from tokens shaped like this.'));
  L.push('');
  L.push(`## Key figures (each traceable to its source)`);
  L.push(`- Price: ${fmtUSD(price, 4)} [CoinGecko: ${d.coinId ? 'coins/' + d.coinId : 'coins/markets'}]`);
  L.push(`- 24h change: ${fmtPct(md.price_change_percentage_24h ?? row.change24)} [CoinGecko: market data]`);
  L.push(`- Market cap: ${fmtBig(model.mcap)} · FDV: ${fmtBig(model.fdv)} [CoinGecko: market data]`);
  L.push(`- 24h volume: ${fmtBig(model.volume24)} [CoinGecko: market data]`);
  if (model.liquidity != null) L.push(`- Onchain liquidity: ${fmtBig(model.liquidity)} [CoinGecko onchain: token pools]`);
  if (d.top10Share != null) L.push(`- Top-10 holder share: ${(d.top10Share * 100).toFixed(1)}% of supply [Solana RPC: getTokenLargestAccounts]`);
  if (d.mintAuthority !== undefined) L.push(`- Mint authority: ${d.mintAuthority ? 'ACTIVE (' + d.mintAuthority.slice(0, 8) + '…)' : 'revoked'} · Freeze authority: ${d.freezeAuthority ? 'ACTIVE' : 'revoked'} [Solana RPC: getAccountInfo]`);
  if (row.mint) L.push(`- Solana mint: ${row.mint}`);
  L.push('');
  L.push(`## Risk factors`);
  model.factors.forEach((f) => L.push(`- ${f.name}: ${f.score}/100 (weight ${f.weight}%) — ${f.note}`));
  L.push('');
  L.push(`## Why did it move?`);
  whyMoved(d).forEach((w) => L.push('- ' + w.replace(/<[^>]+>/g, '')));
  if (d.comparables?.length) {
    L.push('');
    L.push(`## Comparables (nearest market cap)`);
    d.comparables.forEach((c) => L.push(`- ${c.name} (${c.symbol}): ${fmtBig(c.mcap)} mcap, ${fmtPct(c.change24)} 24h [CoinGecko: coins/markets]`));
  }
  L.push('');
  L.push(`## Sources`);
  d.sources.forEach((s) => L.push('- ' + s));
  L.push('');
  L.push(`_Research tool output, not financial advice. Verify every figure at the source before acting._`);
  return L.join('\n');
}

function drawChart(canvas, prices) {
  const ctx = canvas.getContext('2d');
  const W = canvas.width = canvas.clientWidth * 2;
  const H = canvas.height = 440;
  ctx.clearRect(0, 0, W, H);
  if (!prices || prices.length < 2) { ctx.fillStyle = '#93a0c4'; ctx.font = '28px sans-serif'; ctx.fillText('No chart data', 30, 60); return; }
  const vals = prices.map((p) => p[1]);
  const min = Math.min(...vals), max = Math.max(...vals);
  const pad = (max - min) * 0.08 || max * 0.01 || 1;
  const lo = min - pad, hi = max + pad;
  const up = vals[vals.length - 1] >= vals[0];
  ctx.strokeStyle = 'rgba(147,160,196,.25)'; ctx.lineWidth = 1;
  for (let i = 1; i <= 3; i++) { const y = (H / 4) * i; ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke(); }
  ctx.beginPath();
  vals.forEach((v, i) => {
    const x = (i / (vals.length - 1)) * (W - 20) + 10;
    const y = H - 20 - ((v - lo) / (hi - lo)) * (H - 50);
    i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
  });
  ctx.strokeStyle = up ? '#69f0ae' : '#ff6b6b'; ctx.lineWidth = 3; ctx.stroke();
  ctx.lineTo(W - 10, H - 20); ctx.lineTo(10, H - 20); ctx.closePath();
  ctx.fillStyle = up ? 'rgba(105,240,174,.10)' : 'rgba(255,107,107,.10)'; ctx.fill();
  ctx.fillStyle = '#93a0c4'; ctx.font = '24px sans-serif';
  ctx.fillText(fmtUSD(max, 4), 14, 30);
  ctx.fillText(fmtUSD(min, 4), 14, H - 28);
}

async function openReport(row) {
  const body = $('#report-body');
  $('#report-panel').scrollIntoView({ behavior: 'smooth', block: 'start' });
  body.innerHTML = `<p class="skeleton">🤖 Agent is gathering data for <strong>${esc(row.name || row.symbol)}</strong> — price history, pools, holders, authorities…</p>`;
  feed('info', `Due diligence started for <strong>${esc(row.symbol || row.name)}</strong>.`, 'agent');
  try {
    const d = await gatherDD(row);
    const model = safetyModel(d);
    const md = d.coin?.market_data || {};
    const price = md.current_price?.usd ?? row.price;
    const memo = buildMemo(d, model);
    state.currentReport = { d, model, memo };
    const gaugeColor = model.score >= 65 ? 'var(--green)' : model.score >= 40 ? 'var(--amber)' : 'var(--red)';
    body.innerHTML = `
      <div class="report-head">
        ${row.image || d.coin?.image?.large ? `<img src="${esc(d.coin?.image?.large || row.image)}" alt="" onerror="this.style.display='none'">` : ''}
        <div><h3>${esc(d.coin?.name || row.name)} <span class="muted">(${(d.coin?.symbol || row.symbol || '').toUpperCase()})</span></h3>
        ${row.mint ? `<div class="mono">${esc(row.mint)}</div>` : ''}
        <div class="muted small">Sources: ${d.sources.map(esc).join(' · ') || 'screener snapshot'}</div></div>
      </div>
      <div class="stats">
        <div class="stat"><div class="k">Price</div><div class="v">${fmtUSD(price, 4)}</div></div>
        <div class="stat"><div class="k">24h change</div><div class="v ${pctClass(md.price_change_percentage_24h ?? row.change24)}">${fmtPct(md.price_change_percentage_24h ?? row.change24)}</div></div>
        <div class="stat"><div class="k">Market cap</div><div class="v">${fmtBig(model.mcap)}</div></div>
        <div class="stat"><div class="k">FDV</div><div class="v">${fmtBig(model.fdv)}</div></div>
        <div class="stat"><div class="k">Volume 24h</div><div class="v">${fmtBig(model.volume24)}</div></div>
        <div class="stat"><div class="k">Liquidity</div><div class="v">${model.liquidity != null ? fmtBig(model.liquidity) : '—'}</div></div>
        ${d.top10Share != null ? `<div class="stat"><div class="k">Top-10 holders</div><div class="v">${(d.top10Share * 100).toFixed(1)}%</div></div>` : ''}
        ${d.mintAuthority !== undefined ? `<div class="stat"><div class="k">Mint authority</div><div class="v" style="color:${d.mintAuthority ? 'var(--red)' : 'var(--green)'}">${d.mintAuthority ? 'Active ⚠️' : 'Revoked ✓'}</div></div>` : ''}
      </div>
      <canvas class="chart" id="dd-chart"></canvas>
      <div class="score-wrap">
        <div class="gauge"><div class="muted small">SAFETY SCORE</div><div class="num" style="color:${gaugeColor}">${model.score}</div><div class="muted">/ 100 · ${riskLabel(model.score)}</div></div>
        <div>${model.factors.map((f) => `<div class="factor"><div class="lab"><span>${esc(f.name)} (w ${f.weight}%)</span><span>${f.score}/100</span></div><div class="bar"><div class="fill" style="width:${f.score}%;background:${f.score >= 65 ? 'var(--green)' : f.score >= 40 ? 'var(--amber)' : 'var(--red)'}"></div></div><div class="muted small">${esc(f.note)}</div></div>`).join('')}</div>
      </div>
      <h4 class="sec">Why did it move?</h4>
      <ul class="why">${whyMoved(d).map((w) => `<li>${w}</li>`).join('')}</ul>
      ${d.comparables?.length ? `<h4 class="sec">Comparables (nearest market cap)</h4><div class="comparables">${d.comparables.map((c) => `<div class="comp" data-comp="${esc(c.id)}"><strong>${esc(c.symbol)}</strong> ${esc(c.name)}<br><span class="muted">${fmtBig(c.mcap)} mcap</span> · <span class="${pctClass(c.change24)}">${fmtPct(c.change24)}</span></div>`).join('')}</div>` : ''}
      <h4 class="sec">Agent memo (grounded, source-cited)</h4>
      <div class="row-btns"><button class="btn btn-small" id="copy-memo">Copy memo</button><button class="btn btn-small btn-ghost" id="dl-memo">Download .md</button><button class="btn btn-small btn-ghost" id="watch-this">★ Watch this token</button></div>
      <div class="memo">${esc(memo)}</div>`;
    drawChart($('#dd-chart'), d.chart?.prices);
    $('#copy-memo').addEventListener('click', async () => { await navigator.clipboard.writeText(memo); feed('good', 'Memo copied to clipboard.', 'report'); });
    $('#dl-memo').addEventListener('click', () => {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([memo], { type: 'text/markdown' }));
      a.download = `longtail-scout-${(row.symbol || 'token').toLowerCase()}-memo.md`; a.click();
    });
    $('#watch-this').addEventListener('click', () => toggleWatch(row.id));
    body.querySelectorAll('[data-comp]').forEach((el) => el.addEventListener('click', () => {
      const c = state.coins.find((x) => x.id === el.dataset.comp); if (c) openReport(c);
    }));
    feed(model.score >= 65 ? 'good' : model.score >= 40 ? 'warn' : 'alert',
      `Report ready: <strong>${esc(row.symbol || row.name)}</strong> safety score ${model.score}/100 (${riskLabel(model.score)}).`, 'report');
  } catch (e) {
    body.innerHTML = `<p class="muted">The agent could not complete this report: ${esc(e.message)}. Try again in a minute (public API rate limits), or add a free CoinGecko Demo key in config.js.</p>`;
  }
}

/* ---------------- Wallet (Phantom, read-only) ---------------- */
async function connectWallet() {
  const panel = $('#wallet-panel');
  const provider = window.solana;
  if (!provider?.isPhantom) {
    panel.innerHTML = `<p class="muted small">Phantom not detected in this browser. Install it from <a href="https://phantom.com" target="_blank" rel="noopener">phantom.com</a>, then reload. The rest of the app works without a wallet.</p>`;
    return;
  }
  try {
    const resp = await provider.connect();
    const pubkey = resp.publicKey.toString();
    panel.innerHTML = `<p class="small">Connected: <span class="mono">${esc(pubkey.slice(0, 6))}…${esc(pubkey.slice(-4))}</span><br><span class="muted">Loading balances via Solana RPC…</span></p>`;
    const [bal, tokenAccs] = await Promise.all([
      rpc('getBalance', [pubkey]),
      rpc('getTokenAccountsByOwner', [pubkey, { programId: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' }, { encoding: 'jsonParsed' }]),
    ]);
    const sol = (bal?.value || 0) / 1e9;
    const holdings = (tokenAccs?.value || [])
      .map((a) => a.account.data.parsed.info)
      .filter((i) => (i.tokenAmount.uiAmount || 0) > 0)
      .slice(0, 8);
    panel.innerHTML = `<p class="small">Connected: <span class="mono">${esc(pubkey.slice(0, 6))}…${esc(pubkey.slice(-4))}</span></p>
      <table><tr><td><strong>SOL</strong></td><td style="text-align:right">${sol.toFixed(4)}</td></tr>
      ${holdings.map((h) => `<tr><td class="mono">${esc(h.mint.slice(0, 4))}…${esc(h.mint.slice(-4))}</td><td style="text-align:right">${h.tokenAmount.uiAmount.toLocaleString()}</td><td><button class="btn btn-small btn-ghost" data-dd-mint="${esc(h.mint)}">DD</button></td></tr>`).join('')}</table>
      <p class="muted small">Read-only view. Press DD to run the agent's due diligence on a holding.</p>`;
    panel.querySelectorAll('[data-dd-mint]').forEach((b) => b.addEventListener('click', () => {
      const mint = b.dataset.ddMint;
      openReport({ kind: 'pool', id: 'mint_' + mint, mint, name: mint.slice(0, 6) + '…', symbol: 'TOKEN' });
    }));
    $('#wallet-btn').textContent = 'Wallet connected';
    feed('good', 'Phantom connected (read-only). Holdings loaded from Solana RPC.', 'wallet');
  } catch (e) {
    panel.innerHTML = `<p class="muted small">Connection declined or failed: ${esc(e.message)}</p>`;
  }
}

/* ---------------- Wiring ---------------- */
document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => {
  document.querySelectorAll('.tab').forEach((x) => x.classList.remove('active'));
  t.classList.add('active');
  state.tab = t.dataset.tab;
  renderScreener();
}));
['filter-search', 'filter-liq', 'filter-move', 'filter-risk', 'sort-by'].forEach((id) =>
  $('#' + id).addEventListener('input', renderScreener));
$('#show-api-toggle').addEventListener('change', (e) => document.body.classList.toggle('show-api', e.target.checked));
$('#scan-now').addEventListener('click', () => agentScan(true));
$('#pause-agent').addEventListener('click', () => {
  state.agentPaused = !state.agentPaused;
  $('#pause-agent').textContent = state.agentPaused ? 'Resume' : 'Pause';
  $('#agent-status').classList.toggle('paused', state.agentPaused);
  $('#agent-status-text').textContent = state.agentPaused ? 'Agent paused' : 'Agent scanning';
  if (!state.agentPaused) agentScan(true); else scheduleNext();
});
$('#wallet-btn').addEventListener('click', connectWallet);
$('#run-dd').addEventListener('click', () => {
  const v = $('#mint-input').value.trim();
  if (!isMint(v)) { feed('warn', 'That does not look like a Solana mint address (32–44 base58 characters).', 'report'); return; }
  openReport({ kind: 'pool', id: 'mint_' + v, mint: v, name: v.slice(0, 6) + '…', symbol: 'TOKEN' });
});
$('#mint-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#run-dd').click(); });

/* ---------------- Boot ---------------- */
renderWatch();
const tabParam = new URLSearchParams(location.search).get('tab');
if (['coins', 'trending', 'new'].includes(tabParam)) {
  state.tab = tabParam;
  document.querySelectorAll('.tab').forEach((x) => x.classList.toggle('active', x.dataset.tab === tabParam));
}
feed('info', 'LongTail Scout online. Scanning Solana trending pools, new pools and long-tail coins…', 'agent');
agentScan(true).then(() => {
  // Deep link: #mint=<address> opens a shareable due-diligence report.
  const m = location.hash.match(/mint=([1-9A-HJ-NP-Za-km-z]{32,44})/);
  if (m) openReport({ kind: 'pool', id: 'mint_' + m[1], mint: m[1], name: m[1].slice(0, 6) + '…', symbol: 'TOKEN' });
});
