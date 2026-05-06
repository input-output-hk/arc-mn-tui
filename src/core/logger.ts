import * as fs   from 'node:fs';
import * as path from 'node:path';
import * as yaml from 'js-yaml';

// ---------------------------------------------------------------------------
// Shared logger — used by both the DSL interpreter and the TUI.
//
// Features from the DSL logger:
//   - Five levels: trace / debug / info / warn / error
//   - Optional ANSI-colored console output (enabled via configure())
//   - Optional JSONL file output
//
// Features from the TUI logger:
//   - NDJSON file output compatible with the Logs screen (tail / clear)
//   - lineCount / issueCount public counters for the status bar
//   - setPath() / getPath() for runtime log-file configuration
//   - Effect Cause-chain parsing for SDK error messages
//
// Defaults: console output OFF, file output OFF.
//   - TUI entry point (index.tsx) calls logger.setPath('mn-tui.log').
//   - DSL CLI (dsl/cli.ts) calls logger.configure({consoleLevel: 'info'}).
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type LogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error';

export interface LogEntry {
  ts:      string;
  level:   string;
  msg:     string;
  cause?:  string;
  stack?:  string;
  detail?: string;
}

interface LoggerConfig {
  consoleLevel?: LogLevel | 'off';
  file?:         string | null;
  fileLevel?:    LogLevel;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const LEVEL_NUM: Record<LogLevel, number> = {
  trace: 0, debug: 1, info: 2, warn: 3, error: 4,
};

const C = {
  reset:  '\x1b[0m',
  gray:   '\x1b[90m',
  cyan:   '\x1b[36m',
  white:  '\x1b[37m',
  yellow: '\x1b[33m',
  red:    '\x1b[31m',
} as const;

const LEVEL_COLOR: Record<LogLevel, string> = {
  trace: C.gray, debug: C.cyan, info: C.white, warn: C.yellow, error: C.red,
};

/** JSON serialiser that converts BigInt to string so values round-trip. */
export function safeJson(v: unknown): string {
  return JSON.stringify(v, (_, val) => (typeof val === 'bigint' ? val.toString() + 'n' : val));
}

function prepareForYaml(v: unknown): unknown {
  if (v === null || v === undefined) return v;
  if (typeof v === 'bigint') return v.toString();
  if (v instanceof Uint8Array) return '0x' + Buffer.from(v).toString('hex');
  if (v instanceof Map) return prepareForYaml(Object.fromEntries(v.entries()));
  if (v instanceof Set) return prepareForYaml([...v]);
  if (Array.isArray(v)) return v.map(prepareForYaml);
  if (typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>))
      out[k] = prepareForYaml(val);
    return out;
  }
  return v;
}

function safeYaml(v: unknown): string {
  return yaml.dump(prepareForYaml(v), { lineWidth: -1, indent: 2 }).trimEnd();
}

function timestamp(): string {
  return new Date().toTimeString().slice(0, 8); // HH:MM:SS
}

// ---------------------------------------------------------------------------
// Effect Cause-chain parsing (from TUI logger)
// ---------------------------------------------------------------------------

function collectEffectMessages(node: unknown, out: string[], seen: Set<unknown>, depth = 0): void {
  if (depth > 10 || node == null || typeof node !== 'object' || seen.has(node)) return;
  seen.add(node);
  const o = node as Record<string, unknown>;
  if (o._id === 'FiberFailure') { collectEffectMessages(o.cause, out, seen, depth + 1); return; }
  if (o._id === 'Cause') { collectEffectMessages(o.failure ?? o.defect, out, seen, depth + 1); return; }
  const parts: string[] = [];
  if (typeof o.message === 'string' && o.message) parts.push(o.message);
  if (o.code != null)                              parts.push(`code=${String(o.code)}`);
  if (typeof o.data === 'string' && o.data)        parts.push(`data=${o.data}`);
  else if (o.data != null)                         parts.push(`data=${JSON.stringify(o.data)}`);
  if (typeof o._tag === 'string' && !parts.length) parts.push(`[${o._tag}]`);
  if (parts.length) out.push(parts.join(' '));
  collectEffectMessages(o.cause, out, seen, depth + 1);
}

