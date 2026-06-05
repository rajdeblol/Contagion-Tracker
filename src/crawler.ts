import { getAddress, isAddress, type Address, type PublicClient } from "viem"
import type { CrawlResult, DependencyGraph, DependencyNode, NodeType } from "./types.js"

const PUSH20_REGEX = /73([0-9a-f]{40})/gi
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000"
const PLACEHOLDER_ADDRESS = "0xffffffffffffffffffffffffffffffffffffffff"
const ZERO_PADDING_PREFIX = /^0x000000000000000000000000/
const METADATA_MARKERS = ["a2646970667358", "a165627a7a7230"]
const OPCODE_PREFIXES = new Set(["60", "61", "56", "57", "5b", "fe", "fd", "a2", "a1"])
const CALL_LIKE_OPCODES = new Set(["f1", "fa", "f2", "f4", "54", "55", "5a", "3b", "20"])
const WINDOW_HEX_BYTES = 12
const ZERO_HEAVY_THRESHOLD = 8
const ENTROPY_THRESHOLD = 2.4
const OPCODE_HEAVY_THRESHOLD = 5

interface DownstreamCandidate {
  raw: string
  matchIndex: number
}

interface DownstreamExtraction {
  code: string
  rawCandidates: DownstreamCandidate[]
  metadataRegionsSkipped: number
}

/**
 * Retries an async operation with exponential backoff and throws on failure.
 */
async function retry<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await fn()
    } catch (error: unknown) {
      if (attempt === attempts - 1) {
        throw error instanceof Error ? error : new Error(String(error))
      }
      const delay = 500 * 2 ** attempt
      await new Promise((resolve) => setTimeout(resolve, delay))
    }
  }
  throw new Error("retry exhausted")
}

/**
 * Normalizes a hex address to checksum casing.
 */
function normalize(address: string): Address {
  return getAddress(address) as Address
}

/**
 * Strips Solidity metadata trailers so downstream extraction does not sample CBOR payloads.
 */
function stripMetadataTrailer(bytecode: string): { code: string; metadataRegionsSkipped: number } {
  const stripped = bytecode.startsWith("0x") ? bytecode.slice(2) : bytecode
  const code = stripped.toLowerCase()
  let cutoff = code.length
  for (const marker of METADATA_MARKERS) {
    const index = code.indexOf(marker)
    if (index !== -1) {
      cutoff = Math.min(cutoff, index)
    }
  }

  if (cutoff < code.length) {
    return { code: code.slice(0, cutoff), metadataRegionsSkipped: 1 }
  }

  return { code, metadataRegionsSkipped: 0 }
}

/**
 * Returns true when a candidate is obviously padded or garbage.
 */
function shouldSilentlySkipAddress(candidate: string): boolean {
  const lower = candidate.toLowerCase()
  const body = lower.startsWith("0x") ? lower.slice(2) : lower
  if (lower === ZERO_ADDRESS || lower === PLACEHOLDER_ADDRESS) {
    return true
  }
  if (BigInt(lower) <= 0xffn) {
    return true
  }
  if (/^([0-9a-f])\1{39}$/.test(body)) {
    return true
  }
  if (ZERO_PADDING_PREFIX.test(lower)) {
    return true
  }
  return false
}

/**
 * Extracts PUSH20 payloads as raw candidates only.
 */
function extractDownstreamAddresses(bytecode: string): DownstreamExtraction {
  const { code, metadataRegionsSkipped } = stripMetadataTrailer(bytecode)
  const rawCandidates: DownstreamCandidate[] = []
  for (const match of code.matchAll(PUSH20_REGEX)) {
    const matchIndex = match.index ?? -1
    const payload = match[1]
    if (matchIndex < 0 || !payload) {
      continue
    }
    const raw = `0x${payload}`
    if (shouldSilentlySkipAddress(raw)) {
      continue
    }
    rawCandidates.push({ raw, matchIndex })
  }
  return { code, rawCandidates, metadataRegionsSkipped }
}

/**
 * Counts opcode-like bytes in a hex window.
 */
function countOpcodeMatches(windowHex: string): number {
  const opcodes = new Set(["60", "61", "56", "57", "f3", "fd", "fe", "a2", "a1", "80", "81", "90"])
  let count = 0
  for (let index = 0; index + 2 <= windowHex.length; index += 2) {
    if (opcodes.has(windowHex.slice(index, index + 2))) {
      count += 1
    }
  }
  return count
}

/**
 * Counts the number of leading zero hex nibbles.
 */
function countLeadingZeros(hex: string): number {
  let count = 0
  for (const char of hex) {
    if (char !== "0") {
      break
    }
    count += 1
  }
  return count
}

/**
 * Counts the number of trailing zero hex nibbles.
 */
function countTrailingZeros(hex: string): number {
  let count = 0
  for (let index = hex.length - 1; index >= 0; index -= 1) {
    if (hex[index] !== "0") {
      break
    }
    count += 1
  }
  return count
}

