import * as fs   from 'node:fs';
import * as path from 'node:path';
import * as yaml from 'js-yaml';
import type { Scenario, Stmt, NetworkName, LogLevel, WaitCondition, SendStmt, DesignateStmt, DedesignateStmt, DeployStmt, MintStmt, ContractStmt, CommentStmt, SleepStmt, NewWalletStmt, SweepStmt, DestroyWalletStmt, TxInfoStmt, ExpectFailStmt, InspectContractStmt, GraphqlStmt, DeferStmt, ParallelStmt, ForStmt, ForRange } from '../ast.js';

// ---------------------------------------------------------------------------
// YAML → AST
//
// Scenario file shape:
//   scenario:
//     name: string
//     steps:
//       - import: relative/path/to/steps.yaml
//       - logging: { consoleLevel?, file?, fileLevel? }
//       - config: { network?, nodeUrl?, indexerUrl?, proofServerUrl? }
//       - wallet: { name, mnemonic, cache_paths?: { level-db?, sync-state? } }
//       - inspect: { wallet: string }
//       - wait: { synced: string }
//
// Import files are flat YAML arrays of steps (no scenario wrapper).
// ---------------------------------------------------------------------------

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Raw = any;

const VALID_NETWORKS = new Set<string>(['mainnet', 'preprod', 'preview', 'undeployed']);
const VALID_LEVELS   = new Set<string>(['trace', 'debug', 'info', 'warn', 'error']);

function parseNetwork(v: unknown, context: string): NetworkName {
  if (typeof v !== 'string' || !VALID_NETWORKS.has(v))
    throw new Error(`${context}: invalid network "${v}". Must be one of: ${[...VALID_NETWORKS].join(', ')}`);
  return v as NetworkName;
}

function parseLogLevel(v: unknown, context: string): LogLevel {
  if (typeof v !== 'string' || !VALID_LEVELS.has(v))
    throw new Error(`${context}: invalid log level "${v}". Must be one of: ${[...VALID_LEVELS].join(', ')}`);
  return v as LogLevel;
}

