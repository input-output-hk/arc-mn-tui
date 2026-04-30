import type { Stmt, NetworkName, LogLevel, SendStmt } from '../ast.js';

// ---------------------------------------------------------------------------
// Line-oriented text syntax → Stmt
//
// Grammar (one statement per line):
//   inspect <wallet>
//   wait synced <wallet>
//   wait confirmed <tx-name>
//   config network <mainnet|preprod|preview|undeployed>
//   config indexer <url>
//   config relay <url>
//   config proof <url>
//   logging <level>
//   logging file <path> [<level>]
//   wallet <name> <mnemonic...>
//   send <amount> [NIGHT|<tokenId>] from <wallet> to <wallet-or-addr> [shielded] [as <name>]
// ---------------------------------------------------------------------------

const VALID_NETWORKS = new Set<string>(['mainnet', 'preprod', 'preview', 'undeployed']);
const VALID_LEVELS   = new Set<string>(['trace', 'debug', 'info', 'warn', 'error']);

export class ParseError extends Error {}

export function parseTextStmt(line: string): Stmt | null {
  const trimmed = line.trim();
  if (trimmed === '' || trimmed.startsWith('#')) return null;

  const tokens = trimmed.split(/\s+/);
  const [cmd, ...rest] = tokens;

  switch (cmd) {
    case 'inspect': {
      if (rest.length !== 1)
        throw new ParseError(`Usage: inspect <wallet>`);
      return { kind: 'inspect', wallet: rest[0] };
    }

    case 'wait': {
      if (rest.length === 2 && rest[0] === 'synced')
        return { kind: 'wait', condition: { type: 'synced', wallet: rest[1] } };
      if (rest.length === 2 && rest[0] === 'confirmed')
        return { kind: 'wait', condition: { type: 'confirmed', tx: rest[1] } };
      throw new ParseError(`Usage: wait synced <wallet>  OR  wait confirmed <tx-name>`);
    }

    case 'config': {
      if (rest.length < 2)
        throw new ParseError(`Usage: config network|indexer|relay|proof <value>`);
      const [sub, ...vals] = rest;
      const val = vals.join(' ');
      switch (sub) {
        case 'network':
          if (!VALID_NETWORKS.has(val))
            throw new ParseError(`Invalid network "${val}". Must be one of: ${[...VALID_NETWORKS].join(', ')}`);
          return { kind: 'config', network: val as NetworkName };
        case 'indexer':
          return { kind: 'config', indexerUrl: val };
        case 'relay':
          return { kind: 'config', nodeUrl: val };
        case 'proof':
          return { kind: 'config', proofServerUrl: val };
        default:
          throw new ParseError(`Unknown config key "${sub}". Must be one of: network, indexer, relay, proof`);
      }
    }

    case 'logging': {
      if (rest.length === 0)
        throw new ParseError(`Usage: logging <level>  OR  logging file <path> [<level>]`);
      if (rest[0] === 'file') {
        if (rest.length < 2)
          throw new ParseError(`Usage: logging file <path> [<level>]`);
        const filePath = rest[1];
        const fileLevel = rest[2];
        if (fileLevel && !VALID_LEVELS.has(fileLevel))
          throw new ParseError(`Invalid level "${fileLevel}". Must be one of: ${[...VALID_LEVELS].join(', ')}`);
        return { kind: 'logging', file: filePath, fileLevel: fileLevel as LogLevel | undefined };
      }
      const level = rest[0];
      if (!VALID_LEVELS.has(level))
        throw new ParseError(`Invalid level "${level}". Must be one of: ${[...VALID_LEVELS].join(', ')}`);
      return { kind: 'logging', consoleLevel: level as LogLevel };
    }

    case 'wallet': {
      // wallet <name> <word1> <word2> ... <word24>
      if (rest.length < 2)
        throw new ParseError(`Usage: wallet <name> <mnemonic words...>`);
      const [name, ...mnemonicWords] = rest;
      return { kind: 'wallet', name, mnemonic: mnemonicWords.join(' ') };
    }

    case 'send': {
      // send <amount> [NIGHT|<tokenId>] from <wallet> to <wallet-or-addr> [shielded] [as <name>]
      // Canonical form: tokens = rest array after splitting on keywords
      // Find 'from' and 'to' anchors
      const fromIdx = rest.indexOf('from');
      const toIdx   = rest.indexOf('to');
      if (fromIdx === -1 || toIdx === -1 || fromIdx >= toIdx)
        throw new ParseError(`Usage: send <amount> [NIGHT] from <wallet> to <wallet-or-addr> [shielded] [as <name>]`);

      // Amount (+ optional token) before 'from'
      const amtParts = rest.slice(0, fromIdx);
      if (amtParts.length === 0)
        throw new ParseError(`send: amount is required`);
      const amount = amtParts[0];
      const token  = amtParts.length > 1 ? amtParts[1] : undefined;

      const from      = rest[fromIdx + 1];
      if (!from) throw new ParseError(`send: wallet name required after "from"`);

      // Everything after 'to' up to optional 'shielded' and 'as' keywords
      const afterTo = rest.slice(toIdx + 1);
      const shieldedIdx = afterTo.indexOf('shielded');
      const asIdx       = afterTo.indexOf('as');
      const toVal  = afterTo[0];
      if (!toVal) throw new ParseError(`send: recipient required after "to"`);

      const stmt: SendStmt = { kind: 'send', from, to: toVal, amount };
      if (token)                            stmt.token = token;
      if (shieldedIdx !== -1)               stmt.type  = 'shielded';
      if (asIdx !== -1 && afterTo[asIdx + 1]) stmt.name = afterTo[asIdx + 1];
      return stmt;
    }

    default:
      throw new ParseError(`Unknown command "${cmd}". Commands: inspect, wait, config, logging, wallet, send`);
  }
}
