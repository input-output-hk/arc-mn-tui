import type { Scenario, Stmt, LoggingStmt, ConfigStmt, WalletStmt, CommentStmt, InspectStmt, SendStmt, DesignateStmt, DedesignateStmt, DeployStmt, MintStmt, ContractStmt, WaitStmt, SleepStmt, ChainTipStmt, NewWalletStmt, SweepStmt, DestroyWalletStmt, TxInfoStmt, ExpectFailStmt, InspectContractStmt, GraphqlStmt, DeferStmt, ParallelStmt, ForStmt } from '../ast.js';
import { ExecutionContext } from './context.js';
import { deriveKeys, computeAddresses, startAndSync, refreshSync, sendTokens, designateForDust, dedesignateFromDust, deployManagedContract, mintShieldedTokens, mintUnshieldedTokens, queryContractState, waitForConfirmation, generateWallet, preSeedSyncState, deleteSyncStateCache, queryChainTip, queryTxInfo, inspectContract, runGraphql, waitForDustBalance, parseDustAmount, waitForNightBalance, parseNightAmount, NIGHT_TOKEN_ID, type RegisteredUtxo, type DustContributor, type DustGeneration, type SendRequest } from '../../core/wallet.js';
import { isPgpArmored, decryptWithGpg } from '../../core/gpg.js';
import { logger } from '../../core/logger.js';

// ---------------------------------------------------------------------------
// Scenario executor
// ---------------------------------------------------------------------------

export async function executeScenario(scenario: Scenario): Promise<void> {
  const ctx = new ExecutionContext();
  logger.info(`scenario: ${scenario.name}`);
  try {
    for (const stmt of scenario.steps) {
      await executeStmt(stmt, ctx);
    }
  } finally {
    // Run deferred step groups in LIFO order (last defer: block runs first).
    // Steps within each group run in declaration order.
    // Each step is independently error-isolated.
    for (const group of [...ctx.deferredSteps].reverse()) {
      for (const deferred of group) {
        try {
          await executeStmt(deferred, ctx);
        } catch (e) {
          logger.warn('defer: step failed', { error: e instanceof Error ? e.message : String(e) });
        }
      }
    }
  }
}

export async function executeStmt(stmt: Stmt, ctx: ExecutionContext): Promise<void> {
  switch (stmt.kind) {
    case 'logging':          return executeLogging(stmt);
    case 'config':           return executeConfig(stmt, ctx);
    case 'wallet':           return executeWallet(stmt, ctx);
    case 'comment':          return executeComment(stmt);
    case 'inspect':          return executeInspect(stmt, ctx);
    case 'send':             return executeSend(stmt, ctx);
    case 'designate':        return executeDesignate(stmt, ctx);
    case 'dedesignate':      return executeDedesignate(stmt, ctx);
    case 'deploy':           return executeDeploy(stmt, ctx);
    case 'mint':             return executeMint(stmt, ctx);
    case 'contract':         return executeContract(stmt, ctx);
    case 'wait':             return executeWait(stmt, ctx);
    case 'sleep':            return executeSleep(stmt);
    case 'chain-tip':        return executeChainTip(stmt, ctx);
    case 'new-wallet':       return executeNewWallet(stmt, ctx);
    case 'sweep':            return executeSweep(stmt, ctx);
    case 'destroy-wallet':   return executeDestroyWallet(stmt, ctx);
    case 'tx-info':          return executeTxInfo(stmt, ctx);
    case 'expect-fail':      return executeExpectFail(stmt, ctx);
    case 'inspect-contract': return executeInspectContract(stmt);
    case 'graphql':          return executeGraphql(stmt, ctx);
    case 'defer':            return executeDefer(stmt, ctx);
    case 'parallel':         return executeParallel(stmt, ctx);
    case 'for':              return executeFor(stmt, ctx);
  }
}

// ---------------------------------------------------------------------------
// String interpolation — substitutes {varname} in string fields at runtime
// ---------------------------------------------------------------------------

type Vars = Readonly<Record<string, string>>;

function interpolate(s: string, vars: Vars): string {
  if (Object.keys(vars).length === 0) return s;
  return s.replace(/\{(\w+)\}/g, (_, name: string) => (vars as Record<string, string>)[name] ?? `{${name}}`);
}

