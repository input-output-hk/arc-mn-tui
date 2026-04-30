import type { Scenario, Stmt, LoggingStmt, ConfigStmt, WalletStmt, InspectStmt, WaitStmt } from '../ast.js';
import { ExecutionContext } from './context.js';
import { deriveKeys, computeAddresses, startAndSync } from './wallet.js';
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

const NIGHT_TOKEN_ID = '0'.repeat(64);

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
// wait
// ---------------------------------------------------------------------------

async function executeWait(stmt: WaitStmt, ctx: ExecutionContext): Promise<void> {
  const cond = stmt.condition;
  switch (cond.type) {
    case 'synced': {
      const w = ctx.getWallet(cond.wallet);
      if (w.synced) {
        logger.debug(`wait: "${w.name}" already synced`);
        return;
      }
      await startAndSync(w, ctx.network);
      break;
    }
  }
}
