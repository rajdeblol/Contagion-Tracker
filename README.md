# Contagion Tracer 🔍
> Cross-protocol DeFi exploit cascade simulator for Pharos — traces downstream contagion risk before it happens.

![TypeScript](https://img.shields.io/badge/TypeScript-100%25-3178c6)
![Pharos](https://img.shields.io/badge/Network-Pharos-blueviolet)
![Skill Engine](https://img.shields.io/badge/Pharos%20Skill%20Engine-v0.1.0-orange)
![License](https://img.shields.io/badge/License-MIT-green)

When a DeFi protocol gets exploited, damage doesn't stop at the root. Oracles get manipulated, LP pools drain, lending markets breach max utilization, bridges accept devalued collateral. Contagion Tracer quantifies that cascade in real time — before it happens.

---

## What it does

- **Crawls** contract dependency graph via PUSH20 bytecode fingerprinting (BFS, 4 hops, 50 nodes max)
- **Fetches** live onchain state — LP reserves, lending utilization, oracle staleness
- **Simulates** TVL-to-zero shock propagated through graph with 30% attenuation per hop
- **Reports** risk-ranked breach timeline, cascade loss estimate, and suggested actions

---

## Demo Output

```
🔍 CONTAGION TRACER — Pharos Network
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
Root Protocol  : Pharos Lending Pool
TVL at Risk    : 2.40M PHRS
Network        : atlantic-testnet | Block #23580000
Dependencies   : 4 contracts scanned

RISK MAP:
├── 0x9f8e...0706  [CRITICAL]  Lending Market [util:94%]
│   Utilization hits 97% → mass liquidation cascade
│   Est. loss: 960,000 PHRS  |  Breach in: ~6 blocks
├── 0x2a3b...0a1b  [HIGH]  LP Pool WETH/WPHRS
│   70% reserve drain → impermanent loss cascade
│   Est. loss: 480,000 PHRS  |  Breach in: ~14 blocks
├── 0x3c4d...c2d   [MEDIUM]  Oracle ETH/USD
│   Last updated 9 min ago — price deviation risk
└── 0x4d5e...d3e   [MEDIUM]  Pharos Bridge
    Bridge collateral devalued by 70%
    Est. loss: 120,000 PHRS  |  Breach in: ~28 blocks

Contagion Score    : 7.6 / 10  ████████░░
Cascade Loss Est.  : ~1,560,000 PHRS
First Breach       : ~6 blocks (~12 seconds)

⚠  SUGGESTED ACTIONS:
  1. Exit all positions in Lending Market immediately
  2. Remove liquidity from LP Pool WETH/WPHRS
  3. Unwind bridge collateral positions
  4. Monitor Oracle ETH/USD — stale price risk
```

---

## How it works

Step 1 — Crawl: BFS dependency graph via PUSH20 bytecode fingerprinting (max 4 hops, 50 nodes)
Step 2 — Fetch: Live onchain state for every node — reserves, utilization, oracle staleness
Step 3 — Simulate: TVL-to-zero shock propagated through graph with 30% attenuation per hop
Step 4 — Report: Risk-ranked output with breach timelines, cascade loss estimate, suggested actions

---

## Quickstart

```bash
npm install
npm run demo                    # synthetic demo, no RPC needed
npx tsx src/index.ts --address <CONTRACT> --network atlantic-testnet
npx tsx src/index.ts --address <CONTRACT> --network atlantic-testnet --output report.json
```

---

## CLI flags

| Flag | Default | Description |
|------|---------|-------------|
| `--address` | required | Target contract (0x...) |
| `--network` | optional | atlantic-testnet (default) or mainnet |
| `--mode` | optional | full (default) \| graph \| simulate |
| `--output` | optional | Save JSON report to file |
| `--max-hops` | optional | BFS depth limit (default: 4) |
| `--verbose` | optional | Debug crawl output |

---

## Network Support table

Network            | RPC                                  | Chain ID | Token
atlantic-testnet   | https://atlantic.dplabs-internal.com | 688689   | PHRS
mainnet            | https://rpc.pharos.xyz               | 1672     | PROS

---

## Architecture (ASCII, keep it clean)

User / AI Agent
      │
  index.ts  ←  CLI + orchestrator
      │
  ┌───┴──────────────────┐
crawler.ts           fetcher.ts
(BFS + bytecode)     (viem readContract)
  └───────┬─────────────┘
      simulator.ts
      (shock propagation)
          │
    ContagionReport
    (JSON + terminal)

---

## Risk Scoring table

Score  | Level    | Meaning
8-10   | CRITICAL | Immediate breach — act now
5-7    | HIGH     | Breach within 10-20 blocks
3-4    | MEDIUM   | Elevated — monitor closely
0-2    | LOW      | No immediate threat

Contagion Score = weighted average of top-3 node risk scores

---

## Exit Codes (one line each)

0 = low risk | 1 = medium risk | 2 = high risk (score ≥ 7)
Useful for CI/CD alert pipelines.

---

## Built for

Pharos Agent Center Skill Builder Campaign
Skill Engine v0.1.0 | Framework: Claude Code, Codex
License: MIT

upddate with this 
