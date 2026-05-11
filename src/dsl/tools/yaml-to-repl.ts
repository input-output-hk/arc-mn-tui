// ---------------------------------------------------------------------------
// Convert a parsed Scenario (or list of Stmts) to the equivalent REPL text
// commands, one per line.
//
// Statements that have no text-syntax equivalent (e.g. expect-fail, which
// uses a nested step) are emitted as YAML-format comments so nothing is lost.
// ---------------------------------------------------------------------------

import type { Stmt, Scenario, DeferStmt, ParallelStmt, ForStmt, ForRange } from '../ast.js';

function forRangeToText(r: ForRange): string {
  if (r.kind === 'list') return `list ${r.values.join(' ')}`;
  if (r.lo === 0 && r.step === 1) return `range(${r.hi})`;
  if (r.step === 1)               return `range(${r.lo}, ${r.hi})`;
  return `range(${r.lo}, ${r.hi}, ${r.step})`;
}

function stmtToText(stmt: Stmt): string[] {
  switch (stmt.kind) {
    case 'logging': {
      const lines: string[] = [];
      if (stmt.consoleLevel) lines.push(`logging ${stmt.consoleLevel}`);
      if (stmt.file) {
        const lvl = stmt.fileLevel ? ` ${stmt.fileLevel}` : '';
        lines.push(`logging file ${stmt.file}${lvl}`);
      }
      return lines;
    }

    case 'config': {
      const lines: string[] = [];
      if (stmt.network)        lines.push(`config network ${stmt.network}`);
      if (stmt.indexerUrl)     lines.push(`config indexer ${stmt.indexerUrl}`);
      if (stmt.nodeUrl)        lines.push(`config relay ${stmt.nodeUrl}`);
      if (stmt.proofServerUrl) lines.push(`config proof ${stmt.proofServerUrl}`);
      return lines;
    }

    case 'wallet': {
      // syncState is representable via "cache <dir>".
      // levelDb path is YAML-only (not expressible in text syntax; the REPL uses a default).
      const cache = stmt.cachePaths?.syncState ? ` cache ${stmt.cachePaths.syncState}` : '';
      return [`wallet ${stmt.name} ${stmt.mnemonic}${cache}`];
    }

    case 'comment':
      return [`# ${stmt.message}`];

    case 'inspect':
      return [`inspect ${stmt.wallet}`];

    case 'send': {
      const lines: string[] = [];
      const name = stmt.name ? ` as ${stmt.name}` : '';

      if (stmt.shielded) {
        for (const [token, amount] of Object.entries(stmt.shielded)) {
          lines.push(`send ${amount} ${token} from ${stmt.from} to ${stmt.to} shielded${name}`);
        }
      }
      if (stmt.unshielded) {
        for (const [token, amount] of Object.entries(stmt.unshielded)) {
          lines.push(`send ${amount} ${token} from ${stmt.from} to ${stmt.to}${name}`);
        }
      }
      return lines;
    }

    case 'designate': {
      const to   = stmt.receiver ? ` to ${stmt.receiver}` : '';
      const name = stmt.name ? ` as ${stmt.name}` : '';
      return [`designate ${stmt.wallet}${to}${name}`];
    }

    case 'dedesignate': {
      const name = stmt.name ? ` as ${stmt.name}` : '';
      return [`dedesignate ${stmt.wallet}${name}`];
    }

    case 'deploy': {
      const wit  = stmt.witnesses ? ` witnesses ${stmt.witnesses}` : '';
      const name = stmt.name ? ` as ${stmt.name}` : '';
      return [`deploy ${stmt.managed} from ${stmt.wallet}${wit}${name}`];
    }

    case 'mint': {
      const pool  = stmt.pool === 'unshielded' ? ' unshielded' : '';
      const name  = stmt.name      ? ` as ${stmt.name}`          : '';
      const token = stmt.tokenName ? ` token ${stmt.tokenName}`  : '';
      return [`mint ${stmt.amount} from ${stmt.wallet} at ${stmt.contract} managed ${stmt.managed}${pool}${token}${name}`];
    }

    case 'contract': {
      const managed = stmt.managed ? ` managed ${stmt.managed}` : '';
      return [`contract ${stmt.address}${managed}`];
    }

    case 'wait':
      if (stmt.condition.type === 'synced')    return [`wait synced ${stmt.condition.wallet}`];
      if (stmt.condition.type === 'confirmed') return [`wait confirmed ${stmt.condition.tx}`];
      if (stmt.condition.type === 'dust-gte')  return [`wait dust ${stmt.condition.wallet} gte ${stmt.condition.amount}`];
      if (stmt.condition.type === 'night-gte') return [`wait night ${stmt.condition.wallet} gte ${stmt.condition.amount}`];
      return [];

    case 'sleep':
      return [`sleep ${stmt.seconds}`];

    case 'chain-tip':
      return [`chain-tip`];

    case 'new-wallet':
      return [`new-wallet ${stmt.name}`];

    case 'sweep': {
      const name = stmt.name ? ` as ${stmt.name}` : '';
      return [`sweep from ${stmt.from} to ${stmt.to}${name}`];
    }

    case 'tx-info':
      return [`tx-info ${stmt.tx}`];

    case 'destroy-wallet': {
      const name = stmt.name ? ` as ${stmt.name}` : '';
      return [`destroy-wallet ${stmt.wallet} to ${stmt.to}${name}`];
    }

    case 'inspect-contract':
      return [`inspect-contract ${stmt.managed}`];

    case 'expect-fail': {
      // No text syntax — emit as a YAML comment block.
      const inner = stmtToText(stmt.stmt).join(' ; ');
      const msg   = stmt.message ? ` (expected: "${stmt.message}")` : '';
      return [`# expect-fail${msg}: ${inner}`];
    }

    case 'graphql': {
      // Inline the query on one line; strip newlines for text syntax.
      const q    = stmt.query.replace(/\s+/g, ' ').trim();
      const name = stmt.name ? ` as ${stmt.name}` : '';
      return [`graphql "${q}"${name}`];
    }

    case 'defer': {
      const lines: string[] = ['defer'];
      for (const step of (stmt as DeferStmt).steps) {
        lines.push(...stmtToText(step).map(l => `  ${l}`));
      }
      lines.push('end');
      return lines;
    }

    case 'parallel': {
      const lines: string[] = ['parallel'];
      for (const step of (stmt as ParallelStmt).steps) {
        // Indent each branch for readability; parseTextStmt trims leading whitespace.
        lines.push(...stmtToText(step).map(l => `  ${l}`));
      }
      lines.push('end');
      return lines;
    }

    case 'for': {
      const s = stmt as ForStmt;
      const keyword = s.parallel ? 'for-parallel' : 'for';
      const range   = forRangeToText(s.in);
      const lines: string[] = [`${keyword} ${s.var} in ${range}`];
      for (const step of s.steps) {
        lines.push(...stmtToText(step).map(l => `  ${l}`));
      }
      lines.push('end');
      return lines;
    }

    default:
      return [`# (unrecognised statement kind)`];
  }
}

export function scenarioToRepl(scenario: Scenario): string {
  const lines: string[] = [`# Scenario: ${scenario.name}`, ''];
  for (const stmt of scenario.steps) {
    lines.push(...stmtToText(stmt));
  }
  return lines.join('\n');
}
