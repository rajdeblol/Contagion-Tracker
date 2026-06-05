import { readFileSync, writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import {
  createPublicClient,
  defineChain,
  http,
  isAddress,
} from "viem"
import type { CliArgs, ContagionReport, CrawlSummary, DependencyGraph, NetworkConfig, RiskLevel } from "./types.js"
import { crawlDependencies } from "./crawler.js"
import { fetchAllNodeStates } from "./fetcher.js"
import { simulate } from "./simulator.js"

type NetworksFile = {
  networks: NetworkConfig[]
  defaultNetwork: string
}

type TokenEntry = {
  symbol: string
  name?: string
  decimals: number
  address: string
}

type TokensFile = Record<string, TokenEntry[]>

/**
 * Parses CLI flags into a strongly typed argument object.
 */
function parseArgs(argv: string[]): CliArgs {
  let address: string | undefined
  let rpc: string | undefined
  let network = "atlantic-testnet"
  let mode: CliArgs["mode"] = "full"
  let output: string | undefined
  let verbose = false
  let maxHops = 4

  for (let index = 0; index < argv.length; index += 1) {
    const current = argv[index]
    if (!current) {
      continue
    }
    if (current === "--address") {
      address = argv[++index]
    } else if (current === "--network") {
      network = argv[++index] ?? network
    } else if (current === "--rpc") {
      rpc = argv[++index]
    } else if (current === "--mode") {
      const nextMode = argv[++index]
      if (nextMode === "full" || nextMode === "graph" || nextMode === "simulate") {
        mode = nextMode
      }
    } else if (current === "--output") {
      output = argv[++index]
    } else if (current === "--verbose") {
      verbose = true
    } else if (current === "--max-hops") {
      const raw = argv[++index]
      if (raw) {
        const parsed = Number(raw)
        if (Number.isFinite(parsed) && parsed >= 0) {
          maxHops = parsed
        }
      }
    }
  }

  if (!address) {
    throw new Error("Missing required --address flag")
  }
  if (!isAddress(address)) {
    throw new Error(`Invalid address: ${address}`)
  }

  const parsedArgs: CliArgs = {
    address: address.toLowerCase() as `0x${string}`,
    rpc: rpc ?? "",
    network,
    mode,
    verbose,
    maxHops,
    ...(output !== undefined ? { output } : {}),
  }
  return parsedArgs
}

/**
 * Loads the network registry from the bundled assets directory.
 */
function readNetworks(): NetworksFile {
  const filePath = fileURLToPath(new URL("../assets/networks.json", import.meta.url))
  const content = readFileSync(filePath, "utf8")
  const parsed = JSON.parse(content) as NetworksFile
  return parsed
}

/**
 * Loads the token registry from the bundled assets directory.
 */
function readTokens(): TokensFile {
  const filePath = fileURLToPath(new URL("../assets/tokens.json", import.meta.url))
  const content = readFileSync(filePath, "utf8")
  const parsed = JSON.parse(content) as TokensFile
  return parsed
}

/**
 * Builds an ANSI palette for terminal output.
 */
function readTheme(enabled: boolean) {
  return {
    reset: enabled ? "\x1b[0m" : "",
    bold: enabled ? "\x1b[1m" : "",
    dim: enabled ? "\x1b[2m" : "",
    red: enabled ? "\x1b[31m" : "",
    green: enabled ? "\x1b[32m" : "",
    yellow: enabled ? "\x1b[33m" : "",
    blue: enabled ? "\x1b[34m" : "",
    magenta: enabled ? "\x1b[35m" : "",
    cyan: enabled ? "\x1b[36m" : "",
    white: enabled ? "\x1b[37m" : "",
  }
}

/**
 * Wraps text in an ANSI color sequence.
 */
function paint(text: string, color: string, reset: string): string {
  return `${color}${text}${reset}`
}

/**
 * Shortens a 20-byte address for display.
 */
function shortAddress(address: string): string {
  return `${address.slice(0, 6)}…${address.slice(-4)}`
}

/**
 * Serializes a value while converting bigint fields to decimal strings.
 */
function serializeBigInts<T>(value: T): string {
  return JSON.stringify(
    value,
    (_key, current: unknown) => (typeof current === "bigint" ? current.toString() : current),
    2,
  )
}

/**
 * Colors a risk label according to the required terminal palette.
 */
function styleRiskLevel(level: RiskLevel, theme = readTheme(true)): string {
  switch (level) {
    case "CRITICAL":
      return theme.red + theme.bold
    case "HIGH":
      return theme.yellow + theme.bold
    case "MEDIUM":
      return theme.cyan
    case "LOW":
      return theme.green
    default:
      return theme.white
  }
}

/**
 * Colors a confidence label according to the requested confidence palette.
 */
function styleConfidenceLevel(level: string, theme = readTheme(true)): string {
  switch (level) {
    case "HIGH":
      return theme.yellow + theme.bold
    case "MEDIUM":
      return theme.cyan
    case "LOW":
      return theme.green
    default:
      return theme.white
  }
}

/**
 * Resolves the best display label for a graph node.
 */
function resolveGraphLabel(
  address: string,
  graph: Map<string, { label: string; type: string; downstreamAddresses: string[] }>,
  tokens: TokenEntry[],
): string {
  const node = graph.get(address)
  if (node?.label) {
    return node.label
  }

  const token = tokens.find((entry) => entry.address.toLowerCase() === address.toLowerCase())
  if (token) {
    return token.symbol
  }

  return shortAddress(address)
}

/**
 * Chooses the next readable downstream node for a compact chain view.
 */
function pickNextGraphNode(
  graph: Map<string, { label: string; type: string; downstreamAddresses: string[] }>,
  tokens: TokenEntry[],
  visited: Set<string>,
): string | undefined {
  for (const [address, node] of graph.entries()) {
    if (visited.has(address)) {
      continue
    }
    if (node.type === "unknown" && !tokens.some((entry) => entry.address.toLowerCase() === address.toLowerCase())) {
      continue
    }
    return address
  }

  return undefined
}

/**
 * Prints the dependency graph as a readable chain.
 */
function printCrawlWarnings(diagnostics: CrawlSummary, theme = readTheme(true)): void {
  console.log(paint("Warnings", theme.bold + theme.yellow, theme.reset))
  console.log(`${paint("Invalid addresses skipped:", theme.bold, theme.reset)} ${diagnostics.invalidAddressesSkipped}`)
  console.log(`${paint("Nodes without bytecode:", theme.bold, theme.reset)} ${diagnostics.nodesWithoutBytecode}`)
  if (diagnostics.crawlWarnings.length === 0) {
    console.log(`- none`)
    return
  }
  for (const warning of diagnostics.crawlWarnings) {
    console.log(`- ${warning}`)
  }
}

/**
 * Prints the dependency graph as a readable chain.
 */
function printGraph(
  graph: Map<string, { label: string; type: string; downstreamAddresses: string[] }>,
  tokens: TokenEntry[],
  diagnostics: CrawlSummary,
  theme = readTheme(true),
): void {
  console.log(paint("Contagion Tracer Graph", theme.bold + theme.cyan, theme.reset))
  const visited = new Set<string>()
  let currentAddress = pickNextGraphNode(graph, tokens, visited)

  if (!currentAddress) {
    console.log(`- ${shortAddress("0x0000000000000000000000000000000000000000")}`)
    printCrawlWarnings(diagnostics, theme)
    return
  }

  while (currentAddress) {
    const node = graph.get(currentAddress)
    if (!node) {
      break
    }
    visited.add(currentAddress)
    console.log(resolveGraphLabel(currentAddress, graph, tokens))

    const nextAddress = node.downstreamAddresses.find((candidate) => !visited.has(candidate))
    if (!nextAddress) {
      break
    }

    console.log(" ↓")
    currentAddress = nextAddress
  }
  printCrawlWarnings(diagnostics, theme)
}

/**
 * Applies known token metadata to graph nodes by address.
 */
function applyTokenRegistry(graph: DependencyGraph, tokens: TokenEntry[]): void {
  const registry = new Map(tokens.map((token) => [token.address.toLowerCase(), token]))
  for (const [address, node] of graph.entries()) {
    const token = registry.get(address.toLowerCase())
    if (token && !node.metadata.symbol) {
      node.metadata.symbol = token.symbol
      node.metadata.decimals = token.decimals
      node.label = `${token.symbol} ${shortAddress(address)}`
    }
  }
}

/**
 * Prints the final contagion report with risk-aware terminal coloring.
 */
function printReport(report: ReturnType<typeof simulate>, theme = readTheme(true)): void {
  console.log(paint("Contagion Tracer Report", theme.bold + theme.cyan, theme.reset))
  console.log(`${paint("Root:", theme.bold, theme.reset)} ${report.rootLabel} ${paint(report.rootAddress, theme.dim, theme.reset)}`)
  console.log(`${paint("Network:", theme.bold, theme.reset)} ${report.networkName}`)
  console.log(`${paint("Block:", theme.bold, theme.reset)} ${report.blockNumber}  ${paint("Time:", theme.bold, theme.reset)} ${new Date(report.timestamp * 1000).toISOString()}`)
  const overallRiskLevel: RiskLevel = report.heuristicRiskScore >= 9 ? "CRITICAL" : report.heuristicRiskScore >= 7 ? "HIGH" : report.heuristicRiskScore >= 4 ? "MEDIUM" : "LOW"
  console.log(`${paint("Heuristic risk score:", theme.bold, theme.reset)} ${paint(String(report.heuristicRiskScore), styleRiskLevel(overallRiskLevel, theme), theme.reset)}`)
  console.log(paint("Breakdown:", theme.bold + theme.yellow, theme.reset))
  if (report.scoreBreakdown.length === 0) {
    console.log(`- none`)
  } else {
    for (const entry of report.scoreBreakdown) {
      console.log(`+${entry.contribution} ${entry.reason}`)
    }
  }
  console.log(`${paint("Confidence:", theme.bold, theme.reset)} ${paint(report.confidence.level, styleConfidenceLevel(report.confidence.level, theme), theme.reset)}`)
  console.log(`${paint("Confidence note:", theme.bold, theme.reset)} ${report.confidence.explanation}`)
  console.log(`${paint("Heuristic cascade exposure:", theme.bold, theme.reset)} ${report.heuristicCascadeExposureFormatted}`)
  console.log(`${paint("First breach:", theme.bold, theme.reset)} ${report.blocksUntilFirstBreach} blocks / ${report.secondsUntilFirstBreach} sec`)
  console.log(`${paint("Dependencies:", theme.bold, theme.reset)} ${report.totalDependencies}${report.truncated ? " (truncated)" : ""}`)
  printCrawlWarnings(report, theme)
  console.log(paint("Top Risks", theme.bold + theme.yellow, theme.reset))
  for (const node of report.riskRankedNodes.slice(0, 10)) {
    console.log(
      `${paint(node.riskLevel.padEnd(9), styleRiskLevel(node.riskLevel, theme), theme.reset)} ${paint(node.label, theme.white, theme.reset)} ${paint(node.address, theme.dim, theme.reset)} ${paint(`score=${node.riskScore}`, theme.cyan, theme.reset)} ${paint(`loss=${node.estimatedLossFormatted}`, theme.dim, theme.reset)} ${paint(`breach=${node.blocksUntilBreach}`, theme.dim, theme.reset)}`,
    )
  }
  if (report.criticalPaths.length > 0) {
    console.log(paint("Critical Paths", theme.bold + theme.red, theme.reset))
    for (const path of report.criticalPaths) {
      console.log(`- ${path.join(" -> ")}`)
    }
  }
  if (report.suggestedActions.length > 0) {
    console.log(paint("Suggested Actions", theme.bold + theme.green, theme.reset))
    for (const action of report.suggestedActions) {
      console.log(`- ${action}`)
    }
  }
}

/**
 * Retries an RPC call with exponential backoff and throws on final failure.
 */
async function retryRpc<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await fn()
    } catch (error: unknown) {
      if (attempt === attempts - 1) {
        console.error(error instanceof Error ? error.message : String(error))
        throw error instanceof Error ? error : new Error(String(error))
      }
      await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** attempt))
    }
  }
  throw new Error("RPC retry exhausted")
}

