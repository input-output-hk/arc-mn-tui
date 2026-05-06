import * as fs                                            from 'node:fs';
import * as path                                          from 'node:path';
import * as os                                            from 'node:os';
import { pathToFileURL }                                  from 'node:url';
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
import { deployContract, findDeployedContract, getPublicStates } from '@midnight-ntwrk/midnight-js-contracts';
import { CompiledContract }                               from '@midnight-ntwrk/compact-js';
import { NodeZkConfigProvider }                           from '@midnight-ntwrk/midnight-js-node-zk-config-provider';
import { httpClientProofProvider }                        from '@midnight-ntwrk/midnight-js-http-client-proof-provider';
import { indexerPublicDataProvider }                      from '@midnight-ntwrk/midnight-js-indexer-public-data-provider';
import { levelPrivateStateProvider }                      from '@midnight-ntwrk/midnight-js-level-private-state-provider';
import type { NetworkName }                               from './network.js';
import type { NetworkConfig }                             from './network.js';
import { toWsUrl }                                        from './network.js';
import { logger }                                         from './logger.js';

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

export interface RegisteredUtxo {
  value:      bigint;
  intentHash: string;
  outputNo:   number;
  owner:      string;
  ctime:      Date;
}

/** A NIGHT UTXO (from any wallet) that is contributing DUST to this wallet. */
export interface DustContributor {
  /** Raw NIGHT value (÷ 10^6 for display). */
  value: bigint;
  /** When the dust coin was created (= when the backing NIGHT was registered). */
  ctime: Date;
  /** When the backing NIGHT UTXO was spent, if applicable. */
  dtime: Date | undefined;
}

export interface DustGeneration {
  /** Raw NIGHT units backing DUST generation (÷ 10^6 = displayed NIGHT). */
  designated: bigint;
  /** Raw DUST generated per day (÷ 10^15 = displayed DUST/day). */
  ratePerDay: bigint;
  /** Raw DUST maximum cap across all registered UTXOs (÷ 10^15 = displayed DUST). */
  limit:      bigint;
  /** Latest maxCapReachedAt across all registered UTXOs. */
  fillTime:   Date;
  /** Number of active dust contributor coins. */
  numUtxos:   number;
}

export interface WalletBalances {
  /** NIGHT token ID is 64 zero hex chars; other tokens keyed by their token ID. */
  shielded:               Record<string, bigint>;
  unshielded:             Record<string, bigint>;
  dust:                   bigint;
  dustGeneration:         DustGeneration | null;
  /** Number of unshielded NIGHT UTXOs not yet registered for DUST generation. */
  unregisteredNightUtxos: number;
  /** Number of unshielded NIGHT UTXOs currently registered for DUST generation. */
  registeredNightUtxos:   number;
  registeredUtxoList:     RegisteredUtxo[];
  /** All NIGHT UTXOs (from any wallet) whose DUST accrues to this wallet. */
  dustContributorList:    DustContributor[];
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
  levelDb?:   string;  // Base dir for LevelDB private state (buildContractProviders appends /{network}/{encKey[:16]})
  syncState?: string;  // Directory for serialised shielded/unshielded/dust state (files: *.dat)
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
// Progress callback — used by TUI to drive stage indicators
// ---------------------------------------------------------------------------

export type TxProgressStage    = 'building' | 'proving' | 'submitting';
export type TxProgressCallback = (stage: TxProgressStage) => void;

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

/** Yield the event loop so stdin events and Ink renders can proceed. */
function yieldToEventLoop(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve));
}

function formatNight(balances: Record<string, bigint>): string {
  const raw = balances[NIGHT_TOKEN_ID] ?? 0n;
  const major = raw / 1_000_000n;
  const minor = raw % 1_000_000n;
  return `${major}.${String(minor).padStart(6, '0')} NIGHT`;
}

// ---------------------------------------------------------------------------
// Refresh balances from a live facade (called when wallet is already synced)
// ---------------------------------------------------------------------------

