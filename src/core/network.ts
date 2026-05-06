// ---------------------------------------------------------------------------
// Shared network configuration — used by both the DSL interpreter and the TUI.
// ---------------------------------------------------------------------------

export type NetworkName = 'mainnet' | 'preprod' | 'preview' | 'undeployed';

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

export const DEFAULT_NETWORK_CONFIG: NetworkConfig = {
  name: 'undeployed',
  ...NETWORK_DEFAULTS['undeployed'],
};

export function buildNetworkConfig(
  name:      NetworkName,
  overrides: Partial<Record<NetworkName, Partial<Omit<NetworkConfig, 'name'>>>> | Partial<Omit<NetworkConfig, 'name'>> = {},
): NetworkConfig {
  // Accept either a flat overrides object (DSL style) or a per-network map (TUI style).
  const flat: Partial<Omit<NetworkConfig, 'name'>> =
    overrides && typeof overrides === 'object' && !('nodeUrl' in overrides) && !('indexerUrl' in overrides) && !('proofServerUrl' in overrides)
      ? ((overrides as Partial<Record<NetworkName, Partial<Omit<NetworkConfig, 'name'>>>>)[name] ?? {})
      : (overrides as Partial<Omit<NetworkConfig, 'name'>>);
  return { name, ...NETWORK_DEFAULTS[name], ...flat };
}

/** Convert an http(s) URL to the corresponding ws(s) URL. */
export function toWsUrl(httpUrl: string): string {
  return httpUrl.replace(/^https/, 'wss').replace(/^http/, 'ws');
}