function parseStep(raw: Raw, index: number, baseDir: string): Stmt[] {
  const loc = `step[${index}]`;
  if (typeof raw !== 'object' || raw === null)
    throw new Error(`${loc}: step must be an object`);

  const keys = Object.keys(raw);
  if (keys.length !== 1)
    throw new Error(`${loc}: step must have exactly one key, got: ${keys.join(', ')}`);

  const [kind] = keys;
  const body: Raw = raw[kind];

  switch (kind) {
    case 'import': {
      if (typeof body !== 'string')
        throw new Error(`${loc}.import: path must be a string`);
      return parseImportFile(path.resolve(baseDir, body));
    }

    case 'comment': {
      if (typeof body !== 'string')
        throw new Error(`${loc}.comment: value must be a string`);
      const stmt: CommentStmt = { kind: 'comment', message: body };
      return [stmt];
    }

    case 'logging': {
      // Resolve file paths relative to the YAML file's directory (same convention
      // as import:), so that e.g. `file: parallel.jsonl` in examples/parallel.yaml
      // always lands alongside the scenario regardless of invocation CWD.
      const rawFile = typeof body?.file === 'string' ? body.file : undefined;
      const resolvedFile = rawFile != null ? path.resolve(baseDir, rawFile) : undefined;
      return [{
        kind:         'logging',
        consoleLevel: body?.consoleLevel != null ? parseLogLevel(body.consoleLevel, `${loc}.logging.consoleLevel`) : undefined,
        file:         resolvedFile,
        fileLevel:    body?.fileLevel    != null ? parseLogLevel(body.fileLevel,    `${loc}.logging.fileLevel`)    : undefined,
      }];
    }

    case 'config': {
      return [{
        kind:           'config',
        network:        body?.network        != null ? parseNetwork(body.network, `${loc}.config.network`) : undefined,
        nodeUrl:        typeof body?.nodeUrl        === 'string' ? body.nodeUrl        : undefined,
        indexerUrl:     typeof body?.indexerUrl     === 'string' ? body.indexerUrl     : undefined,
        proofServerUrl: typeof body?.proofServerUrl === 'string' ? body.proofServerUrl : undefined,
      }];
    }

    case 'wallet': {
      if (typeof body?.name     !== 'string') throw new Error(`${loc}.wallet: "name" must be a string`);
      if (typeof body?.mnemonic !== 'string') throw new Error(`${loc}.wallet: "mnemonic" must be a string`);
      const cp = body?.cache_paths;
      return [{
        kind:     'wallet',
        name:     body.name,
        mnemonic: body.mnemonic,
        cachePaths: (cp != null) ? {
          levelDb:   typeof cp['level-db']   === 'string' ? cp['level-db']   : undefined,
          syncState: typeof cp['sync-state'] === 'string' ? cp['sync-state'] : undefined,
        } : undefined,
      }];
    }

    case 'inspect': {
      if (typeof body?.wallet !== 'string')
        throw new Error(`${loc}.inspect: "wallet" must be a string`);
      return [{ kind: 'inspect', wallet: body.wallet }];
    }

    case 'send': {
      if (typeof body?.from !== 'string') throw new Error(`${loc}.send: "from" must be a string`);
      if (typeof body?.to   !== 'string') throw new Error(`${loc}.send: "to" must be a string`);

      const parseTokenMap = (pool: Raw, poolName: string): Record<string, string> => {
        if (typeof pool !== 'object' || pool === null || Array.isArray(pool))
          throw new Error(`${loc}.send.${poolName}: must be a map of token → amount`);
        const result: Record<string, string> = {};
        for (const [k, v] of Object.entries(pool as Record<string, unknown>)) {
          if (v == null) throw new Error(`${loc}.send.${poolName}.${k}: amount must not be null`);
          result[k] = String(v);
        }
        return result;
      };

      const stmt: SendStmt = { kind: 'send', from: body.from, to: body.to };
      if (typeof body?.name === 'string') stmt.name = body.name;
      if (body?.unshielded != null) stmt.unshielded = parseTokenMap(body.unshielded, 'unshielded');
      if (body?.shielded   != null) stmt.shielded   = parseTokenMap(body.shielded,   'shielded');
      if (!stmt.unshielded && !stmt.shielded)
        throw new Error(`${loc}.send: at least one of "unshielded" or "shielded" must be specified`);
      return [stmt];
    }

    case 'designate': {
      if (typeof body?.wallet !== 'string') throw new Error(`${loc}.designate: "wallet" must be a string`);
      const stmt: DesignateStmt = { kind: 'designate', wallet: body.wallet };
      if (typeof body?.receiver === 'string') stmt.receiver = body.receiver;
      if (typeof body?.name     === 'string') stmt.name     = body.name;
      return [stmt];
    }

    case 'dedesignate': {
      if (typeof body?.wallet !== 'string') throw new Error(`${loc}.dedesignate: "wallet" must be a string`);
      const stmt: DedesignateStmt = { kind: 'dedesignate', wallet: body.wallet };
      if (typeof body?.name === 'string') stmt.name = body.name;
      return [stmt];
    }

    case 'deploy': {
      if (typeof body?.wallet  !== 'string') throw new Error(`${loc}.deploy: "wallet" must be a string`);
      if (typeof body?.managed !== 'string') throw new Error(`${loc}.deploy: "managed" must be a string`);
      const stmt: DeployStmt = { kind: 'deploy', wallet: body.wallet, managed: body.managed };
      if (typeof body?.witnesses === 'string') stmt.witnesses = body.witnesses;
      if (typeof body?.name      === 'string') stmt.name      = body.name;
      return [stmt];
    }

    case 'mint': {
      if (typeof body?.wallet   !== 'string') throw new Error(`${loc}.mint: "wallet" must be a string`);
      if (typeof body?.contract !== 'string') throw new Error(`${loc}.mint: "contract" must be a string`);
      if (typeof body?.managed  !== 'string') throw new Error(`${loc}.mint: "managed" must be a string`);
      if (body?.amount == null)               throw new Error(`${loc}.mint: "amount" is required`);
      const pool = body?.pool;
      if (pool != null && pool !== 'shielded' && pool !== 'unshielded')
        throw new Error(`${loc}.mint.pool: must be "shielded" or "unshielded"`);
      const stmt: MintStmt = {
        kind: 'mint', wallet: body.wallet, contract: body.contract,
        managed: body.managed, amount: String(body.amount),
      };
      if (pool)                                stmt.pool      = pool as 'shielded' | 'unshielded';
      if (typeof body?.name       === 'string') stmt.name      = body.name;
      if (typeof body?.['token-name'] === 'string') stmt.tokenName = body['token-name'];
      return [stmt];
    }

    case 'contract': {
      if (typeof body?.address !== 'string') throw new Error(`${loc}.contract: "address" must be a string`);
      const stmt: ContractStmt = { kind: 'contract', address: body.address };
      if (typeof body?.managed === 'string') stmt.managed = body.managed;
      return [stmt];
    }

    case 'wait': {
      if (typeof body !== 'object' || body === null)
        throw new Error(`${loc}.wait: must be an object`);
      if (typeof body.synced === 'string') {
        const condition: WaitCondition = { type: 'synced', wallet: body.synced };
        return [{ kind: 'wait', condition }];
      }
      if (typeof body.confirmed === 'string') {
        const condition: WaitCondition = { type: 'confirmed', tx: body.confirmed };
        return [{ kind: 'wait', condition }];
      }
      if (body.dust != null) {
        const d = body.dust;
        if (typeof d?.wallet !== 'string') throw new Error(`${loc}.wait.dust: "wallet" must be a string`);
        if (d?.gte == null) throw new Error(`${loc}.wait.dust: "gte" is required`);
        const condition: WaitCondition = { type: 'dust-gte', wallet: d.wallet, amount: String(d.gte) };
        return [{ kind: 'wait', condition }];
      }
      if (body.night != null) {
        const n = body.night;
        if (typeof n?.wallet !== 'string') throw new Error(`${loc}.wait.night: "wallet" must be a string`);
        if (n?.gte == null) throw new Error(`${loc}.wait.night: "gte" is required`);
        const condition: WaitCondition = { type: 'night-gte', wallet: n.wallet, amount: String(n.gte) };
        return [{ kind: 'wait', condition }];
      }
      throw new Error(`${loc}.wait: unknown condition. Supported: { synced: <wallet-name> }, { confirmed: <tx-name> }, { dust: { wallet, gte: <amount> } }, { night: { wallet, gte: <amount> } }`);
    }

    case 'sleep': {
      const secs = Number(body);
      if (!Number.isFinite(secs) || secs < 0)
        throw new Error(`${loc}.sleep: value must be a non-negative number of seconds`);
      const stmt: SleepStmt = { kind: 'sleep', seconds: secs };
      return [stmt];
    }

    case 'chain-tip': {
      return [{ kind: 'chain-tip' }];
    }

    case 'new-wallet': {
      if (typeof body?.name !== 'string')
        throw new Error(`${loc}.new-wallet: "name" must be a string`);
      const stmt: NewWalletStmt = { kind: 'new-wallet', name: body.name };
      return [stmt];
    }

    case 'sweep': {
      if (typeof body?.from !== 'string') throw new Error(`${loc}.sweep: "from" must be a string`);
      if (typeof body?.to   !== 'string') throw new Error(`${loc}.sweep: "to" must be a string`);
      const stmt: SweepStmt = { kind: 'sweep', from: body.from, to: body.to };
      if (typeof body?.name === 'string') stmt.name = body.name;
      return [stmt];
    }

    case 'destroy-wallet': {
      if (typeof body?.wallet !== 'string') throw new Error(`${loc}.destroy-wallet: "wallet" must be a string`);
      if (typeof body?.to     !== 'string') throw new Error(`${loc}.destroy-wallet: "to" must be a string`);
      const stmt: DestroyWalletStmt = { kind: 'destroy-wallet', wallet: body.wallet, to: body.to };
      if (typeof body?.name === 'string') stmt.name = body.name;
      return [stmt];
    }

    case 'tx-info': {
      if (typeof body?.tx !== 'string' && typeof body?.hash !== 'string')
        throw new Error(`${loc}.tx-info: "tx" (binding name) or "hash" (raw hex) must be a string`);
      const stmt: TxInfoStmt = { kind: 'tx-info', tx: (body.tx ?? body.hash) as string };
      return [stmt];
    }

    case 'expect-fail': {
      // body is a step object (one statement key = the inner step to wrap),
      // with an optional sibling "message" key for error-message assertion.
      if (typeof body !== 'object' || body === null)
        throw new Error(`${loc}.expect-fail: body must be a step object`);
      const message = typeof body.message === 'string' ? body.message : undefined;
      // Build the inner step object without the 'message' field.
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const { message: _msg, ...innerBody } = body as Record<string, unknown>;
      const innerStmts = parseStep(innerBody, index, baseDir);
      if (innerStmts.length !== 1)
        throw new Error(`${loc}.expect-fail: inner step must expand to exactly one statement`);
      const stmt: ExpectFailStmt = { kind: 'expect-fail', stmt: innerStmts[0] };
      if (message !== undefined) stmt.message = message;
      return [stmt];
    }

    case 'inspect-contract': {
      if (typeof body?.managed !== 'string')
        throw new Error(`${loc}.inspect-contract: "managed" must be a string`);
      const stmt: InspectContractStmt = { kind: 'inspect-contract', managed: body.managed };
      return [stmt];
    }

    case 'graphql': {
      if (typeof body?.query !== 'string')
        throw new Error(`${loc}.graphql: "query" must be a string`);
      const stmt: GraphqlStmt = { kind: 'graphql', query: body.query };
      if (body.variables != null) {
        if (typeof body.variables !== 'object' || Array.isArray(body.variables))
          throw new Error(`${loc}.graphql: "variables" must be an object`);
        stmt.variables = body.variables as Record<string, unknown>;
      }
      if (typeof body.name === 'string') stmt.name = body.name;
      return [stmt];
    }

    case 'defer': {
      if (!Array.isArray(body))
        throw new Error(`${loc}.defer: body must be an array of steps`);
      if (body.length === 0)
        throw new Error(`${loc}.defer: must have at least one step`);
      const steps = parseDeferSteps(body, baseDir, `${loc}.defer`);
      const stmt: DeferStmt = { kind: 'defer', steps };
      return [stmt];
    }

    case 'parallel': {
      if (!Array.isArray(body))
        throw new Error(`${loc}.parallel: body must be an array of steps`);
      if (body.length === 0)
        throw new Error(`${loc}.parallel: must have at least one step`);
      const steps = parseBodySteps(body, baseDir, `${loc}.parallel`);
      const stmt: ParallelStmt = { kind: 'parallel', steps };
      return [stmt];
    }

    case 'for': {
      if (typeof body !== 'object' || body === null)
        throw new Error(`${loc}.for: body must be an object`);
      if (typeof body.var !== 'string' || body.var.length === 0)
        throw new Error(`${loc}.for: "var" must be a non-empty string`);
      if (typeof body.in !== 'object' || body.in === null)
        throw new Error(`${loc}.for: "in" must be an object with a "range" or "list" key`);

      let forRange: ForRange;
      if ('range' in body.in) {
        const r = body.in.range;
        if (typeof r !== 'object' || r === null)
          throw new Error(`${loc}.for.in.range: must be an object`);
        if (r.lo != null && (typeof r.lo !== 'number' || !Number.isInteger(r.lo)))
          throw new Error(`${loc}.for.in.range: "lo" must be an integer`);
        const lo = r.lo != null ? (r.lo as number) : 0;
        if (typeof r.hi !== 'number' || !Number.isInteger(r.hi))
          throw new Error(`${loc}.for.in.range: "hi" must be an integer`);
        const step = r.step != null ? Number(r.step) : 1;
        if (!Number.isInteger(step) || step < 1)
          throw new Error(`${loc}.for.in.range: "step" must be a positive integer`);
        forRange = { kind: 'range', lo, hi: r.hi as number, step };
      } else if ('list' in body.in) {
        const l = body.in.list;
        if (!Array.isArray(l) || l.length === 0)
          throw new Error(`${loc}.for.in.list: must be a non-empty array`);
        forRange = {
          kind: 'list',
          values: (l as unknown[]).map((v, idx) => {
            if (typeof v !== 'string')
              throw new Error(`${loc}.for.in.list[${idx}]: must be a string`);
            return v;
          }),
        };
      } else {
        throw new Error(`${loc}.for.in: must have either a "range" or "list" key`);
      }

      if (!Array.isArray(body.steps) || body.steps.length === 0)
        throw new Error(`${loc}.for: "steps" must be a non-empty array`);
      const steps = parseBodySteps(body.steps, baseDir, `${loc}.for.steps`);

      const stmt: ForStmt = {
        kind:     'for',
        var:      body.var as string,
        in:       forRange,
        parallel: body.parallel === true,
        steps,
      };
      return [stmt];
    }

    default:
      throw new Error(`${loc}: unknown statement kind "${kind}"`);
  }
}