export async function refreshSync(instance: WalletInstance): Promise<void> {
  if (!instance.facade)
    throw new Error(`wallet "${instance.name}": no active facade — call startAndSync first`);

  logger.info(`wait: re-syncing "${instance.name}"`);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const state = await Rx.firstValueFrom(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (instance.facade.state() as Rx.Observable<any>).pipe(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      Rx.filter((s: any) => s.isSynced === true),
    ),
  );

  const registeredUtxoList = extractRegisteredUtxos(state);
  instance.balances = {
    shielded:               state.shielded.balances   as Record<string, bigint>,
    unshielded:             state.unshielded.balances as Record<string, bigint>,
    dust:                   state.dust.balance(new Date()) as bigint,
    dustGeneration:         extractDustGeneration(state),
    unregisteredNightUtxos: extractUnregisteredNightCount(state),
    registeredNightUtxos:   registeredUtxoList.length,
    registeredUtxoList,
    dustContributorList:    extractDustContributors(state),
  };

  logger.info(`wait: "${instance.name}" re-synced`, {
    shielded:   formatNight(instance.balances.shielded),
    unshielded: formatNight(instance.balances.unshielded),
  });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function extractRegisteredUtxos(state: any): RegisteredUtxo[] {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return ((state.unshielded?.availableCoins ?? []) as any[])
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .filter((c: any) => c.utxo?.type === NIGHT_TOKEN_ID && c.meta?.registeredForDustGeneration === true)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .map((c: any) => ({
      value:      c.utxo.value      as bigint,
      intentHash: c.utxo.intentHash as string,
      outputNo:   c.utxo.outputNo   as number,
      owner:      c.utxo.owner      as string,
      ctime:      c.meta.ctime      as Date,
    }));
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function extractDustContributors(state: any): DustContributor[] {
  const nightRatio = ledger.LedgerParameters.initialParameters().dust.nightDustRatio as bigint;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return ((state.dust?.availableCoinsWithFullInfo(new Date()) ?? []) as any[])
    // Coins with maxCap=0 have had their backing NIGHT spent with no generation capacity.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .filter((coin: any) => (coin.maxCap as bigint) > 0n)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .map((coin: any) => ({
      // Back-compute NIGHT amount: maxCap = nightValue * nightDustRatio
      value: nightRatio > 0n ? (coin.maxCap as bigint) / nightRatio : 0n,
      ctime: coin.token.ctime as Date,
      dtime: coin.dtime       as Date | undefined,
    }));
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function extractDustGeneration(state: any): DustGeneration | null {
  const nightRatio = ledger.LedgerParameters.initialParameters().dust.nightDustRatio as bigint;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const coins = ((state.dust?.availableCoinsWithFullInfo(new Date()) ?? []) as any[])
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .filter((coin: any) => (coin.maxCap as bigint) > 0n);
  if (coins.length === 0) return null;
  let limitRaw   = 0n;
  let ratePerDay = 0n;
  let fillTime   = new Date(0);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  for (const coin of coins as any[]) {
    limitRaw   += coin.maxCap as bigint;
    ratePerDay += (coin.rate as bigint) * 86_400n;
    const cap = coin.maxCapReachedAt as Date;
    if (cap > fillTime) fillTime = cap;
  }
  return {
    designated: nightRatio > 0n ? limitRaw / nightRatio : 0n,
    ratePerDay,
    limit:    limitRaw,
    fillTime,
    numUtxos: coins.length,
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function extractUnregisteredNightCount(state: any): number {
  const NIGHT = NIGHT_TOKEN_ID;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return ((state.unshielded?.availableCoins ?? []) as any[])
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .filter((c: any) => c.utxo?.type === NIGHT && !c.meta?.registeredForDustGeneration).length;
}

export async function startAndSync(
  instance:          WalletInstance,
  network:           NetworkConfig,
  onRestoreComplete?: () => void,
): Promise<void> {
  // Stop any previously running facade before creating a new one.
  if (instance.facade) {
    try { await (instance.facade as any).stop(); } catch { /* ignore */ }
    instance.facade   = null;
    instance.synced   = false;
    instance.balances = null;
  }

  const { shieldedSecretKeys, dustSecretKey, nightExternalKey, keystoreCache } = instance.keys;
  const { syncState: stateDir } = instance.cachePaths;

  setNetworkId(network.name);

  // Auto-derive sync-state cache path if not explicitly configured.
  // Uses the same base directory and layout as the TUI (walletCache.ts):
  //   {XDG_CACHE_HOME|~/.cache}/mn-tui/sync-state/{network}/{address}/
  // This means a wallet synced in the TUI is immediately fast in the DSL,
  // and vice-versa — both tools share the same persisted state files.
  if (!instance.cachePaths.syncState) {
    const cacheBase = process.env['XDG_CACHE_HOME'] ?? path.join(os.homedir(), '.cache');
    const addrs = computeAddresses(instance, network.name);
    instance.cachePaths.syncState = path.join(
      cacheBase, 'mn-tui', 'sync-state', network.name, addrs.unshielded,
    );
    logger.debug(`wallet "${instance.name}": auto-derived syncState cache`, {
      dir: instance.cachePaths.syncState,
    });
  }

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

  // Yield before heavy synchronous WASM work so stdin events can drain.
  await yieldToEventLoop();

  // --- Shielded wallet ---
  let restoredFromCache = false;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let shieldedWallet: any;
  if (stateDir) {
    const saved = loadSyncState(stateDir, 'shielded');
    if (saved) {
      await yieldToEventLoop();
      try {
        logger.debug(`wallet "${instance.name}": attempting shielded restore (${saved.length} chars)`);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        shieldedWallet = (ShieldedWallet as any)(walletCfg).restore(saved);
        restoredFromCache = true;
      } catch (e) {
        logger.warn(`wallet "${instance.name}": shielded state restore failed, evicting cache`, { error: String(e) });
        evictSyncState(stateDir, 'shielded');
      }
    }
  }
  if (!shieldedWallet) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    shieldedWallet = (ShieldedWallet as any)(walletCfg).startWithSecretKeys(shieldedSecretKeys);
  }

  // --- Unshielded wallet ---
  const unshieldedCfg = {
    networkId:               network.name,
    indexerClientConnection: walletCfg.indexerClientConnection,
    txHistoryStorage:        new InMemoryTransactionHistoryStorage(),
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let unshieldedWallet: any;
  if (stateDir) {
    const saved = loadSyncState(stateDir, 'unshielded');
    if (saved) {
      await yieldToEventLoop();
      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        unshieldedWallet = (UnshieldedWallet as any)(unshieldedCfg).restore(saved);
      } catch (e) {
        logger.warn(`wallet "${instance.name}": unshielded state restore failed, evicting cache`, { error: String(e) });
        evictSyncState(stateDir, 'unshielded');
      }
    }
  }
  if (!unshieldedWallet) {
    const ks = keystoreCache.get(network.name);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    unshieldedWallet = (UnshieldedWallet as any)(unshieldedCfg).startWithPublicKey(PublicKey.fromKeyStore(ks));
  }

  // --- Dust wallet ---
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const dustCfg: any = {
    networkId:               network.name,
    costParameters:          DUST_COST_PARAMETERS,
    indexerClientConnection: walletCfg.indexerClientConnection,
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let dustWallet: any;
  if (stateDir) {
    const saved = loadSyncState(stateDir, 'dust');
    if (saved) {
      await yieldToEventLoop();
      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        dustWallet = (DustWallet as any)(dustCfg).restore(saved);
      } catch (e) {
        logger.warn(`wallet "${instance.name}": dust state restore failed, evicting cache`, { error: String(e) });
        evictSyncState(stateDir, 'dust');
      }
    }
  }
  if (!dustWallet) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    dustWallet = (DustWallet as any)(dustCfg).startWithSecretKey(
      dustSecretKey, ledger.LedgerParameters.initialParameters().dust);
  }

  if (restoredFromCache)
    logger.info(`wallet "${instance.name}": sync state restored from cache (${stateDir})`);

  // All synchronous WASM restore() calls are complete. Yield one final time
  // so any stdin events that arrived during the blocking restores can drain,
  // then notify the caller that the event loop is free again.
  await yieldToEventLoop();
  onRestoreComplete?.();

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

  // Wait for first synced emission.
  let emissionCount = 0;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let state: any;
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    state = await Rx.firstValueFrom(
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
  } catch (e) {
    logger.error(`wallet "${instance.name}": sync failed`, { error: e instanceof Error ? e.message : String(e) });
    try { await (instance.facade as any).stop(); } catch { /* ignore */ }
    instance.facade = null;
    throw e;
  }

  instance.synced = true;
  const registeredUtxoList = extractRegisteredUtxos(state);
  instance.balances = {
    shielded:               state.shielded.balances   as Record<string, bigint>,
    unshielded:             state.unshielded.balances as Record<string, bigint>,
    dust:                   state.dust.balance(new Date()) as bigint,
    dustGeneration:         extractDustGeneration(state),
    unregisteredNightUtxos: extractUnregisteredNightCount(state),
    registeredNightUtxos:   registeredUtxoList.length,
    registeredUtxoList,
    dustContributorList:    extractDustContributors(state),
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
  instance:    WalletInstance,
  network:     NetworkConfig,
  requests:    SendRequest[],
  onProgress?: TxProgressCallback,
): Promise<string> {
  if (!instance.facade) {
    logger.info(`wallet "${instance.name}": auto-syncing before send`);
    await startAndSync(instance, network);
  }

  const { shieldedSecretKeys, dustSecretKey, keystoreCache } = instance.keys;
  const ks = keystoreCache.get(network.name);
  if (!ks) throw new Error(`wallet "${instance.name}": no keystore for network ${network.name}`);

  setNetworkId(network.name);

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
  onProgress?.('building');
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const recipe = await (instance.facade as any).transferTransaction(
    transfers,
    { shieldedSecretKeys, dustSecretKey },
    { ttl },
  );

  logger.info(`wallet "${instance.name}": proving transaction`);
  onProgress?.('proving');
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const signed = await (instance.facade as any).signRecipe(
    recipe,
    (payload: Uint8Array) => ks.signData(payload),
  );

  logger.info(`wallet "${instance.name}": submitting transaction`);
  onProgress?.('submitting');
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const finalized = await (instance.facade as any).finalizeRecipe(signed);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const txHash    = await (instance.facade as any).submitTransaction(finalized) as string;

  logger.info(`wallet "${instance.name}": transaction submitted`, { txHash });
  return txHash;
}

// ---------------------------------------------------------------------------
// Designate / dedesignate NIGHT UTXOs for DUST generation
// ---------------------------------------------------------------------------

export async function designateForDust(
  instance:    WalletInstance,
  network:     NetworkConfig,
  receiver?:   string,
  onProgress?: TxProgressCallback,
): Promise<string | null> {
  if (!instance.facade) {
    logger.info(`wallet "${instance.name}": auto-syncing before designate`);
    await startAndSync(instance, network);
  }

  const ks = instance.keys.keystoreCache.get(network.name);
  if (!ks) throw new Error(`wallet "${instance.name}": no keystore for network ${network.name}`);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const state: any = await Rx.firstValueFrom(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (instance.facade.state() as Rx.Observable<any>).pipe(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      Rx.filter((s: any) => s.isSynced === true),
    ),
  );

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const utxos: any[] = (state.unshielded?.availableCoins ?? [])
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .filter((c: any) => c.utxo?.type === NIGHT_TOKEN_ID && !c.meta?.registeredForDustGeneration);

  if (utxos.length === 0) {
    logger.info(`wallet "${instance.name}": all NIGHT UTXOs already designated — skipping`);
    return null;
  }

  logger.info(`wallet "${instance.name}": designating ${utxos.length} UTXO(s) for DUST generation`);
  onProgress?.('building');

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let dustReceiver: any;
  if (receiver) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    try { dustReceiver = (MidnightBech32m as any).parse(receiver).decode(DustAddress, network.name); }
    catch { /* invalid bech32 — let the SDK use its own address */ }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const recipe = await (instance.facade as any).registerNightUtxosForDustGeneration(
    utxos,
    ks.getPublicKey(),
    (payload: Uint8Array) => ks.signData(payload),
    dustReceiver,
  );

  // Registration is self-contained and already proven — finalise directly.
  onProgress?.('submitting');
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const finalized = await (instance.facade as any).finalizeRecipe(recipe);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const txHash = await (instance.facade as any).submitTransaction(finalized) as string;

  logger.info(`wallet "${instance.name}": designation submitted`, { txHash });
  return txHash;
}

export async function dedesignateFromDust(
  instance:    WalletInstance,
  network:     NetworkConfig,
  onProgress?: TxProgressCallback,
): Promise<string> {
  if (!instance.facade) {
    logger.info(`wallet "${instance.name}": auto-syncing before dedesignate`);
    await startAndSync(instance, network);
  }

  const { shieldedSecretKeys, dustSecretKey, keystoreCache } = instance.keys;
  const ks = keystoreCache.get(network.name);
  if (!ks) throw new Error(`wallet "${instance.name}": no keystore for network ${network.name}`);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const state: any = await Rx.firstValueFrom(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (instance.facade.state() as Rx.Observable<any>).pipe(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      Rx.filter((s: any) => s.isSynced === true),
    ),
  );

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const utxos: any[] = (state.unshielded?.availableCoins ?? [])
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .filter((c: any) => c.meta?.registeredForDustGeneration === true);

  if (utxos.length === 0)
    throw new Error(`wallet "${instance.name}": no registered NIGHT UTXOs — nothing to dedesignate`);

  logger.info(`wallet "${instance.name}": dedesignating ${utxos.length} UTXO(s) from DUST generation`);
  onProgress?.('building');

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const recipe = await (instance.facade as any).deregisterFromDustGeneration(
    utxos,
    ks.getPublicKey(),
    (payload: Uint8Array) => ks.signData(payload),
  );

  // Deregistration is NOT self-financed — balance to add a DUST fee payment.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const balancedRecipe = await (instance.facade as any).balanceUnprovenTransaction(
    recipe.transaction,
    { shieldedSecretKeys, dustSecretKey },
    { ttl: new Date(Date.now() + 30 * 60_000) },
  );

  onProgress?.('submitting');
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const finalized = await (instance.facade as any).finalizeRecipe(balancedRecipe);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const txHash = await (instance.facade as any).submitTransaction(finalized) as string;

  logger.info(`wallet "${instance.name}": dedesignation submitted`, { txHash });
  return txHash;
}

