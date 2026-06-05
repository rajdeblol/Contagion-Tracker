import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createServer } from "node:http"
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"
import { encodeFunctionResult, getAddress, toHex, type PublicClient } from "viem"
import { crawlDependencies } from "../src/crawler.js"
import { simulate } from "../src/simulator.js"
import type { DependencyGraph, DependencyNode } from "../src/types.js"

const repoRoot = fileURLToPath(new URL("..", import.meta.url))
const cliEntry = fileURLToPath(new URL("../src/index.ts", import.meta.url))

type ContractFixture = {
  bytecode: string
  balance?: bigint
  symbol?: string
  decimals?: number
  totalSupply?: bigint
  latestRoundData?: readonly [bigint, bigint, bigint, bigint, bigint]
  reserves?: readonly [bigint, bigint, bigint]
  token0?: string
  token1?: string
  totalBorrows?: bigint
}

type RpcResponse = {
  jsonrpc: "2.0"
  id: number | string | null
  result: unknown
}

/**
 * Creates a valid 20-byte address with a deterministic high-entropy body.
 */
function makeAddress(suffix: number): string {
  const seed = suffix >>> 0
  const fragments = [
    Math.imul(0x12345678 ^ seed, 2654435761) >>> 0,
    Math.imul(0x9abcdef0 ^ (seed * 3), 2246822519) >>> 0,
    Math.imul(0x13579bdf ^ (seed * 5), 3266489917) >>> 0,
    Math.imul(0x2468ace0 ^ (seed * 7), 668265263) >>> 0,
    Math.imul(0x11223344 ^ (seed * 11), 374761393) >>> 0,
  ]
  const alphabet = "abcdef123456789"
  const body = fragments
    .map((value) => value.toString(16).padStart(8, "0"))
    .join("")
    .slice(0, 40)
    .split("")
    .map((char, index) => (char === "0" ? alphabet[index % alphabet.length] : char))
    .join("")
  return `0x${body}`
}

/**
 * Builds bytecode with selectors and PUSH20 downstream references.
 */
function makeBytecode(selectors: string[], downstreamAddresses: string[] = []): string {
  const pushes = downstreamAddresses.map((address) => `73${address.slice(2).toLowerCase()}`).join("")
  return `0x${selectors.join("")}${pushes}`
}

/**
 * Returns a mock JSON-RPC server that serves bytecode and readContract results.
 */
