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

export interface InspectStmt {
  kind:   'inspect';
  wallet: string;
}

// wait conditions — extended as more are needed
export type WaitCondition =
  | { type: 'synced'; wallet: string }

export interface WaitStmt {
  kind:      'wait';
  condition: WaitCondition;
}

export type Stmt =
  | LoggingStmt
  | ConfigStmt
  | WalletStmt
  | InspectStmt
  | WaitStmt;

// ---------------------------------------------------------------------------
// Top-level scenario
// ---------------------------------------------------------------------------

export interface Scenario {
  name:  string;
  steps: Stmt[];
}