// ---------------------------------------------------------------------------
// Contract operations — deploy, mint, query
// ---------------------------------------------------------------------------

/** Call fn up to `attempts` times, waiting `delayMs` between failures. */
async function withRetry<T>(
  fn:       () => Promise<T>,
  attempts: number,
  delayMs:  number,
  context:  string,
): Promise<T> {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (attempt === attempts) throw e;
      logger.warn(`${context}: attempt ${attempt} failed — retrying in ${delayMs / 1000}s`, {
        error: e instanceof Error ? e.message : String(e),
      });
      await new Promise(r => setTimeout(r, delayMs));
    }
  }
  throw new Error('unreachable');
}

const TX_RETRY_ATTEMPTS = 2;
const TX_RETRY_DELAY_MS = 10_000;

/** Sign any unshielded transaction intents embedded in a balanced recipe. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function signTransactionIntents(tx: any, signFn: (p: Uint8Array) => any, proofMarker: 'proof' | 'pre-proof'): void {
  if (!tx.intents || tx.intents.size === 0) return;
  for (const segment of tx.intents.keys()) {
    const intent = tx.intents.get(segment);
    if (!intent) continue;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const cloned = (ledger as any).Intent.deserialize(
      'signature', proofMarker, 'pre-binding', intent.serialize());
    const signature = signFn(cloned.signatureData(segment));
    if (cloned.fallibleUnshieldedOffer) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const sigs = cloned.fallibleUnshieldedOffer.inputs.map((_: any, i: number) =>
        cloned.fallibleUnshieldedOffer.signatures.at(i) ?? signature);
      cloned.fallibleUnshieldedOffer = cloned.fallibleUnshieldedOffer.addSignatures(sigs);
    }
    if (cloned.guaranteedUnshieldedOffer) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const sigs = cloned.guaranteedUnshieldedOffer.inputs.map((_: any, i: number) =>
        cloned.guaranteedUnshieldedOffer.signatures.at(i) ?? signature);
      cloned.guaranteedUnshieldedOffer = cloned.guaranteedUnshieldedOffer.addSignatures(sigs);
    }
    tx.intents.set(segment, cloned);
  }
}

/** Build the walletProvider adapter that deployContract / findDeployedContract expect. */
async function buildWalletProvider(
  instance: WalletInstance,
  network:  NetworkConfig,
// eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<{ walletProvider: any; coinPublicKey: string; encPublicKey: string }> {
  if (!instance.facade) {
    logger.info(`wallet "${instance.name}": auto-syncing before contract operation`);
    await startAndSync(instance, network);
  }

  const { shieldedSecretKeys, dustSecretKey, keystoreCache } = instance.keys;
  const ks = keystoreCache.get(network.name);
  if (!ks) throw new Error(`wallet "${instance.name}": no keystore for network ${network.name}`);

  const f = instance.facade;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const state = await Rx.firstValueFrom(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (f.state() as Rx.Observable<any>).pipe(Rx.filter((s: any) => s.isSynced === true)));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const coinPublicKey = (state as any).shielded.coinPublicKey.toHexString() as string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const encPublicKey  = (state as any).shielded.encryptionPublicKey.toHexString() as string;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const walletProvider: any = {
    getCoinPublicKey:       () => coinPublicKey,
    getEncryptionPublicKey: () => encPublicKey,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async balanceTx(tx: any, ttl?: Date) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const recipe = await (f as any).balanceUnboundTransaction(
        tx,
        { shieldedSecretKeys, dustSecretKey },
        { ttl: ttl ?? new Date(Date.now() + 30 * 60_000) },
      );
      const signFn = (payload: Uint8Array) => ks.signData(payload);
      signTransactionIntents(recipe.baseTransaction, signFn, 'proof');
      if (recipe.balancingTransaction) {
        signTransactionIntents(recipe.balancingTransaction, signFn, 'pre-proof');
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return (f as any).finalizeRecipe(recipe);
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    submitTx: (tx: any) => (f as any).submitTransaction(tx),
  };

  return { walletProvider, coinPublicKey, encPublicKey };
}

/** Build the providers bundle used by deployContract / findDeployedContract. */
function buildContractProviders(
  instance:       WalletInstance,
  network:        NetworkConfig,
  absManaged:     string,
  contractName:   string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  walletProvider: any,
  encPublicKey:   string,
// eslint-disable-next-line @typescript-eslint/no-explicit-any
): any {
  const unshieldedAddr = computeAddresses(instance, network.name).unshielded;
  const levelDbDir     = instance.cachePaths.levelDb
    ? path.join(instance.cachePaths.levelDb, network.name, encPublicKey.slice(0, 16))
    : path.join(DEFAULT_CACHE_DIR, 'level-db', network.name, encPublicKey.slice(0, 16));

  const indexerHttpUrl = network.indexerUrl;
  const indexerWsUrl   = toWsUrl(indexerHttpUrl) + '/ws';
  const zkCfgProvider  = new NodeZkConfigProvider(absManaged);

  return {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    privateStateProvider: (levelPrivateStateProvider as any)({
      midnightDbName:                 levelDbDir,
      privateStateStoreName:          contractName + '-state',
      privateStoragePasswordProvider: () => unshieldedAddr,
      accountId:                      unshieldedAddr,
    }),
    publicDataProvider: indexerPublicDataProvider(indexerHttpUrl, indexerWsUrl),
    zkConfigProvider:   zkCfgProvider,
    proofProvider:      httpClientProofProvider(network.proofServerUrl, zkCfgProvider),
    walletProvider,
    midnightProvider:   walletProvider,
  };
}

/** Deploy any compiled Compact contract from its managed/ directory.
 *  Returns the deployed contract address (hex string). */
export async function deployManagedContract(
  instance:    WalletInstance,
  network:     NetworkConfig,
  managed:     string,
  witnesses?:  string,
  onProgress?: TxProgressCallback,
): Promise<string> {
  const absManaged  = expandPath(managed);
  const contractJs  = path.join(absManaged, 'contract', 'index.js');
  if (!fs.existsSync(contractJs))
    throw new Error(`deploy: no compiled contract at ${contractJs}`);

  const contractName = path.basename(absManaged);

  onProgress?.('building');
  const { walletProvider, coinPublicKey, encPublicKey } = await buildWalletProvider(instance, network);
  const providers = buildContractProviders(instance, network, absManaged, contractName, walletProvider, encPublicKey);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const contractModule: any = await import(pathToFileURL(contractJs).href);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let compiledContract: any;

  if (witnesses) {
    const absWitnesses = expandPath(witnesses);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const witMod: any  = await import(pathToFileURL(absWitnesses).href);
    const witnessesFn  = witMod.default(walletProvider);
    compiledContract = (CompiledContract.make(contractName, contractModule.Contract) as unknown as {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      pipe: (...fns: any[]) => any
    }).pipe(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (CompiledContract as any).withWitnesses(witnessesFn),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (CompiledContract as any).withCompiledFileAssets(absManaged),
    );
  } else {
    compiledContract = (CompiledContract.make(contractName, contractModule.Contract) as unknown as {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      pipe: (...fns: any[]) => any
    }).pipe(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (CompiledContract as any).withVacantWitnesses,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (CompiledContract as any).withCompiledFileAssets(absManaged),
    );
  }

  logger.info(`deploy: deploying "${contractName}" on ${network.name}`, {
    managed:  absManaged,
    indexer:  network.indexerUrl,
    proof:    network.proofServerUrl,
  });

  onProgress?.('proving');
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const deployed: any = await withRetry(
    () => (deployContract as any)(providers, {
      compiledContract,
      privateStateId:      contractName + 'State',
      initialPrivateState: {},
    }),
    TX_RETRY_ATTEMPTS, TX_RETRY_DELAY_MS,
    `deploy "${contractName}"`,
  );
  void coinPublicKey;

  const contractAddress: string = deployed.deployTxData.public.contractAddress;
  logger.info(`deploy: "${contractName}" deployed`, { contractAddress, network: network.name });
  return contractAddress;
}

export interface MintResult {
  txHash:    string;
  tokenType: string;
}

/** Mint fungible tokens into the shielded pool. */
export async function mintShieldedTokens(
  instance:        WalletInstance,
  network:         NetworkConfig,
  contractAddress: string,
  managed:         string,
  amount:          bigint,
  onProgress?:     TxProgressCallback,
): Promise<MintResult> {
  const cleanAddr  = contractAddress.replace(/^0x/i, '');
  const absManaged = expandPath(managed);
  const contractJs = path.join(absManaged, 'contract', 'index.js');
  if (!fs.existsSync(contractJs))
    throw new Error(`mint: no compiled contract at ${contractJs}`);

  onProgress?.('building');
  const { walletProvider, coinPublicKey, encPublicKey } = await buildWalletProvider(instance, network);
  const providers = buildContractProviders(instance, network, absManaged, 'fungible-token', walletProvider, encPublicKey);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const contractModule: any = await import(pathToFileURL(contractJs).href);

  const tokenIdBytes = new Uint8Array(32);
  tokenIdBytes.set(Buffer.from(cleanAddr, 'hex').subarray(0, 32));
  const coinBytes = new Uint8Array(32);
  coinBytes.set(Buffer.from(coinPublicKey.replace(/^0x/, ''), 'hex').subarray(0, 32));

  const compiledContract = (CompiledContract.make('fungible-token', contractModule.Contract) as unknown as {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    pipe: (...fns: any[]) => any
  }).pipe(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (CompiledContract as any).withWitnesses({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      get_user_shielded_address: (context: any) => [context.privateState, { bytes: coinBytes }],
    }),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (CompiledContract as any).withCompiledFileAssets(absManaged),
  );

  logger.info(`mint: minting ${amount} shielded tokens from contract ${cleanAddr}`, {
    network: network.name, indexer: network.indexerUrl, proof: network.proofServerUrl,
  });

  onProgress?.('proving');
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const contract: any = await (findDeployedContract as any)(providers, {
    contractAddress: cleanAddr,
    compiledContract,
    privateStateId:      'fungibleTokenState',
    initialPrivateState: {},
  });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const result: any = await withRetry(
    () => contract.callTx.mint(amount, tokenIdBytes),
    TX_RETRY_ATTEMPTS, TX_RETRY_DELAY_MS,
    `mint shielded from ${cleanAddr}`,
  );
  const txHash    = result.public.txId as string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const tokenType = (result.private.newCoins[0] as any)?.type as string ?? '';

  logger.info(`mint: minted ${amount} shielded tokens`, { txHash, tokenType, contract: cleanAddr });
  return { txHash, tokenType };
}

/** Mint fungible tokens into the unshielded pool. */
export async function mintUnshieldedTokens(
  instance:        WalletInstance,
  network:         NetworkConfig,
  contractAddress: string,
  managed:         string,
  amount:          bigint,
  onProgress?:     TxProgressCallback,
): Promise<string> {
  const cleanAddr      = contractAddress.replace(/^0x/i, '');
  const absManaged     = expandPath(managed);
  const contractJs     = path.join(absManaged, 'contract', 'index.js');
  if (!fs.existsSync(contractJs))
    throw new Error(`mint: no compiled contract at ${contractJs}`);

  onProgress?.('building');
  const unshieldedAddr = computeAddresses(instance, network.name).unshielded;
  const { walletProvider, coinPublicKey, encPublicKey } = await buildWalletProvider(instance, network);
  const providers = buildContractProviders(instance, network, absManaged, 'fungible-token', walletProvider, encPublicKey);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const contractModule: any = await import(pathToFileURL(contractJs).href);

  const tokenIdBytes = new Uint8Array(32);
  tokenIdBytes.set(Buffer.from(cleanAddr, 'hex').subarray(0, 32));
  const coinBytes = new Uint8Array(32);
  coinBytes.set(Buffer.from(coinPublicKey.replace(/^0x/, ''), 'hex').subarray(0, 32));

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const parsedAddr     = (MidnightBech32m as any).parse(unshieldedAddr).decode(UnshieldedAddress, network.name);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const recipientBytes = (ledger as any).encodeUserAddress(parsedAddr.hexString);
  const recipientBuf   = new Uint8Array(32);
  recipientBuf.set(recipientBytes.subarray(0, 32));

  const compiledContract = (CompiledContract.make('fungible-token', contractModule.Contract) as unknown as {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    pipe: (...fns: any[]) => any
  }).pipe(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (CompiledContract as any).withWitnesses({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      get_user_shielded_address: (context: any) => [context.privateState, { bytes: coinBytes }],
    }),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (CompiledContract as any).withCompiledFileAssets(absManaged),
  );

  logger.info(`mint: minting ${amount} unshielded tokens from contract ${cleanAddr}`, {
    recipient: unshieldedAddr, network: network.name,
    indexer:   network.indexerUrl, proof: network.proofServerUrl,
  });

  onProgress?.('proving');
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const contract: any = await (findDeployedContract as any)(providers, {
    contractAddress: cleanAddr,
    compiledContract,
    privateStateId:      'fungibleTokenState',
    initialPrivateState: {},
  });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const result: any = await withRetry(
    () => contract.callTx.mint_unshielded(amount, tokenIdBytes, recipientBuf),
    TX_RETRY_ATTEMPTS, TX_RETRY_DELAY_MS,
    `mint unshielded from ${cleanAddr}`,
  );
  const txHash = result.public.txId as string;

  logger.info(`mint: minted ${amount} unshielded tokens`, { txHash, contract: cleanAddr, recipient: unshieldedAddr });
  return txHash;
}

/** Serialise contract state for display. */
function serializeContractState(v: unknown): unknown {
  if (v === null || v === undefined) return v;
  if (typeof v === 'bigint') return v.toString();
  if (v instanceof Uint8Array) return '0x' + Buffer.from(v).toString('hex');
  if (v instanceof Map) return serializeContractState(Object.fromEntries(v.entries()));
  if (v instanceof Set) return serializeContractState([...v]);
  if (Array.isArray(v)) return v.map(serializeContractState);
  if (typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>))
      out[k] = serializeContractState(val);
    return out;
  }
  return v;
}