async function withRpcServer(
  contracts: Record<string, ContractFixture>,
  testFn: (rpcUrl: string) => Promise<void>,
  failRequests = false,
): Promise<void> {
  const server = createServer(async (req, res) => {
    if (failRequests) {
      res.statusCode = 503
      res.end("rpc unavailable")
      return
    }
    if (req.method !== "POST") {
      res.statusCode = 405
      res.end()
      return
    }

    const body = await new Promise<string>((resolve, reject) => {
      const chunks: Buffer[] = []
      req.on("data", (chunk: Buffer) => {
        chunks.push(chunk)
      })
      req.on("end", () => {
        resolve(Buffer.concat(chunks).toString("utf8"))
      })
      req.on("error", reject)
    })

    const payload = JSON.parse(body) as
      | { jsonrpc: "2.0"; id: number | string | null; method: string; params?: unknown[] }
      | Array<{ jsonrpc: "2.0"; id: number | string | null; method: string; params?: unknown[] }>

    const requests = Array.isArray(payload) ? payload : [payload]

    const responses = requests.map((request): RpcResponse => {
      const method = request.method
      const params = request.params ?? []
      if (method === "eth_chainId") {
        return { jsonrpc: "2.0", id: request.id, result: toHex(688689) }
      }
      if (method === "eth_blockNumber") {
        return { jsonrpc: "2.0", id: request.id, result: toHex(23075320) }
      }
      if (method === "eth_getCode") {
        const target = String(params[0] ?? "").toLowerCase()
        return { jsonrpc: "2.0", id: request.id, result: contracts[target]?.bytecode ?? "0x" }
      }
      if (method === "eth_getBalance") {
        const target = String(params[0] ?? "").toLowerCase()
        return { jsonrpc: "2.0", id: request.id, result: toHex(contracts[target]?.balance ?? 0n) }
      }
      if (method === "eth_call") {
        const call = params[0] as { to?: string; data?: string } | undefined
        const target = String(call?.to ?? "").toLowerCase()
        const data = String(call?.data ?? "").toLowerCase()
        const contract = contracts[target]
        if (!contract) {
          return { jsonrpc: "2.0", id: request.id, result: "0x" }
        }
        if (data.startsWith("0x95d89b41")) {
          return {
            jsonrpc: "2.0",
            id: request.id,
            result: encodeFunctionResult({
              abi: [{ type: "function", name: "symbol", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] }],
              functionName: "symbol",
              result: contract.symbol ?? "TKN",
            }),
          }
        }
        if (data.startsWith("0x313ce567")) {
          return {
            jsonrpc: "2.0",
            id: request.id,
            result: encodeFunctionResult({
              abi: [{ type: "function", name: "decimals", stateMutability: "view", inputs: [], outputs: [{ type: "uint8" }] }],
              functionName: "decimals",
              result: contract.decimals ?? 18,
            }),
          }
        }
        if (data.startsWith("0x18160ddd")) {
          return {
            jsonrpc: "2.0",
            id: request.id,
            result: encodeFunctionResult({
              abi: [{ type: "function", name: "totalSupply", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] }],
              functionName: "totalSupply",
              result: contract.totalSupply ?? 0n,
            }),
          }
        }
        if (data.startsWith("0xfeaf968c")) {
          return {
            jsonrpc: "2.0",
            id: request.id,
            result: encodeFunctionResult({
              abi: [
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
              ],
              functionName: "latestRoundData",
              result: contract.latestRoundData ?? [1n, 1n, 1n, 1n, 1n],
            }),
          }
        }
        if (data.startsWith("0x0902f1ac")) {
          return {
            jsonrpc: "2.0",
            id: request.id,
            result: encodeFunctionResult({
              abi: [
                {
                  type: "function",
                  name: "getReserves",
                  stateMutability: "view",
                  inputs: [],
                  outputs: [
                    { type: "uint112" },
                    { type: "uint112" },
                    { type: "uint32" },
                  ],
                },
              ],
              functionName: "getReserves",
              result: contract.reserves ?? [1n, 1n, 0n],
            }),
          }
        }
        if (data.startsWith("0x0dfe1681")) {
          return {
            jsonrpc: "2.0",
            id: request.id,
            result: encodeFunctionResult({
              abi: [{ type: "function", name: "token0", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] }],
              functionName: "token0",
              result: contract.token0 ?? "0x0000000000000000000000000000000000000000",
            }),
          }
        }
        if (data.startsWith("0xd21220a7")) {
          return {
            jsonrpc: "2.0",
            id: request.id,
            result: encodeFunctionResult({
              abi: [{ type: "function", name: "token1", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] }],
              functionName: "token1",
              result: contract.token1 ?? "0x0000000000000000000000000000000000000000",
            }),
          }
        }
        if (data.startsWith("0x47bd3718")) {
          return {
            jsonrpc: "2.0",
            id: request.id,
            result: encodeFunctionResult({
              abi: [{ type: "function", name: "totalBorrows", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] }],
              functionName: "totalBorrows",
              result: contract.totalBorrows ?? 0n,
            }),
          }
        }
        return { jsonrpc: "2.0", id: request.id, result: "0x" }
      }
      return { jsonrpc: "2.0", id: request.id, result: null }
    })

    res.setHeader("content-type", "application/json")
    res.end(JSON.stringify(Array.isArray(payload) ? responses : responses[0]))
  })

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve)
  })

  const address = server.address() as AddressInfo
  const rpcUrl = `http://127.0.0.1:${address.port}`

  try {
    await testFn(rpcUrl)
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
    })
  }
}

/**
 * Runs the CLI through node and captures its exit status and output.
 */
async function runCli(args: string[], cwd = repoRoot): Promise<{ status: number; stdout: string; stderr: string }> {
  return await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", cliEntry, ...args], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      env: process.env,
    })

    let stdout = ""
    let stderr = ""

    child.stdout.setEncoding("utf8")
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk
    })

    child.stderr.setEncoding("utf8")
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk
    })

    child.on("error", reject)
    child.on("close", (status) => {
      if (status === null) {
        reject(new Error("CLI process terminated without an exit status"))
        return
      }
      resolve({ status, stdout, stderr })
    })
  })
}

/**
 * Builds a minimal dependency node for test graphs.
 */
function makeNode(
  address: string,
  type: DependencyNode["type"],
  label: string,
  tvl: bigint,
  metadata: DependencyNode["metadata"] = {},
): DependencyNode {
  return {
    address,
    label,
    type,
    tvl,
    riskScore: 0,
    breachThreshold: 0,
    downstreamAddresses: [],
    metadata,
  }
}

