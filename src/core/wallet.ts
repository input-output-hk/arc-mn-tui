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

// ---------------------------------------------------------------------------
// Feature flag — set to false to disable empty-reference cache pre-seeding
// and fall back to genesis sync for all newly generated wallets.
// ---------------------------------------------------------------------------
export const EMPTY_REF_CACHE_ENABLED = true;

export interface WalletCachePaths {
  levelDb?:   string;  // Base dir for LevelDB private state (buildContractProviders appends /{network}/{encKey[:16]})
  syncState?: string;  // Directory for serialised shielded/unshielded/dust state (files: *.dat)
}

export interface WalletInstance {
  name:         string;
  /** True only for wallets created by generateWallet() — i.e. the app generated
   *  the seed phrase and the address is guaranteed to have no prior history.
   *  Always false for wallets imported from a user-supplied mnemonic. */
  isNew:        boolean;
  /** Lazy pre-seed callback set by the DSL executor (or TUI) for newly generated
   *  wallets. Called once by startAndSync before the first sync, allowing the
   *  caller to synthesise an empty-at-tip cache when a reference wallet is
   *  available. Cleared immediately after invocation to prevent re-entry. */
  preSeedFn:    (() => Promise<void>) | null;
  /** In-memory pre-seeded sub-wallet states for ephemeral wallets that have no
   *  persistent cachePaths.syncState.  Set by preSeedSyncState, consumed once
   *  by startAndSync, then cleared. */
  seedStates:   { shielded?: string; unshielded?: string; dust?: string } | null;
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
    isNew:      false,
    preSeedFn:  null,
    seedStates: null,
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

// ---------------------------------------------------------------------------
// Global concurrency limiter for startAndSync — prevents OOM when many
// wallets are launched in parallel, each scanning the full blockchain history
// for their dust sub-wallet (which cannot be pre-seeded to tip).
// At most one wallet performs its initial blockchain scan at a time.
// ---------------------------------------------------------------------------

const MAX_CONCURRENT_SYNCS = 1;
let   _syncSlotsInUse      = 0;
const _syncWaiters: Array<() => void> = [];

async function acquireSyncSlot(name: string): Promise<void> {
  if (_syncSlotsInUse < MAX_CONCURRENT_SYNCS) {
    _syncSlotsInUse++;
    return;
  }
  logger.debug(`wallet "${name}": waiting for sync slot (${_syncSlotsInUse}/${MAX_CONCURRENT_SYNCS} in use)`);
  await new Promise<void>(resolve => _syncWaiters.push(resolve));
  _syncSlotsInUse++;
}

function releaseSyncSlot(): void {
  _syncSlotsInUse = Math.max(0, _syncSlotsInUse - 1);
  const next = _syncWaiters.shift();
  if (next) next();
}

const MAX_CONCURRENT_SUBMISSIONS = 1;
let   _submitSlotsInUse          = 0;
const _submitWaiters: Array<() => void> = [];

async function acquireSubmitSlot(name: string): Promise<void> {
  if (_submitSlotsInUse < MAX_CONCURRENT_SUBMISSIONS) {
    _submitSlotsInUse++;
    return;
  }
  logger.debug(`wallet "${name}": waiting for submit slot (${_submitSlotsInUse}/${MAX_CONCURRENT_SUBMISSIONS} in use)`);
  await new Promise<void>(resolve => _submitWaiters.push(resolve));
  _submitSlotsInUse++;
}

function releaseSubmitSlot(): void {
  _submitSlotsInUse = Math.max(0, _submitSlotsInUse - 1);
  const next = _submitWaiters.shift();
  if (next) next();
}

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

  setNetworkId(network.name);

  // If a lazy pre-seed callback was registered (by the DSL executor or TUI for
  // newly generated wallets), invoke it now.  Clear it immediately to prevent
  // re-entry on subsequent startAndSync calls.
  if (instance.preSeedFn !== null) {
    const fn = instance.preSeedFn;
    instance.preSeedFn = null;
    try {
      await fn();
    } catch (e) {
      logger.warn(`wallet "${instance.name}": pre-seed failed, will sync from genesis`, { error: String(e) });
    }
  }

  // Consume in-memory seed states set by preSeedSyncState for ephemeral wallets.
  const seedStates = instance.seedStates;
  instance.seedStates = null;

