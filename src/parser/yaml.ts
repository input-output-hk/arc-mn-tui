import * as fs   from 'node:fs';
import * as path from 'node:path';
import * as yaml from 'js-yaml';
import type { Scenario, Stmt, NetworkName, LogLevel, WaitCondition, SendStmt, DesignateStmt, DedesignateStmt, DeployStmt, MintStmt, ContractStmt, CommentStmt, SleepStmt } from '../ast.js';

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
      return [{
        kind:         'logging',
        consoleLevel: body?.consoleLevel != null ? parseLogLevel(body.consoleLevel, `${loc}.logging.consoleLevel`) : undefined,
        file:         typeof body?.file      === 'string' ? body.file      : undefined,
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
      throw new Error(`${loc}.wait: unknown condition. Supported: { synced: <wallet-name> }, { confirmed: <tx-name> }`);
    }

    case 'sleep': {
      const secs = Number(body);
      if (!Number.isFinite(secs) || secs < 0)
        throw new Error(`${loc}.sleep: value must be a non-negative number of seconds`);
      const stmt: SleepStmt = { kind: 'sleep', seconds: secs };
      return [stmt];
    }

    default:
      throw new Error(`${loc}: unknown statement kind "${kind}"`);
  }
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