/**
 * Builds a single-node graph for isolated-address simulations.
 */
function makeSingleNodeGraph(node: DependencyNode): DependencyGraph {
  return new Map([[node.address, node]])
}

test("random address with no dependencies has zero exposure and baseline contagion", () => {
  const rootAddress = "0x1111111111111111111111111111111111111111"
  const graph = makeSingleNodeGraph(
    makeNode(rootAddress, "unknown", "0x1111…1111", 204748297449454496n),
  )

  const report = simulate(graph, rootAddress, "atlantic-testnet", 12345678, false)

  assert.equal(report.totalDependencies, 0)
  assert.equal(report.heuristicCascadeExposureWei, 0n)
  assert.equal(report.heuristicRiskScore, 0)
  assert.equal(report.confidence.level, "LOW")
  assert.match(report.confidence.explanation, /sparse/i)
})

test("isolated token with no dependencies has zero exposure and baseline contagion", () => {
  const rootAddress = "0xE0BE08c77f415F577A1B3A9aD7a1Df1479564ec8"
  const graph = makeSingleNodeGraph(
    makeNode(rootAddress, "token", "USDC 0xE0BE…4ec8", 1000000000000000000000000000n, {
      symbol: "USDC",
      decimals: 6,
      totalSupply: 1000000000000000000000000000n,
    }),
  )

  const report = simulate(graph, rootAddress, "atlantic-testnet", 12345678, false)

  assert.equal(report.totalDependencies, 0)
  assert.equal(report.heuristicCascadeExposureWei, 0n)
  assert.equal(report.heuristicRiskScore, 0)
  assert.equal(report.confidence.level, "LOW")
  assert.match(report.confidence.explanation, /sparse/i)
})

test("graph-pattern recommendations derive from oracle, LP, and bridge composition", () => {
  const rootAddress = "0x3000000000000000000000000000000000000001"
  const oracleAddress = "0x3000000000000000000000000000000000000002"
  const lpOneAddress = "0x3000000000000000000000000000000000000003"
  const lpTwoAddress = "0x3000000000000000000000000000000000000004"
  const bridgeAddress = "0x3000000000000000000000000000000000000005"

  const graph = new Map<string, DependencyNode>([
    [
      rootAddress,
      makeNode(rootAddress, "unknown", "root", 500n, {
        symbol: "ROOT",
      }),
    ],
    [
      oracleAddress,
      makeNode(oracleAddress, "oracle", "oracle", 50n, {
        latestPrice: 1n,
      }),
    ],
    [
      lpOneAddress,
      makeNode(lpOneAddress, "lp_pool", "lp-one", 300n, {
        reserve0: 100n,
        reserve1: 200n,
      }),
    ],
    [
      lpTwoAddress,
      makeNode(lpTwoAddress, "lp_pool", "lp-two", 200n, {
        reserve0: 120n,
        reserve1: 80n,
      }),
    ],
    [
      bridgeAddress,
      makeNode(bridgeAddress, "bridge", "bridge", 25n, {
        lockedValue: 25n,
      }),
    ],
  ])

  graph.get(rootAddress)!.downstreamAddresses = [oracleAddress, lpOneAddress, lpTwoAddress, bridgeAddress]

  const report = simulate(graph, rootAddress, "atlantic-testnet", 12345678, false)

  assert.deepEqual(report.suggestedActions, [
    "diversify oracle exposure",
    "reduce concentration risk",
    "monitor bridge solvency",
  ])
})

test("large dependency graph gets high confidence", () => {
  const nodes = new Map<string, DependencyNode>()
  const addresses = Array.from({ length: 11 }, (_, index) =>
    `0x${(index + 1).toString(16).padStart(40, "0")}`,
  )

  for (let index = 0; index < addresses.length; index += 1) {
    const address = addresses[index]
    const next = addresses[index + 1]
    nodes.set(
      address,
      {
        address,
        label: `node-${index}`,
        type: "unknown",
        tvl: 1n,
        riskScore: 0,
        breachThreshold: 0,
        downstreamAddresses: next ? [next] : [],
        metadata: {},
      },
    )
  }

  const rootAddress = addresses[0]
  const report = simulate(nodes, rootAddress, "atlantic-testnet", 12345678, false)

  assert.equal(report.totalDependencies, 10)
  assert.equal(report.confidence.level, "HIGH")
  assert.match(report.confidence.explanation, /above the high-confidence threshold/i)
})

