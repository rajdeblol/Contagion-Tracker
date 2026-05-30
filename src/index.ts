import { readFileSync, writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import {
  createPublicClient,
  defineChain,
  getAddress,
  http,
  isAddress,
  type Address,
} from "viem"
import type { CliArgs, ContagionReport, DependencyGraph, NetworkConfig, RiskLevel } from "./types.js"
import { crawlDependencies } from "./crawler.js"
import { fetchAllNodeStates } from "./fetcher.js"
import { simulate } from "./simulator.js"

type NetworksFile = {
  networks: NetworkConfig[]
  defaultNetwork: string
}

type TokenEntry = {
  symbol: string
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
    address: getAddress(address) as Address,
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
 * Prints the dependency graph in a compact terminal form.
 */
function printGraph(graph: Map<string, { label: string; type: string; downstreamAddresses: string[] }>, theme = readTheme(true)): void {
  console.log(paint("Contagion Tracer Graph", theme.bold + theme.cyan, theme.reset))
  for (const node of graph.values()) {
    console.log(
      `${paint(node.type.padEnd(8), theme.magenta, theme.reset)} ${paint(node.label, theme.white, theme.reset)} ${paint(`-> ${node.downstreamAddresses.length} deps`, theme.dim, theme.reset)}`,
    )
  }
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
  const overallRiskLevel: RiskLevel = report.contagionScore >= 9 ? "CRITICAL" : report.contagionScore >= 7 ? "HIGH" : report.contagionScore >= 4 ? "MEDIUM" : "LOW"
  console.log(`${paint("Contagion score:", theme.bold, theme.reset)} ${paint(report.contagionScore.toFixed(1), styleRiskLevel(overallRiskLevel, theme), theme.reset)}`)
  console.log(`${paint("Cascade loss:", theme.bold, theme.reset)} ${report.estimatedCascadeLossFormatted}`)
  console.log(`${paint("First breach:", theme.bold, theme.reset)} ${report.blocksUntilFirstBreach} blocks / ${report.secondsUntilFirstBreach} sec`)
  console.log(`${paint("Dependencies:", theme.bold, theme.reset)} ${report.totalDependencies}${report.truncated ? " (truncated)" : ""}`)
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
 * Retries an RPC call with exponential backoff and returns `null` on failure.
 */
async function retryRpc<T>(fn: () => Promise<T>, attempts = 3): Promise<T | null> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await fn()
    } catch (error: unknown) {
      if (attempt === attempts - 1) {
        console.error(error instanceof Error ? error.message : String(error))
        return null
      }
      await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** attempt))
    }
  }
  return null
}

/**
 * Creates an empty report so the program can continue after hard failures.
 */
function createFallbackReport(
  rootAddress: string,
  networkName: string,
  blockNumber: number,
  truncated: boolean,
): ContagionReport {
  return {
    rootAddress,
    rootLabel: rootAddress,
    rootType: "unknown",
    rootTvlWei: 0n,
    rootTvlFormatted: "0",
    totalDependencies: 0,
    contagionScore: 0,
    estimatedCascadeLossWei: 0n,
    estimatedCascadeLossFormatted: "0",
    blocksUntilFirstBreach: 0,
    secondsUntilFirstBreach: 0,
    riskRankedNodes: [],
    criticalPaths: [],
    suggestedActions: [],
    networkName,
    blockNumber,
    timestamp: Math.floor(Date.now() / 1000),
    truncated,
  }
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
  try {
    if (!isAddress(address)) {
      throw new Error(`Invalid address: ${address}`)
    }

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
    const resolvedBlockNumber = blockNumber ?? 0n
    const { graph, truncated } = await crawlDependencies(client, getAddress(address) as Address, maxHops, verbose)
    await fetchAllNodeStates(client, graph, verbose)
    const report = simulate(graph, getAddress(address) as Address, networkName, Number(resolvedBlockNumber), truncated)
    return report
  } catch (error: unknown) {
    console.error(error instanceof Error ? error.message : String(error))
    return createFallbackReport(address, networkName, 0, false)
  }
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
  const block = blockNumber === null ? null : await retryRpc(() => client.getBlock({ blockNumber }))
  const theme = readTheme(process.stdout.isTTY)
  const rootAddress = args.address

  if (args.mode === "graph") {
    const { graph, truncated } = await crawlDependencies(client, rootAddress, args.maxHops, args.verbose)
    applyTokenRegistry(graph, tokenRegistry)
    printGraph(
      new Map(
        [...graph.entries()].map(([address, node]) => [address, { label: node.label, type: node.type, downstreamAddresses: node.downstreamAddresses }]),
      ),
      theme,
    )
    if (args.output) {
      writeFileSync(args.output, serializeBigInts({ graph: [...graph.values()], truncated, network: network.name, blockNumber: Number(blockNumber ?? 0n), timestamp: Number(block?.timestamp ?? 0n) }))
    }
    process.exit(0)
  }

  const resolvedReport = await runContagionTrace(rootAddress, rpcUrl, network.name, args.maxHops, args.verbose)
  printReport(resolvedReport, theme)

  if (args.output) {
    writeFileSync(args.output, serializeBigInts(resolvedReport))
  }

  const exitCode = resolvedReport.contagionScore >= 7 ? 2 : resolvedReport.contagionScore >= 4 ? 1 : 0
  process.exit(exitCode)
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error)
    console.error(message)
    process.exit(1)
  })
}
