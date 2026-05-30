import { type Address, type PublicClient, getAddress } from "viem"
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

/**
 * Produces a short human-readable address label.
 */
function shortAddress(address: string): string {
  return `${address.slice(0, 6)}…${address.slice(-4)}`
}

/**
 * Safely reads a contract call and returns `null` on failure.
 */
async function safeReadContract<T>(fn: () => Promise<T>): Promise<T | null> {
  try {
    return await fn()
  } catch {
    return null
  }
}

/**
 * Safely reads the native balance for an address and returns `null` on failure.
 */
async function safeGetBalance(client: PublicClient, address: Address): Promise<bigint | null> {
  try {
    return await client.getBalance({ address })
  } catch {
    return null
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
 * Hydrates the graph with live onchain state in small concurrent batches.
 */
export async function fetchAllNodeStates(
  client: PublicClient,
  graph: DependencyGraph,
  verbose: boolean,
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
        delete node.metadata.fetchError
        try {
          if (node.type === "oracle") {
            const result = await safeReadContract(() =>
              client.readContract({
                address,
                abi: ORACLE_ABI,
                functionName: "latestRoundData",
              }),
            )
            if (result) {
              const [, answer, , updatedAt] = result
              const price = BigInt(answer)
              const timestamp = Number(updatedAt)
              node.metadata.latestPrice = price
              if (Number.isFinite(timestamp)) {
                node.metadata.lastUpdateTimestamp = timestamp
              }
              const fallback = await safeGetBalance(client, address)
              node.tvl = fallback ?? 0n
            } else {
              const fallback = await safeGetBalance(client, address)
              node.tvl = fallback ?? 0n
              node.metadata.fetchError = "latestRoundData unavailable"
            }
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
            if (reserves) {
              const [reserve0, reserve1] = reserves
              node.metadata.reserve0 = BigInt(reserve0)
              node.metadata.reserve1 = BigInt(reserve1)
              node.tvl = BigInt(reserve0) + BigInt(reserve1)
            } else {
              node.metadata.fetchError = "getReserves unavailable"
            }
            if (token0) {
              node.metadata.token0 = token0.toString()
            }
            if (token1) {
              node.metadata.token1 = token1.toString()
            }
            if (totalSupply !== null) {
              node.metadata.totalSupply = BigInt(totalSupply)
            }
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
            if (totalBorrows !== null) {
              node.metadata.totalBorrows = BigInt(totalBorrows)
            } else {
              node.metadata.fetchError = "totalBorrows unavailable"
            }
            if (totalSupply !== null) {
              const supply = BigInt(totalSupply)
              node.metadata.totalDeposits = supply
              node.metadata.totalSupply = supply
              node.tvl = supply
              const borrows = node.metadata.totalBorrows ?? 0n
              node.metadata.utilizationRate = supply > 0n ? Number((borrows * 100n) / supply) : 0
            }
          } else if (node.type === "bridge") {
            const balance = await safeGetBalance(client, address)
            if (balance !== null) {
              node.metadata.lockedValue = balance
              node.tvl = balance
            } else {
              node.metadata.fetchError = "balance unavailable"
            }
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
            if (symbol !== null) {
              node.metadata.symbol = symbol.toString()
            }
            if (decimals !== null) {
              node.metadata.decimals = Number(decimals)
            }
            if (totalSupply !== null) {
              node.metadata.totalSupply = BigInt(totalSupply)
              node.tvl = BigInt(totalSupply)
            }
          } else {
            const balance = await safeGetBalance(client, address)
            if (balance !== null) {
              node.tvl = balance
            }
          }
        } catch (error: unknown) {
          node.metadata.fetchError = error instanceof Error ? error.message : "fetch error"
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
}