test("address with no bytecode fails fast during crawl", async () => {
  const rootAddress = "0x2222222222222222222222222222222222222222"
  const client = {
    getBytecode: async () => undefined,
  } as unknown as PublicClient

  await assert.rejects(
    async () => crawlDependencies(client, rootAddress, 4, false),
    /Root address is not a deployed contract/,
  )
})

test("malformed PUSH20 extraction skips invalid downstream addresses and continues crawl", async () => {
  const rootAddress = "0x4000000000000000000000000000000000000001"
  const validDownstream = "0x1234567890abcdef1234567890abcdef12345678"
  const invalidDownstream = "0x000000000000000000000000000000000000000f"

  const client = {
    getBytecode: async ({ address }: { address: string }) => {
      const normalized = address.toLowerCase()
      if (normalized === rootAddress.toLowerCase()) {
        return makeBytecode(["70a08231"], [invalidDownstream, validDownstream])
      }
      if (normalized === validDownstream.toLowerCase()) {
        return "0x6000"
      }
      return undefined
    },
  } as unknown as PublicClient

  const result = await crawlDependencies(client, rootAddress, 4, false)

  assert.equal(result.graph.has(getAddress(validDownstream)), true)
  assert.equal(result.graph.has(invalidDownstream), false)
  assert.equal(result.invalidAddressesSkipped, 0)
  assert.equal(result.nodesWithoutBytecode, 0)
  assert.equal(result.crawlWarnings.length, 0)
})

test("downstream address with no bytecode warns and continues crawl", async () => {
  const rootAddress = "0x5000000000000000000000000000000000000001"
  const missingBytecodeAddress = "0xabcdef1234567890abcdef1234567890abcdef12"

  const client = {
    getBytecode: async ({ address }: { address: string }) => {
      const normalized = address.toLowerCase()
      if (normalized === rootAddress.toLowerCase()) {
        return makeBytecode(["70a08231"], [missingBytecodeAddress])
      }
      return undefined
    },
  } as unknown as PublicClient

  const result = await crawlDependencies(client, rootAddress, 4, false)

  assert.equal(result.graph.has(getAddress(rootAddress)), true)
  assert.equal(result.graph.has(getAddress(missingBytecodeAddress)), false)
  assert.equal(result.nodesWithoutBytecode, 1)
  assert.equal(result.invalidAddressesSkipped, 0)
  assert.match(result.crawlWarnings[0] ?? "", /missing bytecode/i)
})

test("valid protocol address returns a report, suggested actions, and high-risk exit code", async () => {
  const rootAddress = "0xE0BE08c77f415F577A1B3A9aD7a1Df1479564ec8"
  const oracleAddress = makeAddress(0x11)
  const lpAddress = makeAddress(0x12)
  const lendingAddress = makeAddress(0x13)
  const bridgeAddress = makeAddress(0x14)
  const unknownAddress = makeAddress(0x15)
  const outputDir = mkdtempSync(join(tmpdir(), "contagion-tracer-"))
  const outputPath = join(outputDir, "report.json")

  const contracts: Record<string, ContractFixture> = {
    [rootAddress.toLowerCase()]: {
      bytecode: makeBytecode(["70a08231", "313ce567", "18160ddd"], [oracleAddress]),
      symbol: "USDC",
      decimals: 6,
      totalSupply: 1000000n,
      balance: 0n,
    },
    [oracleAddress.toLowerCase()]: {
      bytecode: makeBytecode(["feaf968c"], [lpAddress]),
      latestRoundData: [1n, 1n, 1n, 1n, 1n],
      balance: 0n,
    },
    [lpAddress.toLowerCase()]: {
      bytecode: makeBytecode(["0902f1ac", "0dfe1681"], [lendingAddress]),
      reserves: [100n, 200n, 0n],
      token0: rootAddress,
      token1: bridgeAddress,
      totalSupply: 300n,
      balance: 0n,
    },
    [lendingAddress.toLowerCase()]: {
      bytecode: makeBytecode(["47bd3718"], [bridgeAddress]),
      totalBorrows: 50n,
      totalSupply: 100n,
      balance: 0n,
    },
    [bridgeAddress.toLowerCase()]: {
      bytecode: makeBytecode(["2d34ba79"], [unknownAddress]),
      balance: 25n,
    },
    [unknownAddress.toLowerCase()]: {
      bytecode: "0x6000",
      balance: 10n,
    },
  }

  await withRpcServer(contracts, async (rpcUrl) => {
    const result = await runCli([
      "--address",
      rootAddress,
      "--network",
      "atlantic-testnet",
      "--rpc",
      rpcUrl,
      "--output",
      outputPath,
      "--max-hops",
      "5",
    ])

    assert.equal(result.status, 2)
    assert.match(result.stdout, /Contagion Tracer Report/)
    assert.match(result.stdout, /Heuristic risk score:/)
    assert.match(result.stdout, /Warnings/)
    assert.match(result.stdout, /Invalid addresses skipped:\s+0/)
    assert.match(result.stdout, /Nodes without bytecode:\s+0/)
    assert.match(result.stdout, /Suggested Actions/)
    assert.match(result.stdout, /diversify oracle exposure/)
    assert.match(result.stdout, /reduce concentration risk/)
    assert.match(result.stdout, /monitor bridge solvency/)
    assert.ok(existsSync(outputPath))

    const report = JSON.parse(readFileSync(outputPath, "utf8")) as {
      heuristicRiskScore: number
      suggestedActions: string[]
      invalidAddressesSkipped: number
      nodesWithoutBytecode: number
      crawlWarnings: string[]
    }
    assert.equal(report.heuristicRiskScore, 7)
    assert.deepEqual(report.suggestedActions, [
      "diversify oracle exposure",
      "reduce concentration risk",
      "monitor bridge solvency",
    ])
    assert.equal(report.invalidAddressesSkipped, 0)
    assert.equal(report.nodesWithoutBytecode, 0)
    assert.deepEqual(report.crawlWarnings, [])
  })

  rmSync(outputDir, { recursive: true, force: true })
})