function io(s: string | undefined, vars: Vars): string | undefined {
  return s !== undefined ? interpolate(s, vars) : undefined;
}

function interpolateTokenMap(map: Record<string, string>, vars: Vars): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [k, v] of Object.entries(map)) {
    result[interpolate(k, vars)] = interpolate(v, vars);
  }
  return result;
}

/** Return a copy of stmt with all string fields substituted from vars.
 *  Called once per iteration before handing the stmt to executeStmt. */
function applyVars(stmt: Stmt, vars: Vars): Stmt {
  if (Object.keys(vars).length === 0) return stmt;
  const i = (s: string) => interpolate(s, vars);

  switch (stmt.kind) {
    // Statements with no string fields that need interpolation.
    case 'logging':
    case 'config':
    case 'chain-tip':
    case 'sleep':
    case 'defer':    // should not appear in a loop body
    case 'parallel': // should not appear in a loop body
    case 'for':      // should not appear in a loop body
      return stmt;

    case 'comment':          return { ...stmt, message: i(stmt.message) };
    case 'inspect':          return { ...stmt, wallet: i(stmt.wallet) };
    case 'new-wallet':       return { ...stmt, name: i(stmt.name) };
    case 'tx-info':          return { ...stmt, tx: i(stmt.tx) };
    case 'inspect-contract': return { ...stmt, managed: i(stmt.managed) };
    case 'wallet':           return { ...stmt, name: i(stmt.name) };

    case 'send': return {
      ...stmt,
      from: i(stmt.from),
      to:   i(stmt.to),
      name: io(stmt.name, vars),
      unshielded: stmt.unshielded ? interpolateTokenMap(stmt.unshielded, vars) : undefined,
      shielded:   stmt.shielded   ? interpolateTokenMap(stmt.shielded,   vars) : undefined,
    };

    case 'designate': return {
      ...stmt,
      wallet:   i(stmt.wallet),
      receiver: io(stmt.receiver, vars),
      name:     io(stmt.name, vars),
    };

    case 'dedesignate': return {
      ...stmt,
      wallet: i(stmt.wallet),
      name:   io(stmt.name, vars),
    };

    case 'deploy': return {
      ...stmt,
      wallet:    i(stmt.wallet),
      managed:   i(stmt.managed),
      witnesses: io(stmt.witnesses, vars),
      name:      io(stmt.name, vars),
    };

    case 'mint': return {
      ...stmt,
      wallet:    i(stmt.wallet),
      contract:  i(stmt.contract),
      managed:   i(stmt.managed),
      amount:    i(stmt.amount),
      name:      io(stmt.name, vars),
      tokenName: io(stmt.tokenName, vars),
    };

    case 'contract': return {
      ...stmt,
      address: i(stmt.address),
      managed: io(stmt.managed, vars),
    };

    case 'destroy-wallet': return { ...stmt, wallet: i(stmt.wallet), to: i(stmt.to), name: stmt.name ? i(stmt.name) : undefined };

    case 'sweep': return {
      ...stmt,
      from: i(stmt.from),
      to:   i(stmt.to),
      name: io(stmt.name, vars),
    };

    case 'graphql': return {
      ...stmt,
      query: i(stmt.query),
      name:  io(stmt.name, vars),
    };

    case 'wait': {
      const cond = stmt.condition;
      switch (cond.type) {
        case 'synced':    return { ...stmt, condition: { ...cond, wallet: i(cond.wallet) } };
        case 'confirmed': return { ...stmt, condition: { ...cond, tx: i(cond.tx) } };
        case 'dust-gte':  return { ...stmt, condition: { ...cond, wallet: i(cond.wallet), amount: i(cond.amount) } };
        case 'night-gte': return { ...stmt, condition: { ...cond, wallet: i(cond.wallet), amount: i(cond.amount) } };
      }
    }

    case 'expect-fail':
      // Don't recurse into the nested stmt — vars don't penetrate expect-fail.
      return stmt;
  }
}

// ---------------------------------------------------------------------------
// logging
// ---------------------------------------------------------------------------

function executeLogging(stmt: LoggingStmt): void {
  logger.configure({
    consoleLevel: stmt.consoleLevel,
    file:         stmt.file,
    fileLevel:    stmt.fileLevel,
  });
  logger.debug('logging configured', {
    consoleLevel: stmt.consoleLevel,
    file:         stmt.file,
    fileLevel:    stmt.fileLevel,
  });
}

