import React, {useState, useEffect, useMemo} from 'react';
import {Box, Text, useInput, useStdout}       from 'ink';
import TextInput                      from 'ink-text-input';
import SelectInput                    from 'ink-select-input';
import TxStatusComponent             from '../components/TxStatus.js';
import DustMonitor                   from '../components/DustMonitor.js';
import type {WalletSyncState} from '../hooks/useWalletSync.js';
import {useWallet}                   from '../hooks/useWallet.js';

function fmtNight(raw: bigint): string {
  const whole = raw / 1_000_000n;
  const frac  = raw % 1_000_000n;
  return `${whole}.${String(frac).padStart(6, '0')}`;
}

function fmtDate(d: Date): string {
  return d.toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
}

// Rows consumed by everything on screen except the UTXO list entries:
//   App chrome (title 3 + nav 3 + paddingY×2 + footer 1 + source 1
//               + app paddingBottom 2 + height offset 1)            =  13
//   Screen title                                                      =   1
//   DustMonitor box (border 2 + content 4)                           =   6
//   gap                                                               =   1
//   Unregistered/Registered counts row                                =   1
//   UTXO box: border top + column header + border bottom             =   3
//   scroll indicators (↑ above / ↓ below)                            =   2
//   gap before SelectInput                                            =   1
//   SelectInput (~4 items)                                            =   4
//                                                                     ────
//                                                                        32
const UTXO_OVERHEAD_ROWS = 32;
// Each UTXO entry renders as a single row (UTXO id is its own column).
const ROWS_PER_UTXO = 1;

type Step =
  | 'view'
  | 'register-addr'
  | 'register-confirm'
  | 'registering'
  | 'deregister-confirm'
  | 'deregistering';

interface Props {
  onComplete:        () => void;
  walletSync:        WalletSyncState;
  onWorkInProgress?: (wip: boolean) => void;
}