test("random address exits non-zero without fallback report or JSON output", async () => {
  const rootAddress = "0x1111111111111111111111111111111111111111"
  const outputDir = mkdtempSync(join(tmpdir(), "contagion-tracer-"))
  const outputPath = join(outputDir, "random.json")

  await withRpcServer({}, async (rpcUrl) => {
    const result = await runCli([
      "--address",
      rootAddress,
      "--network",
      "atlantic-testnet",
      "--rpc",
      rpcUrl,
      "--output",
      outputPath,
    ])

    assert.equal(result.status, 1)
    assert.doesNotMatch(result.stdout, /Contagion Tracer Report/)
    assert.doesNotMatch(result.stdout, /Root address is not a deployed contract/)
    assert.ok(!existsSync(outputPath))
  })

  rmSync(outputDir, { recursive: true, force: true })
})

test("RPC failure exits non-zero without fallback report or JSON output", async () => {
  const rootAddress = "0xE0BE08c77f415F577A1B3A9aD7a1Df1479564ec8"
  const outputDir = mkdtempSync(join(tmpdir(), "contagion-tracer-"))
  const outputPath = join(outputDir, "failure.json")

  await withRpcServer(
    {},
    async (rpcUrl) => {
      const result = await runCli([
        "--address",
        rootAddress,
        "--network",
        "atlantic-testnet",
        "--rpc",
        rpcUrl,
        "--output",
        outputPath,
      ])

      assert.equal(result.status, 1)
      assert.doesNotMatch(result.stdout, /Contagion Tracer Report/)
      assert.doesNotMatch(result.stderr, /Contagion Tracer Report/)
      assert.ok(!existsSync(outputPath))
    },
    true,
  )

  rmSync(outputDir, { recursive: true, force: true })
})