  const { syncState: stateDir } = instance.cachePaths;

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
  } else if (seedStates?.shielded) {
    await yieldToEventLoop();
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      shieldedWallet = (ShieldedWallet as any)(walletCfg).restore(seedStates.shielded);
      restoredFromCache = true;
    } catch (e) {
      logger.warn(`wallet "${instance.name}": shielded in-memory seed restore failed, syncing from genesis`, { error: String(e) });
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
  } else if (seedStates?.unshielded) {
    await yieldToEventLoop();
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      unshieldedWallet = (UnshieldedWallet as any)(unshieldedCfg).restore(seedStates.unshielded);
    } catch (e) {
      logger.warn(`wallet "${instance.name}": unshielded in-memory seed restore failed, syncing from genesis`, { error: String(e) });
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
  } else if (seedStates?.dust) {
    await yieldToEventLoop();
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      dustWallet = (DustWallet as any)(dustCfg).restore(seedStates.dust);
    } catch (e) {
      logger.warn(`wallet "${instance.name}": dust in-memory seed restore failed, syncing from genesis`, { error: String(e) });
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

  // Acquire the global sync slot before starting the blockchain scan.
  // This prevents OOM when multiple new wallets are synced in parallel —
  // each dust sub-wallet must scan from genesis (~668k blocks on preprod).
  await acquireSyncSlot(instance.name);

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
    releaseSyncSlot();
    logger.error(`wallet "${instance.name}": sync failed`, { error: e instanceof Error ? e.message : String(e) });
    try { await (instance.facade as any).stop(); } catch { /* ignore */ }
    instance.facade = null;
    throw e;
  }

  // Blockchain scan complete — release the slot so the next waiting wallet can start.
  releaseSyncSlot();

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
  await acquireSubmitSlot(instance.name);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let txHash: string;
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    txHash = await withRetry<string>(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      () => (instance.facade as any).submitTransaction(finalized),
      3, 5_000,
      `wallet "${instance.name}": submit`,
    );
  } finally {
    releaseSubmitSlot();
  }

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
  await acquireSubmitSlot(instance.name);
  let txHash: string;
  try {
    txHash = await withRetry<string>(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      () => (instance.facade as any).submitTransaction(finalized),
      3, 5_000,
      `wallet "${instance.name}": designate submit`,
    );
  } finally {
    releaseSubmitSlot();
  }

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
  await acquireSubmitSlot(instance.name);
  let txHash: string;
  try {
    txHash = await withRetry<string>(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      () => (instance.facade as any).submitTransaction(finalized),
      3, 5_000,
      `wallet "${instance.name}": dedesignate submit`,
    );
  } finally {
    releaseSubmitSlot();
  }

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
    submitTx: async (tx: any) => {
      await acquireSubmitSlot(instance.name);
      try {
        return await withRetry<string>(
          () => (f as any).submitTransaction(tx),
          3, 5_000,
          `wallet "${instance.name}": contract submit`,
        );
      } finally {
        releaseSubmitSlot();
      }
    },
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
): Promise<MintResult> {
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
  // Derive the canonical token type the same way the Zswap layer does: rawTokenType(domainSep, contract).
  // The domain separator is the tokenIdBytes passed to the circuit; the result is the same type ID
  // used for both shielded and unshielded coins of this contract.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const tokenType = (ledger as any).rawTokenType(tokenIdBytes, cleanAddr) as string;

  logger.info(`mint: minted ${amount} unshielded tokens`, { txHash, tokenType, contract: cleanAddr, recipient: unshieldedAddr });
  return { txHash, tokenType };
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
// waitForNightBalance — poll until combined shielded+unshielded NIGHT >= threshold
// ---------------------------------------------------------------------------

const NIGHT_DECIMALS = 6;

export function parseNightAmount(amount: string): bigint {
  const trimmed = amount.trim();
  const dotIdx  = trimmed.indexOf('.');
  if (dotIdx === -1) {
    return BigInt(trimmed) * (10n ** BigInt(NIGHT_DECIMALS));
  }
  const intPart  = trimmed.slice(0, dotIdx)  || '0';
  const fracPart = trimmed.slice(dotIdx + 1).padEnd(NIGHT_DECIMALS, '0').slice(0, NIGHT_DECIMALS);
  return BigInt(intPart) * (10n ** BigInt(NIGHT_DECIMALS)) + BigInt(fracPart);
}

function formatNightRaw(raw: bigint): string {
  const scale = 10n ** BigInt(NIGHT_DECIMALS);
  const major = raw / scale;
  const minor = raw % scale;
  return `${major}.${String(minor).padStart(NIGHT_DECIMALS, '0')} NIGHT`;
}

export async function waitForNightBalance(
  instance:  WalletInstance,
  network:   NetworkConfig,
  threshold: bigint,
  timeoutMs: number = 30 * 60 * 1000,
): Promise<void> {
  if (!instance.facade) {
    logger.info(`wallet "${instance.name}": auto-syncing before wait night`);
    await startAndSync(instance, network);
  }

  logger.info(`wait: polling NIGHT balance for "${instance.name}" (target >= ${formatNightRaw(threshold)})`);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const state = await Rx.firstValueFrom(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (instance.facade.state() as Rx.Observable<any>).pipe(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      Rx.filter((s: any) => {
        if (!s.isSynced) return false;
        const shielded   = (s.shielded.balances   as Record<string, bigint>)[NIGHT_TOKEN_ID] ?? 0n;
        const unshielded = (s.unshielded.balances as Record<string, bigint>)[NIGHT_TOKEN_ID] ?? 0n;
        const total = shielded + unshielded;
        logger.debug(`wait night: "${instance.name}" balance = ${formatNightRaw(total)}`);
        return total >= threshold;
      }),
      Rx.timeout(timeoutMs),
    ),
  );

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const shielded   = ((state as any).shielded.balances   as Record<string, bigint>)[NIGHT_TOKEN_ID] ?? 0n;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const unshielded = ((state as any).unshielded.balances as Record<string, bigint>)[NIGHT_TOKEN_ID] ?? 0n;
  const total = shielded + unshielded;

  const registeredUtxoList = extractRegisteredUtxos(state as any); // eslint-disable-line @typescript-eslint/no-explicit-any
  instance.balances = {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    shielded:               (state as any).shielded.balances   as Record<string, bigint>,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    unshielded:             (state as any).unshielded.balances as Record<string, bigint>,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    dust:                   (state as any).dust.balance(new Date()) as bigint,
    dustGeneration:         extractDustGeneration(state as any), // eslint-disable-line @typescript-eslint/no-explicit-any
    unregisteredNightUtxos: extractUnregisteredNightCount(state as any), // eslint-disable-line @typescript-eslint/no-explicit-any
    registeredNightUtxos:   registeredUtxoList.length,
    registeredUtxoList,
    dustContributorList:    extractDustContributors(state as any), // eslint-disable-line @typescript-eslint/no-explicit-any
  };

  logger.info(`wait: "${instance.name}" NIGHT balance reached threshold`, {
    balance:   formatNightRaw(total),
    threshold: formatNightRaw(threshold),
  });
}

// ---------------------------------------------------------------------------
// Fast-sync helpers — pre-seed a new wallet's cache at the current chain tip
// ---------------------------------------------------------------------------

/** Returns true if the wallet has at least one serialised sync-state file on disk. */
export function hasSyncStateCache(instance: WalletInstance): boolean {
  const dir = instance.cachePaths.syncState;
  if (!dir) return false;
  return fs.existsSync(syncStateFile(dir, 'shielded'));
}

// ---------------------------------------------------------------------------
// Facade lifecycle helpers
// ---------------------------------------------------------------------------

/** Stop a running WalletFacade and clear the instance reference. */
export async function stopWalletFacade(instance: WalletInstance): Promise<void> {
  if (instance.facade) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    try { await (instance.facade as any).stop(); } catch { /* ignore */ }
    instance.facade = null;
    instance.synced = false;
  }
}

