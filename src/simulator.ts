import type {
  CrawlSummary,
  ContagionReport,
  ConfidenceLevel,
  DependencyGraph,
  DependencyNode,
  NodeType,
  RankedNode,
  ScoreBreakdownEntry,
  ReportConfidence,
  RiskLevel,
} from "./types.js"

const PHAROS_BLOCK_TIME_SECONDS = 2

/**
 * Formats a bigint loss estimate for the final report.
 */
function formatWei(value: bigint): string {
  return value.toString()
}

/**
 * Maps a numeric risk score to a categorical risk level.
 */
function riskLevelFromScore(score: number): RiskLevel {
  if (score >= 9) {
    return "CRITICAL"
  }
  if (score >= 7) {
    return "HIGH"
  }
  if (score >= 4) {
    return "MEDIUM"
  }
  if (score > 0) {
    return "LOW"
  }
  return "UNKNOWN"
}

/**
 * Clamps a score into the supported 0-10 range.
 */
function clampScore(score: number): number {
  if (score < 0) {
    return 0
  }
  if (score > 10) {
    return 10
  }
  return score
}

/**
 * Computes the confidence level for the graph and returns an explanation.
 */
function buildConfidence(graph: DependencyGraph, totalDependencies: number): ReportConfidence {
  const nodeCount = graph.size
  const inferredNodeCount = [...graph.values()].filter((node) => node.type === "unknown").length
  const inferredNodeRatio = nodeCount > 0 ? inferredNodeCount / nodeCount : 0
  const sparseGraph = totalDependencies <= 2 || nodeCount <= 3

  let level: ConfidenceLevel = "MEDIUM"
  let explanation = `Graph has ${nodeCount} nodes and ${inferredNodeCount} inferred nodes (${Math.round(inferredNodeRatio * 100)}%).`

  if (nodeCount > 10) {
    level = "HIGH"
    explanation = `Node count is ${nodeCount}, which is above the high-confidence threshold.`
  } else if (sparseGraph) {
    level = "LOW"
    explanation = `The graph is sparse (${totalDependencies} dependencies across ${nodeCount} nodes), so confidence is low.`
  } else if (inferredNodeRatio < 0.2) {
    level = "HIGH"
    explanation = `Only ${Math.round(inferredNodeRatio * 100)}% of nodes are inferred, so the graph is high confidence.`
  } else if (inferredNodeRatio > 0.5 || sparseGraph) {
    level = "LOW"
    explanation = sparseGraph
      ? `The graph is sparse (${totalDependencies} dependencies across ${nodeCount} nodes), so confidence is low.`
      : `More than half of nodes are inferred (${Math.round(inferredNodeRatio * 100)}%), so confidence is low.`
  } else {
    level = "MEDIUM"
    explanation = `Inferred nodes are in the 20-50% range (${Math.round(inferredNodeRatio * 100)}%), so confidence is medium.`
  }

  return {
    level,
    explanation,
    nodeCount,
    inferredNodeCount,
    inferredNodeRatio,
    sparseGraph,
  }
}

/**
 * Builds the readable path label used in critical path output.
 */
function toLabel(node: DependencyNode): string {
  return `${node.label} (${node.address})`
}

/**
 * Creates a structured score contribution record for a node.
 */
function makeBreakdownEntry(node: DependencyNode, reason: string, contribution: number): ScoreBreakdownEntry {
  return {
    reason,
    contribution,
    node: {
      address: node.address,
      label: node.label,
      type: node.type,
    },
  }
}

/**
 * Scores an oracle node under a propagated shock.
 */
function scoreOracle(node: DependencyNode, shock: number, now: number) {
  const staleSeconds =
    typeof node.metadata.lastUpdateTimestamp === "number"
      ? now - node.metadata.lastUpdateTimestamp
      : Number.POSITIVE_INFINITY
  let riskScore = 0
  let breachCondition = "oracle price dependency"
  let blocksUntilBreach = 0
  if (staleSeconds > 3600) {
    riskScore = 7
    breachCondition = "oracle stale > 1h"
  } else if (staleSeconds > 300) {
    riskScore = 4
    breachCondition = "oracle stale > 5m"
  }
  if (shock > 0.5) {
    riskScore += 2
  }
  const contribution = shock > 0 ? Math.max(0, Math.min(2, riskScore > 0 ? 2 : 0)) : 0
  return {
    riskScore: clampScore(riskScore),
    riskLevel: riskLevelFromScore(clampScore(riskScore)),
    estimatedLoss: 0n,
    breachCondition,
    blocksUntilBreach,
    scoreBreakdown: contribution > 0 ? [makeBreakdownEntry(node, "oracle dependency", contribution)] : [],
  }
}