// ---------------------------------------------------------------------------
// config
// ---------------------------------------------------------------------------

function executeConfig(stmt: ConfigStmt, ctx: ExecutionContext): void {
  if (stmt.network) {
    // Switching network resets to that network's defaults, then applies any
    // accompanying URL overrides in the same statement.
    ctx.setNetwork(stmt.network, {
      nodeUrl:        stmt.nodeUrl,
      indexerUrl:     stmt.indexerUrl,
      proofServerUrl: stmt.proofServerUrl,
    });
  } else if (stmt.nodeUrl || stmt.indexerUrl || stmt.proofServerUrl) {
    // URL-only override: patch the current network config without resetting
    // the other URLs to their defaults.
    if (stmt.nodeUrl)        ctx.network = { ...ctx.network, nodeUrl:        stmt.nodeUrl };
    if (stmt.indexerUrl)     ctx.network = { ...ctx.network, indexerUrl:     stmt.indexerUrl };
    if (stmt.proofServerUrl) ctx.network = { ...ctx.network, proofServerUrl: stmt.proofServerUrl };
  } else {
    return;
  }
  logger.info(`config: network=${ctx.network.name}`, {
    indexer: ctx.network.indexerUrl,
    relay:   ctx.network.nodeUrl,
  });
}

// ---------------------------------------------------------------------------
// wallet — derives keys only; addresses are computed on demand per network
// ---------------------------------------------------------------------------

async function executeWallet(stmt: WalletStmt, ctx: ExecutionContext): Promise<void> {
  let mnemonic = stmt.mnemonic;
  if (isPgpArmored(mnemonic)) {
    logger.info(`wallet: decrypting mnemonic for "${stmt.name}" via gpg-agent`);
    mnemonic = await decryptWithGpg(mnemonic);
  }
  const instance = await deriveKeys(stmt.name, mnemonic, stmt.cachePaths);
  ctx.addWallet(instance);
  logger.info(`wallet: loaded "${stmt.name}"`);
}

// ---------------------------------------------------------------------------
// comment
// ---------------------------------------------------------------------------

function executeComment(stmt: CommentStmt): void {
  logger.info(`# ${stmt.message}`);
}

// ---------------------------------------------------------------------------
// inspect
// ---------------------------------------------------------------------------

function formatBalance(amount: bigint, decimals = 6): string {
  const major = amount / BigInt(10 ** decimals);
  const minor = amount % BigInt(10 ** decimals);
  return `${major}.${String(minor).padStart(decimals, '0')}`;
}