/**
 * Computes Shannon entropy for a lowercase hex string.
 */
function hexEntropy(hex: string): number {
  if (hex.length === 0) {
    return 0
  }

  const frequencies = new Map<string, number>()
  for (const char of hex) {
    frequencies.set(char, (frequencies.get(char) ?? 0) + 1)
  }

  let entropy = 0
  for (const count of frequencies.values()) {
    const probability = count / hex.length
    entropy -= probability * Math.log2(probability)
  }

  return entropy
}

/**
 * Checks whether a candidate is obviously filler or malformed.
 */
function looksLikeMalformedCandidate(candidate: string): boolean {
  const body = candidate.startsWith("0x") ? candidate.slice(2) : candidate
  if (body.length !== 40) {
    return true
  }

  const uniqueChars = new Set(body)
  const sameCharRatio = Math.max(...[...uniqueChars].map((char) => body.split(char).length - 1)) / body.length
  const repeatedBytePattern = /([0-9a-f]{2})\1{2,}/.test(body)
  const repeatedNibblePattern = /(.)\1{4,}/.test(body)
  const lowEntropy = hexEntropy(body) < ENTROPY_THRESHOLD
  const lowDiversity = uniqueChars.size < 7
  const suspiciousOpcodePrefix = OPCODE_PREFIXES.has(body.slice(0, 2))

  return sameCharRatio > 0.6 || repeatedBytePattern || repeatedNibblePattern || lowEntropy || lowDiversity || suspiciousOpcodePrefix
}

/**
 * Rejects candidates with suspicious zero-heavy edge patterns.
 */
function hasSuspiciousZeroHeavyEdges(candidate: string): boolean {
  const body = candidate.startsWith("0x") ? candidate.slice(2) : candidate
  return countLeadingZeros(body) >= ZERO_HEAVY_THRESHOLD || countTrailingZeros(body) >= ZERO_HEAVY_THRESHOLD
}

/**
 * Validates and normalizes a downstream address candidate before enqueueing it.
 */
function normalizeDownstreamAddress(candidate: string): Address | undefined {
  const lower = candidate.toLowerCase()
  if (lower.length !== 42) {
    return undefined
  }
  if (!isAddress(lower)) {
    return undefined
  }

  const normalized = getAddress(lower) as Address
  const normalizedLower = normalized.toLowerCase()
  if (normalizedLower === ZERO_ADDRESS || normalizedLower === PLACEHOLDER_ADDRESS) {
    return undefined
  }
  if (hasSuspiciousZeroHeavyEdges(normalizedLower)) {
    return undefined
  }
  if (looksLikeMalformedCandidate(normalizedLower)) {
    return undefined
  }

  return normalized
}

/**
 * Checks whether the surrounding byte window looks like compiler fragment noise.
 */
function isOpcodeFragmentContext(code: string, matchIndex: number, matchLength: number): boolean {
  const start = Math.max(0, matchIndex - WINDOW_HEX_BYTES * 2)
  const end = Math.min(code.length, matchIndex + matchLength + WINDOW_HEX_BYTES * 2)
  const context = code.slice(start, end)
  const before = code.slice(start, matchIndex)
  const after = code.slice(matchIndex + matchLength, end)
  const beforeOpcodeHits = countOpcodeMatches(before)
  const afterOpcodeHits = countOpcodeMatches(after)
  const totalOpcodeHits = beforeOpcodeHits + afterOpcodeHits
  const dependencyWindow = /(f1|fa|f2|f4|54|55|5a|3b|20)/.test(context)
  const fragmentWindow = /(9061|6040|5180|9103|90f3|565b|5b60|60f3|fdfe|fea2|a1a2)/.test(context)
  const opcodeDense = totalOpcodeHits >= OPCODE_HEAVY_THRESHOLD || beforeOpcodeHits >= 3 || afterOpcodeHits >= 3

  if (dependencyWindow && !opcodeDense) {
    return false
  }

  return opcodeDense || fragmentWindow
}

/**
 * Builds the candidate context window for debugging and filtering.
 */
function getCandidateContext(code: string, matchIndex: number, matchLength: number): string {
  const start = Math.max(0, matchIndex - WINDOW_HEX_BYTES * 2)
  const end = Math.min(code.length, matchIndex + matchLength + WINDOW_HEX_BYTES * 2)
  return code.slice(start, end)
}

/**
 * Rejects PUSH20 candidates that sit in opcode-heavy or trailer-like regions.
 */
