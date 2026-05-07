import type { NetworkName } from '../../core/network.js';
import { buildNetworkConfig, type NetworkConfig } from '../../core/network.js';
import type { WalletInstance } from '../../core/wallet.js';
import type { Stmt } from '../ast.js';

// ---------------------------------------------------------------------------
// Tx result — stored by name for use in wait confirmed
// ---------------------------------------------------------------------------

export interface TxResult {
  txHash:      string;
  submittedAt: Date;
}

// ---------------------------------------------------------------------------
// Execution context — holds all mutable state for a running scenario
// ---------------------------------------------------------------------------

export class ExecutionContext {
  network:   NetworkConfig = buildNetworkConfig('preprod');
  wallets    = new Map<string, WalletInstance>();
  txs        = new Map<string, TxResult>();
  /** Named contract address bindings — set by deploy, read by mint. */
  contracts  = new Map<string, string>();
  /** Named token type ID bindings — set by mint (token-name:), read by send. */
  tokens     = new Map<string, string>();
  /** Named arbitrary result bindings — set by graphql (name:). */
  results    = new Map<string, unknown>();
  /** Step groups registered by defer: — executed at scenario exit (try/finally).
   *  Each entry is one defer: block; groups run LIFO, steps within each group
   *  run in declaration order. */
  deferredSteps: Stmt[][] = [];

  setNetwork(name: NetworkName, overrides: { nodeUrl?: string; indexerUrl?: string; proofServerUrl?: string } = {}): void {
    this.network = buildNetworkConfig(name, overrides);
  }

  addWallet(instance: WalletInstance): void {
    this.wallets.set(instance.name, instance);
  }

  getWallet(name: string): WalletInstance {
    const w = this.wallets.get(name);
    if (!w) throw new Error(`Unknown wallet: "${name}". Was it declared with a wallet statement?`);
    return w;
  }

  addTx(name: string, result: TxResult): void {
    this.txs.set(name, result);
  }

  getTx(name: string): TxResult {
    const tx = this.txs.get(name);
    if (!tx) throw new Error(`Unknown transaction: "${name}". Was it submitted with a send statement?`);
    return tx;
  }

  addContract(name: string, address: string): void {
    this.contracts.set(name, address);
  }

  /** Resolve a contract: if the string matches a named binding, return the address; otherwise return as-is. */
  resolveContract(nameOrAddress: string): string {
    return this.contracts.get(nameOrAddress) ?? nameOrAddress;
  }

  addToken(name: string, tokenTypeId: string): void {
    this.tokens.set(name, tokenTypeId);
  }

  /** Resolve a token name: checks token bindings first, then contract bindings, then returns as-is. */
  resolveTokenId(name: string): string {
    return this.tokens.get(name) ?? this.contracts.get(name) ?? name;
  }

  addResult(name: string, data: unknown): void {
    this.results.set(name, data);
  }

  getResult(name: string): unknown {
    return this.results.get(name);
  }
}
