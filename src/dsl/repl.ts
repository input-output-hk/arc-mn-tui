import * as readline from 'node:readline';
import * as path        from 'node:path';
import { ExecutionContext }           from './runtime/context.js';
import { executeStmt }                from './runtime/executor.js';
import { parseTextStmt, ParseError }  from './parser/text.js';
import { parseImportFile }            from './parser/yaml.js';
import { logger }                     from '../core/logger.js';
import type { Stmt, ForRange }        from './ast.js';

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
  wait night <wallet> gte <amount>                       Poll until wallet shielded+unshielded NIGHT balance >= amount (6 decimal places)
  sleep <seconds>                                        Pause execution for the given number of seconds
  chain-tip                                              Query the current block height from the indexer
  new-wallet <name>                                      Generate a random wallet and print its seed phrase
  sweep from <wallet> to <dest> [as <name>]             Send all tokens from a wallet to a destination
  destroy-wallet <wallet> to <dest> [as <name>]         Sweep all funds, wait for confirmation, then delete the sync-state cache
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
  parallel                                               Start a parallel block; each line is a concurrent branch
    <statement>                                            One statement per line (all run simultaneously)
    ...
  end                                                    Execute accumulated parallel, for, or defer block
  defer                                                  Start a defer block; steps run at REPL exit (even on error)
  for <var> in range(<n>)                                Start a sequential for loop (range shorthand)
  for <var> in range(<lo>, <hi>)                         Start a sequential for loop (explicit bounds)
  for <var> in range(<lo>, <hi>, <step>)                 Start a sequential for loop with step
  for <var> in list <v1> <v2> ...                        Start a sequential for loop over a list of values
  for-parallel <var> in range(...)                       Same as "for" but all iterations run concurrently
  for-parallel <var> in list ...                         Same as "for" but all iterations run concurrently
    {varname} in any string field substitutes the loop variable value
  config network <name>                                  Set active network (mainnet|preprod|preview|undeployed)
  config indexer <url>                                   Override indexer URL
  config relay <url>                                     Override relay/node URL
  config proof <url>                                     Override proof server URL
  logging <level>                                        Set console log level (trace|debug|info|warn|error)
  logging file <path> [<level>]                          Write logs to a JSONL file
  wallet <name> <mnemonic words...> [cache <dir>]        Load a wallet from a 24-word mnemonic; optionally persist sync state to <dir>
  help                                                   Show this message
  exit / quit / Ctrl-D                                   Exit