/** Parse body steps for defer: blocks.
 *  Allows the same statements as top-level steps except defer: — nesting is not supported.
 *  parallel: and for: are allowed so that cleanup actions can run concurrently. */
function parseDeferSteps(rawSteps: Raw[], baseDir: string, loc: string): Stmt[] {
  const steps: Stmt[] = [];
  for (let i = 0; i < rawSteps.length; i++) {
    const raw = rawSteps[i];
    if (typeof raw === 'object' && raw !== null) {
      if ('defer' in raw) {
        throw new Error(`${loc}[${i}]: "defer" is not allowed inside a defer body`);
      }
    }
    const expanded = parseStep(raw, i, baseDir);
    steps.push(...expanded);
  }
  return steps;
}

/** Parse body steps for for: and parallel: blocks.
 *  Rejects import:, for:, and parallel: — nesting is not supported. */
function parseBodySteps(rawSteps: Raw[], baseDir: string, loc: string): Stmt[] {
  const steps: Stmt[] = [];
  for (let i = 0; i < rawSteps.length; i++) {
    const raw = rawSteps[i];
    if (typeof raw === 'object' && raw !== null) {
      for (const forbidden of ['import', 'for', 'parallel']) {
        if (forbidden in raw) {
          throw new Error(`${loc}[${i}]: "${forbidden}" is not allowed inside a for or parallel body`);
        }
      }
    }
    const expanded = parseStep(raw, i, baseDir);
    if (expanded.length !== 1)
      throw new Error(`${loc}[${i}]: step must expand to exactly one statement`);
    steps.push(expanded[0]);
  }
  return steps;
}

