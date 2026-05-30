import { getAddress, isAddress, type Address, type PublicClient } from "viem"
import type { DependencyGraph, DependencyNode, NodeType } from "./types.js"

const PUSH20_REGEX = /73([0-9a-f]{40})/gi
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000"

/**
 * Retries an async operation with exponential backoff.
 */
async function retry<T>(fn: () => Promise<T>, attempts = 3): Promise<T | null> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await fn()
    } catch {
      if (attempt === attempts - 1) {
        return null
      }
      const delay = 500 * 2 ** attempt
      await new Promise((resolve) => setTimeout(resolve, delay))
    }
  }
  return null
}

/**
 * Normalizes a hex address to checksum casing.
 */
function normalize(address: string): Address {
  return getAddress(address) as Address
}

/**
 * Produces a short human-readable address label.
 */
function shortAddress(address: string): string {
  return `${address.slice(0, 6)}…${address.slice(-4)}`
}

/**
 * Infers the contract archetype from raw bytecode selectors.
 */
function detectNodeType(bytecode: string): NodeType {
  const code = bytecode.toLowerCase()
  const hasLatestRoundData = code.includes("feaf968c")
  const hasPythPrice = code.includes("2a8cda17")
  if (hasLatestRoundData || hasPythPrice) {
    return "oracle"
  }
  const hasTotalBorrows = code.includes("47bd3718")
  const hasBorrowRate = code.includes("8726bb89")
  if (hasTotalBorrows || hasBorrowRate) {
    return "lending"
  }
  const hasGetReserves = code.includes("0902f1ac")
  const hasToken0 = code.includes("0dfe1681")
  const hasSlot0 = code.includes("3850c7bd")
  const hasLiquidity = code.includes("1a686502")
  if ((hasGetReserves && hasToken0) || (hasSlot0 && hasLiquidity)) {
    return "lp_pool"
  }
  if (code.includes("2d34ba79")) {
    return "bridge"
  }
  if (code.includes("70a08231") && code.includes("313ce567")) {
    return "token"
  }
  return "unknown"
}

/**
 * Extracts downstream contract addresses from PUSH20 opcodes in bytecode.
 */
function extractDownstreamAddresses(bytecode: string): string[] {
  const addresses = new Set<string>()
  const stripped = bytecode.startsWith("0x") ? bytecode.slice(2) : bytecode
  for (const match of stripped.matchAll(PUSH20_REGEX)) {
    const raw = `0x${match[1]}`
    if (!isAddress(raw)) {
      continue
    }
    const normalized = getAddress(raw)
    if (normalized === ZERO_ADDRESS) {
      continue
    }
    const numeric = BigInt(normalized)
    if (numeric < 0x10n) {
      continue
    }
    addresses.add(normalized)
  }
  return [...addresses]
}

/**
 * Creates a default dependency node for an address with no metadata yet.
 */
function createNode(address: string): DependencyNode {
  return {
    address,
    label: shortAddress(address),
    type: "unknown",
    tvl: 0n,
    riskScore: 0,
    breachThreshold: 0,
    downstreamAddresses: [],
    metadata: {},
  }
}

/**
 * Crawls dependency contracts breadth-first and returns a bounded graph.
 */
export async function crawlDependencies(
  client: PublicClient,
  rootAddress: string,
  maxHops: number,
  verbose: boolean,
): Promise<{ graph: DependencyGraph; truncated: boolean }> {
  const graph: DependencyGraph = new Map()
  const root = normalize(rootAddress)
  const queue: Array<{ address: string; depth: number }> = [{ address: root, depth: 0 }]
  const seen = new Set<string>()
  let truncated = false

  while (queue.length > 0) {
    const current = queue.shift()
    if (!current) {
      continue
    }
    const { address, depth } = current
    if (seen.has(address)) {
      continue
    }
    if (graph.size >= 50) {
      truncated = true
      break
    }
    seen.add(address)

    if (verbose) {
      console.log(`crawl ${address} depth=${depth}`)
    }

    const bytecode = await retry(() => client.getBytecode({ address: address as Address }))
    if (bytecode == null) {
      graph.set(address, createNode(address))
      continue
    }

    const bytecodeText = bytecode.toString()
    const nodeType = detectNodeType(bytecodeText)
    const downstreamAddresses = extractDownstreamAddresses(bytecodeText)
    const existing = graph.get(address) ?? createNode(address)
    existing.type = nodeType
    existing.downstreamAddresses = downstreamAddresses
    graph.set(address, existing)

    if (depth >= maxHops) {
      continue
    }

    for (const downstream of downstreamAddresses) {
      if (downstream === address) {
        continue
      }
      if (!seen.has(downstream) && graph.size + queue.length < 50) {
        queue.push({ address: downstream, depth: depth + 1 })
      } else if (!seen.has(downstream)) {
        truncated = true
      }
    }
  }

  if (!graph.has(root)) {
    graph.set(root, createNode(root))
  }

  return { graph, truncated }
}
