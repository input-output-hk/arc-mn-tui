import * as fs                                            from 'node:fs';
import * as path                                          from 'node:path';
import * as os                                            from 'node:os';
import { Buffer }                                         from 'buffer';
import { WebSocket }                                      from 'ws';
import * as bip39                                         from 'bip39';
import * as Rx                                            from 'rxjs';
import * as ledger                                        from '@midnight-ntwrk/ledger-v8';
import { WalletFacade }                                   from '@midnight-ntwrk/wallet-sdk-facade';
import { DustWallet }                                     from '@midnight-ntwrk/wallet-sdk-dust-wallet';
import {
  DustAddress,
  MidnightBech32m,
  ShieldedAddress,
  ShieldedCoinPublicKey,
  ShieldedEncryptionPublicKey,
  UnshieldedAddress,
}                                                         from '@midnight-ntwrk/wallet-sdk-address-format';
import { ShieldedWallet }                                 from '@midnight-ntwrk/wallet-sdk-shielded';
import {
  createKeystore,
  InMemoryTransactionHistoryStorage,
  PublicKey,
  UnshieldedWallet,
}                                                         from '@midnight-ntwrk/wallet-sdk-unshielded-wallet';
import { HDWallet, Roles }                                from '@midnight-ntwrk/wallet-sdk-hd';
import { setNetworkId }                                   from '@midnight-ntwrk/midnight-js-network-id';
import type { NetworkName }                               from '../ast.js';
import type { NetworkConfig }                             from './network.js';
import { toWsUrl }                                        from './network.js';
import { logger }                                         from '../logger.js';

// Allow the wallet SDK to use WebSocket for GraphQL subscriptions.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).WebSocket = WebSocket;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface WalletAddresses {
  unshielded: string;
  shielded:   string;
  dust:       string;
}

export interface WalletBalances {
  /** NIGHT token ID is 64 zero hex chars; other tokens keyed by their token ID. */
  shielded:   Record<string, bigint>;
  unshielded: Record<string, bigint>;
  dust:       bigint;
}

// Derived keys — network-agnostic
interface DerivedKeys {
  shieldedSecretKeys: ledger.ZswapSecretKeys;
  dustSecretKey:      ledger.DustSecretKey;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  nightExternalKey:   any;   // raw NightExternal role key
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  keystoreCache:      Map<NetworkName, any>;  // createKeystore results per network
}

export interface WalletCachePaths {
  levelDb?:   string;  // LevelDB private state directory (contract operations)
  syncState?: string;  // Directory for serialised shielded/unshielded/dust state
}

export interface WalletInstance {
  name:         string;
  keys:         DerivedKeys;
  cachePaths:   WalletCachePaths;
  addressCache: Map<NetworkName, WalletAddresses>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  facade:       any | null;
  synced:       boolean;
  balances:     WalletBalances | null;
}

// ---------------------------------------------------------------------------
// Path helpers
// ---------------------------------------------------------------------------

/** Expand a leading `~/` to the user's home directory. */
export function expandPath(p: string): string {
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  if (p === '~') return os.homedir();
  return p;
}

// ---------------------------------------------------------------------------
// Key derivation — network-agnostic
// ---------------------------------------------------------------------------

