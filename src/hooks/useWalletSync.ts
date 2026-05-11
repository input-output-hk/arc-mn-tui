import { useState, useEffect, useRef, useCallback }     from 'react';
import { fileURLToPath }                                  from 'node:url';
import * as Rx                                            from 'rxjs';
import * as ledgerV8                                      from '@midnight-ntwrk/ledger-v8';
import type { NetworkConfig }                             from '../types.js';
import type { TxStatus }                                  from '../types.js';
import {
  deriveKeys,
  computeAddresses,
  startAndSync,
  preSeedSyncState,
  sendTokens,
  designateForDust,
  dedesignateFromDust,
  deployManagedContract,
  mintShieldedTokens,
  mintUnshieldedTokens,
  NIGHT_TOKEN_ID,
  type RegisteredUtxo,
  type DustContributor,
  type DustGeneration,
  type WalletInstance,
  type SendRequest,
  type TxProgressStage,
}                                                         from '../core/wallet.js';

export type { RegisteredUtxo, DustContributor, DustGeneration };
import { syncStateDirForWallet, LEVEL_DB_BASE }           from '../walletCache.js';
import { logger }                                         from '../core/logger.js';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export type { SendRequest };

export interface MintResult {
  txHash:    string;
  tokenType: string;
}

export interface WalletBalances {
  shielded:               Record<string, bigint>;
  unshielded:             Record<string, bigint>;
  dust:                   bigint;
  dustGeneration:         DustGeneration | null;
  unregisteredNightUtxos: number;
  registeredNightUtxos:   number;
  registeredUtxoList:     RegisteredUtxo[];
  /** All NIGHT UTXOs (from any wallet) whose DUST accrues to this wallet. */
  dustContributorList:    DustContributor[];
  /** True if the DUST balance increased at least once in the last ~60 s. */
  dustAccruing:           boolean | null;
}

export interface WalletSyncState {
  synced:               boolean;
  /** True from wallet selection until all WASM restore() calls complete.
   *  The event loop is blocked during this window; callers can show a loading
   *  indicator and suppress keyboard input until this becomes false. */
  cacheLoading:         boolean;
  balances:             WalletBalances | null;
  walletAddress:        string | null;
  dustAddress:          string | null;
  error:                string | null;
  txStatus:             TxStatus;
  send:                 (requests: SendRequest[]) => Promise<void>;
  resetTx:              () => void;
  deployTxStatus:       TxStatus;
  deploy:               (managedPath: string, witnessesPath: string | null) => Promise<void>;
  resetDeploy:          () => void;
  deployFT:             () => Promise<string>;
  mintTxStatus:         TxStatus;
  mintResult:           MintResult | null;
  mint:                 (contractAddress: string, amount: bigint) => Promise<void>;
  mintUnshielded:       (contractAddress: string, amount: bigint) => Promise<void>;
  resetMint:            () => void;
  designateTxStatus:    TxStatus;
  designate:            (receiverAddress?: string) => Promise<void>;
  resetDesignate:       () => void;
  deregisterTxStatus:   TxStatus;
  deregister:           () => Promise<void>;
  resetDeregister:      () => void;
  refreshDustBalance:   () => void;
}

// ---------------------------------------------------------------------------
// Built-in fungible-token managed/ directory
// ---------------------------------------------------------------------------

const BUILTIN_FT_MANAGED   = fileURLToPath(
  new URL('../../contracts/managed/fungible-token', import.meta.url));

const BUILTIN_FT_WITNESSES = fileURLToPath(
  new URL('../../contracts/witness-provider/fungible-token.js', import.meta.url));

// ---------------------------------------------------------------------------
// Internal state shape
// ---------------------------------------------------------------------------

type SyncCore = { synced: boolean; balances: WalletBalances | null; error: string | null };
const SYNC_IDLE: SyncCore = { synced: false, balances: null, error: null };

// ---------------------------------------------------------------------------
// Dust accrual helper
// ---------------------------------------------------------------------------

function computeDustAccruing(
  samples: { ts: number; balance: bigint }[],
  nowMs:   number,
): boolean | null {
  const w60 = samples.filter(x => x.ts >= nowMs - 60_000);
  if (w60.length < 2) return null;
  const first = w60[0].balance;
  const last  = w60[w60.length - 1].balance;
  if (last < first) return null;
  return w60.slice(1).some(x => x.balance > first);
}