test("empty dependency graph returns zero exposure and low-risk exit code", async () => {
  const rootAddress = "0xE0BE08c77f415F577A1B3A9aD7a1Df1479564ec8"
  const outputDir = mkdtempSync(join(tmpdir(), "contagion-tracer-"))
  const outputPath = join(outputDir, "empty.json")

  const contracts: Record<string, ContractFixture> = {
    [rootAddress.toLowerCase()]: {
      bytecode: makeBytecode(["70a08231", "313ce567", "18160ddd"]),
      symbol: "USDC",
      decimals: 6,
      totalSupply: 1000000000000n,
      balance: 0n,
    },
  }

  await withRpcServer(contracts, async (rpcUrl) => {
    const result = await runCli([
      "--address",
      rootAddress,
      "--network",
      "atlantic-testnet",
      "--rpc",
      rpcUrl,
      "--output",
      outputPath,
    ])

    assert.equal(result.status, 1)
    assert.match(result.stdout, /Heuristic cascade exposure:\s+0/)
    assert.match(result.stdout, /Warnings/)
    assert.match(result.stdout, /Invalid addresses skipped:\s+0/)
    assert.match(result.stdout, /Nodes without bytecode:\s+0/)
    assert.match(result.stdout, /Dependencies:\s+4/)
    assert.ok(existsSync(outputPath))

    const report = JSON.parse(readFileSync(outputPath, "utf8")) as {
      totalDependencies: number
      heuristicRiskScore: number
      heuristicCascadeExposureWei: string
      invalidAddressesSkipped: number
      nodesWithoutBytecode: number
      crawlWarnings: string[]
    }
    assert.equal(report.totalDependencies, 4)
    assert.equal(report.heuristicRiskScore, 5)
    assert.equal(report.heuristicCascadeExposureWei, "0")
    assert.equal(report.invalidAddressesSkipped, 0)
    assert.equal(report.nodesWithoutBytecode, 0)
    assert.deepEqual(report.crawlWarnings, [])
  })

  rmSync(outputDir, { recursive: true, force: true })
})

test("graph mode output prefers readable labels and arrows", async () => {
  const rootAddress = "0xE0BE08c77f415F577A1B3A9aD7a1Df1479564ec8"
  const oracleAddress = makeAddress(0x11)
  const lpAddress = makeAddress(0x12)

  const contracts: Record<string, ContractFixture> = {
    [rootAddress.toLowerCase()]: {
      bytecode: makeBytecode(["70a08231", "313ce567", "18160ddd"], [oracleAddress]),
      symbol: "USDC",
      decimals: 6,
      totalSupply: 1000000n,
    },
    [oracleAddress.toLowerCase()]: {
      bytecode: makeBytecode(["feaf968c"], [lpAddress]),
      latestRoundData: [1n, 1n, 1n, 1n, 1n],
    },
    [lpAddress.toLowerCase()]: {
      bytecode: makeBytecode(["0902f1ac", "0dfe1681"]),
      reserves: [100n, 200n, 0n],
      token0: rootAddress,
      token1: oracleAddress,
      totalSupply: 300n,
    },
  }

  await withRpcServer(contracts, async (rpcUrl) => {
    const result = await runCli([
      "--address",
      rootAddress,
      "--network",
      "atlantic-testnet",
      "--rpc",
      rpcUrl,
      "--mode",
      "graph",
    ])

    assert.equal(result.status, 0)
    assert.match(result.stdout, /Contagion Tracer Graph/)
    assert.match(result.stdout, /USDC/)
    assert.match(result.stdout, / ↓\n/)
    assert.match(result.stdout, /Warnings/)
    assert.match(result.stdout, /Invalid addresses skipped:\s+0/)
    assert.match(result.stdout, /Nodes without bytecode:\s+0/)
    assert.doesNotMatch(result.stdout, /0xE0BE08c77f415F577A1B3A9aD7a1Df1479564ec8/)
  })
})

test("verbose crawl prints candidate stats", async () => {
  const rootAddress = "0xE0BE08c77f415F577A1B3A9aD7a1Df1479564ec8"
  const childAddress = "0x1234567890abcdef1234567890abcdef12345678"
  const outputDir = mkdtempSync(join(tmpdir(), "contagion-tracer-"))
  const outputPath = join(outputDir, "stats.json")

  const contracts: Record<string, ContractFixture> = {
    [rootAddress.toLowerCase()]: {
      bytecode: `0x5a73${childAddress.slice(2).toLowerCase()}f1`,
      symbol: "USDC",
      decimals: 6,
      totalSupply: 1000000n,
    },
    [childAddress.toLowerCase()]: {
      bytecode: "0x6000",
    },
  }

  await withRpcServer(contracts, async (rpcUrl) => {
    const result = await runCli([
      "--address",
      rootAddress,
      "--network",
      "atlantic-testnet",
      "--rpc",
      rpcUrl,
      "--verbose",
      "--output",
      outputPath,
    ])

    assert.equal(result.status, 0)
    assert.match(result.stdout, /Candidate stats:/)
    assert.match(result.stdout, /raw:\s+1/)
    assert.match(result.stdout, /filtered:\s+1/)
    assert.match(result.stdout, /accepted:\s+1/)
    assert.match(result.stdout, /duplicates:\s+0/)
  })

  rmSync(outputDir, { recursive: true, force: true })
})
