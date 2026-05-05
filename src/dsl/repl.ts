import * as readline from 'node:readline';
import * as path        from 'node:path';
import { ExecutionContext }           from './runtime/context.js';
import { executeStmt }                from './runtime/executor.js';
import { parseTextStmt, ParseError }  from './parser/text.js';
import { parseImportFile }            from './parser/yaml.js';
import { logger }                     from '../core/logger.js';

// ---------------------------------------------------------------------------
// Interactive REPL
// ---------------------------------------------------------------------------

const HELP = `
Commands:
  import <file>                                          Load and execute a YAML step file
  inspect <wallet>                                       Print wallet addresses and balances
  wait synced <wallet>                                   Sync wallet to chain tip (or refresh if already synced)
  wait confirmed <tx-name>                               Wait for a submitted transaction to be confirmed
  wait dust <wallet> gte <amount>                        Poll until wallet DUST balance >= amount (15 implied decimal places)
  sleep <seconds>                                        Pause execution for the given number of seconds
  chain-tip                                              Query the current block height from the indexer
  new-wallet <name>                                      Generate a random wallet and print its seed phrase
  sweep from <wallet> to <dest> [as <name>]             Send all tokens from a wallet to a destination
  tx-info <tx-name-or-hash>                             Display details of a submitted transaction
  inspect-contract <managed-path>                        Show entry points and ZK keys for a contract
  graphql "<query>" [as <name>]                          Run a GraphQL query against the indexer
  send <amount> [NIGHT] from <wallet> to <dest>          Send tokens (dest = wallet name or bech32 address)
    [shielded]                                             Use shielded pool (default: unshielded)
    [as <name>]                                            Bind result for "wait confirmed <name>"
  designate <wallet> [to <receiver>] [as <name>]         Register all NIGHT UTXOs for DUST generation
  dedesignate <wallet> [as <name>]                       Deregister all NIGHT UTXOs from DUST generation
  deploy <managed-path> from <wallet>                    Deploy a compiled Compact contract
    [witnesses <path>]                                     Path to witnesses JS module
    [as <name>]                                            Bind contract address as <name>
  mint <amount> from <wallet> at <contract>              Mint fungible tokens (shielded by default)
    managed <path>                                         Path to managed/ dir (required)
    [unshielded]                                           Mint to unshielded pool instead
    [as <name>]                                            Bind txHash for "wait confirmed <name>"
    [token <name>]                                         Bind token type ID for use in send
  contract <address> [managed <path>]                    Query public ledger state of a contract
  config network <name>                                  Set active network (mainnet|preprod|preview|undeployed)
  config indexer <url>                                   Override indexer URL
  config relay <url>                                     Override relay/node URL
  config proof <url>                                     Override proof server URL
  logging <level>                                        Set console log level (trace|debug|info|warn|error)
  logging file <path> [<level>]                          Write logs to a JSONL file
  wallet <name> <mnemonic words...>                      Load a wallet from a 24-word mnemonic
  help                                                   Show this message
  exit / quit / Ctrl-D                                   Exit
`.trim();

export async function startRepl(): Promise<void> {
  const ctx = new ExecutionContext();

  const rl = readline.createInterface({
    input:    process.stdin,
    output:   process.stdout,
    prompt:   'mn> ',
    terminal: true,
  });

  logger.info('Midnight TX REPL — type "help" for commands');
  rl.prompt();

  return new Promise((resolve) => {
    rl.on('line', async (raw) => {
      const line = raw.trim();

      if (line === 'exit' || line === 'quit') {
        rl.close();
        return;
      }

      if (line === 'help' || line === '?') {
        process.stdout.write(HELP + '\n');
        rl.prompt();
        return;
      }

      if (line === '' || line.startsWith('#')) {
        rl.prompt();
        return;
      }

      // Pause readline so that logger output isn't interleaved with the prompt
      // while an async statement is running.
      rl.pause();

      try {
        const importMatch = line.match(/^import\s+(\S+)$/);
        if (importMatch) {
          const importPath = path.resolve(importMatch[1]);
          const stmts = parseImportFile(importPath);
          for (const stmt of stmts) await executeStmt(stmt, ctx);
        } else {
          const stmt = parseTextStmt(line);
          if (stmt) await executeStmt(stmt, ctx);
        }
      } catch (e) {
        if (e instanceof ParseError) {
          process.stderr.write(`parse error: ${e.message}\n`);
        } else {
          const msg   = e instanceof Error ? e.message : String(e);
          const stack = e instanceof Error ? e.stack   : undefined;
          logger.error(msg, stack ? { stack } : undefined);
        }
      }

      rl.resume();
      rl.prompt();
    });

    rl.on('close', resolve);
  });
}