/**
 * Scores an LP pool under a propagated shock.
 */
function scoreLp(node: DependencyNode, shock: number) {
  const reserve0 = node.metadata.reserve0 ?? 0n
  const reserve1 = node.metadata.reserve1 ?? 0n
  const totalReserves = reserve0 + reserve1
  const drainedValue = BigInt(Math.floor(Number(totalReserves) * shock))
  let riskScore = 0
  let breachCondition = "lp pool exposed to upstream shock"
  let blocksUntilBreach = 0
  if (shock > 0.6) {
    riskScore = 8
    breachCondition = "lp pool shock > 60%"
    blocksUntilBreach = Math.max(1, Math.floor(5 / shock))
  } else if (shock > 0.3) {
    riskScore = 5
    breachCondition = "lp pool shock > 30%"
  } else {
    riskScore = 2
  }
  const contribution = shock > 0 ? 1 : 0
  return {
    riskScore,
    riskLevel: riskLevelFromScore(riskScore),
    estimatedLoss: drainedValue,
    breachCondition,
    blocksUntilBreach,
    scoreBreakdown: contribution > 0 ? [makeBreakdownEntry(node, "LP exposure", contribution)] : [],
  }
}

/**
 * Scores a lending market under a propagated shock.
 */
function scoreLending(node: DependencyNode, shock: number) {
  const deposits = node.metadata.totalDeposits ?? node.metadata.totalSupply ?? 0n
  const borrows = node.metadata.totalBorrows ?? 0n
  const shockedDeposits = deposits - BigInt(Math.floor(Number(deposits) * shock))
  const shockedUtil = shockedDeposits > 0n ? Number((borrows * 100n) / shockedDeposits) : 100
  const estimatedLoss = BigInt(Math.floor(Number(deposits) * shock))
  let riskScore = 0
  let breachCondition = "lending market under pressure"
  let blocksUntilBreach = 0
  if (shockedUtil >= 95) {
    riskScore = 10
    breachCondition = "utilization >= 95%"
    blocksUntilBreach = Math.max(1, Math.floor(3 / Math.max(shock, 0.01)))
  } else if (shockedUtil >= 80) {
    riskScore = 7
    breachCondition = "utilization >= 80%"
  } else if (shockedUtil >= 60) {
    riskScore = 4
    breachCondition = "utilization >= 60%"
  } else {
    riskScore = 2
  }
  const contribution = shock > 0 ? 1 : 0
  return {
    riskScore,
    riskLevel: riskLevelFromScore(riskScore),
    estimatedLoss,
    breachCondition,
    blocksUntilBreach,
    scoreBreakdown: contribution > 0 ? [makeBreakdownEntry(node, "lending dependency", contribution)] : [],
  }
}

/**
 * Scores a bridge contract under a propagated shock.
 */
function scoreBridge(node: DependencyNode, shock: number) {
  const lockedValue = node.metadata.lockedValue ?? 0n
  const estimatedLoss = BigInt(Math.floor(Number(lockedValue) * shock))
  const riskScore = shock > 0.5 ? 6 : 3
  const contribution = shock > 0 ? 1 : 0
  return {
    riskScore,
    riskLevel: (shock > 0.5 ? "HIGH" : "MEDIUM") as RiskLevel,
    estimatedLoss,
    breachCondition: shock > 0.5 ? "bridge shock > 50%" : "bridge shock <= 50%",
    blocksUntilBreach: shock > 0.5 ? 1 : 2,
    scoreBreakdown: contribution > 0 ? [makeBreakdownEntry(node, "bridge dependency", contribution)] : [],
  }
}

/**
 * Scores an ERC-20-like token contract under a propagated shock.
 */