function shouldRejectCandidateContext(code: string, matchIndex: number, matchLength: number): boolean {
  const context = getCandidateContext(code, matchIndex, matchLength)
  const start = Math.max(0, matchIndex - WINDOW_HEX_BYTES * 2)
  const before = code.slice(start, matchIndex)
  const after = code.slice(matchIndex + matchLength, Math.min(code.length, matchIndex + matchLength + WINDOW_HEX_BYTES * 2))
  const opcodeScore = countOpcodeMatches(before) + countOpcodeMatches(after)
  const contextOpcodeScore = countOpcodeMatches(context)
  const trailerWindow = /a2646970667358|a165627a7a7230/i.test(context)
  const dependencyWindow = /(f1|fa|f2|f4|54|55|5a|3b|20)/.test(context)
  const fragmentWindow = /(9061|6040|5180|9103|90f3|565b|5b60|60f3|fdfe|fea2|a1a2|3656|56f0|f0d6)/.test(context)
  const entropy = hexEntropy(context)

  if (trailerWindow) {
    return true
  }
  if (dependencyWindow && !fragmentWindow) {
    return false
  }
  if (fragmentWindow) {
    return true
  }
  if (opcodeScore >= OPCODE_HEAVY_THRESHOLD || contextOpcodeScore >= OPCODE_HEAVY_THRESHOLD + 2) {
    return true
  }
  if (entropy < 2.1) {
    return true
  }
  return isOpcodeFragmentContext(code, matchIndex, matchLength)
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
): Promise<CrawlResult> {
  const graph: DependencyGraph = new Map()
  const root = normalize(rootAddress)
  const rootLower = root.toLowerCase()
  const queue: Array<{ address: string; depth: number }> = [{ address: rootLower, depth: 0 }]
  const queued = new Set<string>([rootLower])
  const seen = new Set<string>()
  let truncated = false
  let invalidAddressesSkipped = 0
  let duplicateCandidatesSkipped = 0
  let rawCandidates = 0
  let filteredCandidates = 0
  let acceptedCandidates = 0
  let metadataRegionsSkipped = 0
  let lowEntropyRejected = 0
  let opcodeContextRejected = 0
  let nodesWithoutBytecode = 0
  const crawlWarnings: string[] = []

  const warn = (message: string): void => {
    crawlWarnings.push(message)
    console.warn(message)
  }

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
    if (bytecode === undefined) {
      if (depth === 0) {
        throw new Error(
          "Root address is not a deployed contract. Contagion tracing currently supports contracts, tokens, pools, and protocol components.",
        )
      }
      nodesWithoutBytecode += 1
      warn(`missing bytecode for ${address}`)
      continue
    }

    const bytecodeText = bytecode.toString()
    const nodeType = detectNodeType(bytecodeText)
    const { code, rawCandidates: candidateMatches, metadataRegionsSkipped: strippedMetadata } = extractDownstreamAddresses(bytecodeText)
    metadataRegionsSkipped += strippedMetadata
    rawCandidates += candidateMatches.length
    const acceptedDownstreamAddresses: string[] = []
    const existing = graph.get(address) ?? createNode(address)
    existing.type = nodeType

    for (const downstream of candidateMatches) {
      const normalizedDownstream = normalizeDownstreamAddress(downstream.raw)
      if (!normalizedDownstream) {
        invalidAddressesSkipped += 1
        continue
      }
      const candidateLength = downstream.raw.length
      const context = getCandidateContext(code, downstream.matchIndex, candidateLength)
      if (shouldRejectCandidateContext(code, downstream.matchIndex, candidateLength)) {
        opcodeContextRejected += 1
        continue
      }
      if (looksLikeMalformedCandidate(normalizedDownstream)) {
        lowEntropyRejected += 1
        continue
      }
      if (context.length > 0 && hexEntropy(context) < ENTROPY_THRESHOLD && hexEntropy(normalizedDownstream.toLowerCase().slice(2)) < ENTROPY_THRESHOLD + 0.25) {
        lowEntropyRejected += 1
        continue
      }
      filteredCandidates += 1
      if (normalizedDownstream === address || queued.has(normalizedDownstream) || seen.has(normalizedDownstream)) {
        duplicateCandidatesSkipped += 1
        continue
      }
      acceptedCandidates += 1
      acceptedDownstreamAddresses.push(normalizedDownstream)
      if (depth < maxHops && graph.size + queue.length < 50) {
        queue.push({ address: normalizedDownstream, depth: depth + 1 })
        queued.add(normalizedDownstream)
      } else if (depth < maxHops) {
        truncated = true
      }
    }

    existing.downstreamAddresses = acceptedDownstreamAddresses
    graph.set(address, existing)
  }

  if (!graph.has(rootLower)) {
    graph.set(rootLower, createNode(rootLower))
  }

  if (verbose) {
    console.log("Candidate stats:")
    console.log(`raw: ${rawCandidates}`)
    console.log(`filtered: ${filteredCandidates}`)
    console.log(`accepted: ${acceptedCandidates}`)
    console.log(`duplicates: ${duplicateCandidatesSkipped}`)
  }

  return {
    graph,
    truncated,
    rawCandidates,
    filteredCandidates,
    acceptedCandidates,
    invalidAddressesSkipped,
    duplicateCandidatesSkipped,
    metadataRegionsSkipped,
    lowEntropyRejected,
    opcodeContextRejected,
    nodesWithoutBytecode,
    crawlWarnings,
  }
}