function executeInspect(stmt: InspectStmt, ctx: ExecutionContext): void {
  const w = ctx.getWallet(stmt.wallet);
  const addresses = computeAddresses(w, ctx.network.name);

  logger.info(`inspect: wallet "${w.name}" on ${ctx.network.name}`, {
    unshielded: addresses.unshielded,
    shielded:   addresses.shielded,
    dust:       addresses.dust,
  });

  if (w.balances) {
    const nightShielded   = w.balances.shielded[NIGHT_TOKEN_ID]   ?? 0n;
    const nightUnshielded = w.balances.unshielded[NIGHT_TOKEN_ID] ?? 0n;
    const otherTokens: Record<string, { shielded: string; unshielded: string }> = {};

    const allTokenIds = new Set([
      ...Object.keys(w.balances.shielded),
      ...Object.keys(w.balances.unshielded),
    ]);
    for (const id of allTokenIds) {
      if (id === NIGHT_TOKEN_ID) continue;
      const s = w.balances.shielded[id]   ?? 0n;
      const u = w.balances.unshielded[id] ?? 0n;
      if (s + u > 0n) {
        otherTokens[id] = { shielded: String(s), unshielded: String(u) };
      }
    }

    logger.info(`inspect: balances for "${w.name}"`, {
      NIGHT_shielded:          `${formatBalance(nightShielded)} NIGHT`,
      NIGHT_unshielded:        `${formatBalance(nightUnshielded)} NIGHT`,
      NIGHT_unregistered:      w.balances.unregisteredNightUtxos,
      NIGHT_registered:        w.balances.registeredNightUtxos,
      DUST:                    `${formatBalance(w.balances.dust, 15)} DUST`,
      ...(Object.keys(otherTokens).length > 0 ? { other: otherTokens } : {}),
    });

    const dg: DustGeneration | null = w.balances.dustGeneration;
    if (dg) {
      logger.info(`inspect: DUST generation for "${w.name}"`, {
        designated:   `${formatBalance(dg.designated)} NIGHT (${dg.numUtxos} UTXO${dg.numUtxos !== 1 ? 's' : ''})`,
        rate_per_day: `${formatBalance(dg.ratePerDay, 15)} DUST/day`,
        limit:        `${formatBalance(dg.limit, 15)} DUST`,
        fill_time:    dg.fillTime.getTime() > 0 ? dg.fillTime.toISOString().slice(0, 16) + ' UTC' : '(never)',
      });
    }

    if (w.balances.registeredUtxoList.length > 0) {
      logger.info(`inspect: registered UTXOs for "${w.name}"`, {
        utxos: w.balances.registeredUtxoList.map((u: RegisteredUtxo) => ({
          amount:         `${formatBalance(u.value)} NIGHT`,
          utxo:           `${u.intentHash}#${u.outputNo}`,
          registered_at:  u.ctime.toISOString().slice(0, 16) + ' UTC',
          owner:          u.owner,
        })),
      });
    }
    if (w.balances.dustContributorList.length > 0) {
      logger.info(`inspect: DUST contributors for "${w.name}"`, {
        contributors: w.balances.dustContributorList.map((c: DustContributor) => ({
          amount:        `${formatBalance(c.value)} NIGHT`,
          registered_at: c.ctime.toISOString().slice(0, 16) + ' UTC',
          ...(c.dtime ? { spent_at: c.dtime.toISOString().slice(0, 16) + ' UTC' } : {}),
        })),
      });
    }
  }
}

// ---------------------------------------------------------------------------
// send
// ---------------------------------------------------------------------------

/** Parse a decimal amount string to raw bigint units.
 *  NIGHT uses 6 implied decimal places; all other tokens are integer. */
function parseAmount(amountStr: string, tokenId: string): bigint {
  const s = amountStr.trim();
  if (tokenId !== NIGHT_TOKEN_ID) return BigInt(s);
  const [whole, frac = ''] = s.split('.');
  const f6 = frac.padEnd(6, '0').slice(0, 6);
  if (!/^\d+$/.test(whole) || !/^\d*$/.test(f6))
    throw new Error(`Invalid NIGHT amount "${amountStr}". Expected decimal, e.g. "100.5"`);
  return BigInt(whole) * 1_000_000n + BigInt(f6);
}

/** Resolve a `to:` value: if it matches a loaded wallet name, return that
 *  wallet's address for the given transfer type; otherwise treat as a raw
 *  bech32 address. */
function resolveRecipient(
  to:   string,
  type: 'shielded' | 'unshielded',
  ctx:  ExecutionContext,
): string {
  const wallet = ctx.wallets.get(to);
  if (!wallet) return to;
  const addresses = computeAddresses(wallet, ctx.network.name);
  return type === 'shielded' ? addresses.shielded : addresses.unshielded;
}

/** Resolve a token name to its canonical token ID via context bindings or the NIGHT shorthand. */
function resolveTokenId(name: string, ctx: ExecutionContext): string {
  if (name.toUpperCase() === 'NIGHT') return NIGHT_TOKEN_ID;
  return ctx.resolveTokenId(name);
}

async function executeSend(stmt: SendStmt, ctx: ExecutionContext): Promise<void> {
  const sender = ctx.getWallet(stmt.from);

  if (!stmt.unshielded && !stmt.shielded)
    throw new Error(`send: at least one of "unshielded" or "shielded" must be specified`);

  const requests: SendRequest[] = [];

  for (const [type, pool] of [['unshielded', stmt.unshielded], ['shielded', stmt.shielded]] as const) {
    if (!pool) continue;
    const toAddress = resolveRecipient(stmt.to, type, ctx);
    for (const [tokenName, amountStr] of Object.entries(pool)) {
      const tokenId = resolveTokenId(tokenName, ctx);
      const amount  = parseAmount(amountStr, tokenId);
      requests.push({ type, tokenId, amount, to: toAddress });
    }
  }

  const txHash = await sendTokens(sender, ctx.network, requests);

  if (stmt.name) {
    ctx.addTx(stmt.name, { txHash, submittedAt: new Date() });
    logger.info(`send: transaction bound as "${stmt.name}"`, { txHash });
  }
}

