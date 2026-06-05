import { writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import type { ContagionReport, RankedNode, RiskLevel } from "./types.js"

const PHRS = 10n ** 18n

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
 * Formats a PHRS amount from wei.
 */
function formatPhrs(value: bigint): string {
  return `${(value / PHRS).toLocaleString("en-US")} PHRS`
}

/**
 * Shortens a 20-byte address for display.
 */
function shortAddress(address: string): string {
  return `${address.slice(0, 6)}…${address.slice(-4)}`
}

/**
 * Builds a compact progress bar for the contagion score.
 */
function buildScoreBar(score: number): string {
  const width = 10
  const filled = Math.max(0, Math.min(width, Math.round((score / 10) * width)))
  return `${"█".repeat(filled)}${"░".repeat(width - filled)}`
}

/**
 * Formats a ranked node for the risk map.
 */
function formatNodeLine(node: RankedNode, theme: ReturnType<typeof readTheme>): string {
  return `${paint(`[${node.riskLevel}]`, styleRiskLevel(node.riskLevel, theme), theme.reset)} ${paint(node.label, theme.white, theme.reset)} ${paint(node.address, theme.dim, theme.reset)} ${paint(node.breachCondition, theme.cyan, theme.reset)} ${paint(`est loss ${node.estimatedLossFormatted}`, theme.dim, theme.reset)} ${paint(`blocks=${node.blocksUntilBreach}`, theme.dim, theme.reset)}`
}

/**
 * Prints the synthetic demo report using the same visual language as the CLI.
 */
function printDemoReport(report: ContagionReport, theme = readTheme(true)): void {
  const divider = "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
  console.log(paint(divider, theme.cyan, theme.reset))
  console.log(paint("Contagion Tracer Demo", theme.bold + theme.cyan, theme.reset))
  console.log(paint(divider, theme.cyan, theme.reset))
  console.log(`${paint("Root:", theme.bold, theme.reset)} ${report.rootLabel} ${paint(report.rootAddress, theme.dim, theme.reset)}`)
  console.log(`${paint("Network:", theme.bold, theme.reset)} ${report.networkName}`)
  console.log(`${paint("Block:", theme.bold, theme.reset)} ${report.blockNumber}`)
  console.log(`${paint("TVL:", theme.bold, theme.reset)} ${report.rootTvlFormatted}`)
  console.log(paint("RISK MAP", theme.bold + theme.cyan, theme.reset))
  for (let index = 0; index < report.riskRankedNodes.length; index += 1) {
    const connector = index === report.riskRankedNodes.length - 1 ? "└──" : "├──"
    console.log(`    ${connector} ${formatNodeLine(report.riskRankedNodes[index]!, theme)}`)
  }
  const scoreBar = buildScoreBar(report.heuristicRiskScore)
  const scoreLevel: RiskLevel = report.heuristicRiskScore >= 9 ? "CRITICAL" : report.heuristicRiskScore >= 7 ? "HIGH" : report.heuristicRiskScore >= 4 ? "MEDIUM" : "LOW"
  console.log(`${paint("Contagion Score:", theme.bold, theme.reset)} ${paint(scoreBar, styleRiskLevel(scoreLevel, theme), theme.reset)} ${paint(String(report.heuristicRiskScore), styleRiskLevel(scoreLevel, theme), theme.reset)}`)
  console.log(`${paint("Cascade Loss:", theme.bold, theme.reset)} ${report.heuristicCascadeExposureFormatted}`)
  console.log(`${paint("First Breach:", theme.bold + theme.red, theme.reset)} ${report.blocksUntilFirstBreach} blocks / ${report.secondsUntilFirstBreach} sec`)
  console.log(paint("Critical Paths", theme.bold + theme.red, theme.reset))
  for (const path of report.criticalPaths) {
    console.log(`- ${path.join(" -> ")}`)
  }
  console.log(paint("Suggested Actions", theme.bold + theme.green, theme.reset))
  for (const action of report.suggestedActions) {
    console.log(`- ${action}`)
  }
}

/**
 * Creates the fully synthetic demo report.
 */
function buildDemoReport(): ContagionReport {
  const rootAddress = "0x1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b"
  const lendingNode: RankedNode = {
    address: "0x9f8e7d6c5b4a3928171615141312111009080706",
    label: "Lending Market [util:94%]",
    type: "lending",
    riskLevel: "CRITICAL",
    riskScore: 10,
    estimatedLossWei: 960_000n * PHRS,
    estimatedLossFormatted: formatPhrs(960_000n * PHRS),
    breachCondition: "Utilization hits 97% after shock → mass liquidation cascade",
    blocksUntilBreach: 6,
  }
  const lpNode: RankedNode = {
    address: "0x2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b",
    label: "LP Pool WETH/WPHRS",
    type: "lp_pool",
    riskLevel: "HIGH",
    riskScore: 8,
    estimatedLossWei: 480_000n * PHRS,
    estimatedLossFormatted: formatPhrs(480_000n * PHRS),
    breachCondition: "70% reserve drain → impermanent loss cascade",
    blocksUntilBreach: 14,
  }
  const oracleNode: RankedNode = {
    address: "0x3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b1c2d",
    label: "Oracle ETH/USD",
    type: "oracle",
    riskLevel: "MEDIUM",
    riskScore: 5,
    estimatedLossWei: 0n,
    estimatedLossFormatted: "0 PHRS",
    breachCondition: "Oracle last updated 9 min ago — price deviation risk on shock",
    blocksUntilBreach: 180,
  }
  const bridgeNode: RankedNode = {
    address: "0x4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b1c2d3e",
    label: "Pharos Bridge",
    type: "bridge",
    riskLevel: "MEDIUM",
    riskScore: 5,
    estimatedLossWei: 120_000n * PHRS,
    estimatedLossFormatted: formatPhrs(120_000n * PHRS),
    breachCondition: "Bridge collateral devalued by 70% after root exploit",
    blocksUntilBreach: 28,
  }
  return {
    rootAddress,
    rootLabel: "Pharos Lending Pool",
    rootType: "lending",
    rootTvlWei: 2_400_000n * PHRS,
    rootTvlFormatted: formatPhrs(2_400_000n * PHRS),
    totalDependencies: 4,
    heuristicRiskScore: 7.6,
    heuristicCascadeExposureWei: 1_560_000n * PHRS,
    heuristicCascadeExposureFormatted: formatPhrs(1_560_000n * PHRS),
    blocksUntilFirstBreach: 6,
    secondsUntilFirstBreach: 12,
    riskRankedNodes: [lendingNode, lpNode, oracleNode, bridgeNode],
    scoreBreakdown: [],
    confidence: {
      level: "HIGH",
      explanation: "Synthetic demonstration data with complete dependency coverage.",
      nodeCount: 5,
      inferredNodeCount: 0,
      inferredNodeRatio: 0,
      sparseGraph: false,
    },
    criticalPaths: [
      ["0x1a2b...9a0b", "0x9f8e...0706"],
      ["0x1a2b...9a0b", "0x2a3b...0a1b", "0x9f8e...0706"],
    ],
    suggestedActions: [
      "Exit all positions in Lending Market 0x9f8e...0706 immediately",
      "Remove liquidity from LP Pool WETH/WPHRS 0x2a3b...0a1b",
      "Unwind bridge collateral positions at Pharos Bridge 0x4d5e...d3e",
      "Monitor Oracle ETH/USD 0x3c4d...c2d — stale price risk",
    ],
    invalidAddressesSkipped: 0,
    nodesWithoutBytecode: 0,
    crawlWarnings: [],
    networkName: "atlantic-testnet",
    blockNumber: 23580000,
    timestamp: 1780000000,
    truncated: false,
  }
}

/**
 * Writes the demo artifact and prints the demo report.
 */
function main(): void {
  const report = buildDemoReport()
  const outputPath = fileURLToPath(new URL("../examples/demo-report.json", import.meta.url))
  writeFileSync(outputPath, serializeBigInts(report))
  printDemoReport(report)
}

main()
