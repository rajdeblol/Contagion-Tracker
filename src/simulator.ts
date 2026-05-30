import type {
  ContagionReport,
  DependencyGraph,
  DependencyNode,
  NodeType,
  RankedNode,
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
 * Builds the readable path label used in critical path output.
 */
function toLabel(node: DependencyNode): string {
  return `${node.label} (${node.address})`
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
  return {
    riskScore: clampScore(riskScore),
    riskLevel: riskLevelFromScore(clampScore(riskScore)),
    estimatedLoss: 0n,
    breachCondition,
    blocksUntilBreach,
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
  return {
    riskScore,
    riskLevel: riskLevelFromScore(riskScore),
    estimatedLoss: drainedValue,
    breachCondition,
    blocksUntilBreach,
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
  return {
    riskScore,
    riskLevel: riskLevelFromScore(riskScore),
    estimatedLoss,
    breachCondition,
    blocksUntilBreach,
  }
}

/**
 * Scores a bridge contract under a propagated shock.
 */
function scoreBridge(node: DependencyNode, shock: number) {
  const lockedValue = node.metadata.lockedValue ?? 0n
  const estimatedLoss = BigInt(Math.floor(Number(lockedValue) * shock))
  const riskScore = shock > 0.5 ? 6 : 3
  return {
    riskScore,
    riskLevel: (shock > 0.5 ? "HIGH" : "MEDIUM") as RiskLevel,
    estimatedLoss,
    breachCondition: shock > 0.5 ? "bridge shock > 50%" : "bridge shock <= 50%",
    blocksUntilBreach: shock > 0.5 ? 1 : 2,
  }
}

/**
 * Scores an ERC-20-like token contract under a propagated shock.
 */
function scoreToken(node: DependencyNode, shock: number) {
  const supply = node.metadata.totalSupply ?? 0n
  const estimatedLoss = BigInt(Math.floor(Number(supply) * shock))
  const riskScore = shock > 0.7 ? 5 : shock > 0.3 ? 3 : 1
  return {
    riskScore,
    riskLevel: riskLevelFromScore(riskScore),
    estimatedLoss,
    breachCondition: shock > 0.7 ? "token shock > 70%" : "token shock <= 70%",
    blocksUntilBreach: 0,
  }
}

/**
 * Scores a node with unknown semantics under a propagated shock.
 */
function scoreUnknown(node: DependencyNode, shock: number) {
  const estimatedLoss = BigInt(Math.floor(Number(node.tvl) * shock))
  const riskScore = shock > 0.5 ? 4 : shock > 0.2 ? 2 : 0
  return {
    riskScore,
    riskLevel: riskLevelFromScore(riskScore),
    estimatedLoss,
    breachCondition: "insufficient contract metadata",
    blocksUntilBreach: 0,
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
 * Converts high-risk nodes into concrete suggested actions.
 */
function buildSuggestedActions(ranked: RankedNode[]): string[] {
  const actions = new Set<string>()
  for (const node of ranked) {
    if (node.riskLevel === "CRITICAL" && node.type === "lending") {
      actions.add(`Exit all positions in ${node.address} immediately`)
    }
    if (node.riskLevel === "HIGH" && node.type === "lp_pool") {
      actions.add(`Remove liquidity from ${node.address}`)
    }
    if ((node.riskLevel === "HIGH" || node.riskLevel === "MEDIUM") && node.type === "bridge") {
      actions.add(`Unwind bridge collateral at ${node.address}`)
    }
  }
  return [...actions]
}

/**
 * Simulates a TVL-to-zero exploit and returns a ranked contagion report.
 */
export function simulate(
  graph: DependencyGraph,
  rootAddress: string,
  networkName: string,
  blockNumber: number,
  truncated: boolean,
): ContagionReport {
  const root = graph.get(rootAddress) ?? [...graph.values()][0]
  if (!root) {
    throw new Error("graph is empty")
  }
  const now = Math.floor(Date.now() / 1000)
  const shockMap = collectShockMap(graph, rootAddress)
  const ranked: RankedNode[] = []
  let totalCascadeLoss = 0n
  let firstBreachBlocks = Number.POSITIVE_INFINITY
  for (const node of graph.values()) {
    const shock = shockMap.get(node.address) ?? 0
    const assessed = scoreNode(node, shock, now)
    totalCascadeLoss += assessed.estimatedLoss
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

  const topThree = ranked.slice(0, 3)
  const weights = [0.5, 0.3, 0.2]
  const contagionScore = clampScore(
    topThree.reduce((sum, node, index) => sum + node.riskScore * (weights[index] ?? 0), 0),
  )

  const criticalPaths = buildCriticalPaths(graph, rootAddress, new Map(ranked.map((node) => [node.address, node])))
  const suggestedActions = buildSuggestedActions(ranked)

  const resolvedFirstBreach = Number.isFinite(firstBreachBlocks) ? firstBreachBlocks : 0

  return {
    rootAddress: root.address,
    rootLabel: root.label,
    rootType: root.type,
    rootTvlWei: root.tvl,
    rootTvlFormatted: formatWei(root.tvl),
    totalDependencies: graph.size > 0 ? graph.size - 1 : 0,
    contagionScore,
    estimatedCascadeLossWei: totalCascadeLoss,
    estimatedCascadeLossFormatted: formatWei(totalCascadeLoss),
    blocksUntilFirstBreach: resolvedFirstBreach,
    secondsUntilFirstBreach: resolvedFirstBreach * PHAROS_BLOCK_TIME_SECONDS,
    riskRankedNodes: ranked,
    criticalPaths,
    suggestedActions,
    networkName,
    blockNumber,
    timestamp: now,
    truncated,
  }
}
