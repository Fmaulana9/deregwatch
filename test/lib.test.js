'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const L = require('../lib.js');

test('twox128 matches the known Substrate vector for "System"', () => {
  assert.equal(L.twox128('System'), '26aa394eea5630e07c48ae0c9558cef7');
});

test('twox128 is 32 hex chars and item-sensitive', () => {
  assert.match(L.twox128('SubtensorModule'), /^[0-9a-f]{32}$/);
  assert.notEqual(L.twox128('SubnetTAO'), L.twox128('SubnetAlphaIn'));
});

test('storageKey appends netuid as u16 little-endian (identity hasher)', () => {
  const k1 = L.storageKey('SubnetTAO', 1);
  const k256 = L.storageKey('SubnetTAO', 256);
  assert.ok(k1.endsWith('0100'));
  assert.ok(k256.endsWith('0001'));
  assert.equal(k1.length, 2 + 64 + 4);
  // Plain values have no suffix.
  assert.equal(L.storageKey('TotalNetworks').length, 2 + 64);
});

test('identity keys: netuid is recoverable from the concat suffix', () => {
  // Live key observed 15 Dec 2026 for SN101 ("Tag101").
  const key =
    L.identityKeyPrefix() + '75bdfe2b00bc9824abb5e423d046cc6' + '6500';
  assert.equal(L.parseIdentityKeyNetuid(key), 101);
  assert.equal(L.parseIdentityKeyNetuid('0x1234'), 0x3412);
  assert.equal(L.parseIdentityKeyNetuid(null), null);
});

test('SCALE unsigned + bool decoders', () => {
  assert.equal(L.decodeUnsigned('0x8b00', 2), 139n); // TotalNetworks sample
  assert.equal(L.decodeUnsigned('0xa000', 2), 160n); // SubnetLimit sample
  assert.equal(L.decodeUnsigned('0x8097060000000000', 8), 432000n); // NetworkImmunityPeriod
  assert.equal(L.decodeUnsigned('0x01', 8), null); // too short, never guess
  assert.equal(L.decodeUnsigned(null, 8), null);
  assert.equal(L.decodeBool('0x01'), true);
  assert.equal(L.decodeBool('0x00'), false);
  assert.equal(L.decodeBool(null), null);
});

test('moving price fixed point: raw / 2^32', () => {
  const raw = L.decodeUnsigned('0xb7f84901000000000000000000000000', 16);
  assert.equal(raw, 21625015n);
  assert.ok(Math.abs(Number(raw) / 2 ** 32 - 0.005035) < 1e-6);
});

test('compact decoder modes', () => {
  assert.deepEqual(L.decodeCompact(new Uint8Array([0x14]), 0), { value: 5, next: 1 });
  assert.deepEqual(L.decodeCompact(new Uint8Array([0x15, 0x01]), 0), { value: 69, next: 2 });
  assert.equal(L.decodeCompact(new Uint8Array([]), 0), null);
});

test('subnet identity decode: Vec<u8> fields, garbage rejected', () => {
  // "Tag101" + "" + "" + "http://tag101.ai" as SCALE Vec<u8> sequence
  const enc = (s) => {
    const b = Buffer.from(s, 'utf8');
    return Buffer.concat([Buffer.from([b.length << 2]), b]);
  };
  const hex =
    '0x' +
    Buffer.concat([enc('Tag101'), enc(''), enc(''), enc('http://tag101.ai')]).toString('hex');
  const id = L.decodeSubnetIdentity(hex);
  assert.equal(id.name, 'Tag101');
  assert.equal(id.url, 'http://tag101.ai');
  assert.equal(id.github, null);
  assert.equal(L.decodeSubnetIdentity('0xzz'), null);
  assert.equal(L.decodeSubnetIdentity(null), null);
  assert.equal(L.decodeSubnetIdentity('0x'), null);
});

test('percentileRanks: lowest is 0, highest is 1, ties share rank', () => {
  assert.deepEqual(L.percentileRanks([10, 20, 30]), [0, 0.5, 1]);
  assert.deepEqual(L.percentileRanks([5, 5, 9]), [0, 0, 1]);
  assert.deepEqual(L.percentileRanks([null, 1]), [null, 0.5]);
});

