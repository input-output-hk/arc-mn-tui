// ---------------------------------------------------------------------------
// Shared types — used by both the TUI and, where relevant, the DSL.
// Network types are authoritative in core/network.ts; re-exported here for
// backwards compatibility so existing TUI imports don't need changing.
// ---------------------------------------------------------------------------

export type { NetworkName, NetworkConfig } from './core/network.js';
export { DEFAULT_NETWORK_CONFIG, NETWORK_DEFAULTS, buildNetworkConfig } from './core/network.js';

// Re-export SendRequest so types.ts remains the single import point for TUI screens.
export type { SendRequest } from './core/wallet.js';

// ---------------------------------------------------------------------------
// Screen identifiers
// ---------------------------------------------------------------------------

export type Screen =
  | 'network'
  | 'dashboard'
  | 'send'
  | 'contract'
  | 'deploy'
  | 'mint'
  | 'designate'
  | 'keys'
  | 'logs';

// ---------------------------------------------------------------------------
// Token / wallet types
// ---------------------------------------------------------------------------

export type TokenKind = 'DUST' | 'NIGHT' | 'unshielded' | 'shielded';

export interface TokenBalance {
  symbol:   string;
  kind:     TokenKind;
  amount:   bigint;
  decimals: number;
}

export interface WalletEntry {
  name:       string;
  unshielded: string;
  shielded:   string;
  dust:       string;
}

export interface WalletState {
  address:   string;
  balances:  TokenBalance[];
  connected: boolean;
}

// ---------------------------------------------------------------------------
// Node / chain types
// ---------------------------------------------------------------------------

export interface NodeState {
  blockHeight:   number;
  blockHash:     string;
  currentSlot:   number;
  epochIndex:    number;
  msUntilEpoch:  number;
  synced:        boolean;
  peers:         number;
  rpcUrl:        string;
  indexerHeight: number;
}

// ---------------------------------------------------------------------------
// DUST types
// ---------------------------------------------------------------------------

export interface DustState {
  accrued:        bigint;
  designated:     bigint;
  generationRate: bigint;
  nextEpoch:      number;
}

// ---------------------------------------------------------------------------
// Transaction types
// ---------------------------------------------------------------------------

export type TxStatus =
  | { stage: 'idle' }
  | { stage: 'building' }
  | { stage: 'proving' }
  | { stage: 'submitting' }
  | { stage: 'pending';   txHash: string }
  | { stage: 'confirmed'; txHash: string; blockHeight: number }
  | { stage: 'failed';    error:  string };

export interface SendParams {
  recipient: string;
  amount:    string;
  token:     TokenKind;
}

export interface MintParams {
  contractAddress: string;
  recipient:       string;
  amount:          string;
  shielded:        boolean;
}

export interface DeployParams {
  contractPath: string;
  initArgs:     string;
}

export interface DesignateParams {
  nightAmount: string;
}