/**
 * Runs the full contagion trace pipeline for a single address.
 */
export async function runContagionTrace(
  address: string,
  rpcUrl: string,
  networkName: string,
  maxHops: number,
  verbose: boolean,
): Promise<ContagionReport> {
  if (!isAddress(address)) {
    throw new Error(`Invalid address: ${address}`)
  }
  const normalizedAddress = address.toLowerCase() as `0x${string}`

  const chain = defineChain({
    id: 0,
    name: networkName,
    nativeCurrency: { name: networkName, symbol: networkName, decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] }, public: { http: [rpcUrl] } },
    blockExplorers: { default: { name: "PharosScan", url: rpcUrl } },
    contracts: {},
  })

  const client = createPublicClient({
    chain,
    transport: http(rpcUrl),
  })

  const blockNumber = await retryRpc(() => client.getBlockNumber())
  const crawlResult = await crawlDependencies(client, normalizedAddress, maxHops, verbose)
  const { graph, truncated, invalidAddressesSkipped, nodesWithoutBytecode, crawlWarnings } = crawlResult
  await fetchAllNodeStates(client, graph, verbose, networkName)
  return simulate(graph, normalizedAddress, networkName, Number(blockNumber), truncated, {
    invalidAddressesSkipped,
    nodesWithoutBytecode,
    crawlWarnings,
  })
}