export default function Designate({onComplete, walletSync, onWorkInProgress}: Props) {
  const {
    balances,
    dustAddress,
    designateTxStatus,
    designate,
    resetDesignate,
    deregisterTxStatus,
    deregister,
    resetDeregister,
  } = walletSync;
  const {wallets}    = useWallet();
  const {stdout}     = useStdout();

  const [step,            setStep]           = useState<Step>('view');
  const [receiverDraft,   setReceiverDraft]  = useState('');
  const [utxoOffset,      setUtxoOffset]     = useState(0);

  useEffect(() => {
    resetDesignate();
    resetDeregister();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Notify parent when the user has entered the registration flow.
  useEffect(() => {
    onWorkInProgress?.(step !== 'view');
  }, [step]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => { onWorkInProgress?.(false); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Pre-fill receiver address with the dust address when it becomes available.
  useEffect(() => {
    if (dustAddress && !receiverDraft) setReceiverDraft(dustAddress);
  }, [dustAddress]); // eslint-disable-line react-hooks/exhaustive-deps

  useInput((_, key) => {
    if (step === 'registering') {
      if ((designateTxStatus.stage === 'pending' || designateTxStatus.stage === 'failed') && key.return) {
        onComplete();
      }
      return;
    }
    if (step === 'deregistering') {
      if ((deregisterTxStatus.stage === 'pending' || deregisterTxStatus.stage === 'failed') && key.return) {
        onComplete();
      }
      return;
    }
    if (step === 'view') {
      if (key.pageUp)   setUtxoOffset(o => Math.max(0, o - 1));
      if (key.pageDown) setUtxoOffset(o =>
        Math.min(Math.max(0, utxoRows.length - maxVisibleUtxos), o + 1));
    }
    if (key.escape) {
      if (step === 'register-addr' || step === 'register-confirm' || step === 'deregister-confirm') {
        setStep('view');
      }
    }
  });

  function handleReceiverSubmit() {
    const rawInput = receiverDraft.trim();
    // Allow a local wallet name as shorthand for its dust address.
    const nameMatch = wallets.find(w => w.name.toLowerCase() === rawInput.toLowerCase());
    if (nameMatch?.dust) setReceiverDraft(nameMatch.dust);
    setStep('register-confirm');
  }

  async function handleRegister() {
    setStep('registering');
    const addr = receiverDraft.trim() || dustAddress || undefined;
    await designate(addr);
  }

  async function handleDeregister() {
    setStep('deregistering');
    await deregister();
  }

  const unregistered    = balances?.unregisteredNightUtxos ?? 0;
  const registered      = balances?.registeredNightUtxos   ?? 0;

  // Merged row: each represents one backing NIGHT UTXO.
  // dustReceiver='this'  → DUST accrues to this wallet (confirmed by dust state)
  // dustReceiver='other' → NIGHT is in this wallet but DUST goes elsewhere
  type UtxoRow = {
    key:          string;
    value:        bigint;
    regDate:      Date;
    intentHash:   string | null;
    outputNo:     number | null;
    nightOwner:   string | null;  // unshielded address, null = cross-wallet
    dustReceiver: 'this' | 'other';
  };

  const thisWalletName = wallets.find(w => w.dust === dustAddress)?.name ?? dustAddress ?? 'this wallet';

  const utxoRows = useMemo((): UtxoRow[] => {
    const contributors = (balances?.dustContributorList ?? []).slice();
    const regList      = (balances?.registeredUtxoList  ?? []).slice();
    const rows: UtxoRow[] = [];
    const usedReg = new Set<number>();

    // For each dust contributor (NIGHT → this wallet's DUST), try to match to a
    // registered UTXO in this wallet by value.
    for (const dc of contributors) {
      const idx = regList.findIndex((u, i) => !usedReg.has(i) && u.value === dc.value);
      if (idx >= 0) {
        usedReg.add(idx);
        const u = regList[idx];
        rows.push({
          key:          `dc-${u.intentHash}#${u.outputNo}`,
          value:        u.value,
          regDate:      dc.ctime,
          intentHash:   u.intentHash,
          outputNo:     u.outputNo,
          nightOwner:   u.owner,
          dustReceiver: 'this',
        });
      } else {
        // Cross-wallet: NIGHT held by another wallet
        rows.push({
          key:          `dc-xw-${dc.ctime.getTime()}-${String(dc.value)}`,
          value:        dc.value,
          regDate:      dc.ctime,
          intentHash:   null,
          outputNo:     null,
          nightOwner:   null,
          dustReceiver: 'this',
        });
      }
    }

    // Remaining registered UTXOs whose DUST goes to another wallet
    for (let i = 0; i < regList.length; i++) {
      if (!usedReg.has(i)) {
        const u = regList[i];
        rows.push({
          key:          `reg-${u.intentHash}#${u.outputNo}`,
          value:        u.value,
          regDate:      u.ctime,
          intentHash:   u.intentHash,
          outputNo:     u.outputNo,
          nightOwner:   u.owner,
          dustReceiver: 'other',
        });
      }
    }

    return rows.sort((a, b) => b.regDate.getTime() - a.regDate.getTime());
  }, [balances?.dustContributorList, balances?.registeredUtxoList]); // eslint-disable-line react-hooks/exhaustive-deps

  const maxVisibleUtxos = Math.max(1, Math.floor((stdout.rows - UTXO_OVERHEAD_ROWS) / ROWS_PER_UTXO));

  // Clamp offset when the list or window size changes.
  useEffect(() => {
    setUtxoOffset(o => Math.min(o, Math.max(0, utxoRows.length - maxVisibleUtxos)));
  }, [utxoRows.length, maxVisibleUtxos]);

  const canScrollUp    = utxoOffset > 0;
  const canScrollDown  = utxoOffset + maxVisibleUtxos < utxoRows.length;
  const visibleRows    = utxoRows.slice(utxoOffset, utxoOffset + maxVisibleUtxos);

  // ── Registering ──────────────────────────────────────────────────────────
  if (step === 'registering') {
    return (
      <Box flexDirection="column" gap={1}>
        <Text bold color="cyan">Designate NIGHT for DUST Generation</Text>
        <TxStatusComponent status={designateTxStatus} />
        {(designateTxStatus.stage === 'pending' || designateTxStatus.stage === 'failed') && (
          <Text dimColor>Press Enter to return to dashboard.</Text>
        )}
      </Box>
    );
  }

  // ── Deregistering ─────────────────────────────────────────────────────────
  if (step === 'deregistering') {
    return (
      <Box flexDirection="column" gap={1}>
        <Text bold color="cyan">Designate NIGHT for DUST Generation</Text>
        <TxStatusComponent status={deregisterTxStatus} />
        {(deregisterTxStatus.stage === 'pending' || deregisterTxStatus.stage === 'failed') && (
          <Text dimColor>Press Enter to return to dashboard.</Text>
        )}
      </Box>
    );
  }

  return (
    <Box flexDirection="column" gap={1}>
      <Text bold color="cyan">Designate NIGHT for DUST Generation</Text>

      <DustMonitor
        balance={balances?.dust ?? null}
        generation={balances?.dustGeneration ?? null}
        registeredNightUtxos={balances?.registeredNightUtxos ?? 0}
        dustAccruing={balances?.dustAccruing ?? null}
      />

      {/* View — main menu */}
      {step === 'view' && (
        <Box flexDirection="column" gap={1}>
          <Box gap={3}>
            <Text dimColor>NIGHT in this wallet — unregistered: <Text color="white">{unregistered}</Text>  registered: <Text color="white">{registered}</Text></Text>
          </Box>

          {utxoRows.length > 0 && (
            <Box flexDirection="column" borderStyle="single" paddingX={1}>

              {/* Column header row */}
              <Box gap={2}>
                <Box width={18}><Text dimColor bold>Amount</Text></Box>
                <Box width={20}><Text dimColor bold>Registered</Text></Box>
                <Box width={16}><Text dimColor bold>NIGHT holder</Text></Box>
                <Box width={16}><Text dimColor bold>DUST receiver</Text></Box>
                <Box flexGrow={1}><Text dimColor bold>UTXO</Text></Box>
                {utxoRows.length > maxVisibleUtxos && (
                  <Text dimColor>
                    {utxoOffset + 1}–{Math.min(utxoOffset + maxVisibleUtxos, utxoRows.length)} of {utxoRows.length}
                    {'  '}{canScrollUp ? '↑' : ' '}{canScrollDown ? '↓' : ' '}
                    {'  '}[PgUp/PgDn]
                  </Text>
                )}
              </Box>

              {canScrollUp && <Text dimColor>↑ {utxoOffset} more above</Text>}

              {visibleRows.map(row => {
                const nightWalletName = row.nightOwner
                  ? wallets.find(w => w.unshielded === row.nightOwner)?.name
                  : undefined;
                return (
                  <Box key={row.key} gap={2}>
                    <Box width={18}><Text color="white">{fmtNight(row.value)} NIGHT</Text></Box>
                    <Box width={20}><Text dimColor>{fmtDate(row.regDate)}</Text></Box>
                    <Box width={16}>
                      {row.nightOwner === null
                        ? <Text dimColor>other wallet</Text>
                        : nightWalletName
                          ? <Text color="cyan">{nightWalletName}</Text>
                          : <Text color="white" wrap="truncate">{row.nightOwner}</Text>
                      }
                    </Box>
                    <Box width={16}>
                      {row.dustReceiver === 'this'
                        ? <Text color="cyan">{thisWalletName}</Text>
                        : <Text dimColor>other wallet</Text>
                      }
                    </Box>
                    <Box flexGrow={1}>
                      {row.intentHash !== null
                        ? <Text color="white" wrap="truncate">{row.intentHash}#{row.outputNo}</Text>
                        : <Text dimColor>—</Text>
                      }
                    </Box>
                  </Box>
                );
              })}

              {canScrollDown && (
                <Text dimColor>↓ {utxoRows.length - utxoOffset - maxVisibleUtxos} more below</Text>
              )}

            </Box>
          )}

          <SelectInput
            items={[
              ...(unregistered > 0
                ? [{label: `Register ${unregistered} UTXO${unregistered !== 1 ? 's' : ''} for DUST`, value: 'register'}]
                : []),
              ...(registered > 0
                ? [{label: `Deregister ${registered} UTXO${registered !== 1 ? 's' : ''} from DUST`, value: 'deregister'}]
                : []),
              {label: 'Back to dashboard', value: 'back'},
            ]}
            onSelect={item => {
              if (item.value === 'register')   setStep('register-addr');
              else if (item.value === 'deregister') setStep('deregister-confirm');
              else onComplete();
            }}
          />
        </Box>
      )}

      {/* Register — receiver address */}
      {step === 'register-addr' && (
        <Box flexDirection="column" gap={1}>
          <Text bold>DUST receiver address</Text>
          <Text dimColor>
            DUST will accrue to this wallet address. Defaults to your own address.
          </Text>
          <Box gap={1}>
            <Text>Address or wallet name: </Text>
            <TextInput
              value={receiverDraft}
              onChange={setReceiverDraft}
              onSubmit={handleReceiverSubmit}
              placeholder={dustAddress ?? 'dust address or wallet name'}
            />
          </Box>
          {wallets.some(w => w.dust) && (
            <Box flexDirection="column">
              <Text dimColor>Saved wallets:</Text>
              {wallets
                .filter(w => w.dust)
                .map((w, i) => (
                  <Box key={i} gap={2}>
                    <Box width={20}><Text dimColor>{w.name}</Text></Box>
                    <Text dimColor>{w.dust}</Text>
                  </Box>
                ))}
            </Box>
          )}
          <Text dimColor>[Enter] next  [Esc] back</Text>
        </Box>
      )}

      {/* Register — confirm */}
      {step === 'register-confirm' && (
        <Box flexDirection="column" gap={1}>
          <Text bold>Confirm registration</Text>
          <Text dimColor>
            Register <Text color="white">{unregistered} NIGHT UTXO{unregistered !== 1 ? 's' : ''}</Text> for DUST generation.
          </Text>
          <Text dimColor>
            DUST receiver: <Text color="white">{receiverDraft.trim() || dustAddress || '(own wallet)'}</Text>
          </Text>
          <Text dimColor>UTXOs remain in your wallet but are designated to accrue DUST.</Text>
          <SelectInput
            items={[
              {label: 'Register', value: 'confirm'},
              {label: 'Cancel',   value: 'cancel'},
            ]}
            onSelect={item => {
              if (item.value === 'confirm') void handleRegister();
              else setStep('view');
            }}
          />
          <Text dimColor>[Esc] back</Text>
        </Box>
      )}

      {/* Deregister — confirm */}
      {step === 'deregister-confirm' && (
        <Box flexDirection="column" gap={1}>
          <Text bold>Confirm deregistration</Text>
          <Text dimColor>
            Remove <Text color="white">{registered} NIGHT UTXO{registered !== 1 ? 's' : ''}</Text> from DUST generation.
          </Text>
          <Text dimColor>DUST will stop accruing for these UTXOs after the transaction confirms.</Text>
          <SelectInput
            items={[
              {label: 'Deregister', value: 'confirm'},
              {label: 'Cancel',     value: 'cancel'},
            ]}
            onSelect={item => {
              if (item.value === 'confirm') void handleDeregister();
              else setStep('view');
            }}
          />
          <Text dimColor>[Esc] back</Text>
        </Box>
      )}
    </Box>
  );
}
