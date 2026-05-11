import type { Stmt, NetworkName, LogLevel, SendStmt, DesignateStmt, DedesignateStmt, DeployStmt, MintStmt, ContractStmt, CommentStmt, SleepStmt, NewWalletStmt, SweepStmt, DestroyWalletStmt, TxInfoStmt, InspectContractStmt, GraphqlStmt } from '../ast.js';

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
//   designate <wallet> [to <receiver>] [as <name>]
//   dedesignate <wallet> [as <name>]
//   deploy <managed-path> from <wallet> [witnesses <witnesses-path>] [as <name>]
//   mint <amount> from <wallet> at <contract> [managed <path>] [unshielded] [as <name>]
//   contract <address> [managed <path>]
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
    case 'comment': {
      // comment <message text...>
      if (rest.length === 0) throw new ParseError(`Usage: comment <message>`);
      const stmt: CommentStmt = { kind: 'comment', message: rest.join(' ') };
      return stmt;
    }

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
      // wait dust <wallet> gte <amount>
      if (rest.length === 4 && rest[0] === 'dust' && rest[2] === 'gte')
        return { kind: 'wait', condition: { type: 'dust-gte', wallet: rest[1], amount: rest[3] } };
      // wait night <wallet> gte <amount>
      if (rest.length === 4 && rest[0] === 'night' && rest[2] === 'gte')
        return { kind: 'wait', condition: { type: 'night-gte', wallet: rest[1], amount: rest[3] } };
      throw new ParseError(`Usage: wait synced <wallet>  |  wait confirmed <tx-name>  |  wait dust <wallet> gte <amount>  |  wait night <wallet> gte <amount>`);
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
      // wallet <name> <word1> <word2> ... [cache <dir>]
      if (rest.length < 2)
        throw new ParseError(`Usage: wallet <name> <mnemonic words...> [cache <dir>]`);
      const [name, ...remaining] = rest;

      // Optional "cache <dir>" suffix — "cache" is not a BIP39 word so it is
      // unambiguous as a keyword at the second-to-last position.
      let cachePath: string | undefined;
      let mnemonicWords = remaining;
      if (remaining.length >= 3 && remaining[remaining.length - 2] === 'cache') {
        cachePath = remaining[remaining.length - 1];
        mnemonicWords = remaining.slice(0, remaining.length - 2);
      }

      const stmt: import('../ast.js').WalletStmt = { kind: 'wallet', name, mnemonic: mnemonicWords.join(' ') };
      if (cachePath) stmt.cachePaths = { syncState: cachePath };
      return stmt;
    }

    case 'send': {
      // send <amount> [NIGHT|<tokenId>] from <wallet> to <wallet-or-addr> [shielded] [as <name>]
      const fromIdx = rest.indexOf('from');
      const toIdx   = rest.indexOf('to');
      if (fromIdx === -1 || toIdx === -1 || fromIdx >= toIdx)
        throw new ParseError(`Usage: send <amount> [NIGHT] from <wallet> to <wallet-or-addr> [shielded] [as <name>]`);

      const amtParts = rest.slice(0, fromIdx);
      if (amtParts.length === 0) throw new ParseError(`send: amount is required`);
      const amount    = amtParts[0];
      const tokenName = amtParts.length > 1 ? amtParts[1] : 'NIGHT';

      const from = rest[fromIdx + 1];
      if (!from) throw new ParseError(`send: wallet name required after "from"`);

      const afterTo     = rest.slice(toIdx + 1);
      const shieldedIdx = afterTo.indexOf('shielded');
      const asIdx       = afterTo.indexOf('as');
      const toVal       = afterTo[0];
      if (!toVal) throw new ParseError(`send: recipient required after "to"`);

      const pool: Record<string, string> = { [tokenName]: amount };
      const stmt: SendStmt = { kind: 'send', from, to: toVal };
      if (shieldedIdx !== -1) stmt.shielded   = pool;
      else                    stmt.unshielded  = pool;
      if (asIdx !== -1 && afterTo[asIdx + 1]) stmt.name = afterTo[asIdx + 1];
      return stmt;
    }

    case 'designate': {
      // designate <wallet> [to <receiver>] [as <name>]
      if (rest.length === 0) throw new ParseError(`Usage: designate <wallet> [to <receiver>] [as <name>]`);
      const wallet    = rest[0];
      const toIdx2    = rest.indexOf('to');
      const asIdx2    = rest.indexOf('as');
      const stmt: DesignateStmt = { kind: 'designate', wallet };
      if (toIdx2 !== -1 && rest[toIdx2 + 1]) stmt.receiver = rest[toIdx2 + 1];
      if (asIdx2 !== -1 && rest[asIdx2 + 1]) stmt.name     = rest[asIdx2 + 1];
      return stmt;
    }

    case 'dedesignate': {
      // dedesignate <wallet> [as <name>]
      if (rest.length === 0) throw new ParseError(`Usage: dedesignate <wallet> [as <name>]`);
      const wallet = rest[0];
      const asIdx3 = rest.indexOf('as');
      const stmt: DedesignateStmt = { kind: 'dedesignate', wallet };
      if (asIdx3 !== -1 && rest[asIdx3 + 1]) stmt.name = rest[asIdx3 + 1];
      return stmt;
    }

    case 'deploy': {
      // deploy <managed-path> from <wallet> [witnesses <witnesses-path>] [as <name>]
      const fromIdx2 = rest.indexOf('from');
      if (fromIdx2 === -1 || fromIdx2 === 0)
        throw new ParseError(`Usage: deploy <managed-path> from <wallet> [witnesses <path>] [as <name>]`);
      const managed = rest.slice(0, fromIdx2).join(' ');
      const afterFrom = rest.slice(fromIdx2 + 1);
      const witnessesIdx = afterFrom.indexOf('witnesses');
      const asIdx4       = afterFrom.indexOf('as');
      const wallet = afterFrom[0];
      if (!wallet) throw new ParseError(`deploy: wallet name required after "from"`);
      const stmt: DeployStmt = { kind: 'deploy', wallet, managed };
      if (witnessesIdx !== -1 && afterFrom[witnessesIdx + 1]) stmt.witnesses = afterFrom[witnessesIdx + 1];
      if (asIdx4 !== -1 && afterFrom[asIdx4 + 1]) stmt.name = afterFrom[asIdx4 + 1];
      return stmt;
    }

    case 'mint': {
      // mint <amount> from <wallet> at <contract> [managed <path>] [unshielded] [as <name>]
      const fromIdx3 = rest.indexOf('from');
      const atIdx    = rest.indexOf('at');
      if (fromIdx3 === -1 || atIdx === -1 || fromIdx3 >= atIdx)
        throw new ParseError(`Usage: mint <amount> from <wallet> at <contract> [managed <path>] [unshielded] [as <name>]`);
      if (rest.length === 0) throw new ParseError(`mint: amount is required`);
      const mintAmount = rest[0];
      const mintWallet = rest[fromIdx3 + 1];
      if (!mintWallet) throw new ParseError(`mint: wallet name required after "from"`);
      const afterAt      = rest.slice(atIdx + 1);
      const contract     = afterAt[0];
      if (!contract) throw new ParseError(`mint: contract address required after "at"`);
      const managedIdx   = afterAt.indexOf('managed');
      const unshieldedIdx = afterAt.indexOf('unshielded');
      const asIdx5        = afterAt.indexOf('as');
      const managedPath    = managedIdx !== -1 ? afterAt[managedIdx + 1] : '';
      if (!managedPath) throw new ParseError(`mint: "managed <path>" is required`);
      const tokenIdx       = afterAt.indexOf('token');
      const mintStmt: MintStmt = { kind: 'mint', wallet: mintWallet, contract, managed: managedPath, amount: mintAmount };
      if (unshieldedIdx !== -1) mintStmt.pool      = 'unshielded';
      if (asIdx5 !== -1 && afterAt[asIdx5 + 1])   mintStmt.name      = afterAt[asIdx5 + 1];
      if (tokenIdx !== -1 && afterAt[tokenIdx + 1]) mintStmt.tokenName = afterAt[tokenIdx + 1];
      return mintStmt;
    }

    case 'contract': {
      // contract <address> [managed <path>]
      if (rest.length === 0) throw new ParseError(`Usage: contract <address> [managed <path>]`);
      const address    = rest[0];
      const managedIdx2 = rest.indexOf('managed');
      const stmt: ContractStmt = { kind: 'contract', address };
      if (managedIdx2 !== -1 && rest[managedIdx2 + 1]) stmt.managed = rest[managedIdx2 + 1];
      return stmt;
    }

    case 'sleep': {
      // sleep <seconds>
      if (rest.length !== 1) throw new ParseError(`Usage: sleep <seconds>`);
      const secs = Number(rest[0]);
      if (!Number.isFinite(secs) || secs < 0)
        throw new ParseError(`sleep: seconds must be a non-negative number`);
      const stmt: SleepStmt = { kind: 'sleep', seconds: secs };
      return stmt;
    }

    case 'chain-tip': {
      return { kind: 'chain-tip' };
    }

    case 'new-wallet': {
      // new-wallet <name>
      if (rest.length !== 1) throw new ParseError(`Usage: new-wallet <name>`);
      const stmt: NewWalletStmt = { kind: 'new-wallet', name: rest[0] };
      return stmt;
    }

    case 'sweep': {
      // sweep from <wallet> to <wallet-or-addr> [as <name>]
      const fromIdx = rest.indexOf('from');
      const toIdx   = rest.indexOf('to');
      if (fromIdx === -1 || toIdx === -1 || fromIdx >= toIdx)
        throw new ParseError(`Usage: sweep from <wallet> to <wallet-or-addr> [as <name>]`);
      const from    = rest[fromIdx + 1];
      const afterTo = rest.slice(toIdx + 1);
      const asIdx   = afterTo.indexOf('as');
      const to      = afterTo[0];
      if (!from) throw new ParseError(`sweep: wallet name required after "from"`);
      if (!to)   throw new ParseError(`sweep: destination required after "to"`);
      const stmt: SweepStmt = { kind: 'sweep', from, to };
      if (asIdx !== -1 && afterTo[asIdx + 1]) stmt.name = afterTo[asIdx + 1];
      return stmt;
    }

    case 'destroy-wallet': {
      // destroy-wallet <wallet> to <dest> [as <name>]
      const toIdx = rest.indexOf('to');
      if (toIdx === -1 || toIdx === 0)
        throw new ParseError(`Usage: destroy-wallet <wallet> to <dest> [as <name>]`);
      const wallet  = rest[0];
      const afterTo = rest.slice(toIdx + 1);
      const asIdx   = afterTo.indexOf('as');
      const to      = afterTo[0];
      if (!to) throw new ParseError(`destroy-wallet: destination required after "to"`);
      const stmt: DestroyWalletStmt = { kind: 'destroy-wallet', wallet, to };
      if (asIdx !== -1 && afterTo[asIdx + 1]) stmt.name = afterTo[asIdx + 1];
      return stmt;
    }

    case 'tx-info': {
      // tx-info <tx-name-or-hash>
      if (rest.length !== 1) throw new ParseError(`Usage: tx-info <tx-name-or-hash>`);
      const stmt: TxInfoStmt = { kind: 'tx-info', tx: rest[0] };
      return stmt;
    }

    case 'inspect-contract': {
      // inspect-contract <managed-path>
      if (rest.length === 0) throw new ParseError(`Usage: inspect-contract <managed-path>`);
      const stmt: InspectContractStmt = { kind: 'inspect-contract', managed: rest.join(' ') };
      return stmt;
    }

    case 'graphql': {
      // graphql "<query>" [as <name>]
      // The query must be a quoted string (single or double quotes) since it
      // typically contains spaces. Variables are not supported in text syntax;
      // use YAML for complex queries.
      if (rest.length === 0) throw new ParseError(`Usage: graphql "<query>" [as <name>]`);
      const raw = rest.join(' ');
      const asIdx = raw.lastIndexOf(' as ');
      let queryPart = asIdx !== -1 ? raw.slice(0, asIdx).trim() : raw.trim();
      const namePart = asIdx !== -1 ? raw.slice(asIdx + 4).trim() : undefined;
      // Strip surrounding quotes if present.
      if ((queryPart.startsWith('"') && queryPart.endsWith('"')) ||
          (queryPart.startsWith("'") && queryPart.endsWith("'"))) {
        queryPart = queryPart.slice(1, -1);
      }
      if (!queryPart) throw new ParseError(`graphql: query string is empty`);
      const stmt: GraphqlStmt = { kind: 'graphql', query: queryPart };
      if (namePart) stmt.name = namePart;
      return stmt;
    }

    default:
      throw new ParseError(`Unknown command "${cmd}". Commands: inspect, wait, sleep, config, logging, wallet, send, designate, dedesignate, deploy, mint, contract, chain-tip, new-wallet, sweep, destroy-wallet, tx-info, inspect-contract`);
  }
}