/** Delete the on-disk sync-state cache for a wallet. No-op if there is none. */
export function deleteSyncStateCache(instance: WalletInstance): void {
  const dir = instance.cachePaths.syncState;
  if (dir && fs.existsSync(dir)) {
    fs.rmSync(dir, { recursive: true, force: true });
    instance.cachePaths.syncState = undefined;
    logger.info(`wallet "${instance.name}": sync state cache deleted`, { dir });
  }
}

// ---------------------------------------------------------------------------
// Empty-reference cache — maintains one known-empty synced wallet per network
// so that newly generated wallets can start from tip rather than genesis.
// ---------------------------------------------------------------------------

/** Serialised states extracted from the empty reference wallet after sync. */
interface EmptyRefStates {
  shielded:   string;
  unshielded: string;
  dust:       string;
}

// In-process cache: once built per network, reused for the lifetime of the process.
const _emptyRefResult:   Map<string, EmptyRefStates>          = new Map();
const _emptyRefInFlight: Map<string, Promise<EmptyRefStates>> = new Map();

/**
 * Return (building if necessary) the empty-reference cache states for the
 * given network.  Returns null when EMPTY_REF_CACHE_ENABLED is false.
 *
 * At most one sync is performed per (network × process) even if called
 * concurrently from multiple new-wallet pre-seed callbacks.
 */
