// ---------------------------------------------------------------------------
// AST node type definitions for the Midnight TX DSL.
// Both the text syntax and YAML canonical form parse to these types.
// ---------------------------------------------------------------------------

export type NetworkName = 'mainnet' | 'preprod' | 'preview' | 'undeployed';
export type LogLevel    = 'trace' | 'debug' | 'info' | 'warn' | 'error';

// ---------------------------------------------------------------------------
// Statements
// ---------------------------------------------------------------------------

export interface LoggingStmt {
  kind:          'logging';
  consoleLevel?: LogLevel;
  file?:         string;
  fileLevel?:    LogLevel;
}

export interface ConfigStmt {
  kind:           'config';
  network?:       NetworkName;
  nodeUrl?:       string;
  indexerUrl?:    string;
  proofServerUrl?: string;
}

export interface WalletStmt {
  kind:     'wallet';
  name:     string;
  mnemonic: string;
  // Optional on-disk caches — directories are created if absent.
  // If a key is omitted, that cache is not used.
  cachePaths?: {
    levelDb?:   string;   // LevelDB private state (for contract operations)
    syncState?: string;   // Serialised wallet sync state (shielded / unshielded / dust)
  };
}

export interface CommentStmt {
  kind:    'comment';
  message: string;
}

export interface InspectStmt {
  kind:   'inspect';
  wallet: string;
}

export interface SendStmt {
  kind:        'send';
  name?:       string;  // optional binding; required for wait confirmed
  from:        string;  // wallet name
  to:          string;  // wallet name or bech32 address
  /** Tokens to send from the unshielded pool. Map from token name/ID to decimal amount. */
  unshielded?: Record<string, string>;
  /** Tokens to send from the shielded pool. Map from token name/ID to decimal amount. */
  shielded?:   Record<string, string>;
}

export interface DesignateStmt {
  kind:      'designate';
  wallet:    string;
  /** Where to direct DUST accrual: wallet name or bech32 dust address.
   *  Defaults to the wallet's own dust address. */
  receiver?: string;
  name?:     string;  // optional binding for wait confirmed
}

export interface DedesignateStmt {
  kind:   'dedesignate';
  wallet: string;
  name?:  string;
}

export interface DeployStmt {
  kind:       'deploy';
  wallet:     string;    // wallet for fee payment
  managed:    string;    // path to managed/ directory (contract artifacts)
  witnesses?: string;    // optional path to witnesses JS module
  name?:      string;    // bind contract address as this name
}

export interface MintStmt {
  kind:       'mint';
  wallet:     string;    // wallet for fee payment
  contract:   string;    // hex contract address or named deploy binding
  managed:    string;    // path to managed/ directory (for ZK keys)
  amount:     string;    // integer token amount (no decimals)
  pool?:      'shielded' | 'unshielded';
  name?:      string;    // bind txHash for wait confirmed
  tokenName?: string;    // bind the resulting token type ID for use in send
}

export interface ContractStmt {
  kind:     'contract';
  address:  string;    // hex contract address
  managed?: string;    // optional managed/ path for decoded ledger state
}

// wait conditions — extended as more are needed
export type WaitCondition =
  | { type: 'synced';    wallet: string }
  | { type: 'confirmed'; tx:     string }

export interface WaitStmt {
  kind:      'wait';
  condition: WaitCondition;
}

export interface SleepStmt {
  kind:    'sleep';
  seconds: number;
}

export type Stmt =
  | LoggingStmt
  | ConfigStmt
  | WalletStmt
  | CommentStmt
  | InspectStmt
  | SendStmt
  | DesignateStmt
  | DedesignateStmt
  | DeployStmt
  | MintStmt
  | ContractStmt
  | WaitStmt
  | SleepStmt;

// ---------------------------------------------------------------------------
// Top-level scenario
// ---------------------------------------------------------------------------

export interface Scenario {
  name:  string;
  steps: Stmt[];
}
