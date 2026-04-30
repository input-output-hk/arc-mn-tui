import type { Stmt, NetworkName, LogLevel } from '../ast.js';

// ---------------------------------------------------------------------------
// Line-oriented text syntax → Stmt
//
// Grammar (one statement per line):
//   inspect <wallet>
//   wait synced <wallet>
//   config network <mainnet|preprod|preview|undeployed>
//   config indexer <url>
//   config relay <url>
//   config proof <url>
//   logging <level>
//   logging file <path> [<level>]
//   wallet <name> <mnemonic...>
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
      if (rest.length !== 2 || rest[0] !== 'synced')
        throw new ParseError(`Usage: wait synced <wallet>`);
      return { kind: 'wait', condition: { type: 'synced', wallet: rest[1] } };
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

    default:
      throw new ParseError(`Unknown command "${cmd}". Commands: inspect, wait, config, logging, wallet`);
  }
}