function parseStepList(rawSteps: Raw[], baseDir: string): Stmt[] {
  const result: Stmt[] = [];
  for (let i = 0; i < rawSteps.length; i++) {
    result.push(...parseStep(rawSteps[i], i, baseDir));
  }
  return result;
}

export function parseImportFile(importPath: string): Stmt[] {
  if (!fs.existsSync(importPath))
    throw new Error(`import: file not found: ${importPath}`);
  let raw: Raw;
  try {
    raw = yaml.load(fs.readFileSync(importPath, 'utf-8'));
  } catch (e) {
    throw new Error(`import "${importPath}": YAML parse error: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!Array.isArray(raw))
    throw new Error(`import "${importPath}": file must be a YAML array of steps`);
  return parseStepList(raw, path.dirname(importPath));
}

export function parseYamlScenario(source: string, baseDir = process.cwd()): Scenario {
  let doc: Raw;
  try {
    doc = yaml.load(source);
  } catch (e) {
    throw new Error(`YAML parse error: ${e instanceof Error ? e.message : String(e)}`);
  }

  if (typeof doc !== 'object' || doc === null || typeof doc.scenario !== 'object')
    throw new Error('Top-level key "scenario" is required');

  const s: Raw = doc.scenario;

  if (typeof s.name !== 'string')
    throw new Error('scenario.name must be a string');

  if (!Array.isArray(s.steps))
    throw new Error('scenario.steps must be an array');

  return {
    name:  s.name,
    steps: parseStepList(s.steps, baseDir),
  };
}
