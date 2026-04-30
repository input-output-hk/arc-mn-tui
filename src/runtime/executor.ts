import type { Scenario, Stmt, LoggingStmt, ConfigStmt, WalletStmt, InspectStmt, SendStmt, WaitStmt } from '../ast.js';
import { ExecutionContext } from './context.js';
import { deriveKeys, computeAddresses, startAndSync, refreshSync, sendTokens, waitForConfirmation, NIGHT_TOKEN_ID, type SendRequest } from './wallet.js';
import { logger } from '../logger.js';

// ---------------------------------------------------------------------------
// Scenario executor
// ---------------------------------------------------------------------------

export async function executeScenario(scenario: Scenario): Promise<void> {
  const ctx = new ExecutionContext();
  logger.info(`scenario: ${scenario.name}`);
  for (const stmt of scenario.steps) {
    await executeStmt(stmt, ctx);
  }
}

export async function executeStmt(stmt: Stmt, ctx: ExecutionContext): Promise<void> {
  switch (stmt.kind) {
    case 'logging': return executeLogging(stmt);
    case 'config':  return executeConfig(stmt, ctx);
    case 'wallet':  return executeWallet(stmt, ctx);
    case 'inspect': return executeInspect(stmt, ctx);
    case 'send':    return executeSend(stmt, ctx);
    case 'wait':    return executeWait(stmt, ctx);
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
    ctx.setNetwork(stmt.network, {
      nodeUrl:        stmt.nodeUrl,
      indexerUrl:     stmt.indexerUrl,
      proofServerUrl: stmt.proofServerUrl,
    });
    logger.info(`config: network=${ctx.network.name}`, {
      indexer: ctx.network.indexerUrl,
      relay:   ctx.network.nodeUrl,
    });
  }
}

// ---------------------------------------------------------------------------
// wallet — derives keys only; addresses are computed on demand per network
// ---------------------------------------------------------------------------

async function executeWallet(stmt: WalletStmt, ctx: ExecutionContext): Promise<void> {
  const instance = await deriveKeys(stmt.name, stmt.mnemonic, stmt.cachePaths);
  ctx.addWallet(instance);
  logger.info(`wallet: loaded "${stmt.name}"`);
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
        otherTokens[id.slice(0, 8) + '…'] = { shielded: String(s), unshielded: String(u) };
      }
    }

    logger.info(`inspect: balances for "${w.name}"`, {
      NIGHT_shielded:   `${formatBalance(nightShielded)} NIGHT`,
      NIGHT_unshielded: `${formatBalance(nightUnshielded)} NIGHT`,
      DUST:             `${formatBalance(w.balances.dust, 15)} DUST`,
      ...(Object.keys(otherTokens).length > 0 ? { other: otherTokens } : {}),
    });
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

async function executeSend(stmt: SendStmt, ctx: ExecutionContext): Promise<void> {
  const sender    = ctx.getWallet(stmt.from);
  const type      = stmt.type ?? 'unshielded';
  const tokenId   = (!stmt.token || stmt.token.toUpperCase() === 'NIGHT')
    ? NIGHT_TOKEN_ID
    : stmt.token;
  const amount    = parseAmount(stmt.amount, tokenId);
  const toAddress = resolveRecipient(stmt.to, type, ctx);

  const requests: SendRequest[] = [{ type, tokenId, amount, to: toAddress }];

  const txHash = await sendTokens(sender, ctx.network, requests);

  if (stmt.name) {
    ctx.addTx(stmt.name, { txHash, submittedAt: new Date() });
    logger.info(`send: transaction bound as "${stmt.name}"`, { txHash });
  }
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
        txHash:      tx.txHash,
        blockHeight: result.blockHeight,
        status:      result.status,
      });
      break;
    }
  }
}
