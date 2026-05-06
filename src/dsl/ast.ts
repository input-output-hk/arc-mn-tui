// ---------------------------------------------------------------------------
// AST node type definitions for the Midnight TX DSL.
// Both the text syntax and YAML canonical form parse to these types.
// ---------------------------------------------------------------------------

// Re-export shared types from core so parsers/executor can import everything
// from a single location.
export type { NetworkName } from '../core/network.js';
export type { LogLevel }    from '../core/logger.js';

// ---------------------------------------------------------------------------
// Statements
// ---------------------------------------------------------------------------

export interface LoggingStmt {
  kind:          'logging';
  consoleLevel?: import('../core/logger.js').LogLevel;
  file?:         string;
  fileLevel?:    import('../core/logger.js').LogLevel;
}

export interface ConfigStmt {
  kind:            'config';
  network?:        import('../core/network.js').NetworkName;
  nodeUrl?:        string;
  indexerUrl?:     string;
  proofServerUrl?: string;
}

export interface WalletStmt {
  kind:     'wallet';
  name:     string;
  mnemonic: string;
  cachePaths?: {
    levelDb?:   string;
    syncState?: string;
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
  name?:       string;
  from:        string;
  to:          string;
  unshielded?: Record<string, string>;
  shielded?:   Record<string, string>;
}

export interface DesignateStmt {
  kind:      'designate';
  wallet:    string;
  receiver?: string;
  name?:     string;
}

export interface DedesignateStmt {
  kind:   'dedesignate';
  wallet: string;
  name?:  string;
}

export interface DeployStmt {
  kind:       'deploy';
  wallet:     string;
  managed:    string;
  witnesses?: string;
  name?:      string;
}

export interface MintStmt {
  kind:       'mint';
  wallet:     string;
  contract:   string;
  managed:    string;
  amount:     string;
  pool?:      'shielded' | 'unshielded';
  name?:      string;
  tokenName?: string;
}

export interface ContractStmt {
  kind:     'contract';
  address:  string;
  managed?: string;
}

export type WaitCondition =
  | { type: 'synced';    wallet: string }
  | { type: 'confirmed'; tx:     string }
  | { type: 'dust-gte';  wallet: string; amount: string }

export interface WaitStmt {
  kind:      'wait';
  condition: WaitCondition;
}

export interface SleepStmt {
  kind:    'sleep';
  seconds: number;
}

export interface ChainTipStmt {
  kind: 'chain-tip';
}

export interface NewWalletStmt {
  kind: 'new-wallet';
  name: string;
}

export interface SweepStmt {
  kind:  'sweep';
  from:  string;
  to:    string;
  name?: string;
}

export interface TxInfoStmt {
  kind: 'tx-info';
  tx:   string;
}

export interface ExpectFailStmt {
  kind:     'expect-fail';
  stmt:     Stmt;
  message?: string;
}

export interface InspectContractStmt {
  kind:    'inspect-contract';
  managed: string;
}

export interface GraphqlStmt {
  kind:       'graphql';
  query:      string;
  variables?: Record<string, unknown>;
  name?:      string;
}

export interface ParallelStmt {
  kind:  'parallel';
  /** Each element is an independent concurrent branch (single statement). */
  steps: Stmt[];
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
  | SleepStmt
  | ChainTipStmt
  | NewWalletStmt
  | SweepStmt
  | TxInfoStmt
  | ExpectFailStmt
  | InspectContractStmt
  | GraphqlStmt
  | ParallelStmt;

export interface Scenario {
  name:  string;
  steps: Stmt[];
}
