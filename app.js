/*
 * DeregWatch app.js — browser shell around lib.js.
 *
 * Reads Subtensor mainnet storage directly over JSON-RPC (the public
 * finney endpoint sends CORS `*`), batching keys through
 * state_queryStorageAt in chunks. No API keys, no backend.
 *
 * Failure contract: if a refresh fails, the last good snapshot stays on
 * screen, labelled stale with the error. Numbers are never fabricated.
 */
'use strict';
const L = window.DeregLib;

const RPC_URL = 'https://entrypoint-finney.opentensor.ai:443';
const TAO_USD_URL =
  'https://api.coingecko.com/api/v3/simple/price?ids=bittensor&vs_currencies=usd';
const REFRESH_MS = 60000;
const CHUNK = 400; // storage keys per state_queryStorageAt request
const RAO = 1e9;

// Per-netuid storage items (identity hasher) and how to decode each.
const ITEMS = [
  ['NetworksAdded', (hex) => L.decodeBool(hex)],
  ['SubnetTAO', (hex) => raoToTao(L.decodeUnsigned(hex, 8))],
  ['SubnetAlphaIn', (hex) => raoToTao(L.decodeUnsigned(hex, 8))],
  ['SubnetAlphaOut', (hex) => raoToTao(L.decodeUnsigned(hex, 8))],
  ['SubnetVolume', (hex) => raoToTao(L.decodeUnsigned(hex, 16))],
  ['SubnetMovingPrice', (hex) => {
    const raw = L.decodeUnsigned(hex, 16);
    return raw == null ? null : Number(raw) / 2 ** 32; // fixed-point τ/alpha
  }],
  ['SubnetworkN', (hex) => num(L.decodeUnsigned(hex, 2))],
  ['MaxAllowedUids', (hex) => num(L.decodeUnsigned(hex, 2))],
  ['Tempo', (hex) => num(L.decodeUnsigned(hex, 2))],
  ['ImmunityPeriod', (hex) => num(L.decodeUnsigned(hex, 2))], // neuron immunity, blocks
  ['NetworkRegisteredAt', (hex) => num(L.decodeUnsigned(hex, 8))],
  ['Burn', (hex) => raoToTao(L.decodeUnsigned(hex, 8))],
];
const FIELD = {
  NetworksAdded: 'added',
  SubnetTAO: 'taoReserve',
  SubnetAlphaIn: 'alphaIn',
  SubnetAlphaOut: 'alphaOut',
  SubnetVolume: 'volume',
  SubnetMovingPrice: 'movingPrice',
  SubnetworkN: 'neurons',
  MaxAllowedUids: 'maxUids',
  Tempo: 'tempo',
  ImmunityPeriod: 'neuronImmunityPeriod',
  NetworkRegisteredAt: 'registeredAt',
  Burn: 'burn',
};

function num(big) {
  return big == null ? null : Number(big);
}
function raoToTao(big) {
  return big == null ? null : Number(big) / RAO;
}

const state = {
  rows: [], // enriched subnet records (lib.computeRisk output)
  meta: null, // { block, fetchedAt, totalNetworks, subnetLimit, networkImmunityBlocks, networkRateLimit }
  taoUsd: null,
  sortKey: 'riskScore',
  sortDir: -1,
  selectedNetuid: null,
  loading: false,
  nextRefreshAt: null,
};

const $ = (id) => document.getElementById(id);
const esc = (s) =>
  String(s == null ? '' : s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]
  );
