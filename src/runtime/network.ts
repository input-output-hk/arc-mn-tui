import type { NetworkName } from '../ast.js';

export interface NetworkConfig {
  name:           NetworkName;
  nodeUrl:        string;
  indexerUrl:     string;
  proofServerUrl: string;
}

export const NETWORK_DEFAULTS: Record<NetworkName, Omit<NetworkConfig, 'name'>> = {
  mainnet: {
    nodeUrl:        'https://rpc.mainnet.midnight.network',
    indexerUrl:     'https://indexer.mainnet.midnight.network/api/v4/graphql',
    proofServerUrl: 'http://localhost:6300',
  },
  preprod: {
    nodeUrl:        'https://rpc.preprod.midnight.network',
    indexerUrl:     'https://indexer.preprod.midnight.network/api/v4/graphql',
    proofServerUrl: 'https://proof-server.preprod.midnight.network',
  },
  preview: {
    nodeUrl:        'https://rpc.preview.midnight.network',
    indexerUrl:     'https://indexer.preview.midnight.network/api/v4/graphql',
    proofServerUrl: 'https://proof-server.preview.midnight.network',
  },
  undeployed: {
    nodeUrl:        'http://localhost:9944',
    indexerUrl:     'http://localhost:8088/api/v4/graphql',
    proofServerUrl: 'http://localhost:6300',
  },
};

export function buildNetworkConfig(
  name: NetworkName,
  overrides: { nodeUrl?: string; indexerUrl?: string; proofServerUrl?: string } = {},
): NetworkConfig {
  const d = NETWORK_DEFAULTS[name];
  return {
    name,
    nodeUrl:        overrides.nodeUrl        ?? d.nodeUrl,
    indexerUrl:     overrides.indexerUrl     ?? d.indexerUrl,
    proofServerUrl: overrides.proofServerUrl ?? d.proofServerUrl,
  };
}

/** Convert an http(s) URL to the corresponding ws(s) URL. */
export function toWsUrl(httpUrl: string): string {
  return httpUrl.replace(/^https/, 'wss').replace(/^http/, 'ws');
}