// ---------------------------------------------------------------------------
// designate / dedesignate
// ---------------------------------------------------------------------------

async function executeDesignate(stmt: DesignateStmt, ctx: ExecutionContext): Promise<void> {
  const w = ctx.getWallet(stmt.wallet);

  // Resolve optional receiver: wallet name → dust address, or pass raw bech32.
  let receiver: string | undefined;
  if (stmt.receiver) {
    const rw = ctx.wallets.get(stmt.receiver);
    receiver = rw ? computeAddresses(rw, ctx.network.name).dust : stmt.receiver;
  }

  const txHash = await designateForDust(w, ctx.network, receiver);

  if (txHash !== null && stmt.name) {
    ctx.addTx(stmt.name, { txHash, submittedAt: new Date() });
    logger.info(`designate: transaction bound as "${stmt.name}"`, { txHash });
  }
}

async function executeDedesignate(stmt: DedesignateStmt, ctx: ExecutionContext): Promise<void> {
  const w = ctx.getWallet(stmt.wallet);

  const txHash = await dedesignateFromDust(w, ctx.network);

  if (stmt.name) {
    ctx.addTx(stmt.name, { txHash, submittedAt: new Date() });
    logger.info(`dedesignate: transaction bound as "${stmt.name}"`, { txHash });
  }
}

// ---------------------------------------------------------------------------
// deploy
// ---------------------------------------------------------------------------

async function executeDeploy(stmt: DeployStmt, ctx: ExecutionContext): Promise<void> {
  const w = ctx.getWallet(stmt.wallet);
  const contractAddress = await deployManagedContract(w, ctx.network, stmt.managed, stmt.witnesses);
  if (stmt.name) {
    ctx.addContract(stmt.name, contractAddress);
    logger.info(`deploy: contract bound as "${stmt.name}"`, { contractAddress });
  }
}

// ---------------------------------------------------------------------------
// mint
// ---------------------------------------------------------------------------

async function executeMint(stmt: MintStmt, ctx: ExecutionContext): Promise<void> {
  const w               = ctx.getWallet(stmt.wallet);
  const contractAddress = ctx.resolveContract(stmt.contract);
  const amount          = BigInt(stmt.amount);
  if (amount <= 0n) throw new Error(`mint: amount must be positive (got ${stmt.amount})`);
  const pool            = stmt.pool ?? 'shielded';

  let txHash: string;
  if (pool === 'unshielded') {
    const result = await mintUnshieldedTokens(w, ctx.network, contractAddress, stmt.managed, amount);
    txHash = result.txHash;
    if (stmt.tokenName) {
      // The on-chain token type is the first 32 bytes of the contract address (64-char hex).
      // Both shielded and unshielded variants of the same fungible token share this type ID;
      // the pool (shielded vs unshielded) is always specified separately at send time.
      ctx.addToken(stmt.tokenName, result.tokenType);
      logger.info(`mint: token type bound as "${stmt.tokenName}"`, { tokenType: result.tokenType });
    }
  } else {
    const result = await mintShieldedTokens(w, ctx.network, contractAddress, stmt.managed, amount);
    txHash = result.txHash;
    if (stmt.tokenName) {
      ctx.addToken(stmt.tokenName, result.tokenType);
      logger.info(`mint: token type bound as "${stmt.tokenName}"`, { tokenType: result.tokenType });
    }
  }

  if (stmt.name) {
    ctx.addTx(stmt.name, { txHash, submittedAt: new Date() });
    logger.info(`mint: transaction bound as "${stmt.name}"`, { txHash });
  }
}

// ---------------------------------------------------------------------------
// contract
// ---------------------------------------------------------------------------

async function executeContract(stmt: ContractStmt, ctx: ExecutionContext): Promise<void> {
  const address = ctx.resolveContract(stmt.address);
  logger.info(`contract: querying state of ${address}`);
  const state = await queryContractState(address, ctx.network, stmt.managed);
  logger.info(`contract: state of ${address}`, state);
}

// ---------------------------------------------------------------------------
// sleep
// ---------------------------------------------------------------------------