const safeUrl = (u) =>
  typeof u === 'string' && /^https?:\/\/[^\s"'<>]+$/i.test(u.trim()) ? u.trim() : null;

/* ---------------------------------------------------------------- RPC */
let rpcId = 0;
async function rpc(method, params) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  try {
    const res = await fetch(RPC_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error('RPC HTTP ' + res.status);
    const json = await res.json();
    if (json.error) throw new Error('RPC error: ' + (json.error.message || JSON.stringify(json.error)));
    return json.result;
  } finally {
    clearTimeout(timer);
  }
}

async function queryStorage(keys) {
  const out = new Map();
  const chunks = [];
  for (let i = 0; i < keys.length; i += CHUNK) chunks.push(keys.slice(i, i + CHUNK));
  const results = await Promise.all(chunks.map((c) => rpc('state_queryStorageAt', [c])));
  for (const r of results) {
    for (const [key, value] of (r && r[0] && r[0].changes) || []) out.set(key, value);
  }
  return out;
}

async function fetchIdentities() {
  // SubnetIdentitiesV3 uses Blake2_128Concat; enumerate keys under the
  // prefix and read the netuid from each key's concat suffix (see lib.js).
  const prefix = L.identityKeyPrefix();
  const keys = [];
  let start = null;
  for (let page = 0; page < 10; page++) {
    const params = start ? [prefix, 100, start] : [prefix, 100];
    const batch = await rpc('state_getKeysPaged', params);
    if (!batch || batch.length === 0) break;
    keys.push(...batch);
    start = batch[batch.length - 1];
    if (batch.length < 100) break;
  }
  const values = await queryStorage(keys);
  const byNetuid = new Map();
  for (const key of keys) {
    const netuid = L.parseIdentityKeyNetuid(key);
    const identity = L.decodeSubnetIdentity(values.get(key));
    if (netuid != null && identity) byNetuid.set(netuid, identity);
  }
  return byNetuid;
}

async function fetchSnapshot() {
  const header = await rpc('chain_getHeader', []);
  const block = parseInt(header.number, 16);

  const plainKeys = {
    totalNetworks: L.storageKey('TotalNetworks'),
    subnetLimit: L.storageKey('SubnetLimit'),
    networkImmunityBlocks: L.storageKey('NetworkImmunityPeriod'),
    networkRateLimit: L.storageKey('NetworkRateLimit'),
  };
  const plain = await queryStorage(Object.values(plainKeys));
  const totalNetworks = num(L.decodeUnsigned(plain.get(plainKeys.totalNetworks), 2));
  const subnetLimit = num(L.decodeUnsigned(plain.get(plainKeys.subnetLimit), 2));
  const networkImmunityBlocks = num(
    L.decodeUnsigned(plain.get(plainKeys.networkImmunityBlocks), 8)
  );
  const networkRateLimit = num(L.decodeUnsigned(plain.get(plainKeys.networkRateLimit), 8));

  // Scan every possible slot (netuids are reused after deregistration,
  // so existence is decided by NetworksAdded, not by contiguity).
  const scanMax = Math.min(Math.max(subnetLimit || 0, totalNetworks || 0, 160), 512);
  const keys = [];
  for (let netuid = 0; netuid < scanMax; netuid++) {
    for (const [item] of ITEMS) keys.push(L.storageKey(item, netuid));
  }
  const [values, identities] = await Promise.all([queryStorage(keys), fetchIdentities()]);

  const subnets = [];
  for (let netuid = 0; netuid < scanMax; netuid++) {
    const rec = { netuid };
    for (const [item, decode] of ITEMS) {
      rec[FIELD[item]] = decode(values.get(L.storageKey(item, netuid)));
    }
    if (rec.added !== true) continue;
    const identity = identities.get(netuid) || null;
    rec.identity = identity;
    rec.name = (identity && identity.name) || 'SN' + netuid;
    rec.spotPrice =
      netuid !== 0 && rec.alphaIn > 0 && rec.taoReserve != null
        ? rec.taoReserve / rec.alphaIn
        : null;
    subnets.push(rec);
  }
  if (subnets.length === 0) throw new Error('RPC returned no subnets — refusing to render an empty board.');

  return {
    rows: L.computeRisk(subnets, { currentBlock: block, networkImmunityBlocks }),
    meta: {
      block,
      fetchedAt: new Date(),
      totalNetworks,
      subnetLimit,
      networkImmunityBlocks,
      networkRateLimit,
    },
  };
}

async function fetchTaoUsd() {
  try {
    const res = await fetch(TAO_USD_URL);
    if (!res.ok) return null;
    const json = await res.json();
    const v = json && json.bittensor && json.bittensor.usd;
    return Number.isFinite(v) ? v : null;
  } catch {
    return null; // dashboard must work without it
  }
}

/* ------------------------------------------------------------ rendering */
const BAND_COLORS = {
  Critical: '#ff5d5d', High: '#ff8a4c', Elevated: '#f5c544',
  Watch: '#7cc7ff', Healthy: '#4ade80', Root: '#b49aff', Unknown: '#93a1bb',
};

const COLUMNS = [
  { key: 'netuid', label: 'Subnet', value: (s) => s.netuid },
  { key: 'riskScore', label: 'Risk', value: (s) => s.riskScore },
  { key: 'pruneRank', label: 'Prune queue', value: (s) => s.pruneRank },
  { key: 'movingPrice', label: 'EMA price τ', value: (s) => s.movingPrice },
  { key: 'spotPrice', label: 'Spot τ', value: (s) => s.spotPrice },
  { key: 'taoReserve', label: 'TAO reserve', value: (s) => s.taoReserve },
  { key: 'emissionShareProxy', label: 'Emission proxy', value: (s) => s.emissionShareProxy },
  { key: 'neurons', label: 'Neurons', value: (s) => s.neurons },
  { key: 'ageBlocks', label: 'Age', value: (s) => s.ageBlocks },
  { key: 'immunityRemainingBlocks', label: 'Immunity left', value: (s) => s.immunityRemainingBlocks },
  { key: 'volume', label: 'Volume τ', value: (s) => s.volume },
];

function visibleRows() {
  const q = $('search').value.trim().toLowerCase();
  const band = $('bandFilter').value;
  const eligibleOnly = $('eligibleOnly').checked;
  const col = COLUMNS.find((c) => c.key === state.sortKey) || COLUMNS[1];
  const rows = state.rows.filter((s) => {
    if (band && s.riskBand !== band) return false;
    if (eligibleOnly && s.eligibleForPruning !== true) return false;
    if (q && !s.name.toLowerCase().includes(q) && String(s.netuid) !== q.replace(/^sn/, ''))
      return false;
    return true;
  });
  rows.sort((a, b) => {
    const va = col.value(a);
    const vb = col.value(b);
    if (va == null && vb == null) return a.netuid - b.netuid;
    if (va == null) return 1; // nulls last, either direction
    if (vb == null) return -1;
    return (va - vb) * state.sortDir || a.netuid - b.netuid;
  });
  return rows;
}

function renderStats() {
  const { rows, meta } = state;
  const nonRoot = rows.filter((s) => s.netuid !== 0);
  $('statSubnets').textContent =
    meta.totalNetworks != null ? meta.totalNetworks : rows.length;
  $('statSlots').textContent =
    meta.subnetLimit != null && meta.totalNetworks != null
      ? meta.subnetLimit - meta.totalNetworks > 0
        ? meta.subnetLimit - meta.totalNetworks +
          ' of ' + meta.subnetLimit + ' slots open — no pruning until full'
        : 'network full (' + meta.subnetLimit + ' slots) — next registration prunes'
      : 'subnet limit unknown';
  $('statBlock').textContent = meta.block.toLocaleString('en-US');
  $('statBlockAge').textContent = 'fetched ' + meta.fetchedAt.toLocaleTimeString();
  $('statTaoUsd').textContent =
    state.taoUsd != null ? '$' + state.taoUsd.toLocaleString('en-US', { maximumFractionDigits: 2 }) : '—';
  const med = L.median(nonRoot.map((s) => s.movingPrice));
  $('statMedian').textContent = med != null ? L.formatPrice(med) + ' τ' : '—';
  $('statRiskZone').textContent = nonRoot.filter(
    (s) => s.riskBand === 'High' || s.riskBand === 'Critical'
  ).length;
  const first = rows.find((s) => s.pruneRank === 1);
  $('statPruneFirst').textContent = first ? first.name + ' (SN' + first.netuid + ')' : '—';
  $('statPruneNote').textContent = first
    ? 'EMA ' + L.formatPrice(first.movingPrice) + ' τ · immunity expired'
    : 'no eligible subnet found';
}

function barChart(items, colorOf) {
  // items: [{label, value, display}] — horizontal bars, hand-rolled SVG.
  const max = Math.max(...items.map((i) => i.value), 1e-12);
  const rowH = 26;
  const labelW = 150;
  const width = 560;
  const barW = width - labelW - 90;
  const height = items.length * rowH + 8;
  const parts = [
    '<svg viewBox="0 0 ' + width + ' ' + height + '" role="img">',
  ];
  items.forEach((item, i) => {
    const y = 4 + i * rowH;
    const w = Math.max(2, (item.value / max) * barW);
    parts.push(
      '<text x="' + (labelW - 8) + '" y="' + (y + 15) + '" text-anchor="end">' + esc(item.label) + '</text>',
      '<rect x="' + labelW + '" y="' + y + '" width="' + w + '" height="18" rx="4" fill="' + colorOf(item) + '"></rect>',
      '<text class="bar-value" x="' + (labelW + w + 8) + '" y="' + (y + 15) + '">' + esc(item.display) + '</text>'
    );
  });
  parts.push('</svg>');
  return parts.join('');
}

function renderCharts() {
  const bands = ['Critical', 'High', 'Elevated', 'Watch', 'Healthy'];
  const counts = bands.map((band) => ({
    label: band,
    value: state.rows.filter((s) => s.riskBand === band).length,
    display: String(state.rows.filter((s) => s.riskBand === band).length),
    band,
  }));
  $('histogram').innerHTML = barChart(counts, (i) => BAND_COLORS[i.band]);

  const queue = state.rows
    .filter((s) => s.pruneRank != null)
    .sort((a, b) => a.pruneRank - b.pruneRank)
    .slice(0, 10)
    .map((s) => ({
      label: '#' + s.pruneRank + ' ' + s.name + ' (SN' + s.netuid + ')',
      value: s.movingPrice || 0,
      display: L.formatPrice(s.movingPrice) + ' τ',
      band: s.riskBand,
    }));
  $('pruneChart').innerHTML = queue.length
    ? barChart(queue, (i) => BAND_COLORS[i.band] || BAND_COLORS.Unknown)
    : '<p class="muted">No immunity-expired subnets in this snapshot.</p>';
}

function renderBoard() {
  const head = $('boardHead');
  head.innerHTML = COLUMNS.map((c) => {
    const arrow = state.sortKey === c.key ? (state.sortDir === 1 ? ' ↑' : ' ↓') : '';
    return '<th data-key="' + c.key + '" scope="col">' + esc(c.label) + arrow + '</th>';
  }).join('');
  head.querySelectorAll('th').forEach((th) =>
    th.addEventListener('click', () => {
      const key = th.dataset.key;
      if (state.sortKey === key) state.sortDir *= -1;
      else {
        state.sortKey = key;
        state.sortDir = key === 'netuid' || key === 'pruneRank' ? 1 : -1;
      }
      renderBoard();
    })
  );

  const rows = visibleRows();
  $('rowCount').textContent = rows.length + ' of ' + state.rows.length + ' subnets';
  $('boardBody').innerHTML = rows.length
    ? rows.map(rowHtml).join('')
    : '<tr><td colspan="11" class="empty">No subnets match the current filter.</td></tr>';
  $('boardBody').querySelectorAll('tr[data-netuid]').forEach((tr) =>
    tr.addEventListener('click', () => selectSubnet(Number(tr.dataset.netuid)))
  );
}

function rowHtml(s) {
  const risk =
    s.riskScore == null
      ? '<span class="badge badge-Root">Root</span>'
      : '<span class="riskbar"><i style="width:' + s.riskScore + '%;background:' +
        BAND_COLORS[s.riskBand] + '"></i></span>' + s.riskScore.toFixed(0) +
        ' <span class="badge badge-' + s.riskBand + '">' + s.riskBand + '</span>';
  const immunity =
    s.netuid === 0
      ? '<span class="muted">—</span>'
      : s.immunityRemainingBlocks == null
        ? '<span class="muted">unknown</span>'
        : s.immunityRemainingBlocks <= 0
          ? '<span class="queue-chip">expired</span>'
          : L.formatBlocks(s.immunityRemainingBlocks);
  return (
    '<tr data-netuid="' + s.netuid + '"' +
    (state.selectedNetuid === s.netuid ? ' class="selected"' : '') + '>' +
    '<td><span class="subnet-name">' + esc(s.name) + '</span><span class="subnet-id">SN' + s.netuid + '</span></td>' +
    '<td>' + risk + '</td>' +
    '<td>' + (s.pruneRank != null ? '<span class="queue-chip">#' + s.pruneRank + '</span>' : '<span class="muted">—</span>') + '</td>' +
    '<td>' + L.formatPrice(s.movingPrice) + '</td>' +
    '<td>' + L.formatPrice(s.spotPrice) + '</td>' +
    '<td>' + L.formatTao(s.taoReserve) + '</td>' +
    '<td>' + L.formatPct(s.emissionShareProxy) + '</td>' +
    '<td>' + (s.neurons == null ? '—' : s.neurons + '<span class="muted">/' + (s.maxUids == null ? '?' : s.maxUids) + '</span>') + '</td>' +
    '<td>' + L.formatBlocks(s.ageBlocks) + '</td>' +
    '<td>' + immunity + '</td>' +
    '<td>' + L.formatTao(s.volume) + '</td>' +
    '</tr>'
  );
}

function selectSubnet(netuid, scroll = true) {
  state.selectedNetuid = netuid;
  renderBoard();
  const s = state.rows.find((r) => r.netuid === netuid);
  if (!s) return;
  const panel = $('detailPanel');
  panel.hidden = false;
  $('detailTitle').textContent =
    s.name + ' — SN' + s.netuid +
    (s.riskScore != null ? ' · risk ' + s.riskScore.toFixed(1) + ' (' + s.riskBand + ')' : ' · root subnet');

  const usd = (tao) =>
    tao != null && state.taoUsd != null
      ? ' (≈ $' + (tao * state.taoUsd).toLocaleString('en-US', { maximumFractionDigits: 0 }) + ')'
      : '';
  const kv = (pairs) =>
    '<dl class="kv">' +
    pairs.map(([k, v]) => '<dt>' + esc(k) + '</dt><dd>' + v + '</dd>').join('') +
    '</dl>';

  const metrics = kv([
    ['EMA price (prune criterion)', L.formatPrice(s.movingPrice) + ' τ/alpha'],
    ['Spot price', L.formatPrice(s.spotPrice) + ' τ/alpha'],
    ['TAO reserve', L.formatTao(s.taoReserve) + ' τ' + esc(usd(s.taoReserve))],
    ['Alpha in pool', L.formatTao(s.alphaIn)],
    ['Alpha outstanding', L.formatTao(s.alphaOut)],
    ['Volume counter', L.formatTao(s.volume) + ' τ'],
    ['Emission-share proxy', L.formatPct(s.emissionShareProxy, 3)],
    ['Neurons', (s.neurons == null ? '—' : s.neurons) + ' / ' + (s.maxUids == null ? '—' : s.maxUids) + ' UIDs'],
    ['Tempo', s.tempo == null ? '—' : s.tempo + ' blocks'],
    ['Neuron immunity period', s.neuronImmunityPeriod == null ? '—' : s.neuronImmunityPeriod + ' blocks'],
    ['UID registration burn', L.formatTao(s.burn) + ' τ'],
    ['Registered at block', s.registeredAt == null ? '—' : s.registeredAt.toLocaleString('en-US')],
    ['Age', L.formatBlocks(s.ageBlocks) + (s.ageBlocks != null ? ' (' + s.ageBlocks.toLocaleString('en-US') + ' blocks)' : '')],
    ['Network immunity left',
      s.immunityRemainingBlocks == null ? 'unknown'
        : s.immunityRemainingBlocks <= 0 ? 'expired — eligible for pruning'
        : L.formatBlocks(s.immunityRemainingBlocks) + ' (' + s.immunityRemainingBlocks.toLocaleString('en-US') + ' blocks)'],
    ['Prune-queue position', s.pruneRank == null ? '—' : '#' + s.pruneRank],
  ]);

  const comps = s.components
    ? Object.entries(s.components)
        .map(([name, v]) =>
          '<div class="comp-row"><span>' + esc(name) + ' (' +
          Math.round(L.RISK_WEIGHTS[name] * 100) + '%)</span>' +
          '<span class="track"><i style="width:' + v + '%"></i></span>' +
          '<span>' + v.toFixed(0) + '</span></div>')
        .join('') +
      '<p class="muted">Component scores 0–100, higher = riskier. Weighted sum = risk score.</p>'
    : '<p class="muted">Root subnet — no risk score.</p>';

  const hints =
    '<ul class="hints">' +
    L.exitRiskHints(s, state.rows).map((h) => '<li>' + esc(h) + '</li>').join('') +
    '</ul>';

  let identityHtml = '<p class="muted">No on-chain identity record decoded for this subnet.</p>';
  if (s.identity) {
    const id = s.identity;
    const links = [
      ['Website', safeUrl(id.url)],
      ['GitHub', safeUrl(id.github)],
      ['Discord', safeUrl(id.discord)],
    ]
      .filter(([, u]) => u)
      .map(([label, u]) => '<a href="' + esc(u) + '" target="_blank" rel="noopener noreferrer">' + label + '</a>')
      .join('');
    identityHtml =
      (id.description ? '<p>' + esc(id.description) + '</p>' : '') +
      (links ? '<div class="identity-links">' + links + '</div>' : '') +
      '<p class="muted">Owner-supplied on-chain identity (SubnetIdentitiesV3) — untrusted text.</p>';
  }

  $('detailBody').innerHTML =
    '<div class="detail-grid">' +
    '<div><h3>Metrics</h3>' + metrics + '</div>' +
    '<div><h3>Risk components</h3>' + comps + '<h3>What would need to change</h3>' + hints + '</div>' +
    '<div><h3>Identity</h3>' + identityHtml + '</div>' +
    '</div>';
  if (scroll) panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function renderAll() {
  renderStats();
  renderCharts();
  renderBoard();
  if (state.selectedNetuid != null && state.rows.some((s) => s.netuid === state.selectedNetuid)) {
    selectSubnet(state.selectedNetuid, false); // refresh numbers, keep scroll
  }
}

function setStatus(kind, text) {
  $('statusDot').className = 'dot dot-' + kind;
  $('statusText').textContent = text;
}
function showBanner(html, isError) {
  const b = $('banner');
  b.innerHTML = html;
  b.className = 'banner' + (isError ? ' error' : '');
  b.hidden = false;
}
function hideBanner() {
  $('banner').hidden = true;
}

/* -------------------------------------------------------------- refresh */
async function refresh() {
  if (state.loading) return;
  state.loading = true;
  setStatus('loading', state.meta ? 'Refreshing…' : 'Connecting to Subtensor mainnet…');
  try {
    const [snapshot, taoUsd] = await Promise.all([fetchSnapshot(), fetchTaoUsd()]);
    state.rows = snapshot.rows;
    state.meta = snapshot.meta;
    if (taoUsd != null) state.taoUsd = taoUsd;
    hideBanner();
    renderAll();
    setStatus(
      'ok',
      'Live · block ' + state.meta.block.toLocaleString('en-US') +
        ' · updated ' + state.meta.fetchedAt.toLocaleTimeString()
    );
  } catch (err) {
    const msg = err && err.message ? err.message : String(err);
    if (state.meta) {
      setStatus('stale', 'Stale · block ' + state.meta.block.toLocaleString('en-US') +
        ' · ' + state.meta.fetchedAt.toLocaleTimeString());
      showBanner(
        '<strong>Refresh failed</strong> (' + esc(msg) + '). Showing the last good snapshot from ' +
          esc(state.meta.fetchedAt.toLocaleTimeString()) + ' — treat it as stale. Retrying automatically.',
        false
      );
    } else {
      setStatus('error', 'Could not reach Subtensor RPC');
      showBanner(
        '<strong>Could not load chain data</strong> (' + esc(msg) +
          '). No numbers are shown rather than invented ones. Check your connection and retry.',
        true
      );
      $('boardBody').innerHTML =
        '<tr><td colspan="11" class="empty">Chain data unavailable — retrying automatically every 60s.</td></tr>';
    }
  } finally {
    state.loading = false;
    state.nextRefreshAt = Date.now() + REFRESH_MS;
  }
}

/* ---------------------------------------------------------------- wiring */
$('refreshBtn').addEventListener('click', refresh);
$('search').addEventListener('input', renderBoard);
$('bandFilter').addEventListener('change', renderBoard);
$('eligibleOnly').addEventListener('change', renderBoard);
$('detailClose').addEventListener('click', () => {
  $('detailPanel').hidden = true;
  state.selectedNetuid = null;
  renderBoard();
});
$('csvBtn').addEventListener('click', () => {
  const csv = L.toCSV(visibleRows());
  const blob = new Blob([csv], { type: 'text/csv' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download =
    'deregwatch-block-' + (state.meta ? state.meta.block : 'unknown') + '.csv';
  a.click();
  URL.revokeObjectURL(a.href);
});

setInterval(() => {
  if (state.nextRefreshAt && Date.now() >= state.nextRefreshAt && !document.hidden) refresh();
}, 1000);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && state.nextRefreshAt && Date.now() >= state.nextRefreshAt) refresh();
});

refresh();