/** Query the public ledger state of a deployed contract. */
export async function queryContractState(
  contractAddress: string,
  network:         NetworkConfig,
  managed?:        string,
): Promise<unknown> {
  const cleanAddr      = contractAddress.replace(/^0x/i, '');
  const indexerHttpUrl = network.indexerUrl;
  const indexerWsUrl   = toWsUrl(indexerHttpUrl) + '/ws';
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const provider       = indexerPublicDataProvider(indexerHttpUrl, indexerWsUrl) as any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { contractState } = await (getPublicStates as any)(provider, cleanAddr) as any;

  if (managed) {
    const absManaged = expandPath(managed);
    const contractJs = path.join(absManaged, 'contract', 'index.js');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const mod: any = await import(pathToFileURL(contractJs).href);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return serializeContractState((mod.ledger as any)(contractState.data));
  } else {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const charged = (contractState as any)?.data;
    if (!charged) return null;
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const stateValue = (charged as any).state;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const encoded   = (stateValue as any).encode();
      return serializeContractState(encoded);
    } catch (e) {
      throw new Error(`contract: failed to serialise raw state: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Execute an arbitrary GraphQL query against the indexer
// ---------------------------------------------------------------------------

export interface GraphqlResponse {
  data:    unknown;
  errors?: unknown[];
}

export async function runGraphql(
  indexerUrl: string,
  query:      string,
  variables?: Record<string, unknown>,
): Promise<GraphqlResponse> {
  const body = JSON.stringify(variables ? { query, variables } : { query });
  const resp = await fetch(indexerUrl, {
    method:  'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
  });
  const text = await resp.text();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return JSON.parse(text) as any;
}

// ---------------------------------------------------------------------------
// Poll until DUST balance >= threshold
// ---------------------------------------------------------------------------

const DUST_DECIMALS = 15;

export function parseDustAmount(amount: string): bigint {
  const trimmed = amount.trim();
  const dotIdx  = trimmed.indexOf('.');
  if (dotIdx === -1) {
    return BigInt(trimmed) * (10n ** BigInt(DUST_DECIMALS));
  }
  const intPart  = trimmed.slice(0, dotIdx)  || '0';
  const fracPart = trimmed.slice(dotIdx + 1).padEnd(DUST_DECIMALS, '0').slice(0, DUST_DECIMALS);
  return BigInt(intPart) * (10n ** BigInt(DUST_DECIMALS)) + BigInt(fracPart);
}

function formatDust(raw: bigint): string {
  const scale = 10n ** BigInt(DUST_DECIMALS);
  const major = raw / scale;
  const minor = raw % scale;
  return `${major}.${String(minor).padStart(DUST_DECIMALS, '0')} DUST`;
}

export async function waitForDustBalance(
  instance:  WalletInstance,
  network:   NetworkConfig,
  threshold: bigint,
  timeoutMs: number = 10 * 60 * 1000,
): Promise<void> {
  if (!instance.facade) {
    logger.info(`wallet "${instance.name}": auto-syncing before wait dust`);
    await startAndSync(instance, network);
  }

  logger.info(`wait: polling DUST balance for "${instance.name}" (target >= ${formatDust(threshold)})`);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const state = await Rx.firstValueFrom(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (instance.facade.state() as Rx.Observable<any>).pipe(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      Rx.filter((s: any) => {
        if (!s.isSynced) return false;
        const balance = s.dust.balance(new Date()) as bigint;
        logger.debug(`wait dust: "${instance.name}" balance = ${formatDust(balance)}`);
        return balance >= threshold;
      }),
      Rx.timeout(timeoutMs),
    ),
  );

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const balance = (state as any).dust.balance(new Date()) as bigint;

  const registeredUtxoList = extractRegisteredUtxos(state as any); // eslint-disable-line @typescript-eslint/no-explicit-any
  instance.balances = {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    shielded:               (state as any).shielded.balances   as Record<string, bigint>,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    unshielded:             (state as any).unshielded.balances as Record<string, bigint>,
    dust:                   balance,
    dustGeneration:         extractDustGeneration(state as any), // eslint-disable-line @typescript-eslint/no-explicit-any
    unregisteredNightUtxos: extractUnregisteredNightCount(state as any), // eslint-disable-line @typescript-eslint/no-explicit-any
    registeredNightUtxos:   registeredUtxoList.length,
    registeredUtxoList,
    dustContributorList:    extractDustContributors(state as any), // eslint-disable-line @typescript-eslint/no-explicit-any
  };

  logger.info(`wait: "${instance.name}" DUST balance reached threshold`, {
    balance:   formatDust(balance),
    threshold: formatDust(threshold),
  });
}

// ---------------------------------------------------------------------------
// Generate a fresh BIP39 wallet (24 words / 256-bit entropy)
// ---------------------------------------------------------------------------

export async function generateWallet(name: string): Promise<WalletInstance> {
  const mnemonic = bip39.generateMnemonic(256);
  logger.info(`new-wallet: generated mnemonic for "${name}"`, { mnemonic });
  return deriveKeys(name, mnemonic);
}

// ---------------------------------------------------------------------------
// Query chain tip via indexer GraphQL
// ---------------------------------------------------------------------------

const CHAIN_TIP_QUERY = `{ block { height } }`;

export async function queryChainTip(
  indexerUrl: string,
): Promise<{ height: number | null; raw: unknown }> {
  const resp = await fetch(indexerUrl, {
    method:  'POST',
    headers: { 'Content-Type': 'application/json' },
    body:    JSON.stringify({ query: CHAIN_TIP_QUERY }),
  });
  const text = await resp.text();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const json = JSON.parse(text) as any;
  if (json?.errors) logger.warn('chain-tip: GraphQL errors', { errors: json.errors });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const height = (json?.data?.block?.height as number | undefined) ?? null;
  return { height, raw: json?.data };
}

// ---------------------------------------------------------------------------
// Query transaction info via indexer GraphQL
// ---------------------------------------------------------------------------

const TX_INFO_QUERY = `
  query TX_INFO($offset: TransactionOffset!) {
    transactions(offset: $offset) {
      hash
      block {
        height
      }
      ... on RegularTransaction {
        transactionResult { status }
      }
    }
  }
`;

export interface TxInfoResult {
  hash:        string;
  blockHeight: number | null;
  status:      string;
}

export async function queryTxInfo(
  txHash:     string,
  indexerUrl: string,
): Promise<TxInfoResult | null> {
  const offset = { identifier: txHash };
  const body   = JSON.stringify({ query: TX_INFO_QUERY, variables: { offset } });
  const resp   = await fetch(indexerUrl, {
    method:  'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
  });
  const text = await resp.text();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const json = JSON.parse(text) as any;
  if (json?.errors) logger.warn('tx-info: GraphQL errors', { errors: json.errors });
  const txs: unknown[] = json?.data?.transactions ?? [];
  if (txs.length === 0) return null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const tx     = txs[0] as any;
  const height = tx.block?.height as number | null ?? null;
  const status = tx.transactionResult?.status as string ?? 'unknown';
  return { hash: tx.hash as string ?? txHash, blockHeight: height, status };
}

// ---------------------------------------------------------------------------
// Inspect a compiled Compact contract
// ---------------------------------------------------------------------------

export interface ContractInspectResult {
  contractName: string;
  entryPoints:  string[];
  zkKeyFiles:   string[];
  hasLedger:    boolean;
}

export async function inspectContract(managed: string): Promise<ContractInspectResult> {
  const absManaged = expandPath(managed);
  const contractJs = path.join(absManaged, 'contract', 'index.js');
  if (!fs.existsSync(contractJs))
    throw new Error(`inspect-contract: no compiled contract at ${contractJs}`);

  const contractName = path.basename(absManaged);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const mod: any = await import(pathToFileURL(contractJs).href);

  const entryPoints: string[] = [];
  if (mod.Contract) {
    const proto = Object.getOwnPropertyNames(mod.Contract.prototype ?? {});
    entryPoints.push(...proto.filter(m => m !== 'constructor'));
    if (entryPoints.length === 0) {
      entryPoints.push(...Object.getOwnPropertyNames(mod.Contract)
        .filter(m => !['length', 'name', 'prototype'].includes(m)));
    }
  }

  const zkKeyFiles: string[] = [];
  try {
    const files = fs.readdirSync(absManaged);
    zkKeyFiles.push(...files.filter(f => f.endsWith('.zkir') || f.endsWith('.key') || f.endsWith('.vk')));
  } catch { /* ignore */ }

  const hasLedger = typeof mod.ledger === 'function';
  return { contractName, entryPoints, zkKeyFiles, hasLedger };
}

// ---------------------------------------------------------------------------
// Wait for transaction confirmation (indexer poll)
// ---------------------------------------------------------------------------

const CONFIRM_POLL_MS    = 3_000;
const CONFIRM_TIMEOUT_MS = 10 * 60 * 1000;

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
      const offset = { identifier: txHash };
      const body = JSON.stringify({ query: TX_CONFIRM_QUERY, variables: { offset } });
      const resp = await fetch(indexerUrl, {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
      });
      const text = await resp.text();
      logger.trace(`waitForConfirmation: poll #${pollCount} HTTP ${resp.status}`, { body: text.slice(0, 400) });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const json = JSON.parse(text) as any;
      if (json?.errors) logger.warn(`waitForConfirmation: GraphQL error on poll #${pollCount}`, { errors: json.errors });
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
    if (pollCount % 5 === 0) logger.info(`wait confirmed: still waiting (${pollCount} polls)`, { txHash });
    await new Promise(r => setTimeout(r, CONFIRM_POLL_MS));
  }

  throw new Error(`transaction ${txHash} not confirmed within ${CONFIRM_TIMEOUT_MS / 1000}s`);
}
