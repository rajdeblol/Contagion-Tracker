---
name: contagion-tracer
description: >
  DeFi exploit cascade simulator for Pharos. Use when user wants to analyze
  cross-protocol contagion risk, simulate what happens if a protocol gets exploited,
  trace dependency chains between DeFi contracts, assess cascading liquidation risk,
  or asks "if X gets hacked what breaks". Crawls dependency graph via bytecode
  fingerprinting, fetches live onchain state, simulates TVL-to-zero shock, returns
  risk-ranked report with breach timelines and suggested actions.
  Do NOT use for simple balance/transfer tasks.
version: 1.0.0
requires:
  anyBins:
    - cast
    - forge
    - node
---

# Contagion Tracer

## Prerequisites
1. Check + install Foundry:
```bash
which cast || (curl -L https://foundry.paradigm.xyz | bash && source ~/.zshenv && foundryup)
cast --version
```
2. Install Node deps:
```bash
npm install
```

## How to Run

Read RPC from `assets/networks.json`. Default: `atlantic-testnet`.

```bash
RPC_URL=$(jq -r '.networks[] | select(.name=="atlantic-testnet") | .rpcUrl' assets/networks.json)
npx tsx src/index.ts --address <CONTRACT_ADDRESS> --rpc $RPC_URL
```

## Modes
- Full report: `npx tsx src/index.ts --address <addr>`
- Graph only: `npx tsx src/index.ts --address <addr> --mode graph`
- Save JSON: `npx tsx src/index.ts --address <addr> --output report.json`
- Mainnet: `npx tsx src/index.ts --address <addr> --network mainnet`

## Error Handling
| Error | Action |
|-------|--------|
| No bytecode at root address | Stop immediately |
| No bytecode at downstream address | Warn and continue |
| RPC timeout | Retry 3x with backoff, then fail |
| Graph > 50 nodes | Truncate, warn user |
| cast not found | Install Foundry first |
