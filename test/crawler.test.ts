import assert from "node:assert/strict"
import test from "node:test"
import { getAddress, type PublicClient } from "viem"
import { crawlDependencies } from "../src/crawler.js"

/**
 * Builds a PUSH20 bytecode fragment for a downstream candidate.
 */
function push20(address: string): string {
  return `73${address.slice(2).toLowerCase()}`
}

/**
 * Builds a mock client that returns bytecode by address.
 */
function makeClient(bytecodes: Record<string, string | undefined>): PublicClient {
  return {
    getBytecode: async ({ address }: { address: string }) => bytecodes[address.toLowerCase()],
  } as unknown as PublicClient
}

test("valid PUSH20 candidates survive extraction and are checksum-normalized", async () => {
  const root = "0x1000000000000000000000000000000000000001"
  const childA = "0x1234567890abcdef1234567890abcdef12345678"
  const childB = "0xabcdef1234567890abcdef1234567890abcdef12"

  const client = makeClient({
    [root.toLowerCase()]: `0x5a${push20(childA)}f1${push20(childB)}5a`,
    [childA.toLowerCase()]: "0x6000",
    [childB.toLowerCase()]: "0x6000",
  })

  const result = await crawlDependencies(client, root, 4, false)
  const normalizedA = getAddress(childA)
  const normalizedB = getAddress(childB)

  assert.equal(result.graph.has(normalizedA), true)
  assert.equal(result.graph.has(normalizedB), true)
  assert.deepEqual(result.graph.get(root)?.downstreamAddresses, [normalizedA, normalizedB])
  assert.equal(result.rawCandidates, 2)
  assert.equal(result.filteredCandidates, 2)
  assert.equal(result.acceptedCandidates, 2)
  assert.equal(result.duplicateCandidatesSkipped, 0)
})

test("duplicate downstream candidates are skipped", async () => {
  const root = "0x4000000000000000000000000000000000000001"
  const child = "0x1234567890abcdef1234567890abcdef12345678"

  const client = makeClient({
    [root.toLowerCase()]: `0x5a${push20(child)}f1${push20(child)}5a`,
    [child.toLowerCase()]: "0x6000",
  })

  const result = await crawlDependencies(client, root, 4, false)
  const normalized = getAddress(child)

  assert.equal(result.graph.has(normalized), true)
  assert.equal(result.rawCandidates, 2)
  assert.equal(result.filteredCandidates, 2)
  assert.equal(result.acceptedCandidates, 1)
  assert.equal(result.duplicateCandidatesSkipped, 1)
})

test("metadata-only bytecode is stripped before extraction", async () => {
  const root = "0x5000000000000000000000000000000000000001"
  const metadataChild = "0x1234567890abcdef1234567890abcdef12345678"

  const client = makeClient({
    [root.toLowerCase()]: `0x6001600155a2646970667358${push20(metadataChild)}`,
  })

  const result = await crawlDependencies(client, root, 4, false)

  assert.equal(result.graph.size, 1)
  assert.equal(result.rawCandidates, 0)
  assert.equal(result.acceptedCandidates, 0)
  assert.equal(result.metadataRegionsSkipped, 1)
})

test("opcode fragments are rejected", async () => {
  const root = "0x6000000000000000000000000000000000000001"
  const falsePositiveA = "0x919061133A565B60405180910390F35B61019660"
  const falsePositiveB = "0x3656F0D60405160405180910390a460019050610"

  const client = makeClient({
    [root.toLowerCase()]:
      `0x5b${push20(falsePositiveA)}5b${push20(falsePositiveB)}5b`,
  })

  const result = await crawlDependencies(client, root, 4, false)

  assert.equal(result.graph.size, 1)
  assert.equal(result.rawCandidates, 2)
  assert.equal(result.acceptedCandidates, 0)
  assert.equal(result.opcodeContextRejected + result.lowEntropyRejected > 0, true)
  assert.equal(result.graph.has(getAddress(falsePositiveA)), false)
  assert.equal(result.graph.has(getAddress(falsePositiveB)), false)
})

test("known false positive fragment is rejected in opcode-heavy context", async () => {
  const root = "0x6100000000000000000000000000000000000001"
  const falsePositive = "0x3656F0D60405160405180910390a460019050610"

  const client = makeClient({
    [root.toLowerCase()]: `0x60f35bfdfea1a280819073${falsePositive.slice(2).toLowerCase()}5b6090fd`,
  })

  const result = await crawlDependencies(client, root, 4, false)

  assert.equal(result.graph.size, 1)
  assert.equal(result.graph.has(getAddress(falsePositive)), false)
  assert.equal(result.acceptedCandidates, 0)
  assert.ok(result.opcodeContextRejected > 0 || result.lowEntropyRejected > 0)
})

test("placeholder and zero-heavy candidates are rejected", async () => {
  const root = "0x7000000000000000000000000000000000000001"
  const placeholder = "0xffffffffffffffffffffffffffffffffffffffff"
  const zeroHeavy = "0x000000000000000000000000000000000000dead"

  const client = makeClient({
    [root.toLowerCase()]: `0x5a${push20(placeholder)}f1${push20(zeroHeavy)}5a`,
  })

  const result = await crawlDependencies(client, root, 4, false)

  assert.equal(result.graph.size, 1)
  assert.equal(result.rawCandidates, 0)
  assert.equal(result.acceptedCandidates, 0)
  assert.equal(result.invalidAddressesSkipped, 0)
})

test("sparse bytecode still accepts a valid downstream reference", async () => {
  const root = "0x8000000000000000000000000000000000000001"
  const child = "0xabcdef1234567890abcdef1234567890abcdef12"

  const client = makeClient({
    [root.toLowerCase()]: `0x${push20(child)}`,
    [child.toLowerCase()]: "0x6000",
  })

  const result = await crawlDependencies(client, root, 4, false)

  assert.equal(result.graph.has(getAddress(child)), true)
  assert.equal(result.rawCandidates, 1)
  assert.equal(result.filteredCandidates, 1)
  assert.equal(result.acceptedCandidates, 1)
})
