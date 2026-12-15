# DeregWatch

**Which Bittensor subnets are closest to being deregistered — and why?**

DeregWatch is a live deregistration-risk and health monitor for every
Bittensor subnet. It reads Subtensor mainnet storage directly from your
browser (no backend, no indexer, no API keys) and ranks subnets by how
close they sit to the prune line: EMA alpha price, network-immunity
eligibility, TAO liquidity, volume, and neuron occupancy.

- **Live demo:** https://fmaulana9.github.io/deregwatch/
- **Track:** 2026 Bittensor Global Hackathon — Track 2, Developer Tools &
  Infrastructure (monitoring & analytics: subnet health, emissions,
  rankings, consensus anomalies)

## Why this exists

Subnet deregistration is now a real lifecycle event on Bittensor: when
the subnet limit is reached and a new subnet registers, the chain prunes
the subnet with the **lowest EMA (moving-average) alpha price** among
those past their **network immunity period**. Subnet owners, stakers,
and miners currently have to piece that picture together from generic
dashboards that show prices but not *prune eligibility*: who is immune
until when, who is first in the prune queue, how many slots are even
open, and what a subnet would need to change to climb out of the danger
zone. DeregWatch answers exactly those questions, from primary chain
data, with the methodology printed on the page.

## What it shows

- **Network overview** — subnet count vs the on-chain `SubnetLimit`
  (slots open = no pruning until full), live block height, TAO/USD
  (best-effort), median EMA price, risk-zone count, prune-queue #1.
- **Risk board** — every subnet, sortable/searchable/filterable: risk
  score + band, prune-queue position, EMA price, spot price, TAO
  reserve, emission-share proxy, neurons/max UIDs, age, immunity
  countdown, volume. Auto-refreshes every 60s; on RPC failure the last
  good snapshot stays visible, labelled stale.
- **Subnet detail** — all metrics, risk-component breakdown,
  plain-language "what would need to change to exit the risk zone",
  and the subnet's on-chain identity (name, description, links) when
  present.
- **Charts** — risk-band distribution and the head of the prune queue,
  hand-rolled inline SVG.
- **CSV export** of the current (filtered/sorted) board.
- **Methodology & limitations** on-page, in full.

## Run it

No build step, no dependencies. Either open `index.html` in a browser,
or serve the folder:

```sh
python3 -m http.server 8000
# then visit http://localhost:8000
```

Run the tests (Node ≥ 18, built-in test runner):

```sh
node --test
```

## How the data is read

Everything except the optional TAO/USD quote comes from Subtensor
mainnet storage via the public RPC endpoint
`https://entrypoint-finney.opentensor.ai:443` (CORS `*`), using
`state_queryStorageAt` batch reads chunked at 400 keys.

Storage keys are built from scratch in `lib.js`:

- `twox128("SubtensorModule") ++ twox128(item) ++ netuid as u16 LE`
  (identity hasher) for per-subnet items: `NetworksAdded`, `SubnetTAO`,
  `SubnetAlphaIn`, `SubnetAlphaOut`, `SubnetVolume`,
  `SubnetMovingPrice`, `SubnetworkN`, `MaxAllowedUids`, `Tempo`,
  `ImmunityPeriod` (neuron immunity), `NetworkRegisteredAt`, `Burn`.
- Plain values: `TotalNetworks`, `SubnetLimit`,
  `NetworkImmunityPeriod`, `NetworkRateLimit`.
- `SubnetIdentitiesV3` is the exception — its map hasher is
  Blake2_128Concat, so DeregWatch enumerates keys under the prefix with
  `state_getKeysPaged` and reads the netuid back out of each key's
  concat suffix, then SCALE-decodes the identity struct (consecutive
  `Vec<u8>` fields: name, GitHub, contact, URL, Discord, description…).
  Names are best-effort: undecodable or absent identities fall back to
  `SN<netuid>`, and identity text is treated as untrusted
  (HTML-escaped, links scheme-checked).

`lib.js` is pure logic (xxhash64/twox128, SCALE decoders, risk score,
formatting, CSV) with no DOM or network code. It loads in the browser
as `window.DeregLib` and in Node via `require('./lib.js')`, so other
developers can reuse the exact risk logic the dashboard renders — the
test suite covers that same file.

Derived values:

- Spot price = `SubnetTAO / SubnetAlphaIn` (τ per alpha)
- EMA price = `SubnetMovingPrice / 2^32` (fixed-point; this is the
  price the prune rule compares)
- Emission-share proxy = subnet EMA price ÷ sum of all EMA prices —
  a rough stand-in, **not** the official emission figure

## Risk score (heuristic — not an official metric)

0–100, higher = closer to the prune line. Percentiles are across all
non-root subnets in the same snapshot, so the score is relative.

| Component | Weight | Definition |
| --- | --- | --- |
| EMA price | 40% | 100 × (1 − percentile of `SubnetMovingPrice`) |
| Liquidity | 20% | 100 × (1 − percentile of `SubnetTAO` reserve) |
| Immunity | 20% | Expired: 100 · still immune: 50 × (1 − remaining ÷ period) · unknown: 50 |
| Volume | 10% | 100 × (1 − percentile of `SubnetVolume`) |
| Neurons | 10% | 100 × (1 − `SubnetworkN` ÷ `MaxAllowedUids`) |

Bands: ≥75 Critical · ≥68 High · ≥58 Elevated · ≥45 Watch · <45
Healthy. Bands are calibrated against the live distribution (median
≈53, since most subnets are immunity-expired and collect the full
immunity component) so Critical is roughly the worst decile. Root
(SN0) is excluded. The **prune queue** is separate and not a heuristic:
immunity-expired subnets ordered by EMA price ascending — position #1
is who the chain would prune first if a registration arrived while the
network is full.

## Limitations

- One snapshot, no history: no trend/recovery view yet.
- Percentile components move when *other* subnets move.
- `SubnetVolume` is a cumulative counter shown in τ units, not 24h volume.
- Age/immunity day figures assume ~12s blocks.
- Governance can change the limit, immunity period, or prune rule; the
  dashboard reports whatever the chain currently says.
- Nothing here is financial advice.

## Roadmap ideas

- Historical EMA/risk sparklines per subnet (archive-node or snapshot
  store), prune-queue movement alerts, immunity-expiry calendar,
  embeddable risk badge per subnet, JSON API mirror of `lib.js` output.

## Hackathon disclosure

DeregWatch was built from scratch during the 2026 Bittensor Global
Hackathon window as a new, open-source project for Track 2. All code in
this repository is new work for the hackathon; the only external data
sources are the public Subtensor RPC endpoint and CoinGecko's free
price endpoint (optional, no key). No pre-existing codebase was reused.

## License

MIT — see [LICENSE](LICENSE).