export async function ensureEmptyRefCache(
  network: NetworkConfig,
): Promise<EmptyRefStates | null> {
  if (!EMPTY_REF_CACHE_ENABLED) return null;

  const key = network.name;
  const cached = _emptyRefResult.get(key);
  if (cached) return cached;

  const inFlight = _emptyRefInFlight.get(key);
  if (inFlight) return inFlight;

  const promise = _buildEmptyRefCache(network);
  _emptyRefInFlight.set(key, promise);
  try {
    const result = await promise;
    _emptyRefResult.set(key, result);
    return result;
  } finally {
    _emptyRefInFlight.delete(key);
  }
}

async function _buildEmptyRefCache(network: NetworkConfig): Promise<EmptyRefStates> {
  const cacheBase = process.env['XDG_CACHE_HOME'] ?? path.join(os.homedir(), '.cache');
  const refDir    = path.join(cacheBase, 'mn-tui', 'empty-ref', network.name);
  fs.mkdirSync(refDir, { recursive: true });

  const mnemonicFile = path.join(refDir, 'mnemonic.txt');
  let mnemonic: string;

  if (fs.existsSync(mnemonicFile)) {
    mnemonic = fs.readFileSync(mnemonicFile, 'utf-8').trim();
    logger.debug(`empty-ref: reusing existing reference wallet for ${network.name}`);
  } else {
    mnemonic = bip39.generateMnemonic(256);
    fs.writeFileSync(mnemonicFile, mnemonic, 'utf-8');
    logger.info(`empty-ref: generated new reference wallet for ${network.name} (first run — genesis sync required)`);
  }

  // Derive keys and point the cache at refDir so startAndSync will restore
  // from the existing .dat files (if present) and save updated ones after sync.
  const refInstance = await deriveKeys('__empty_ref__', mnemonic, { syncState: refDir });

  logger.info(`empty-ref: syncing reference wallet to chain tip (${network.name})`);
  await startAndSync(refInstance, network);

  // startAndSync already persisted the state to refDir.  Read it back.
  const shielded   = loadSyncState(refDir, 'shielded')   ?? '';
  const unshielded = loadSyncState(refDir, 'unshielded') ?? '';
  const dust       = loadSyncState(refDir, 'dust')       ?? '';

  // Stop the facade — the reference wallet is ephemeral.
  await stopWalletFacade(refInstance);

  logger.info(`empty-ref: reference wallet ready (${network.name})`);
  return { shielded, unshielded, dust };
}

/**
 * Synthesise empty-at-tip serialised states for `newWallet` using the
 * empty-reference cache (a known-empty wallet synced to the current chain tip).
 *
 * - If the wallet has a persistent `cachePaths.syncState`, the states are
 *   written to disk so that `startAndSync` calls `restore()` instead of
 *   `startWith*()`, scanning only from the current tip forward.
 * - If not (ephemeral wallet), the states are stored in `newWallet.seedStates`
 *   for in-memory use by `startAndSync` — no disk space consumed.
 *
 * The three sub-wallet states are built as follows:
 *   Shielded   — reference's ZswapLocalState blob (global tree, no coins) +
 *                new wallet's publicKeys + empty coinHashes
 *   Unshielded — new wallet's publicKey + empty UTXOs + reference's appliedId
 *   Dust       — reference's dust state directly (empty personal records;
 *                the new wallet's dustSecretKey in dustCfg governs future events)
 *
 * No-op when EMPTY_REF_CACHE_ENABLED is false or ensureEmptyRefCache fails.
 * Skips silently when a persistent cache already has existing checkpoint files.
 */