async function executeSleep(stmt: SleepStmt): Promise<void> {
  logger.info(`sleep: waiting ${stmt.seconds}s`);
  await new Promise(r => setTimeout(r, stmt.seconds * 1000));
}

// ---------------------------------------------------------------------------
// wait
// ---------------------------------------------------------------------------

async function executeWait(stmt: WaitStmt, ctx: ExecutionContext): Promise<void> {
  const cond = stmt.condition;
  switch (cond.type) {
    case 'synced': {
      const w = ctx.getWallet(cond.wallet);
      if (w.facade) {
        await refreshSync(w);
      } else {
        await startAndSync(w, ctx.network);
      }
      break;
    }
    case 'confirmed': {
      const tx = ctx.getTx(cond.tx);
      logger.info(`wait: confirming transaction "${cond.tx}"`, { txHash: tx.txHash });
      const result = await waitForConfirmation(tx.txHash, ctx.network.indexerUrl);
      logger.info(`wait: transaction "${cond.tx}" confirmed`, {
        txHash:        tx.txHash,
        blockHeight:   result.blockHeight,
        status:        result.status,
        ...(result.paidFees     !== undefined && { dustPaid:      result.paidFees }),
        ...(result.estimatedFees !== undefined && { dustEstimated: result.estimatedFees }),
      });
      break;
    }
    case 'dust-gte': {
      const w         = ctx.getWallet(cond.wallet);
      const threshold = parseDustAmount(cond.amount);
      await waitForDustBalance(w, ctx.network, threshold);
      break;
    }
    case 'night-gte': {
      const w         = ctx.getWallet(cond.wallet);
      const threshold = parseNightAmount(cond.amount);
      await waitForNightBalance(w, ctx.network, threshold);
      break;
    }
  }
}

// ---------------------------------------------------------------------------
// chain-tip
// ---------------------------------------------------------------------------

async function executeChainTip(_stmt: ChainTipStmt, ctx: ExecutionContext): Promise<void> {
  logger.info(`chain-tip: querying ${ctx.network.indexerUrl}`);
  const result = await queryChainTip(ctx.network.indexerUrl);
  if (result.height !== null) {
    logger.info(`chain-tip: current height`, { height: result.height, network: ctx.network.name });
  } else {
    logger.info(`chain-tip: response received (schema may differ)`, { data: result.raw });
  }
}

// ---------------------------------------------------------------------------
// new-wallet
// ---------------------------------------------------------------------------

async function executeNewWallet(stmt: NewWalletStmt, ctx: ExecutionContext): Promise<void> {
  const instance = await generateWallet(stmt.name);
  ctx.addWallet(instance);

  // Register a lazy pre-seed callback. It runs inside startAndSync() the first
  // time this wallet is synced. Using the empty-reference cache so no running
  // reference wallet is needed.
  instance.preSeedFn = async () => {
    await preSeedSyncState(instance, ctx.network);
  };

  logger.info(`new-wallet: "${stmt.name}" created and registered (seed phrase logged above)`);
}

// ---------------------------------------------------------------------------
// sweep
// ---------------------------------------------------------------------------

async function executeSweep(stmt: SweepStmt, ctx: ExecutionContext): Promise<void> {
  const source = ctx.getWallet(stmt.from);

  // Ensure the wallet is synced so we can read current balances.
  // Always refresh when the facade is running: the wallet may have recently
  // submitted a transaction whose change UTXO hasn't been observed yet by
  // the facade's subscription, which would cause "Insufficient funds".
  if (!source.facade) {
    await startAndSync(source, ctx.network);
  } else {
    await refreshSync(source);
  }

  const balances = source.balances!;
  const requests: SendRequest[] = [];

  // Shielded pool — fees are paid in DUST, so we can send the full amount.
  const shieldedTo = resolveRecipient(stmt.to, 'shielded', ctx);
  for (const [tokenId, amount] of Object.entries(balances.shielded)) {
    if (amount > 0n) requests.push({ type: 'shielded', tokenId, amount, to: shieldedTo });
  }

  // Unshielded pool — transaction fees are paid in DUST, not NIGHT, so the
  // full NIGHT balance can be swept without reserving any buffer.
  const unshieldedTo = resolveRecipient(stmt.to, 'unshielded', ctx);
  for (const [tokenId, amount] of Object.entries(balances.unshielded)) {
    if (amount > 0n) requests.push({ type: 'unshielded', tokenId, amount, to: unshieldedTo });
  }

  if (requests.length === 0) {
    logger.info(`sweep: wallet "${source.name}" has no tokens to sweep`);
    return;
  }

  logger.info(`sweep: sweeping ${requests.length} token type(s) from "${source.name}" to "${stmt.to}"`);
  const txHash = await sendTokens(source, ctx.network, requests);

  if (stmt.name) {
    ctx.addTx(stmt.name, { txHash, submittedAt: new Date() });
    logger.info(`sweep: transaction bound as "${stmt.name}"`, { txHash });
  }
}

