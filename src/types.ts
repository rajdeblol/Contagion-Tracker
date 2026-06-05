export type NodeType = "oracle" | "lp_pool" | "lending" | "bridge" | "token" | "unknown"
export type RiskLevel = "CRITICAL" | "HIGH" | "MEDIUM" | "LOW" | "UNKNOWN"
export type ConfidenceLevel = "HIGH" | "MEDIUM" | "LOW"
export type RunMode = "full" | "graph" | "simulate"

export interface DependencyNode {
  address: string
  label: string
  type: NodeType
  tvl: bigint
  riskScore: number
  breachThreshold: number
  downstreamAddresses: string[]
  metadata: NodeMetadata
}

export interface NodeMetadata {
  lastUpdateTimestamp?: number
  latestPrice?: bigint
  reserve0?: bigint
  reserve1?: bigint
  token0?: string
  token1?: string
  totalSupply?: bigint
  totalBorrows?: bigint
  totalDeposits?: bigint
  utilizationRate?: number
  lockedValue?: bigint
  symbol?: string
  decimals?: number
  fetchError?: string
}

export interface RankedNode {
  address: string
  label: string
  type: NodeType
  riskLevel: RiskLevel
  riskScore: number
  estimatedLossWei: bigint
  estimatedLossFormatted: string
  breachCondition: string
  blocksUntilBreach: number
}

export interface ScoreBreakdownEntry {
  reason: string
  contribution: number
  node: Pick<DependencyNode, "address" | "label" | "type">
}

export interface ReportConfidence {
  level: ConfidenceLevel
  explanation: string
  nodeCount: number
  inferredNodeCount: number
  inferredNodeRatio: number
  sparseGraph: boolean
}

export interface ContagionReport {
  rootAddress: string
  rootLabel: string
  rootType: NodeType
  rootTvlWei: bigint
  rootTvlFormatted: string
  totalDependencies: number
  heuristicRiskScore: number
  heuristicCascadeExposureWei: bigint
  heuristicCascadeExposureFormatted: string
  blocksUntilFirstBreach: number
  secondsUntilFirstBreach: number
  riskRankedNodes: RankedNode[]
  scoreBreakdown: ScoreBreakdownEntry[]
  confidence: ReportConfidence
  criticalPaths: string[][]
  suggestedActions: string[]
  invalidAddressesSkipped: number
  nodesWithoutBytecode: number
  crawlWarnings: string[]
  networkName: string
  blockNumber: number
  timestamp: number
  truncated: boolean
}

export interface CrawlSummary {
  invalidAddressesSkipped: number
  nodesWithoutBytecode: number
  crawlWarnings: string[]
}

export interface CrawlDiagnostics extends CrawlSummary {
  duplicateCandidatesSkipped: number
  rawCandidates: number
  filteredCandidates: number
  acceptedCandidates: number
  metadataRegionsSkipped: number
  lowEntropyRejected: number
  opcodeContextRejected: number
}

export type DependencyGraph = Map<string, DependencyNode>

export interface CrawlResult extends CrawlDiagnostics {
  graph: DependencyGraph
  truncated: boolean
}

export interface CliArgs {
  address: string
  rpc: string
  network: string
  mode: RunMode
  output?: string
  verbose: boolean
  maxHops: number
}

export interface NetworkConfig {
  name: string
  rpcUrl: string
  chainId: number
  explorerUrl: string
  explorerApiUrl: string
  nativeToken: string
}
