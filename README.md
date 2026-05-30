# Contagion Tracer

`Contagion Tracer` is a Pharos EVM skill for exploring exploit cascades across DeFi contracts.

## What it does

- Crawls contract dependencies from bytecode
- Hydrates live onchain state with `viem`
- Simulates a TVL-to-zero exploit shock
- Ranks the highest-risk downstream contracts
- Prints a colored terminal report and can export JSON

## Quick start

```bash
npm install
npx tsx src/index.ts --address 0x0000000000000000000000000000000000000000
```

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
- BigInt values are stringified when exported to JSON
