/*
 * DeregWatch lib.js — pure logic, no dependencies, no network, no DOM.
 *
 * Works in the browser (window.DeregLib) and in Node (require('./lib.js')),
 * so the exact code that renders the dashboard is covered by node --test.
 *
 * Contents:
 *   1. xxhash64 / twox128          — Substrate storage-key hashing
 *   2. SCALE decoders              — unsigned ints, bool, compact, identity
 *   3. Storage-key builder         — SubtensorModule items keyed by netuid
 *   4. Deregistration-risk score   — documented heuristic (see README)
 *   5. Formatting + CSV export
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.DeregLib = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /* ------------------------------------------------------------------ *
   * 1. xxhash64 / twox128
   *
   * Substrate's twox128(x) = xxhash64(x, seed 0) || xxhash64(x, seed 1),
   * each 64-bit result written little-endian. BigInt keeps the 64-bit
   * arithmetic exact. Sanity vector: twox128("System") =
   * 26aa394eea5630e07c48ae0c9558cef7 (asserted in test/lib.test.js).
   * ------------------------------------------------------------------ */
  const MASK64 = (1n << 64n) - 1n;
  const P1 = 11400714785074694791n;
  const P2 = 14029467366897019727n;
  const P3 = 1609587929392839161n;
  const P4 = 9650029242287828579n;
  const P5 = 2870177450012600261n;

  function rotl(x, r) {
    return ((x << BigInt(r)) | (x >> BigInt(64 - r))) & MASK64;
  }
  function readU64LE(bytes, off) {
    let v = 0n;
    for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(bytes[off + i]);
    return v;
  }
  function readU32LE(bytes, off) {
    let v = 0n;
    for (let i = 3; i >= 0; i--) v = (v << 8n) | BigInt(bytes[off + i]);
    return v;
  }

  function xxhash64(input, seed) {
    const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input;
    const len = bytes.length;
    let h;
    let i = 0;
    if (len >= 32) {
      let v1 = (seed + P1 + P2) & MASK64;
      let v2 = (seed + P2) & MASK64;
      let v3 = seed & MASK64;
      let v4 = (seed - P1) & MASK64;
      for (; i + 32 <= len; i += 32) {
        v1 = (rotl((v1 + readU64LE(bytes, i) * P2) & MASK64, 31) * P1) & MASK64;
        v2 = (rotl((v2 + readU64LE(bytes, i + 8) * P2) & MASK64, 31) * P1) & MASK64;
        v3 = (rotl((v3 + readU64LE(bytes, i + 16) * P2) & MASK64, 31) * P1) & MASK64;
        v4 = (rotl((v4 + readU64LE(bytes, i + 24) * P2) & MASK64, 31) * P1) & MASK64;
      }
      h = (rotl(v1, 1) + rotl(v2, 7) + rotl(v3, 12) + rotl(v4, 18)) & MASK64;
      for (const v of [v1, v2, v3, v4]) {
        h ^= (rotl((v * P2) & MASK64, 31) * P1) & MASK64;
        h = (h * P1 + P4) & MASK64;
      }
    } else {
      h = (seed + P5) & MASK64;
    }
    h = (h + BigInt(len)) & MASK64;
    for (; i + 8 <= len; i += 8) {
      const k = (rotl((readU64LE(bytes, i) * P2) & MASK64, 31) * P1) & MASK64;
      h ^= k;
      h = (rotl(h, 27) * P1 + P4) & MASK64;
    }
    if (i + 4 <= len) {
      h ^= (readU32LE(bytes, i) * P1) & MASK64;
      h = (rotl(h, 23) * P2 + P3) & MASK64;
      i += 4;
    }
    for (; i < len; i++) {
      h ^= (BigInt(bytes[i]) * P5) & MASK64;
      h = (rotl(h, 11) * P1) & MASK64;
    }
    h ^= h >> 33n;
    h = (h * P2) & MASK64;
    h ^= h >> 29n;
    h = (h * P3) & MASK64;
    h ^= h >> 32n;
    return h & MASK64;
  }

  function u64ToLEHex(v) {
    let out = '';
    for (let i = 0; i < 8; i++) {
      out += Number((v >> BigInt(i * 8)) & 0xffn).toString(16).padStart(2, '0');
    }
    return out;
  }

  /** twox128 of a string, as 32 lowercase hex chars (no 0x). */
  function twox128(str) {
    const bytes = new TextEncoder().encode(str);
    return u64ToLEHex(xxhash64(bytes, 0n)) + u64ToLEHex(xxhash64(bytes, 1n));
  }

  /* ------------------------------------------------------------------ *
   * 2. SCALE decoders (the subset DeregWatch needs)
   * ------------------------------------------------------------------ */
  function hexToBytes(hex) {
    if (hex == null) return null;
    const h = hex.startsWith('0x') ? hex.slice(2) : hex;
    if (h.length === 0) return new Uint8Array(0);
    if (h.length % 2 !== 0 || /[^0-9a-fA-F]/.test(h)) return null;
    const out = new Uint8Array(h.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
    return out;
  }

  function bytesToHex(bytes) {
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }

  /** Little-endian unsigned int of `nBytes` from a hex string -> BigInt|null */
  function decodeUnsigned(hex, nBytes) {
    const bytes = hexToBytes(hex);
    if (!bytes || bytes.length < nBytes) return null;
    let v = 0n;
    for (let i = nBytes - 1; i >= 0; i--) v = (v << 8n) | BigInt(bytes[i]);
    return v;
  }

  function decodeBool(hex) {
    const bytes = hexToBytes(hex);
    if (!bytes || bytes.length < 1) return null;
    return bytes[0] !== 0;
  }

  /** SCALE compact unsigned at bytes[offset] -> {value:Number, next:Number}|null */
  function decodeCompact(bytes, offset) {
    if (offset >= bytes.length) return null;
    const mode = bytes[offset] & 0x03;
    if (mode === 0) return { value: bytes[offset] >> 2, next: offset + 1 };
    if (mode === 1) {
      if (offset + 1 >= bytes.length) return null;
      return { value: (bytes[offset] | (bytes[offset + 1] << 8)) >> 2, next: offset + 2 };
    }
    if (mode === 2) {
      if (offset + 3 >= bytes.length) return null;
      const v =
        (bytes[offset] |
          (bytes[offset + 1] << 8) |
          (bytes[offset + 2] << 16) |
          (bytes[offset + 3] << 24)) >>>
        0;
      return { value: Math.floor(v / 4), next: offset + 4 };
    }
    // Big-integer mode: upper 6 bits = byte count - 4. Only lengths are
    // decoded here, so refuse absurd sizes instead of guessing.
    const n = (bytes[offset] >> 2) + 4;
    if (n > 6 || offset + n >= bytes.length) return null;
    let v = 0;
    for (let i = n; i >= 1; i--) v = v * 256 + bytes[offset + i];
    return { value: v, next: offset + 1 + n };
  }

  /**
   * Best-effort decode of SubnetIdentitiesV3: a SCALE struct whose fields
   * are Vec<u8> strings (subnet_name, github_repo, subnet_contact,
   * subnet_url, discord, description, ...). We read consecutive
   * length-prefixed UTF-8 fields and stop at the first implausible one.
   * Returns null when nothing sane decodes — callers fall back to "SN<n>".
   * A name is only accepted if it is printable and short.
   */
  function decodeSubnetIdentity(hex) {
    const bytes = hexToBytes(hex);
    if (!bytes || bytes.length === 0) return null;
    const fields = [];
    let off = 0;
    const decoder = new TextDecoder('utf-8', { fatal: true });
    while (off < bytes.length && fields.length < 10) {
      const len = decodeCompact(bytes, off);
      if (!len || len.value > 4096 || len.next + len.value > bytes.length) break;
      let text;
      try {
        text = decoder.decode(bytes.slice(len.next, len.next + len.value));
      } catch {
        break;
      }
      fields.push(text);
      off = len.next + len.value;
    }
    if (fields.length === 0) return null;
    const clean = (s) =>
      typeof s === 'string' && s.trim().length > 0 && s.length <= 80 &&
      !/[\u0000-\u001f\u007f]/.test(s)
        ? s.trim()
        : null;
    return {
      name: clean(fields[0]),
      github: clean(fields[1]),
      contact: clean(fields[2]),
      url: clean(fields[3]),
      discord: clean(fields[4]),
      description:
        typeof fields[5] === 'string' && fields[5].length <= 1000 ? fields[5] : null,
      fields,
    };
  }

  /* ------------------------------------------------------------------ *
   * 3. Storage keys
   *
   * SubtensorModule map items keyed by netuid use the identity hasher:
   *   twox128("SubtensorModule") ++ twox128(item) ++ netuid as u16 LE
   * Plain values (e.g. TotalNetworks) omit the netuid suffix.
   * ------------------------------------------------------------------ */
  const MODULE_PREFIX = twox128('SubtensorModule');
  const itemPrefixCache = new Map();

  /**
   * SubnetIdentitiesV3 is the exception: its map hasher is
   * Blake2_128Concat, so keys are prefix ++ blake2_128(netuid) ++
   * netuid(u16 LE). Instead of implementing Blake2b just for this,
   * enumerate keys under the prefix with state_getKeysPaged and read
   * the netuid back out of the last two bytes (the "concat" part).
   * Verified live 15 Dec 2026: 133 identity keys, trailing netuid
   * matches the decoded name (e.g. ...6500 -> SN101 "Tag101").
   */
  function identityKeyPrefix() {
    return '0x' + MODULE_PREFIX + twox128('SubnetIdentitiesV3');
  }
  function parseIdentityKeyNetuid(key) {
    if (typeof key !== 'string' || key.length < 6) return null;
    const lo = parseInt(key.slice(-4, -2), 16);
    const hi = parseInt(key.slice(-2), 16);
    if (!Number.isFinite(lo) || !Number.isFinite(hi)) return null;
    return lo | (hi << 8);
  }

  function storageKey(item, netuid) {
    if (!itemPrefixCache.has(item)) {
      itemPrefixCache.set(item, MODULE_PREFIX + twox128(item));
    }
    let key = itemPrefixCache.get(item);
    if (netuid !== undefined && netuid !== null) {
      key += (netuid & 0xff).toString(16).padStart(2, '0');
      key += ((netuid >> 8) & 0xff).toString(16).padStart(2, '0');
    }
    return '0x' + key;
  }

  /* ------------------------------------------------------------------ *
   * 4. Deregistration-risk score (heuristic — read the fine print)
   *
   * On-chain mechanism (Subtensor): when the subnet limit is reached and
   * a new subnet registers, the subnet pruned is the one with the lowest
   * EMA (moving) alpha price among subnets past their network immunity
   * period. So EMA price + immunity eligibility are the ground truth
   * signals; everything else here is context that correlates with a
   * subnet being able to defend its price.
   *
   * Score 0..100, higher = closer to the prune line. Weighted sum of
   * five 0..100 components, percentiles taken across all non-root
   * subnets in the same snapshot:
   *
   *   price      40%  100 * (1 - percentile(movingPrice))   [spot fallback]
   *   liquidity  20%  100 * (1 - percentile(taoReserve))
   *   immunity   20%  eligible (immunity expired): 100
   *                   still immune: 50 * (1 - remaining / immunityPeriod)
   *                   unknown: 50 (neutral, flagged in the UI)
   *   volume     10%  100 * (1 - percentile(volume))
   *   neurons    10%  100 * (1 - neurons / maxUids), clamped
   *
   * Bands: >=75 Critical, >=60 High, >=45 Elevated, >=30 Watch, else
   * Healthy. "Risk zone" in the UI = High + Critical.
   *
   * This is a relative ranking aid, NOT a probability and NOT an
   * official Bittensor metric. If slots are open (total < limit), no
   * subnet is pruned until they fill — the UI says so when known.
   * ------------------------------------------------------------------ */
  const RISK_WEIGHTS = { price: 0.4, liquidity: 0.2, immunity: 0.2, volume: 0.1, neurons: 0.1 };

  function percentileRanks(values) {
    // Returns, per input index, the fraction of finite values strictly
    // below it (0 = lowest, ~1 = highest). Ties share the lower rank.
    const finite = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
    return values.map((v) => {
      if (!Number.isFinite(v) || finite.length === 0) return null;
      let lo = 0;
      let hi = finite.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (finite[mid] < v) lo = mid + 1;
        else hi = mid;
      }
      return finite.length === 1 ? 0.5 : lo / (finite.length - 1);
    });
  }

  function riskBand(score) {
    if (score == null || !Number.isFinite(score)) return 'Unknown';
    if (score >= 75) return 'Critical';
    if (score >= 68) return 'High';
    if (score >= 58) return 'Elevated';
    if (score >= 45) return 'Watch';
    return 'Healthy';
  }

  const clamp01 = (v) => Math.min(1, Math.max(0, v));

  /**
   * Enrich raw subnet records with derived metrics + risk score.
   * Input records (numbers, TAO-denominated where applicable):
   *   { netuid, name, spotPrice, movingPrice, taoReserve, alphaIn,
   *     alphaOut, volume, neurons, maxUids, registeredAt, tempo, burn }
   * opts: { currentBlock, networkImmunityBlocks } — immunity period in
   * blocks; pass null when the chain value could not be read.
   * Returns new objects; input is not mutated. Root (netuid 0) is
   * returned with riskScore null — it is not a deregistration candidate.
   */
  function computeRisk(subnets, opts) {
    const { currentBlock = null, networkImmunityBlocks = null } = opts || {};
    const peers = subnets.filter((s) => s.netuid !== 0);
    const priceOf = (s) =>
      Number.isFinite(s.movingPrice) && s.movingPrice > 0 ? s.movingPrice : s.spotPrice;
    const pricePct = percentileRanks(peers.map(priceOf));
    const liqPct = percentileRanks(peers.map((s) => s.taoReserve));
    const volPct = percentileRanks(peers.map((s) => s.volume));
    const pctByNetuid = new Map(
      peers.map((s, i) => [s.netuid, { price: pricePct[i], liq: liqPct[i], vol: volPct[i] }])
    );
    const movingSum = peers.reduce(
      (acc, s) => acc + (Number.isFinite(s.movingPrice) ? s.movingPrice : 0),
      0
    );

    // Prune queue: eligible subnets (immunity expired) ordered by EMA
    // price ascending — position 1 is who the chain would prune first
    // if a registration arrived while the network is full.
    const immunityRemaining = (s) => {
      if (
        currentBlock == null ||
        networkImmunityBlocks == null ||
        !Number.isFinite(s.registeredAt)
      )
        return null;
      return s.registeredAt + networkImmunityBlocks - currentBlock;
    };
    const eligible = peers
      .filter((s) => {
        const r = immunityRemaining(s);
        return r != null && r <= 0 && Number.isFinite(priceOf(s));
      })
      .sort((a, b) => priceOf(a) - priceOf(b) || a.registeredAt - b.registeredAt);
    const pruneRank = new Map(eligible.map((s, i) => [s.netuid, i + 1]));

    return subnets.map((s) => {
      const remaining = immunityRemaining(s);
      const out = Object.assign({}, s, {
        ageBlocks:
          currentBlock != null && Number.isFinite(s.registeredAt)
            ? Math.max(0, currentBlock - s.registeredAt)
            : null,
        immunityRemainingBlocks: remaining,
        eligibleForPruning: remaining != null ? remaining <= 0 : null,
        pruneRank: pruneRank.get(s.netuid) || null,
        emissionShareProxy:
          movingSum > 0 && Number.isFinite(s.movingPrice)
            ? s.movingPrice / movingSum
            : null,
      });
      if (s.netuid === 0) {
        out.riskScore = null;
        out.riskBand = 'Root';
        out.components = null;
        return out;
      }
      const pct = pctByNetuid.get(s.netuid) || {};
      const immunityComponent =
        remaining == null
          ? 50
          : remaining <= 0
            ? 100
            : 50 * clamp01(1 - remaining / Math.max(1, networkImmunityBlocks));
      const components = {
        price: pct.price == null ? 50 : 100 * (1 - pct.price),
        liquidity: pct.liq == null ? 50 : 100 * (1 - pct.liq),
        immunity: immunityComponent,
        volume: pct.vol == null ? 50 : 100 * (1 - pct.vol),
        neurons:
          Number.isFinite(s.neurons) && Number.isFinite(s.maxUids) && s.maxUids > 0
            ? 100 * (1 - clamp01(s.neurons / s.maxUids))
            : 50,
      };
      const score =
        components.price * RISK_WEIGHTS.price +
        components.liquidity * RISK_WEIGHTS.liquidity +
        components.immunity * RISK_WEIGHTS.immunity +
        components.volume * RISK_WEIGHTS.volume +
        components.neurons * RISK_WEIGHTS.neurons;
      out.components = components;
      out.pricePercentile = pct.price;
      out.riskScore = Math.round(score * 10) / 10;
      out.riskBand = riskBand(out.riskScore);
      return out;
    });
  }

  /**
   * Plain-language "what would need to change" lines for the detail
   * panel, derived only from the subnet's own numbers vs the snapshot.
   */
  function exitRiskHints(s, all) {
    const hints = [];
    if (s.netuid === 0) return ['Root subnet — not a deregistration candidate.'];
    if (s.eligibleForPruning === false && s.immunityRemainingBlocks != null) {
      hints.push(
        'Still inside its immunity period (' +
          formatBlocks(s.immunityRemainingBlocks) +
          ' left) — the chain cannot prune it yet, whatever its price.'
      );
    }
    if (s.pruneRank != null && s.pruneRank <= 5) {
      hints.push(
        'Prune-queue position #' +
          s.pruneRank +
          ': if the network is full and a new subnet registers, the lowest-EMA eligible subnet goes first. Raising and holding a higher EMA price than the subnets below it is the direct way out.'
      );
    } else if (s.eligibleForPruning) {
      hints.push(
        'Immunity has expired, so eligibility is decided purely by EMA price rank (currently prune-queue #' +
          (s.pruneRank == null ? '—' : s.pruneRank) +
          ').'
      );
    }
    const prices = all
      .filter((x) => x.netuid !== 0 && Number.isFinite(x.movingPrice))
      .map((x) => x.movingPrice)
      .sort((a, b) => a - b);
    if (prices.length && Number.isFinite(s.movingPrice)) {
      const median = prices[Math.floor(prices.length / 2)];
      if (s.movingPrice < median) {
        hints.push(
          'EMA price ' +
            formatPrice(s.movingPrice) +
            ' τ is below the network median ' +
            formatPrice(median) +
            ' τ — roughly a ' +
            (median / Math.max(s.movingPrice, 1e-12)).toFixed(1) +
            '× sustained rise would reach the median.'
        );
      }
    }
    if (s.components && s.components.liquidity >= 70) {
      hints.push(
        'TAO reserve is in the thinnest part of the network; deeper liquidity makes the price harder to push down and signals staker commitment.'
      );
    }
    if (s.components && s.components.neurons >= 60) {
      hints.push(
        'Neuron occupancy is low (' +
          (s.neurons == null ? '—' : s.neurons) +
          '/' +
          (s.maxUids == null ? '—' : s.maxUids) +
          ' UIDs) — an active miner/validator set is the visible sign of a live subnet.'
      );
    }
    if (hints.length === 0) {
      hints.push('No single weak signal dominates; keep EMA price, liquidity and occupancy where they are.');
    }
    return hints;
  }

  /* ------------------------------------------------------------------ *
   * 5. Formatting + CSV
   * ------------------------------------------------------------------ */
  const BLOCK_SECONDS = 12; // Subtensor target block time

  function formatBlocks(blocks) {
    if (blocks == null || !Number.isFinite(blocks)) return '—';
    const sign = blocks < 0 ? '-' : '';
    const days = (Math.abs(blocks) * BLOCK_SECONDS) / 86400;
    if (days >= 365) return sign + (days / 365).toFixed(1) + ' yr';
    if (days >= 1) return sign + days.toFixed(days >= 10 ? 0 : 1) + ' d';
    const hours = days * 24;
    if (hours >= 1) return sign + hours.toFixed(1) + ' h';
    return sign + Math.round(Math.abs(blocks)) + ' blocks';
  }

  function formatPrice(tao) {
    if (tao == null || !Number.isFinite(tao)) return '—';
    if (tao === 0) return '0';
    if (tao >= 1) return tao.toFixed(3);
    if (tao >= 0.01) return tao.toFixed(4);
    if (tao >= 0.0001) return tao.toFixed(6);
    return tao.toExponential(2);
  }

  function formatTao(tao) {
    if (tao == null || !Number.isFinite(tao)) return '—';
    if (Math.abs(tao) >= 1000)
      return tao.toLocaleString('en-US', { maximumFractionDigits: 0 });
    if (Math.abs(tao) >= 1) return tao.toFixed(2);
    return tao.toFixed(4);
  }

  function formatPct(fraction, digits) {
    if (fraction == null || !Number.isFinite(fraction)) return '—';
    return (fraction * 100).toFixed(digits == null ? 2 : digits) + '%';
  }

  function median(values) {
    const v = values.filter(Number.isFinite).sort((a, b) => a - b);
    if (!v.length) return null;
    const mid = Math.floor(v.length / 2);
    return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
  }

  function csvEscape(v) {
    if (v == null) return '';
    const s = String(v);
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }

  const CSV_COLUMNS = [
    ['netuid', (s) => s.netuid],
    ['name', (s) => s.name || ''],
    ['risk_score', (s) => s.riskScore],
    ['risk_band', (s) => s.riskBand],
    ['prune_rank', (s) => s.pruneRank],
    ['eligible_for_pruning', (s) => s.eligibleForPruning],
    ['immunity_remaining_blocks', (s) => s.immunityRemainingBlocks],
    ['spot_price_tao', (s) => s.spotPrice],
    ['moving_price_tao', (s) => s.movingPrice],
    ['tao_reserve', (s) => s.taoReserve],
    ['alpha_in', (s) => s.alphaIn],
    ['alpha_out', (s) => s.alphaOut],
    ['volume_tao', (s) => s.volume],
    ['emission_share_proxy', (s) => s.emissionShareProxy],
    ['neurons', (s) => s.neurons],
    ['max_uids', (s) => s.maxUids],
    ['registered_at_block', (s) => s.registeredAt],
    ['age_blocks', (s) => s.ageBlocks],
    ['tempo', (s) => s.tempo],
  ];

  function toCSV(rows) {
    const lines = [CSV_COLUMNS.map(([h]) => h).join(',')];
    for (const s of rows) lines.push(CSV_COLUMNS.map(([, f]) => csvEscape(f(s))).join(','));
    return lines.join('\n') + '\n';
  }

  return {
    xxhash64,
    twox128,
    hexToBytes,
    bytesToHex,
    decodeUnsigned,
    decodeBool,
    decodeCompact,
    decodeSubnetIdentity,
    storageKey,
    identityKeyPrefix,
    parseIdentityKeyNetuid,
    percentileRanks,
    riskBand,
    computeRisk,
    exitRiskHints,
    formatBlocks,
    formatPrice,
    formatTao,
    formatPct,
    median,
    toCSV,
    RISK_WEIGHTS,
    BLOCK_SECONDS,
  };
});