// ---------------------------------------------------------------------------
// Hook
// ---------------------------------------------------------------------------

export function useWalletSync(
  mnemonic:  string | undefined,
  network:   NetworkConfig,
  paused   = false,
  isNew    = false,
): WalletSyncState {
  const [syncState,          setSyncState]          = useState<SyncCore>(SYNC_IDLE);
  const [cacheLoading,       setCacheLoading]       = useState(false);
  const [walletAddress,      setWalletAddress]      = useState<string | null>(null);
  const [dustAddress,        setDustAddress]        = useState<string | null>(null);
  const [txStatus,           setTxStatus]           = useState<TxStatus>({ stage: 'idle' });
  const [deployTxStatus,     setDeployTxStatus]     = useState<TxStatus>({ stage: 'idle' });
  const [mintTxStatus,       setMintTxStatus]       = useState<TxStatus>({ stage: 'idle' });
  const [mintResult,         setMintResult]         = useState<MintResult | null>(null);
  const [designateTxStatus,  setDesignateTxStatus]  = useState<TxStatus>({ stage: 'idle' });
  const [deregisterTxStatus, setDeregisterTxStatus] = useState<TxStatus>({ stage: 'idle' });

  const instanceRef           = useRef<WalletInstance | null>(null);
  const networkRef            = useRef(network);
  const pausedRef             = useRef(paused);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const dustStateRef          = useRef<any>(null);
  const dustBalanceSamplesRef = useRef<{ ts: number; balance: bigint }[]>([]);

  useEffect(() => { networkRef.current = network; }, [network]);
  useEffect(() => { pausedRef.current  = paused;  }, [paused]);

  // ---------------------------------------------------------------------------
  // Wallet lifecycle
  // ---------------------------------------------------------------------------

  useEffect(() => {
    if (!mnemonic) {
      setSyncState(SYNC_IDLE);
      setCacheLoading(false);
      setWalletAddress(null);
      setDustAddress(null);
      return;
    }

    // Set synchronously before the async start() so the Keys screen sees
    // cacheLoading=true in the same effects flush and can wait for true→false.
    setCacheLoading(true);

    let cancelled = false;
    let sub: Rx.Subscription | null = null;

    async function start() {
      dustBalanceSamplesRef.current = [];
      dustStateRef.current          = null;

      try {
        setSyncState(SYNC_IDLE);

        // Derive keys synchronously — computes addresses without network.
        const instance = await deriveKeys('', mnemonic!);

        // Compute addresses (fast, no network) so we can set the sync-state dir.
        const addrs = computeAddresses(instance, network.name);
        instance.cachePaths.syncState = syncStateDirForWallet(network.name, addrs.unshielded);
        instance.cachePaths.levelDb   = LEVEL_DB_BASE;

        setWalletAddress(addrs.unshielded);
        setDustAddress(addrs.dust);

        // For freshly generated wallets, register a lazy pre-seed callback.
        // Uses the empty-reference cache — no running reference wallet needed.
        // Imported wallets must never be pre-seeded: they may have prior
        // on-chain history that would be missed if we skipped genesis scan.
        if (isNew) {
          instance.preSeedFn = async () => {
            await preSeedSyncState(instance, network);
          };
        }

        // Connect to the chain and wait for the first fully-synced state.
        // onRestoreComplete fires after all WASM restore() calls are done and
        // one final event-loop yield has drained any buffered stdin.
        await startAndSync(instance, network, () => setCacheLoading(false));
        if (cancelled) { await stopFacade(instance); return; }

        instanceRef.current = instance;

        const dustParams = ledgerV8.LedgerParameters.initialParameters().dust;

        // Subscribe for ongoing balance updates (balance/dust change on each block).
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        sub = (instance.facade.state() as Rx.Observable<any>).pipe(
          Rx.auditTime(1_000),
          Rx.distinctUntilChanged((prev, curr) => stateKey(prev) === stateKey(curr)),
        ).subscribe({
          next: (s) => {
            if (cancelled || pausedRef.current) return;
            const now          = new Date();
            dustStateRef.current = s.dust;
            const dustBalance  = s.dust.balance(now) as bigint;
            const ts = now.getTime();
            dustBalanceSamplesRef.current.push({ ts, balance: dustBalance });
            dustBalanceSamplesRef.current = dustBalanceSamplesRef.current.filter(x => x.ts >= ts - 90_000);

            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const unshieldedCoins        = s.unshielded.availableCoins as any[];
            const isNight                = (c: any) => c.utxo?.type === NIGHT_TOKEN_ID; // eslint-disable-line @typescript-eslint/no-explicit-any
            const unregisteredNightUtxos = unshieldedCoins.filter(
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              (c: any) => isNight(c) && !c.meta?.registeredForDustGeneration).length;
            const registeredNightCoins   = unshieldedCoins.filter(
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              (c: any) => isNight(c) && c.meta?.registeredForDustGeneration);
            const registeredNightUtxos   = registeredNightCoins.length;
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const registeredUtxoList: RegisteredUtxo[] = registeredNightCoins.map((c: any) => ({
              value:      c.utxo.value      as bigint,
              intentHash: c.utxo.intentHash as string,
              outputNo:   c.utxo.outputNo   as number,
              owner:      c.utxo.owner      as string,
              ctime:      c.meta.ctime      as Date,
            }));

            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const allCoins   = s.dust.availableCoinsWithFullInfo(now) as any[];
            // Coins with maxCap=0 have had their backing NIGHT spent with no
            // remaining generation capacity — exclude them from all displays.
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const coins      = allCoins.filter((c: any) => (c.maxCap as bigint) > 0n);
            const nightRatio = dustParams.nightDustRatio;
            let limitRaw   = 0n;
            let ratePerDay = 0n;
            let fillTime   = new Date(0);
            for (const coin of coins) {
              limitRaw   += coin.maxCap as bigint;
              ratePerDay += (coin.rate as bigint) * 86_400n;
              const cap: Date = coin.maxCapReachedAt as Date;
              if (cap > fillTime) fillTime = cap;
            }
            const dustGeneration: DustGeneration | null = coins.length > 0 ? {
              designated: nightRatio > 0n ? limitRaw / nightRatio : 0n,
              ratePerDay,
              limit:    limitRaw,
              fillTime,
              numUtxos: coins.length,
            } : null;

            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const dustContributorList: DustContributor[] = coins.map((coin: any) => ({
              // Back-compute the NIGHT amount: maxCap = nightValue * nightDustRatio
              value: nightRatio > 0n ? (coin.maxCap as bigint) / nightRatio : 0n,
              ctime: coin.token.ctime as Date,
              dtime: coin.dtime       as Date | undefined,
            }));

            const dustAccruing = computeDustAccruing(dustBalanceSamplesRef.current, ts);

            setSyncState({
              synced: s.isSynced === true,
              balances: {
                shielded:               s.shielded.balances  as Record<string, bigint>,
                unshielded:             s.unshielded.balances as Record<string, bigint>,
                dust:                   dustBalance,
                dustGeneration,
                unregisteredNightUtxos,
                registeredNightUtxos,
                registeredUtxoList,
                dustContributorList,
                dustAccruing,
              },
              error: null,
            });
          },
          error: (e: unknown) => {
            const msg = e instanceof Error ? e.message : String(e);
            logger.error('Wallet sync error', e);
            if (!cancelled) setSyncState({ synced: false, balances: null, error: msg });
          },
        });

        // Set initial synced state from what startAndSync already captured.
        if (!cancelled && instance.balances) {
          setSyncState({
            synced:   true,
            balances: {
              shielded:               instance.balances.shielded,
              unshielded:             instance.balances.unshielded,
              dust:                   instance.balances.dust,
              dustGeneration:         instance.balances.dustGeneration,
              unregisteredNightUtxos: instance.balances.unregisteredNightUtxos,
              registeredNightUtxos:   instance.balances.registeredNightUtxos,
              registeredUtxoList:     instance.balances.registeredUtxoList,
              dustContributorList:    instance.balances.dustContributorList,
              dustAccruing:           null,
            },
            error: null,
          });
        }

      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        logger.error('Wallet sync start failed', e);
        if (!cancelled) {
          setSyncState({ synced: false, balances: null, error: msg });
          setCacheLoading(false);
        }
      }
    }

    void start();

    return () => {
      cancelled = true;
      sub?.unsubscribe();
      const inst = instanceRef.current;
      instanceRef.current = null;
      if (inst) void stopFacade(inst);
      setWalletAddress(null);
      setDustAddress(null);
    };
  }, [mnemonic, network.name, network.indexerUrl, network.nodeUrl, network.proofServerUrl]); // eslint-disable-line react-hooks/exhaustive-deps

  // ---------------------------------------------------------------------------
  // Dust balance refresh (called by external clock, e.g. chain-status poll)
  // ---------------------------------------------------------------------------

  const refreshDustBalance = useCallback(() => {
    const dustState = dustStateRef.current;
    if (!dustState) return;
    const now         = new Date();
    const dustBalance = dustState.balance(now) as bigint;
    const ts          = now.getTime();
    dustBalanceSamplesRef.current.push({ ts, balance: dustBalance });
    dustBalanceSamplesRef.current = dustBalanceSamplesRef.current.filter(x => x.ts >= ts - 90_000);
    const dustAccruing = computeDustAccruing(dustBalanceSamplesRef.current, ts);
    setSyncState(prev => {
      if (!prev.balances) return prev;
      if (prev.balances.dust === dustBalance && prev.balances.dustAccruing === dustAccruing) return prev;
      return { ...prev, balances: { ...prev.balances, dust: dustBalance, dustAccruing } };
    });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // ---------------------------------------------------------------------------
  // Send
  // ---------------------------------------------------------------------------

  const resetTx = useCallback(() => setTxStatus({ stage: 'idle' }), []);

  const send = useCallback(async (requests: SendRequest[]): Promise<void> => {
    const inst = instanceRef.current;
    const net  = networkRef.current;
    if (!inst) { setTxStatus({ stage: 'failed', error: 'Wallet not connected' }); return; }
    try {
      const txHash = await sendTokens(inst, net, requests,
        (stage: TxProgressStage) => setTxStatus({ stage }));
      setTxStatus({ stage: 'pending', txHash });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      logger.error(`Send failed: ${msg}`, e);
      setTxStatus({ stage: 'failed', error: msg });
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // ---------------------------------------------------------------------------
  // Deploy
  // ---------------------------------------------------------------------------

  const resetDeploy = useCallback(() => setDeployTxStatus({ stage: 'idle' }), []);

  const deploy = useCallback(async (managedPath: string, witnessesPath: string | null): Promise<void> => {
    const inst = instanceRef.current;
    const net  = networkRef.current;
    if (!inst) { setDeployTxStatus({ stage: 'failed', error: 'Wallet not connected' }); return; }
    try {
      const contractAddress = await deployManagedContract(
        inst, net, managedPath, witnessesPath ?? undefined,
        (stage: TxProgressStage) => setDeployTxStatus({ stage }),
      );
      setDeployTxStatus({ stage: 'pending', txHash: contractAddress });
      logger.info(`Deployed contract at ${contractAddress} on ${net.name}`);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      logger.error('Deploy failed', e);
      setDeployTxStatus({ stage: 'failed', error: msg });
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // ---------------------------------------------------------------------------
  // Deploy FT (built-in fungible-token contract)
  // ---------------------------------------------------------------------------

  const deployFT = useCallback(async (): Promise<string> => {
    const inst = instanceRef.current;
    const net  = networkRef.current;
    if (!inst) throw new Error('Wallet not connected');
    return deployManagedContract(inst, net, BUILTIN_FT_MANAGED, BUILTIN_FT_WITNESSES);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // ---------------------------------------------------------------------------
  // Mint (shielded)
  // ---------------------------------------------------------------------------

  const resetMint = useCallback(() => {
    setMintTxStatus({ stage: 'idle' });
    setMintResult(null);
  }, []);

  const mint = useCallback(async (contractAddress: string, amount: bigint): Promise<void> => {
    const inst = instanceRef.current;
    const net  = networkRef.current;
    if (!inst) { setMintTxStatus({ stage: 'failed', error: 'Wallet not connected' }); return; }
    try {
      setMintResult(null);
      const result = await mintShieldedTokens(
        inst, net, contractAddress, BUILTIN_FT_MANAGED, amount,
        (stage: TxProgressStage) => setMintTxStatus({ stage }),
      );
      setMintResult({ txHash: result.txHash, tokenType: result.tokenType });
      setMintTxStatus({ stage: 'pending', txHash: result.txHash });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      logger.error('Mint failed', e);
      setMintTxStatus({ stage: 'failed', error: msg });
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // ---------------------------------------------------------------------------
  // Mint (unshielded)
  // ---------------------------------------------------------------------------

  const mintUnshielded = useCallback(async (contractAddress: string, amount: bigint): Promise<void> => {
    const inst = instanceRef.current;
    const net  = networkRef.current;
    if (!inst) { setMintTxStatus({ stage: 'failed', error: 'Wallet not connected' }); return; }
    try {
      setMintResult(null);
      const result = await mintUnshieldedTokens(
        inst, net, contractAddress, BUILTIN_FT_MANAGED, amount,
        (stage: TxProgressStage) => setMintTxStatus({ stage }),
      );
      setMintResult({ txHash: result.txHash, tokenType: result.tokenType });
      setMintTxStatus({ stage: 'pending', txHash: result.txHash });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      logger.error('MintUnshielded failed', e);
      setMintTxStatus({ stage: 'failed', error: msg });
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // ---------------------------------------------------------------------------
  // Designate NIGHT for DUST generation
  // ---------------------------------------------------------------------------

  const resetDesignate = useCallback(() => setDesignateTxStatus({ stage: 'idle' }), []);

  const designate = useCallback(async (receiverAddress?: string): Promise<void> => {
    const inst = instanceRef.current;
    const net  = networkRef.current;
    if (!inst) { setDesignateTxStatus({ stage: 'failed', error: 'Wallet not connected' }); return; }
    try {
      const txHash = await designateForDust(
        inst, net, receiverAddress,
        (stage: TxProgressStage) => setDesignateTxStatus({ stage }),
      );
      if (txHash !== null) {
        setDesignateTxStatus({ stage: 'pending', txHash });
      } else {
        setDesignateTxStatus({ stage: 'idle' }); // already designated — nothing to do
      }
    } catch (e) {
      logger.error('Designate failed', e);
      setDesignateTxStatus({ stage: 'failed', error: e instanceof Error ? e.message : String(e) });
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // ---------------------------------------------------------------------------
  // Deregister NIGHT from DUST generation
  // ---------------------------------------------------------------------------

  const resetDeregister = useCallback(() => setDeregisterTxStatus({ stage: 'idle' }), []);

  const deregister = useCallback(async (): Promise<void> => {
    const inst = instanceRef.current;
    const net  = networkRef.current;
    if (!inst) { setDeregisterTxStatus({ stage: 'failed', error: 'Wallet not connected' }); return; }
    try {
      const txHash = await dedesignateFromDust(
        inst, net,
        (stage: TxProgressStage) => setDeregisterTxStatus({ stage }),
      );
      setDeregisterTxStatus({ stage: 'pending', txHash });
    } catch (e) {
      logger.error('Deregister failed', e);
      setDeregisterTxStatus({ stage: 'failed', error: e instanceof Error ? e.message : String(e) });
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  return {
    ...syncState, cacheLoading, walletAddress, dustAddress, txStatus, send, resetTx,
    deployTxStatus, deploy, resetDeploy, deployFT,
    mintTxStatus, mintResult, mint, mintUnshielded, resetMint,
    designateTxStatus, designate, resetDesignate,
    deregisterTxStatus, deregister, resetDeregister,
    refreshDustBalance,
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function stopFacade(instance: WalletInstance): Promise<void> {
  if (instance.facade) {
    try { await (instance.facade as any).stop(); } catch { /* ignore */ } // eslint-disable-line @typescript-eslint/no-explicit-any
    instance.facade = null;
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function stateKey(s: any): string {
  const ser = (rec: Record<string, bigint>) =>
    Object.entries(rec).sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}:${v}`).join(',');
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const dustKey       = `${(s.dust.availableCoins as any[]).length}:${(s.dust.pendingCoins as any[]).length}`;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const unshieldedKey = `${(s.unshielded.availableCoins as any[]).length}:${((s.unshielded as any).pendingCoins as any[] | undefined)?.length ?? 0}`;
  return `${String(s.isSynced)}|${ser(s.shielded.balances)}|${ser(s.unshielded.balances)}|${dustKey}|${unshieldedKey}`;
}