export async function preSeedSyncState(
  newWallet: WalletInstance,
  network:   NetworkConfig,
): Promise<void> {
  // Don't overwrite an existing on-disk checkpoint.
  if (hasSyncStateCache(newWallet)) return;

  const emptyRef = await ensureEmptyRefCache(network);
  if (!emptyRef || !emptyRef.shielded || !emptyRef.unshielded || !emptyRef.dust) return;

  setNetworkId(network.name);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const refSh = JSON.parse(emptyRef.shielded)   as any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const refUn = JSON.parse(emptyRef.unshielded) as any;

  const { shieldedSecretKeys, nightExternalKey, keystoreCache } = newWallet.keys;
  if (!keystoreCache.has(network.name))
    keystoreCache.set(network.name, createKeystore(nightExternalKey, network.name));
  const ks = keystoreCache.get(network.name);

  // Shielded: swap public keys, keep the empty reference's Zswap tree + offset.
  const shieldedSnap: Record<string, unknown> = {
    publicKeys: {
      coinPublicKey:       shieldedSecretKeys.coinPublicKey,
      encryptionPublicKey: shieldedSecretKeys.encryptionPublicKey,
    },
    state:           refSh.state,
    protocolVersion: refSh.protocolVersion,
    networkId:       network.name,
    coinHashes:      {},
  };
  if (refSh.offset !== undefined) shieldedSnap.offset = refSh.offset;

  // Unshielded: swap public key, keep the reference's indexer cursor.
  const pk = PublicKey.fromKeyStore(ks);
  const unshieldedSnap: Record<string, unknown> = {
    publicKey: { publicKey: pk.publicKey, addressHex: pk.addressHex, address: pk.address },
    state:           { availableUtxos: [], pendingUtxos: [] },
    protocolVersion: refUn.protocolVersion,
    networkId:       network.name,
  };
  if (refUn.appliedId !== undefined) unshieldedSnap.appliedId = refUn.appliedId;

  const shieldedStr   = JSON.stringify(shieldedSnap);
  const unshieldedStr = JSON.stringify(unshieldedSnap);
  // Dust: NOT pre-seeded.  The dust wallet blob stores all visible designation
  // records from the public ledger, not just the wallet's own.  Restoring it
  // with a different secret key causes the new wallet to inherit foreign
  // designation records, producing a false non-zero DUST balance and then
  // failing with "attempted to spend Dust UTXO that's not in the wallet state"
  // when a transaction tries to use those fabricated coins.  The dust sub-wallet
  // therefore always starts from genesis via startWithSecretKey().

  const stateDir = newWallet.cachePaths.syncState;
  if (stateDir) {
    // Persistent wallet — write to disk for startAndSync to pick up via loadSyncState.
    saveSyncState(stateDir, 'shielded',   shieldedStr);
    saveSyncState(stateDir, 'unshielded', unshieldedStr);
    logger.info(`wallet "${newWallet.name}": pre-seeded shielded/unshielded from empty reference (dust syncs from genesis)`, {
      dir: stateDir,
    });
  } else {
    // Ephemeral wallet — pass states in memory; startAndSync will use seedStates.
    // dust is intentionally omitted — see comment above.
    newWallet.seedStates = { shielded: shieldedStr, unshielded: unshieldedStr };
    logger.info(`wallet "${newWallet.name}": pre-seeded shielded/unshielded in memory (dust syncs from genesis)`);
  }
}

// ---------------------------------------------------------------------------
// Generate a fresh BIP39 wallet (24 words / 256-bit entropy)
// ---------------------------------------------------------------------------

export async function generateWallet(name: string): Promise<WalletInstance> {
  const mnemonic = bip39.generateMnemonic(256);
  logger.info(`new-wallet: generated mnemonic for "${name}"`, { mnemonic });
  const instance = await deriveKeys(name, mnemonic);
  instance.isNew = true;
  return instance;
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
        fees { paidFees estimatedFees }
      }
    }
  }
`;

export async function waitForConfirmation(
  txHash:     string,
  indexerUrl: string,
): Promise<{ blockHeight: number; status: string; paidFees?: string; estimatedFees?: string }> {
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
        const tx         = txs[0] as any;
        const height     = tx.block?.height as number;
        const status     = tx.transactionResult?.status as string ?? 'unknown';
        const rawPaid    = tx.fees?.paidFees      as string | undefined;
        const rawEst     = tx.fees?.estimatedFees as string | undefined;
        const paidFees   = rawPaid !== undefined ? formatDust(BigInt(rawPaid)) : undefined;
        const estFees    = rawEst  !== undefined ? formatDust(BigInt(rawEst))  : undefined;
        return { blockHeight: height, status, paidFees, estimatedFees: estFees };
      }
    } catch (e) {
      logger.warn(`waitForConfirmation: poll #${pollCount} error`, { error: String(e) });
    }
    if (pollCount % 5 === 0) logger.info(`wait confirmed: still waiting (${pollCount} polls)`, { txHash });
    await new Promise(r => setTimeout(r, CONFIRM_POLL_MS));
  }

  throw new Error(`transaction ${txHash} not confirmed within ${CONFIRM_TIMEOUT_MS / 1000}s`);
}