`.trim();

// ---------------------------------------------------------------------------
// Block mode — active while accumulating a parallel or for block
// ---------------------------------------------------------------------------

type BlockMode =
  | { kind: 'parallel'; steps: Stmt[] }
  | { kind: 'for'; var: string; in: ForRange; parallel: boolean; steps: Stmt[] }
  | { kind: 'defer'; steps: Stmt[] };

/** Parse a "for" or "for-parallel" header line.
 *  Returns null if the line doesn't start with "for"/"for-parallel". */
function parseForHeader(line: string): { var: string; in: ForRange; parallel: boolean } {
  let isParallel: boolean;
  let rest: string;

  if (line.startsWith('for-parallel ')) {
    isParallel = true;
    rest = line.slice('for-parallel '.length).trim();
  } else {
    isParallel = false;
    rest = line.slice('for '.length).trim();
  }

  const inIdx = rest.indexOf(' in ');
  if (inIdx === -1)
    throw new ParseError(`Usage: for <var> in range(<n>) | for <var> in list <v1> <v2> ...`);

  const varName = rest.slice(0, inIdx).trim();
  if (!varName || !/^\w+$/.test(varName))
    throw new ParseError(`for: variable name must be a word (letters, digits, underscore), got "${varName}"`);

  const afterIn = rest.slice(inIdx + 4).trim();

  // Match range(...) — test 3-arg form before 2-arg to avoid partial match
  const rm3 = afterIn.match(/^range\(\s*(-?\d+)\s*,\s*(-?\d+)\s*,\s*(\d+)\s*\)$/);
  const rm2 = afterIn.match(/^range\(\s*(-?\d+)\s*,\s*(-?\d+)\s*\)$/);
  const rm1 = afterIn.match(/^range\(\s*(\d+)\s*\)$/);

  let forRange: ForRange;
  if (rm3) {
    forRange = { kind: 'range', lo: parseInt(rm3[1], 10), hi: parseInt(rm3[2], 10), step: parseInt(rm3[3], 10) };
  } else if (rm2) {
    forRange = { kind: 'range', lo: parseInt(rm2[1], 10), hi: parseInt(rm2[2], 10), step: 1 };
  } else if (rm1) {
    forRange = { kind: 'range', lo: 0, hi: parseInt(rm1[1], 10), step: 1 };
  } else if (afterIn.startsWith('list ')) {
    const values = afterIn.slice(5).trim().split(/\s+/).filter(v => v.length > 0);
    if (values.length === 0) throw new ParseError(`for: list must have at least one value`);
    forRange = { kind: 'list', values };
  } else if (afterIn === 'list') {
    throw new ParseError(`for: list must have at least one value`);
  } else {
    throw new ParseError(`for: unrecognized iterable "${afterIn}". Use range(<n>), range(<lo>, <hi>), or list <v1> <v2> ...`);
  }

  return { var: varName, in: forRange, parallel: isParallel };
}

function isForLine(line: string): boolean {
  return line.startsWith('for ') || line.startsWith('for-parallel ');
}

function blockPrompt(mode: BlockMode): string {
  if (mode.kind === 'parallel') return 'mn parallel> ';
  if (mode.kind === 'for')      return 'mn for> ';
  return 'mn defer> ';
}

// ---------------------------------------------------------------------------
// REPL entry point
// ---------------------------------------------------------------------------

export async function startRepl(): Promise<void> {
  const ctx = new ExecutionContext();
  let block: BlockMode | null = null;

  const rl = readline.createInterface({
    input:    process.stdin,
    output:   process.stdout,
    prompt:   'mn> ',
    terminal: true,
  });

  logger.info('Midnight TX REPL — type "help" for commands');
  process.stdout.write('\n');
  rl.prompt();

  return new Promise((resolve) => {
    rl.on('line', async (raw) => {
      const line = raw.trim();

      // -----------------------------------------------------------------------
      // Exit — always handled first
      // -----------------------------------------------------------------------
      if (line === 'exit' || line === 'quit') {
        if (block !== null) process.stderr.write('warning: discarding unsubmitted block\n');
        rl.close();
        return;
      }

      // -----------------------------------------------------------------------
      // Block accumulation mode
      // -----------------------------------------------------------------------
      if (block !== null) {
        if (line === 'end') {
          const captured = block;
          block = null;
          rl.setPrompt('mn> ');

          if (captured.steps.length === 0) {
            process.stderr.write('parse error: block is empty\n');
            process.stdout.write('\n');
            rl.prompt();
            return;
          }

          process.stdout.write('\n');
          rl.pause();
          rl.setPrompt('');
          try {
            let stmt: Stmt;
            if (captured.kind === 'parallel') {
              stmt = { kind: 'parallel', steps: captured.steps };
            } else if (captured.kind === 'for') {
              stmt = { kind: 'for', var: captured.var, in: captured.in, parallel: captured.parallel, steps: captured.steps };
            } else {
              stmt = { kind: 'defer', steps: captured.steps };
            }
            await executeStmt(stmt, ctx);
          } catch (e) {
            const msg   = e instanceof Error ? e.message : String(e);
            const stack = e instanceof Error ? e.stack   : undefined;
            logger.error(msg, stack ? { stack } : undefined);
          }
          rl.setPrompt('mn> ');
          rl.resume();
          process.stdout.write('\n');
          rl.prompt();
          return;
        }

        if (line === '' || line.startsWith('#')) { rl.prompt(); return; }

        // Reject nesting
        if (line === 'parallel' || line === 'defer' || isForLine(line)) {
          process.stderr.write('parse error: nested for/parallel/defer blocks are not supported\n');
          rl.prompt();
          return;
        }
        if (line.match(/^import\s/)) {
          process.stderr.write('parse error: import is not allowed inside a for or parallel body\n');
          rl.prompt();
          return;
        }

        try {
          const stmt = parseTextStmt(line);
          if (stmt) block.steps.push(stmt);
        } catch (e) {
          if (e instanceof ParseError) process.stderr.write(`parse error: ${e.message}\n`);
          else logger.error(e instanceof Error ? e.message : String(e));
        }
        rl.prompt();
        return;
      }

      // -----------------------------------------------------------------------
      // Normal mode — block entry
      // -----------------------------------------------------------------------
      if (line === 'parallel') {
        block = { kind: 'parallel', steps: [] };
        rl.setPrompt(blockPrompt(block));
        process.stdout.write('\n');
        rl.prompt();
        return;
      }

      if (line === 'defer') {
        block = { kind: 'defer', steps: [] };
        rl.setPrompt(blockPrompt(block));
        process.stdout.write('\n');
        rl.prompt();
        return;
      }

      if (isForLine(line)) {
        try {
          const header = parseForHeader(line);
          block = { kind: 'for', ...header, steps: [] };
          rl.setPrompt(blockPrompt(block));
        } catch (e) {
          process.stderr.write(`parse error: ${e instanceof ParseError ? e.message : String(e)}\n`);
        }
        process.stdout.write('\n');
        rl.prompt();
        return;
      }

      if (line === 'end') {
        process.stderr.write('parse error: "end" without a preceding "parallel", "for", or "defer"\n');
        process.stdout.write('\n');
        rl.prompt();
        return;
      }

      // -----------------------------------------------------------------------
      // Normal mode — single-line commands
      // -----------------------------------------------------------------------
      if (line === 'help' || line === '?') {
        process.stdout.write('\n');
        process.stdout.write(HELP + '\n');
        process.stdout.write('\n');
        rl.prompt();
        return;
      }

      if (line === '' || line.startsWith('#')) { process.stdout.write('\n'); rl.prompt(); return; }

      // Pause readline and blank the prompt so that logger output is not
      // interleaved with "mn> " while a long-running async statement is active.
      // The prompt is restored and re-displayed only after the statement finishes.
      process.stdout.write('\n');
      rl.pause();
      rl.setPrompt('');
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
      rl.setPrompt('mn> ');
      rl.resume();
      process.stdout.write('\n');
      rl.prompt();
    });

    rl.on('close', async () => {
      if (block !== null) process.stderr.write('warning: discarding unsubmitted block\n');
      // Run deferred step groups in LIFO order, same as executeScenario.
      for (const group of [...ctx.deferredSteps].reverse()) {
        for (const deferred of group) {
          try {
            await executeStmt(deferred, ctx);
          } catch (e) {
            logger.warn('defer: step failed', { error: e instanceof Error ? e.message : String(e) });
          }
        }
      }
      resolve();
    });
  });
}