export async function deriveKeys(
  name:       string,
  mnemonic:   string,
  cachePaths: WalletCachePaths = {},
): Promise<WalletInstance> {
  const trimmed = mnemonic.trim();
  if (!bip39.validateMnemonic(trimmed))
    throw new Error(`wallet "${name}": invalid mnemonic (bad checksum or unknown words)`);

  const seed     = await bip39.mnemonicToSeed(trimmed).then(b => b.toString('hex'));
  const hdWallet = HDWallet.fromSeed(Buffer.from(seed, 'hex'));
  if (hdWallet.type !== 'seedOk') throw new Error(`wallet "${name}": invalid seed`);

  const result = hdWallet.hdWallet
    .selectAccount(0)
    .selectRoles([Roles.Zswap, Roles.NightExternal, Roles.Dust])
    .deriveKeysAt(0);
  if (result.type !== 'keysDerived') throw new Error(`wallet "${name}": key derivation failed`);
  hdWallet.hdWallet.clear();
  const rawKeys = result.keys;

  const shieldedSecretKeys = ledger.ZswapSecretKeys.fromSeed(rawKeys[Roles.Zswap]);
  const dustSecretKey      = ledger.DustSecretKey.fromSeed(rawKeys[Roles.Dust]);

  // Expand cache paths now so the rest of the code works with absolute paths.
  const resolved: WalletCachePaths = {
    levelDb:   cachePaths.levelDb   ? expandPath(cachePaths.levelDb)   : undefined,
    syncState: cachePaths.syncState ? expandPath(cachePaths.syncState) : undefined,
  };

  return {
    name,
    keys: {
      shieldedSecretKeys,
      dustSecretKey,
      nightExternalKey: rawKeys[Roles.NightExternal],
      keystoreCache:    new Map(),
    },
    cachePaths:   resolved,
    addressCache: new Map(),
    facade:       null,
    synced:       false,
    balances:     null,
  };
}

// ---------------------------------------------------------------------------
// Address encoding — pure, fast, cached per network
// ---------------------------------------------------------------------------

export function computeAddresses(instance: WalletInstance, network: NetworkName): WalletAddresses {
  const cached = instance.addressCache.get(network);
  if (cached) return cached;

  setNetworkId(network);

  const { shieldedSecretKeys, dustSecretKey, nightExternalKey, keystoreCache } = instance.keys;

  if (!keystoreCache.has(network))
    keystoreCache.set(network, createKeystore(nightExternalKey, network));
  const ks = keystoreCache.get(network);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const unshielded: string = (ks.getBech32Address() as any).toString();

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const shielded: string = (MidnightBech32m.encode(
    network,
    new ShieldedAddress(
      ShieldedCoinPublicKey.fromHexString(shieldedSecretKeys.coinPublicKey),
      ShieldedEncryptionPublicKey.fromHexString(shieldedSecretKeys.encryptionPublicKey),
    ),
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ) as any).toString();

  const dust: string = DustAddress.encodePublicKey(network, dustSecretKey.publicKey);

  const addresses: WalletAddresses = { unshielded, shielded, dust };
  instance.addressCache.set(network, addresses);
  return addresses;
}

// ---------------------------------------------------------------------------
// Sync state persistence helpers
// ---------------------------------------------------------------------------

type WalletPart = 'shielded' | 'unshielded' | 'dust';

function syncStateFile(dir: string, part: WalletPart): string {
  return path.join(dir, `${part}.dat`);
}

function loadSyncState(dir: string, part: WalletPart): string | null {
  const file = syncStateFile(dir, part);
  const exists = fs.existsSync(file);
  logger.debug(`loadSyncState: ${file} exists=${exists}`);
  if (!exists) return null;
  try {
    const content = fs.readFileSync(file, 'utf-8');
    logger.debug(`loadSyncState: read ${content.length} chars from ${file}`);
    return content;
  } catch (e) {
    logger.warn(`loadSyncState: read failed for ${file}`, { error: String(e) });
    return null;
  }
}

function saveSyncState(dir: string, part: WalletPart, state: string): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(syncStateFile(dir, part), state, 'utf-8');
}

function evictSyncState(dir: string, part: WalletPart): void {
  try { fs.unlinkSync(syncStateFile(dir, part)); } catch { /* ignore */ }
}

// ---------------------------------------------------------------------------
// Wallet sync — connects WalletFacade, logs progress, waits for isSynced
// ---------------------------------------------------------------------------

const DUST_COST_PARAMETERS = {
  additionalFeeOverhead: 300_000_000_000_000n,
  feeBlocksMargin:       5,
};

function formatNight(balances: Record<string, bigint>): string {
  const raw = balances[NIGHT_TOKEN_ID] ?? 0n;
  const major = raw / 1_000_000n;
  const minor = raw % 1_000_000n;
  return `${major}.${String(minor).padStart(6, '0')} NIGHT`;
}

// ---------------------------------------------------------------------------
// Refresh balances from a live facade (called when wallet is already synced)
// ---------------------------------------------------------------------------

