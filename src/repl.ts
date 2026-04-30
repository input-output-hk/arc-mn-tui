import * as readline from 'node:readline';
import * as path        from 'node:path';
import { ExecutionContext }           from './runtime/context.js';
import { executeStmt }                from './runtime/executor.js';
import { parseTextStmt, ParseError }  from './parser/text.js';
import { parseImportFile }            from './parser/yaml.js';
import { logger }                     from './logger.js';

// ---------------------------------------------------------------------------
// Interactive REPL
// ---------------------------------------------------------------------------

const HELP = `
Commands:
  import <file>                                   Load and execute a YAML step file
  inspect <wallet>                                Print wallet addresses and balances
  wait synced <wallet>                            Sync wallet to chain tip
  wait confirmed <tx-name>                        Wait for a submitted transaction to be confirmed
  send <amount> [NIGHT] from <wallet> to <dest>   Send tokens (dest = wallet name or bech32 address)
    [shielded]                                      Use shielded pool (default: unshielded)
    [as <name>]                                     Bind result for "wait confirmed <name>"
  config network <name>                           Set active network (mainnet|preprod|preview|undeployed)
  config indexer <url>                            Override indexer URL
  config relay <url>                              Override relay/node URL
  config proof <url>                              Override proof server URL
  logging <level>                                 Set console log level (trace|debug|info|warn|error)
  logging file <path> [<level>]                   Write logs to a JSONL file
  wallet <name> <mnemonic words...>               Load a wallet from a 24-word mnemonic
  help                                            Show this message
  exit / quit / Ctrl-D                            Exit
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
          process.stderr.write(`error: ${e instanceof Error ? e.message : String(e)}\n`);
        }
      }

      rl.resume();
      rl.prompt();
    });

    rl.on('close', resolve);
  });
}
