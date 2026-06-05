# Contagion Tracer

`Contagion Tracer` is a Pharos EVM skill for contagion estimation across DeFi contracts.

This repository follows the official Pharos Skill Engine layout and reads chain
configuration from `assets/networks.json` and token metadata from `assets/tokens.json`.
Foundry (`cast` / `forge`) is required by the engine bundle for Pharos onchain work.

It also includes a synthetic demo mode for submission previews and a token-peer
linking pass that expands isolated ERC20 traces into a small ecosystem graph.

## What it does

- Crawls contract dependencies from bytecode
- Hydrates live onchain state with `viem`
- Simulates a TVL-to-zero contagion estimation
- Ranks the highest-risk downstream contracts
- Prints a colored terminal report and can export JSON

## Quick start

```bash
npm install
npx tsx src/index.ts --address 0x0000000000000000000000000000000000000000
```

## Demo

```bash
npm run demo
```

This prints a fully synthetic contagion report and writes
`examples/demo-report.json`.

## Engine notes

- Default network: `atlantic-testnet`
- Supported networks: `atlantic-testnet`, `mainnet`
- RPC URLs are read from `assets/networks.json`; no RPC URLs are hardcoded
- Token labels come from `assets/tokens.json`
- Token-only traces can expand to ecosystem peer tokens from the same network
- BigInt values are serialized as strings in exported JSON

## Flags

- `--address` required target contract
- `--network` choose `atlantic-testnet` or `mainnet`
- `--rpc` override the RPC URL from `assets/networks.json`
- `--mode` `full`, `graph`, or `simulate`
- `--output` write JSON output
- `--verbose` print crawl and hydration progress
- `--max-hops` control BFS depth

## Notes

- Network configuration is loaded from `assets/networks.json`
- Token metadata is stored in `assets/tokens.json`
- The skill is designed to be used with the Pharos Skill Engine
- JSON output uses `heuristicRiskScore` and `heuristicCascadeExposure*` fields