function subnet(netuid, over) {
  return Object.assign(
    {
      netuid,
      name: 'SN' + netuid,
      spotPrice: 0.01,
      movingPrice: 0.01,
      taoReserve: 1000,
      alphaIn: 100000,
      alphaOut: 50000,
      volume: 1000,
      neurons: 128,
      maxUids: 256,
      registeredAt: 1000,
      tempo: 360,
    },
    over
  );
}

test('computeRisk: lowest EMA + expired immunity ranks first in prune queue', () => {
  const rows = L.computeRisk(
    [
      subnet(0, { movingPrice: null }),
      subnet(1, { movingPrice: 0.001, taoReserve: 10, volume: 1, neurons: 10 }),
      subnet(2, { movingPrice: 0.05, taoReserve: 5000, volume: 9000, neurons: 256 }),
      // Cheapest of all, but registered recently -> still immune.
      subnet(3, { movingPrice: 0.0001, registeredAt: 999000 }),
    ],
    { currentBlock: 1000000, networkImmunityBlocks: 432000 }
  );
  const byId = Object.fromEntries(rows.map((r) => [r.netuid, r]));
  assert.equal(byId[0].riskScore, null);
  assert.equal(byId[0].riskBand, 'Root');
  assert.equal(byId[1].pruneRank, 1);
  assert.equal(byId[2].pruneRank, 2);
  assert.equal(byId[3].pruneRank, null);
  assert.equal(byId[3].eligibleForPruning, false);
  assert.ok(byId[3].immunityRemainingBlocks > 0);
  assert.ok(byId[1].riskScore > byId[2].riskScore);
  assert.equal(byId[1].components.immunity, 100);
  assert.ok(byId[3].components.immunity < 50);
});

test('computeRisk: unknown immunity is neutral, never fabricated', () => {
  const [row] = L.computeRisk([subnet(7)], {
    currentBlock: 1000000,
    networkImmunityBlocks: null,
  });
  assert.equal(row.eligibleForPruning, null);
  assert.equal(row.immunityRemainingBlocks, null);
  assert.equal(row.components.immunity, 50);
  assert.equal(row.pruneRank, null);
});

test('emission-share proxy sums to 1 across non-root subnets', () => {
  const rows = L.computeRisk(
    [subnet(1, { movingPrice: 0.03 }), subnet(2, { movingPrice: 0.01 })],
    { currentBlock: 10, networkImmunityBlocks: 5 }
  );
  const sum = rows.reduce((a, r) => a + r.emissionShareProxy, 0);
  assert.ok(Math.abs(sum - 1) < 1e-12);
  assert.ok(Math.abs(rows[0].emissionShareProxy - 0.75) < 1e-12);
});

test('risk bands', () => {
  assert.equal(L.riskBand(90), 'Critical');
  assert.equal(L.riskBand(68), 'High');
  assert.equal(L.riskBand(58), 'Elevated');
  assert.equal(L.riskBand(45), 'Watch');
  assert.equal(L.riskBand(0), 'Healthy');
  assert.equal(L.riskBand(null), 'Unknown');
});

test('formatting helpers', () => {
  assert.equal(L.formatBlocks(432000), '60 d'); // 432k blocks * 12s
  assert.equal(L.formatBlocks(null), '—');
  assert.equal(L.formatPrice(0.005035), '0.005035');
  assert.equal(L.formatPrice(null), '—');
  assert.equal(L.formatPct(0.0123), '1.23%');
  assert.equal(L.median([3, 1, 2]), 2);
  assert.equal(L.median([]), null);
});

test('CSV export escapes commas/quotes and has a header', () => {
  const rows = L.computeRisk([subnet(1, { name: 'A,"B"' })], {
    currentBlock: 10,
    networkImmunityBlocks: 5,
  });
  const csv = L.toCSV(rows);
  const lines = csv.trim().split('\n');
  assert.equal(lines.length, 2);
  assert.ok(lines[0].startsWith('netuid,name,risk_score'));
  assert.ok(lines[1].includes('"A,""B"""'));
});

test('exitRiskHints mentions immunity protection for immune subnets', () => {
  const rows = L.computeRisk([subnet(3, { registeredAt: 999000 })], {
    currentBlock: 1000000,
    networkImmunityBlocks: 432000,
  });
  assert.ok(L.exitRiskHints(rows[0], rows).join(' ').includes('immunity period'));
});
