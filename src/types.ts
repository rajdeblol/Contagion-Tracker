export type NodeType = "oracle" | "lp_pool" | "lending" | "bridge" | "token" | "unknown"
export type RiskLevel = "CRITICAL" | "HIGH" | "MEDIUM" | "LOW" | "UNKNOWN"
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

export interface ContagionReport {
  rootAddress: string
  rootLabel: string
  rootType: NodeType
  rootTvlWei: bigint
  rootTvlFormatted: string
  totalDependencies: number
  contagionScore: number
  estimatedCascadeLossWei: bigint
  estimatedCascadeLossFormatted: string
  blocksUntilFirstBreach: number
  secondsUntilFirstBreach: number
  riskRankedNodes: RankedNode[]
  criticalPaths: string[][]
  suggestedActions: string[]
  networkName: string
  blockNumber: number
  timestamp: number
  truncated: boolean
}

export type DependencyGraph = Map<string, DependencyNode>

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