function scoreToken(node: DependencyNode, shock: number) {
  const riskScore = shock > 0.7 ? 3 : shock > 0.3 ? 2 : 1
  const contribution = shock > 0 ? 1 : 0
  return {
    riskScore,
    riskLevel: riskLevelFromScore(riskScore),
    estimatedLoss: 0n,
    breachCondition: shock > 0.7 ? "token ecosystem stress > 70%" : "token ecosystem stress <= 70%",
    blocksUntilBreach: 0,
    scoreBreakdown: contribution > 0 ? [makeBreakdownEntry(node, "token dependency", contribution)] : [],
  }
}

/**
 * Scores a node with unknown semantics under a propagated shock.
 */
function scoreUnknown(node: DependencyNode, shock: number) {
  const estimatedLoss = BigInt(Math.floor(Number(node.tvl) * shock))
  const riskScore = shock > 0.5 ? 4 : shock > 0.2 ? 2 : 0
  const contribution = shock > 0 ? 1 : 0
  return {
    riskScore,
    riskLevel: riskLevelFromScore(riskScore),
    estimatedLoss,
    breachCondition: "insufficient contract metadata",
    blocksUntilBreach: 0,
    scoreBreakdown: contribution > 0 ? [makeBreakdownEntry(node, "unknown dependency", contribution)] : [],
  }
}

/**
 * Dispatches scoring by node type.
 */
function scoreNode(node: DependencyNode, shock: number, now: number) {
  switch (node.type) {
    case "oracle":
      return scoreOracle(node, shock, now)
    case "lp_pool":
      return scoreLp(node, shock)
    case "lending":
      return scoreLending(node, shock)
    case "bridge":
      return scoreBridge(node, shock)
    case "token":
      return scoreToken(node, shock)
    default:
      return scoreUnknown(node, shock)
  }
}

/**
 * Computes propagated shock fractions for all reachable nodes.
 */
function collectShockMap(graph: DependencyGraph, rootAddress: string): Map<string, number> {
  const shocks = new Map<string, number>()
  const stack: Array<{ address: string; shock: number; depth: number }> = [{ address: rootAddress, shock: 1, depth: 0 }]
  while (stack.length > 0) {
    const current = stack.pop()
    if (!current) {
      continue
    }
    const { address, shock, depth } = current
    const existing = shocks.get(address) ?? 0
    if (shock <= existing) {
      continue
    }
    shocks.set(address, shock)
    if (shock < 0.05 || depth > 4) {
      continue
    }
    const node = graph.get(address)
    if (!node) {
      continue
    }
    const nextShock = shock * 0.7
    for (const downstream of node.downstreamAddresses) {
      stack.push({ address: downstream, shock: nextShock, depth: depth + 1 })
    }
  }
  return shocks
}

/**
 * Finds up to five DFS paths that end in CRITICAL nodes.
 */
function buildCriticalPaths(
  graph: DependencyGraph,
  rootAddress: string,
  riskByAddress: Map<string, RankedNode>,
): string[][] {
  const paths: string[][] = []
  const path: string[] = []
  const seen = new Set<string>()

  const dfs = (address: string): void => {
    if (paths.length >= 5) {
      return
    }
    const node = graph.get(address)
    if (!node) {
      return
    }
    if (seen.has(address)) {
      return
    }
    seen.add(address)
    path.push(toLabel(node))
    const ranked = riskByAddress.get(address)
    if (ranked?.riskLevel === "CRITICAL" && address !== rootAddress) {
      paths.push([...path])
    }
    for (const next of node.downstreamAddresses) {
      dfs(next)
      if (paths.length >= 5) {
        break
      }
    }
    path.pop()
    seen.delete(address)
  }

  dfs(rootAddress)
  return paths
}

/**
 * Converts graph patterns into concrete suggested actions.
 */
function buildSuggestedActions(graph: DependencyGraph): string[] {
  let oracleCount = 0
  let lpCount = 0
  let bridgeCount = 0
  let totalLpTvl = 0n
  let largestLpTvl = 0n

  for (const node of graph.values()) {
    if (node.type === "oracle") {
      oracleCount += 1
    }
    if (node.type === "lp_pool") {
      lpCount += 1
      totalLpTvl += node.tvl
      if (node.tvl > largestLpTvl) {
        largestLpTvl = node.tvl
      }
    }
    if (node.type === "bridge") {
      bridgeCount += 1
    }
  }

  const actions = new Set<string>()
  if (oracleCount > 0) {
    actions.add("diversify oracle exposure")
  }
  if (lpCount > 0) {
    const concentrated = lpCount > 1 || (totalLpTvl > 0n && largestLpTvl * 100n >= totalLpTvl * 60n)
    if (concentrated) {
      actions.add("reduce concentration risk")
    }
  }
  if (bridgeCount > 0) {
    actions.add("monitor bridge solvency")
  }

  return [...actions]
}