// ---------------------------------------------------------------------------
// destroy-wallet
// ---------------------------------------------------------------------------

async function executeDestroyWallet(stmt: DestroyWalletStmt, ctx: ExecutionContext): Promise<void> {
  // Use an internal tx name so we can always wait for confirmation, regardless
  // of whether the caller supplied their own name.
  const internalName = `__destroy_${stmt.wallet}__`;
  await executeSweep({ kind: 'sweep', from: stmt.wallet, to: stmt.to, name: internalName }, ctx);

  // If the caller wants a public binding, alias it now (before waiting).
  if (stmt.name) {
    const txResult = ctx.txs.get(internalName);
    if (txResult) ctx.addTx(stmt.name, txResult);
  }

  // Wait for the sweep to confirm before touching the cache.
  const txResult = ctx.txs.get(internalName);
  if (txResult) {
    logger.info(`destroy-wallet: waiting for "${stmt.wallet}" sweep to confirm`, { txHash: txResult.txHash });
    await waitForConfirmation(txResult.txHash, ctx.network.indexerUrl);
    logger.info(`destroy-wallet: "${stmt.wallet}" sweep confirmed`);
  }

  // Delete the on-disk sync-state cache but leave the facade running.
  // Stopping the facade here would force any subsequent "wait synced" on this
  // wallet (e.g. in a post-destroy inspection loop) to do a full genesis scan.
  const instance = ctx.getWallet(stmt.wallet);
  deleteSyncStateCache(instance);
  logger.info(`destroy-wallet: "${stmt.wallet}" complete`);
}

// ---------------------------------------------------------------------------
// tx-info
// ---------------------------------------------------------------------------

async function executeTxInfo(stmt: TxInfoStmt, ctx: ExecutionContext): Promise<void> {
  // Resolve the tx: either a named binding from ctx.txs or a raw hash.
  let txHash: string;
  const bound = ctx.txs.get(stmt.tx);
  if (bound) {
    txHash = bound.txHash;
    logger.info(`tx-info: looking up "${stmt.tx}"`, { txHash });
  } else {
    txHash = stmt.tx;
    logger.info(`tx-info: looking up raw hash`, { txHash });
  }

  const info = await queryTxInfo(txHash, ctx.network.indexerUrl);
  if (!info) {
    logger.info(`tx-info: transaction not found (may not be indexed yet)`, { txHash });
    return;
  }

  logger.info(`tx-info: transaction details`, {
    hash:        info.hash,
    blockHeight: info.blockHeight,
    status:      info.status,
  });
}

// ---------------------------------------------------------------------------
// expect-fail
// ---------------------------------------------------------------------------

async function executeExpectFail(stmt: ExpectFailStmt, ctx: ExecutionContext): Promise<void> {
  try {
    await executeStmt(stmt.stmt, ctx);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (stmt.message) {
      if (!msg.toLowerCase().includes(stmt.message.toLowerCase()))
        throw new Error(
          `expect-fail: error occurred but message did not match expected fragment.\n` +
          `  Expected: "${stmt.message}"\n  Got:      "${msg}"`,
        );
    }
    logger.info(`expect-fail: inner statement failed as expected`, { error: msg });
    return;
  }
  // Inner statement succeeded — that's the failure mode for expect-fail.
  throw new Error(
    `expect-fail: inner statement succeeded, but failure was expected` +
    (stmt.message ? ` (expected error: "${stmt.message}")` : ''),
  );
}

// ---------------------------------------------------------------------------
// graphql
// ---------------------------------------------------------------------------