/** Extract a human-readable cause chain from an error or Effect Cause tree. */
function buildCauseChain(cause: unknown, detail: string | undefined): string | undefined {
  const chain: string[] = [];
  const seen = new Set<unknown>();
  let node: unknown = cause;
  while (node != null && !seen.has(node)) {
    seen.add(node);
    if (node instanceof Error) {
      chain.push(node.message);
    } else if (typeof node === 'object') {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const effectId  = (node as any)._id;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const effectTag = (node as any)._tag;
      if (effectId === 'Cause') {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        node = (node as any).failure ?? (node as any).defect ?? null;
        continue;
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const m = (node as any).message;
      chain.push(m != null ? String(m) : effectTag ? `[${effectTag}]` : String(node));
    } else {
      chain.push(String(node));
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const next = (node as any).cause;
    if (next == null || next === node) break;
    node = next;
  }
  // Supplement with messages buried in the Effect Cause tree.
  if (detail) {
    try {
      const extras: string[] = [];
      collectEffectMessages(JSON.parse(detail), extras, new Set<unknown>());
      for (const m of extras) if (!chain.includes(m)) chain.push(m);
    } catch { /* skip */ }
  }
  return chain.length > 0 ? chain.join(' → ') : undefined;
}

// ---------------------------------------------------------------------------
// Logger class
// ---------------------------------------------------------------------------

class Logger {
  private consoleLevel: LogLevel | 'off' = 'off';
  private fileLevel:    LogLevel          = 'info';
  private filePath:     string | null     = null;

  /** Cumulative count of all log entries written to the file. */
  lineCount  = 0;
  /** Cumulative count of warn/error entries. */
  issueCount = 0;

  // ---------------------------------------------------------------------------
  // Configuration
  // ---------------------------------------------------------------------------

  getPath(): string | null { return this.filePath; }

  setPath(p: string | null): void { this.filePath = p; }

  configure(cfg: LoggerConfig): void {
    if (cfg.consoleLevel !== undefined) this.consoleLevel = cfg.consoleLevel;
    if (cfg.fileLevel    !== undefined) this.fileLevel    = cfg.fileLevel;
    if (cfg.file !== undefined)         this.filePath     = cfg.file;
  }

  // ---------------------------------------------------------------------------
  // Internal write
  // ---------------------------------------------------------------------------

  private write(level: LogLevel, msg: string, data?: unknown): void {
    if (level === 'warn' || level === 'error') this.issueCount++;

    const num = LEVEL_NUM[level];

    // --- Console output ---
    if (this.consoleLevel !== 'off' && num >= LEVEL_NUM[this.consoleLevel]) {
      const label   = level.toUpperCase().padEnd(5);
      const colored = `${LEVEL_COLOR[level]}${label}${C.reset}`;
      if (data !== undefined) {
        const block = safeYaml(data).split('\n').map(l => '  ' + l).join('\n');
        process.stderr.write(`${colored} ${timestamp()} ${msg}\n${block}\n`);
      } else {
        process.stderr.write(`${colored} ${timestamp()} ${msg}\n`);
      }
    }

    // --- File output ---
    if (this.filePath && num >= LEVEL_NUM[this.fileLevel]) {
      const entry: LogEntry = { ts: new Date().toISOString(), level: level.toUpperCase(), msg };

      // Serialise data: errors → cause chain, objects → detail.
      if (data != null) {
        // Build a detail string from the data value.
        let detail: string | undefined;
        try {
          const json = JSON.stringify(data);
          if (json && json !== '{}' && json !== 'null') detail = json;
        } catch {
          try {
            const flat: Record<string, unknown> = {};
            for (const key of Object.getOwnPropertyNames(data))
              if (key !== 'stack') try { flat[key] = (data as Record<string, unknown>)[key]; } catch { /* skip */ }
            detail = JSON.stringify(flat);
          } catch { /* give up */ }
        }
        const causeChain = buildCauseChain(data, detail);
        if (causeChain)             entry.cause  = causeChain;
        if (detail)                 entry.detail = detail;
        if (data instanceof Error && data.stack) entry.stack = data.stack;
      }

      try {
        fs.appendFileSync(this.filePath, JSON.stringify(entry) + '\n', 'utf8');
        this.lineCount++;
      } catch { /* swallow — never crash the app on logging failures */ }
    }
  }

  // ---------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------

  trace(msg: string, data?: unknown): void { this.write('trace', msg, data); }
  debug(msg: string, data?: unknown): void { this.write('debug', msg, data); }
  info (msg: string, data?: unknown): void { this.write('info',  msg, data); }
  warn (msg: string, data?: unknown): void { this.write('warn',  msg, data); }
  error(msg: string, data?: unknown): void { this.write('error', msg, data); }

  /** Read the last `n` log entries from the file as parsed LogEntry objects. */
  tail(n = 200): LogEntry[] {
    if (!this.filePath) return [];
    try {
      const raw   = fs.readFileSync(this.filePath, 'utf8');
      const lines = raw.split('\n').filter(l => l.length > 0);
      return lines.slice(-n).map(l => {
        try { return JSON.parse(l) as LogEntry; }
        catch { return { ts: '', level: 'INFO', msg: l }; }
      });
    } catch { return []; }
  }

  /** Truncate the log file and reset counters. */
  clear(): void {
    if (this.filePath) {
      try { fs.writeFileSync(this.filePath, '', 'utf8'); } catch { /* swallow */ }
    }
    this.lineCount  = 0;
    this.issueCount = 0;
  }
}

// Singleton — import `logger` everywhere.
export const logger = new Logger();
