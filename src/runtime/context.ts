import type { NetworkName } from '../ast.js';
import { buildNetworkConfig, type NetworkConfig } from './network.js';
import type { WalletInstance } from './wallet.js';

// ---------------------------------------------------------------------------
// Execution context — holds all mutable state for a running scenario
// ---------------------------------------------------------------------------

export class ExecutionContext {
  network: NetworkConfig = buildNetworkConfig('preprod');
  wallets = new Map<string, WalletInstance>();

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
}