/**
 * CLI entrypoint that reads config, runs the trace, and prints/saves output.
 */
async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  const networks = readNetworks()
  const network = networks.networks.find((item) => item.name === args.network) ?? networks.networks.find((item) => item.name === networks.defaultNetwork)
  if (!network) {
    throw new Error(`Network not found: ${args.network}`)
  }

  const rpcUrl = args.rpc || network.rpcUrl
  const tokenRegistry = readTokens()[network.name] ?? []
  const theme = readTheme(process.stdout.isTTY)

  if (args.mode === "graph") {
    const chain = defineChain({
      id: network.chainId,
      name: network.name,
      nativeCurrency: { name: network.nativeToken, symbol: network.nativeToken, decimals: 18 },
      rpcUrls: { default: { http: [rpcUrl] }, public: { http: [rpcUrl] } },
      blockExplorers: { default: { name: "PharosScan", url: network.explorerUrl } },
      contracts: {},
    })
    const client = createPublicClient({
      chain,
      transport: http(rpcUrl),
    })
    const blockNumber = await retryRpc(() => client.getBlockNumber())
    const normalizedAddress = args.address.toLowerCase() as `0x${string}`
    const crawlResult = await crawlDependencies(client, normalizedAddress, args.maxHops, args.verbose)
    const { graph, truncated, invalidAddressesSkipped, nodesWithoutBytecode, crawlWarnings } = crawlResult
    applyTokenRegistry(graph, tokenRegistry)
    printGraph(
      new Map(
        [...graph.entries()].map(([address, node]) => [address, { label: node.label, type: node.type, downstreamAddresses: node.downstreamAddresses }]),
      ),
      tokenRegistry,
      { invalidAddressesSkipped, nodesWithoutBytecode, crawlWarnings },
      theme,
    )
    if (args.output) {
      writeFileSync(
        args.output,
        serializeBigInts({
          graph: [...graph.values()],
          truncated,
          invalidAddressesSkipped,
          nodesWithoutBytecode,
          crawlWarnings,
          network: network.name,
          blockNumber: Number(blockNumber),
          timestamp: Math.floor(Date.now() / 1000),
        }),
      )
    }
    process.exit(0)
  }

  const resolvedReport = await runContagionTrace(args.address, rpcUrl, network.name, args.maxHops, args.verbose)
  printReport(resolvedReport, theme)

  if (args.output) {
    writeFileSync(args.output, serializeBigInts(resolvedReport))
  }

  const exitCode = resolvedReport.heuristicRiskScore >= 7 ? 2 : resolvedReport.heuristicRiskScore >= 4 ? 1 : 0
  process.exit(exitCode)
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error)
    console.error(message)
    process.exit(1)
  })
}