/**
 * Simulates a contagion estimation and returns a ranked report.
 */
export function simulate(
  graph: DependencyGraph,
  rootAddress: string,
  networkName: string,
  blockNumber: number,
  truncated: boolean,
  crawlDiagnostics: CrawlSummary = {
    invalidAddressesSkipped: 0,
    nodesWithoutBytecode: 0,
    crawlWarnings: [],
  },
): ContagionReport {
  const normalizedRootAddress = rootAddress.toLowerCase()
  const root = graph.get(normalizedRootAddress) ?? graph.get(rootAddress) ?? [...graph.values()][0]
  if (!root) {
    throw new Error("graph is empty")
  }
  const now = Math.floor(Date.now() / 1000)
  const shockMap = collectShockMap(graph, normalizedRootAddress)
  const ranked: RankedNode[] = []
  let totalHeuristicCascadeExposure = 0n
  let firstBreachBlocks = Number.POSITIVE_INFINITY
  const scoreBreakdown: ScoreBreakdownEntry[] = []
  for (const node of graph.values()) {
    const shock = shockMap.get(node.address) ?? 0
    const assessed = scoreNode(node, shock, now)
    totalHeuristicCascadeExposure += assessed.estimatedLoss
    scoreBreakdown.push(...assessed.scoreBreakdown)
    if (assessed.blocksUntilBreach > 0) {
      firstBreachBlocks = Math.min(firstBreachBlocks, assessed.blocksUntilBreach)
    }
    ranked.push({
      address: node.address,
      label: node.label,
      type: node.type,
      riskLevel: assessed.riskLevel,
      riskScore: assessed.riskScore,
      estimatedLossWei: assessed.estimatedLoss,
      estimatedLossFormatted: formatWei(assessed.estimatedLoss),
      breachCondition: assessed.breachCondition,
      blocksUntilBreach: assessed.blocksUntilBreach,
    })
  }

  ranked.sort((a, b) => {
    if (b.riskScore !== a.riskScore) {
      return b.riskScore - a.riskScore
    }
    return Number(b.estimatedLossWei - a.estimatedLossWei)
  })

  const totalDependencies = graph.size > 0 ? graph.size - 1 : 0
  const zeroDependencyGraph = totalDependencies === 0
  if (zeroDependencyGraph) {
    totalHeuristicCascadeExposure = 0n
  }

  const confidence = buildConfidence(graph, totalDependencies)

  const heuristicRiskScore = zeroDependencyGraph
    ? 0
    : clampScore(scoreBreakdown.reduce((sum, entry) => sum + entry.contribution, 0))

  const criticalPaths = buildCriticalPaths(graph, normalizedRootAddress, new Map(ranked.map((node) => [node.address, node])))
  const suggestedActions = buildSuggestedActions(graph)

  const resolvedFirstBreach = Number.isFinite(firstBreachBlocks) ? firstBreachBlocks : 0

  return {
    rootAddress: root.address,
    rootLabel: root.label,
    rootType: root.type,
    rootTvlWei: root.tvl,
    rootTvlFormatted: formatWei(root.tvl),
    totalDependencies,
    heuristicRiskScore,
    heuristicCascadeExposureWei: totalHeuristicCascadeExposure,
    heuristicCascadeExposureFormatted: formatWei(totalHeuristicCascadeExposure),
    blocksUntilFirstBreach: resolvedFirstBreach,
    secondsUntilFirstBreach: resolvedFirstBreach * PHAROS_BLOCK_TIME_SECONDS,
    riskRankedNodes: ranked,
    scoreBreakdown: zeroDependencyGraph ? [] : scoreBreakdown.sort((a, b) => b.contribution - a.contribution),
    confidence,
    criticalPaths,
    suggestedActions,
    invalidAddressesSkipped: crawlDiagnostics.invalidAddressesSkipped,
    nodesWithoutBytecode: crawlDiagnostics.nodesWithoutBytecode,
    crawlWarnings: crawlDiagnostics.crawlWarnings,
    networkName,
    blockNumber,
    timestamp: now,
    truncated,
  }
}
