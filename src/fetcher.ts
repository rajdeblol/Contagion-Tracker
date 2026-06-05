import { type Address, type PublicClient, getAddress } from "viem"
import { fileURLToPath } from "node:url"
import { readFileSync } from "node:fs"
import type { DependencyGraph, DependencyNode } from "./types.js"

const TOKEN_ABI = [
  { type: "function", name: "symbol", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
  { type: "function", name: "decimals", stateMutability: "view", inputs: [], outputs: [{ type: "uint8" }] },
  { type: "function", name: "totalSupply", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
] as const

const ORACLE_ABI = [
  {
    type: "function",
    name: "latestRoundData",
    stateMutability: "view",
    inputs: [],
    outputs: [
      { type: "uint80" },
      { type: "int256" },
      { type: "uint256" },
      { type: "uint256" },
      { type: "uint80" },
    ],
  },
] as const

const LP_ABI = [
  { type: "function", name: "getReserves", stateMutability: "view", inputs: [], outputs: [{ type: "uint112" }, { type: "uint112" }, { type: "uint32" }] },
  { type: "function", name: "token0", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "token1", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "totalSupply", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
] as const

const LENDING_ABI = [
  { type: "function", name: "totalBorrows", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "totalSupply", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
] as const

type TokenEntry = {
  symbol: string
  name?: string
  decimals: number
  address: string
}

type TokensFile = Record<string, TokenEntry[]>

/**
 * Produces a short human-readable address label.
 */
function shortAddress(address: string): string {
  return `${address.slice(0, 6)}…${address.slice(-4)}`
}

/**
 * Reads a contract call and throws on failure.
 */
async function safeReadContract<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (error: unknown) {
    throw error instanceof Error ? error : new Error(String(error))
  }
}

/**
 * Reads the native balance for an address and throws on failure.
 */
async function safeGetBalance(client: PublicClient, address: Address): Promise<bigint> {
  try {
    return await client.getBalance({ address })
  } catch (error: unknown) {
    throw error instanceof Error ? error : new Error(String(error))
  }
}

/**
 * Builds a more informative label from hydrated node metadata.
 */
function formatLabel(node: DependencyNode): string {
  if (node.metadata.symbol) {
    return `${node.metadata.symbol} ${shortAddress(node.address)}`
  }
  if (typeof node.metadata.utilizationRate === "number" && node.type === "lending") {
    return `${shortAddress(node.address)} ${Math.round(node.metadata.utilizationRate)}% util`
  }
  if (node.type === "lp_pool" && node.metadata.token0 && node.metadata.token1) {
    return `${shortAddress(node.address)} LP`
  }
  return shortAddress(node.address)
}

/**
 * Loads token registry entries for the current network.
 */
function readNetworkTokens(networkName: string): TokenEntry[] {
  const filePath = fileURLToPath(new URL("../assets/tokens.json", import.meta.url))
  const content = readFileSync(filePath, "utf8")
  const parsed = JSON.parse(content) as TokensFile
  return parsed[networkName] ?? []
}

/**
 * Adds ecosystem peer token nodes for isolated token roots.
 */
function linkEcosystemPeerTokens(graph: DependencyGraph, networkName: string): void {
  const tokens = readNetworkTokens(networkName)
  const registry = new Map(tokens.map((token) => [token.address.toLowerCase(), token]))
  const existingNodes = [...graph.values()].filter((node) => node.type === "token" && node.downstreamAddresses.length === 0)

  for (const node of existingNodes) {
    const currentAddress = node.address.toLowerCase()
    const peerAddresses = tokens
      .map((token) => token.address.toLowerCase())
      .filter((address) => address !== currentAddress)

    node.downstreamAddresses = [...peerAddresses]

    for (const peerAddress of peerAddresses) {
      if (graph.has(peerAddress)) {
        continue
      }
      const peerToken = registry.get(peerAddress)
      graph.set(peerAddress, {
        address: peerAddress,
        label: `Ecosystem Peer Token (${shortAddress(peerAddress)})`,
        type: "token",
        tvl: 0n,
        riskScore: 1,
        breachThreshold: 95,
        downstreamAddresses: [],
        metadata: {
          symbol: peerToken?.symbol,
          decimals: peerToken?.decimals,
        },
      })
    }
  }
}

/**
 * Hydrates the graph with live onchain state in small concurrent batches.
 */
export async function fetchAllNodeStates(
  client: PublicClient,
  graph: DependencyGraph,
  verbose: boolean,
  networkName: string,
): Promise<void> {
  const nodes = [...graph.values()]
  for (let index = 0; index < nodes.length; index += 5) {
    const batch = nodes.slice(index, index + 5)
    if (verbose) {
      console.log(`hydrate ${index + 1}-${index + batch.length} of ${nodes.length}`)
    }
    await Promise.all(
      batch.map(async (node) => {
        const address = getAddress(node.address)
        if (node.type === "oracle") {
          const result = await safeReadContract(() =>
            client.readContract({
              address,
              abi: ORACLE_ABI,
              functionName: "latestRoundData",
            }),
          )
          const [, answer, , updatedAt] = result
          const price = BigInt(answer)
          const timestamp = Number(updatedAt)
          node.metadata.latestPrice = price
          if (Number.isFinite(timestamp)) {
            node.metadata.lastUpdateTimestamp = timestamp
          }
          const fallback = await safeGetBalance(client, address)
          node.tvl = fallback
        } else if (node.type === "lp_pool") {
          const reserves = await safeReadContract(() =>
            client.readContract({
              address,
              abi: LP_ABI,
              functionName: "getReserves",
            }),
          )
          const token0 = await safeReadContract(() =>
            client.readContract({
              address,
              abi: LP_ABI,
              functionName: "token0",
            }),
          )
          const token1 = await safeReadContract(() =>
            client.readContract({
              address,
              abi: LP_ABI,
              functionName: "token1",
            }),
          )
          const totalSupply = await safeReadContract(() =>
            client.readContract({
              address,
              abi: LP_ABI,
              functionName: "totalSupply",
            }),
          )
          const [reserve0, reserve1] = reserves
          node.metadata.reserve0 = BigInt(reserve0)
          node.metadata.reserve1 = BigInt(reserve1)
          node.tvl = BigInt(reserve0) + BigInt(reserve1)
          node.metadata.token0 = token0.toString()
          node.metadata.token1 = token1.toString()
          node.metadata.totalSupply = BigInt(totalSupply)
        } else if (node.type === "lending") {
          const totalBorrows = await safeReadContract(() =>
            client.readContract({
              address,
              abi: LENDING_ABI,
              functionName: "totalBorrows",
            }),
          )
          const totalSupply = await safeReadContract(() =>
            client.readContract({
              address,
              abi: LENDING_ABI,
              functionName: "totalSupply",
            }),
          )
          node.metadata.totalBorrows = BigInt(totalBorrows)
          const supply = BigInt(totalSupply)
          node.metadata.totalDeposits = supply
          node.metadata.totalSupply = supply
          node.tvl = supply
          const borrows = node.metadata.totalBorrows ?? 0n
          node.metadata.utilizationRate = supply > 0n ? Number((borrows * 100n) / supply) : 0
        } else if (node.type === "bridge") {
          const balance = await safeGetBalance(client, address)
          node.metadata.lockedValue = balance
          node.tvl = balance
        } else if (node.type === "token") {
          const symbol = await safeReadContract(() =>
            client.readContract({
              address,
              abi: TOKEN_ABI,
              functionName: "symbol",
            }),
          )
          const decimals = await safeReadContract(() =>
            client.readContract({
              address,
              abi: TOKEN_ABI,
              functionName: "decimals",
            }),
          )
          const totalSupply = await safeReadContract(() =>
            client.readContract({
              address,
              abi: TOKEN_ABI,
              functionName: "totalSupply",
            }),
          )
          node.metadata.symbol = symbol.toString()
          node.metadata.decimals = Number(decimals)
          node.metadata.totalSupply = BigInt(totalSupply)
          node.tvl = BigInt(totalSupply)
        } else {
          const balance = await safeGetBalance(client, address)
          node.tvl = balance
        }

        if (node.type === "lending" && typeof node.metadata.utilizationRate === "number") {
          node.label = formatLabel(node)
        } else if (node.metadata.symbol) {
          node.label = formatLabel(node)
        } else if (node.type === "lp_pool" && (node.metadata.token0 || node.metadata.token1)) {
          node.label = formatLabel(node)
        }
      }),
    )
  }

  linkEcosystemPeerTokens(graph, networkName)
}