async function executeGraphql(stmt: GraphqlStmt, ctx: ExecutionContext): Promise<void> {
  logger.info(`graphql: querying ${ctx.network.indexerUrl}`);
  if (stmt.variables) logger.debug(`graphql: variables`, stmt.variables);

  const response = await runGraphql(ctx.network.indexerUrl, stmt.query, stmt.variables);

  if (response.errors && (response.errors as unknown[]).length > 0) {
    logger.warn(`graphql: response contains errors`, { errors: response.errors });
  }

  logger.info(`graphql: response`, { data: response.data });

  if (stmt.name) {
    ctx.addResult(stmt.name, response.data);
    logger.info(`graphql: result bound as "${stmt.name}"`);
  }
}

// ---------------------------------------------------------------------------
// for
// ---------------------------------------------------------------------------

async function executeFor(stmt: ForStmt, ctx: ExecutionContext): Promise<void> {
  // Build the ordered list of iteration values (all strings — the loop var is always a string).
  const iterations: string[] =
    stmt.in.kind === 'range'
      ? (() => {
          const vals: string[] = [];
          for (let n = stmt.in.lo; n < stmt.in.hi; n += stmt.in.step) vals.push(String(n));
          return vals;
        })()
      : stmt.in.values.slice();

  if (iterations.length === 0) {
    logger.info(`for: zero iterations — body skipped`);
    return;
  }

  const runIteration = (val: string) => {
    const vars: Vars = { [stmt.var]: val };
    return (async () => {
      for (const step of stmt.steps) {
        await executeStmt(applyVars(step, vars), ctx);
      }
    })();
  };

  if (stmt.parallel) {
    logger.info(`for: launching ${iterations.length} parallel iteration(s) (var=${stmt.var})`);
    const results = await Promise.allSettled(iterations.map(runIteration));
    const failures = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (failures.length > 0) {
      const msgs = failures.map(f =>
        f.reason instanceof Error ? f.reason.message : String(f.reason),
      ).join('; ');
      throw new Error(`for: ${failures.length} of ${iterations.length} parallel iteration(s) failed: ${msgs}`);
    }
    logger.info(`for: all ${iterations.length} parallel iteration(s) finished`);
  } else {
    logger.info(`for: ${iterations.length} sequential iteration(s) (var=${stmt.var})`);
    for (const val of iterations) {
      await runIteration(val);
    }
  }
}

// ---------------------------------------------------------------------------
// parallel
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// defer
// ---------------------------------------------------------------------------

function executeDefer(stmt: DeferStmt, ctx: ExecutionContext): void {
  // Register this block's steps as a group; executeScenario runs groups in LIFO
  // order but steps within each group in declaration order.
  ctx.deferredSteps.push(stmt.steps);
  logger.debug(`defer: registered ${stmt.steps.length} step(s) for cleanup`);
}

async function executeParallel(stmt: ParallelStmt, ctx: ExecutionContext): Promise<void> {
  logger.info(`parallel: launching ${stmt.steps.length} concurrent branch(es)`);

  // Promise.allSettled waits for every branch regardless of individual failures,
  // consistent with "no cross-branch cancellation once started" (design-history.md).
  const results = await Promise.allSettled(
    stmt.steps.map(step => executeStmt(step, ctx)),
  );

  const failures = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (failures.length > 0) {
    const msgs = failures.map(f =>
      f.reason instanceof Error ? f.reason.message : String(f.reason),
    ).join('; ');
    throw new Error(`parallel: ${failures.length} of ${stmt.steps.length} branch(es) failed: ${msgs}`);
  }
  logger.info(`parallel: all ${stmt.steps.length} branch(es) finished`);
}

// ---------------------------------------------------------------------------
// inspect-contract
// ---------------------------------------------------------------------------

async function executeInspectContract(stmt: InspectContractStmt): Promise<void> {
  logger.info(`inspect-contract: loading ${stmt.managed}`);
  const result = await inspectContract(stmt.managed);
  logger.info(`inspect-contract: "${result.contractName}"`, {
    entryPoints: result.entryPoints.length > 0 ? result.entryPoints : '(none detected)',
    zkKeyFiles:  result.zkKeyFiles.length  > 0 ? result.zkKeyFiles  : '(none found)',
    hasLedger:   result.hasLedger,
  });
}