/** Wait for the next isSynced=true emission from the running facade and update
 *  instance.balances.  After a send, the facade briefly emits isSynced=false
 *  while it processes the new block, then isSynced=true with fresh balances.
 *  firstValueFrom waits until that happens. */
export async function refreshSync(instance: WalletInstance): Promise<void> {
  if (!instance.facade)
    throw new Error(`wallet "${instance.name}": no active facade — call wait synced first`);

  logger.info(`wait: re-syncing "${instance.name}"`);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const state = await Rx.firstValueFrom(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (instance.facade.state() as Rx.Observable<any>).pipe(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      Rx.filter((s: any) => s.isSynced === true),
    ),
  );

  instance.balances = {
    shielded:   state.shielded.balances   as Record<string, bigint>,
    unshielded: state.unshielded.balances as Record<string, bigint>,
    dust:       state.dust.balance(new Date()) as bigint,
  };

  logger.info(`wait: "${instance.name}" re-synced`, {
    shielded:   formatNight(instance.balances.shielded),
    unshielded: formatNight(instance.balances.unshielded),
  });
}

export async function startAndSync(
  instance: WalletInstance,
  network:  NetworkConfig,
): Promise<void> {
  // Stop any previously running facade before creating a new one.
  if (instance.facade) {
    try { await (instance.facade as any).stop(); } catch { /* ignore */ }
    instance.facade  = null;
    instance.synced  = false;
    instance.balances = null;
  }

  const { shieldedSecretKeys, dustSecretKey, nightExternalKey, keystoreCache } = instance.keys;
  const { syncState: stateDir } = instance.cachePaths;

  setNetworkId(network.name);

  const indexerHttpUrl   = network.indexerUrl;
  const indexerWsUrl     = toWsUrl(indexerHttpUrl) + '/ws';
  const relayURL         = new URL(toWsUrl(network.nodeUrl));
  const provingServerUrl = new URL(network.proofServerUrl);

  const walletCfg = {
    networkId:               network.name,
    indexerClientConnection: { indexerHttpUrl, indexerWsUrl },
    provingServerUrl,
    relayURL,
  };

  if (!keystoreCache.has(network.name))
    keystoreCache.set(network.name, createKeystore(nightExternalKey, network.name));
  const ks = keystoreCache.get(network.name);

  // --- Shielded wallet ---
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let restoredFromCache = false;
  const shieldedWallet = (() => {
    if (stateDir) {
      const saved = loadSyncState(stateDir, 'shielded');
      if (saved) {
        try {
          logger.debug(`wallet "${instance.name}": attempting shielded restore (${saved.length} chars)`);
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const w = (ShieldedWallet as any)(walletCfg).restore(saved);
          restoredFromCache = true;
          return w;
        } catch (e) {
          logger.warn(`wallet "${instance.name}": shielded state restore failed, evicting cache`, { error: String(e) });
          evictSyncState(stateDir, 'shielded');
        }
      }
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return (ShieldedWallet as any)(walletCfg).startWithSecretKeys(shieldedSecretKeys);
  })();

  // --- Unshielded wallet ---
  const unshieldedCfg = {
    networkId:               network.name,
    indexerClientConnection: walletCfg.indexerClientConnection,
    txHistoryStorage:        new InMemoryTransactionHistoryStorage(),
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const unshieldedWallet = (() => {
    if (stateDir) {
      const saved = loadSyncState(stateDir, 'unshielded');
      if (saved) {
        try {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const w = (UnshieldedWallet as any)(unshieldedCfg).restore(saved);
          return w;
        } catch (e) {
          logger.warn(`wallet "${instance.name}": unshielded state restore failed, evicting cache`, { error: String(e) });
          evictSyncState(stateDir, 'unshielded');
        }
      }
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return (UnshieldedWallet as any)(unshieldedCfg).startWithPublicKey(PublicKey.fromKeyStore(ks));
  })();

  // --- Dust wallet ---
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const dustCfg: any = {
    networkId:               network.name,
    costParameters:          DUST_COST_PARAMETERS,
    indexerClientConnection: walletCfg.indexerClientConnection,
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const dustWallet = (() => {
    if (stateDir) {
      const saved = loadSyncState(stateDir, 'dust');
      if (saved) {
        try {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const w = (DustWallet as any)(dustCfg).restore(saved);
          return w;
        } catch (e) {
          logger.warn(`wallet "${instance.name}": dust state restore failed, evicting cache`, { error: String(e) });
          evictSyncState(stateDir, 'dust');
        }
      }
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return (DustWallet as any)(dustCfg).startWithSecretKey(
      dustSecretKey, ledger.LedgerParameters.initialParameters().dust);
  })();

  if (restoredFromCache)
    logger.info(`wallet "${instance.name}": sync state restored from cache (${stateDir})`);

  // --- WalletFacade ---
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const facade = await (WalletFacade as any).init({
    configuration: { ...walletCfg, costParameters: DUST_COST_PARAMETERS } as never,
    shielded:   () => shieldedWallet,
    unshielded: () => unshieldedWallet,
    dust:       () => dustWallet,
  });
  await facade.start(shieldedSecretKeys, dustSecretKey);
  instance.facade = facade;

  logger.info(`wallet "${instance.name}": sync started`, {
    network:  network.name,
    indexer:  indexerHttpUrl,
    relay:    network.nodeUrl,
    stateDir: stateDir ?? '(no cache)',
  });

  // Wait for first synced emission, logging intermediate states at TRACE.
  let emissionCount = 0;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const state = await Rx.firstValueFrom(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (facade.state() as Rx.Observable<any>).pipe(
      Rx.tap((s: any) => {
        emissionCount++;
        logger.trace(`wallet "${instance.name}": state #${emissionCount}`, {
          synced:     s.isSynced,
          shielded:   formatNight(s.shielded.balances as Record<string, bigint>),
          unshielded: formatNight(s.unshielded.balances as Record<string, bigint>),
          dust:       String(s.dust.balance(new Date()) as bigint),
        });
      }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      Rx.filter((s: any) => s.isSynced === true),
    ),
  );

  instance.synced   = true;
  instance.balances = {
    shielded:   state.shielded.balances   as Record<string, bigint>,
    unshielded: state.unshielded.balances as Record<string, bigint>,
    dust:       state.dust.balance(new Date()) as bigint,
  };

  logger.info(`wallet "${instance.name}": synced after ${emissionCount} state emission(s)`, {
    shielded:   formatNight(instance.balances.shielded),
    unshielded: formatNight(instance.balances.unshielded),
  });

  // Persist sync state if a cache directory was configured.
  if (stateDir) {
    try {
      const [sh, un, du] = await Promise.all([
        facade.shielded.serializeState()   as Promise<string>,
        facade.unshielded.serializeState() as Promise<string>,
        facade.dust.serializeState()       as Promise<string>,
      ]);
      saveSyncState(stateDir, 'shielded',   sh);
      saveSyncState(stateDir, 'unshielded', un);
      saveSyncState(stateDir, 'dust',       du);
      logger.debug(`wallet "${instance.name}": sync state saved to ${stateDir}`);
    } catch (e) {
      logger.warn(`wallet "${instance.name}": failed to save sync state`, { error: String(e) });
    }
  }
}

// ---------------------------------------------------------------------------
// Default LevelDB cache directory (used when cachePaths.levelDb is absent)
// ---------------------------------------------------------------------------

export const DEFAULT_CACHE_DIR = path.join(os.homedir(), '.cache', 'midnight-tx');

// ---------------------------------------------------------------------------
// Token constants
// ---------------------------------------------------------------------------

export const NIGHT_TOKEN_ID = '0'.repeat(64);

// ---------------------------------------------------------------------------
// Send tokens
// ---------------------------------------------------------------------------

export interface SendRequest {
  type:    'shielded' | 'unshielded';
  tokenId: string;   // NIGHT_TOKEN_ID or hex contract token ID
  amount:  bigint;   // raw units (NIGHT: 1 NIGHT = 1_000_000 raw)
  to:      string;   // bech32 address
}

export async function sendTokens(
  instance: WalletInstance,
  network:  NetworkConfig,
  requests: SendRequest[],
): Promise<string> {
  if (!instance.facade)
    throw new Error(`wallet "${instance.name}": not connected — run "wait synced ${instance.name}" first`);

  const { shieldedSecretKeys, dustSecretKey, keystoreCache } = instance.keys;
  const ks = keystoreCache.get(network.name);
  if (!ks) throw new Error(`wallet "${instance.name}": no keystore for network ${network.name}`);

  setNetworkId(network.name);

  // Group outputs by transfer type; each output carries a parsed address object.
  const grouped = new Map<'shielded' | 'unshielded', { type: string; amount: bigint; receiverAddress: unknown }[]>();
  for (const req of requests) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const parsed = (MidnightBech32m as any).parse(req.to);
    const receiverAddress = req.type === 'unshielded'
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ? (parsed as any).decode(UnshieldedAddress, network.name)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      : (parsed as any).decode(ShieldedAddress,   network.name);
    const outputs = grouped.get(req.type) ?? [];
    outputs.push({ type: req.tokenId, amount: req.amount, receiverAddress });
    grouped.set(req.type, outputs);
  }

  const transfers = [...grouped.entries()].map(([type, outputs]) => ({ type, outputs }));
  const ttl       = new Date(Date.now() + 30 * 60 * 1000);

  logger.info(`wallet "${instance.name}": building transaction`);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const recipe = await (instance.facade as any).transferTransaction(
    transfers,
    { shieldedSecretKeys, dustSecretKey },
    { ttl },
  );

  logger.info(`wallet "${instance.name}": proving transaction`);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const signed = await (instance.facade as any).signRecipe(
    recipe,
    (payload: Uint8Array) => ks.signData(payload),
  );

  logger.info(`wallet "${instance.name}": submitting transaction`);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const finalized = await (instance.facade as any).finalizeRecipe(signed);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const txHash    = await (instance.facade as any).submitTransaction(finalized) as string;

  logger.info(`wallet "${instance.name}": transaction submitted`, { txHash });
  return txHash;
}

// ---------------------------------------------------------------------------
// Wait for transaction confirmation (indexer poll)
// ---------------------------------------------------------------------------

const CONFIRM_POLL_MS    = 3_000;
const CONFIRM_TIMEOUT_MS = 10 * 60 * 1000;  // 10 minutes

const TX_CONFIRM_QUERY = `
  query TX_CONFIRM($offset: TransactionOffset!) {
    transactions(offset: $offset) {
      hash
      block { height }
      ... on RegularTransaction {
        transactionResult { status }
      }
    }
  }
`;

export async function waitForConfirmation(
  txHash:     string,
  indexerUrl: string,
): Promise<{ blockHeight: number; status: string }> {
  const deadline  = Date.now() + CONFIRM_TIMEOUT_MS;
  let   pollCount = 0;

  logger.debug(`waitForConfirmation: polling ${indexerUrl} for hash ${txHash}`);

  while (Date.now() < deadline) {
    pollCount++;
    try {
      const body = JSON.stringify({ query: TX_CONFIRM_QUERY, variables: { offset: { identifier: txHash } } });
      const resp = await fetch(indexerUrl, {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
      });
      const text = await resp.text();
      logger.trace(`waitForConfirmation: poll #${pollCount} HTTP ${resp.status}`, { body: text.slice(0, 400) });

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const json = JSON.parse(text) as any;

      if (json?.errors) {
        logger.warn(`waitForConfirmation: GraphQL error on poll #${pollCount}`, { errors: json.errors });
      }

      const txs: unknown[] = json?.data?.transactions ?? [];
      if (txs.length > 0) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const tx     = txs[0] as any;
        const height = tx.block?.height as number;
        const status = tx.transactionResult?.status as string ?? 'unknown';
        return { blockHeight: height, status };
      }
    } catch (e) {
      logger.warn(`waitForConfirmation: poll #${pollCount} error`, { error: String(e) });
    }

    if (pollCount % 5 === 0) {
      logger.info(`wait confirmed: still waiting (${pollCount} polls)`, { txHash: txHash.slice(0, 16) + '…' });
    }
    await new Promise(r => setTimeout(r, CONFIRM_POLL_MS));
  }

  throw new Error(`transaction ${txHash} not confirmed within ${CONFIRM_TIMEOUT_MS / 1000}s`);
}
