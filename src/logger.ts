import * as fs   from 'node:fs';
import * as path from 'node:path';
import * as yaml from 'js-yaml';

// ---------------------------------------------------------------------------
// Log levels
// ---------------------------------------------------------------------------

export type LogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error';

const LEVEL_NUM: Record<LogLevel, number> = {
  trace: 0,
  debug: 1,
  info:  2,
  warn:  3,
  error: 4,
};

// ANSI colour codes
const C = {
  reset:  '\x1b[0m',
  gray:   '\x1b[90m',
  cyan:   '\x1b[36m',
  white:  '\x1b[37m',
  yellow: '\x1b[33m',
  red:    '\x1b[31m',
} as const;

const LEVEL_COLOR: Record<LogLevel, string> = {
  trace: C.gray,
  debug: C.cyan,
  info:  C.white,
  warn:  C.yellow,
  error: C.red,
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** JSON serialiser that converts BigInt to string so values round-trip. */
export function safeJson(v: unknown): string {
  return JSON.stringify(v, (_, val) => (typeof val === 'bigint' ? val.toString() + 'n' : val));
}

/** Recursively prepare a value for YAML serialisation: BigInt → string, etc. */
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

/** Serialise data as indented YAML for human-readable console output. */
function safeYaml(v: unknown): string {
  return yaml.dump(prepareForYaml(v), { lineWidth: -1, indent: 2 }).trimEnd();
}

function timestamp(): string {
  return new Date().toTimeString().slice(0, 8);  // HH:MM:SS
}

// ---------------------------------------------------------------------------
// Logger class
// ---------------------------------------------------------------------------

interface LoggerConfig {
  consoleLevel?: LogLevel;
  file?:         string;
  fileLevel?:    LogLevel;
}

class Logger {
  private consoleLevel: LogLevel    = 'info';
  private fileLevel:    LogLevel    = 'info';
  private fileStream?:  fs.WriteStream;

  configure(cfg: LoggerConfig): void {
    if (cfg.consoleLevel) this.consoleLevel = cfg.consoleLevel;
    if (cfg.fileLevel)    this.fileLevel    = cfg.fileLevel;
    if (cfg.file) {
      try {
        this.fileLevel = cfg.fileLevel ?? cfg.consoleLevel ?? this.consoleLevel;
        fs.mkdirSync(path.dirname(path.resolve(cfg.file)), { recursive: true });
        const stream = fs.createWriteStream(path.resolve(cfg.file), { flags: 'a' });
        stream.on('error', (err) => {
          process.stderr.write(`[logger] log file write error: ${err.message}\n`);
        });
        this.fileStream = stream;
      } catch (e) {
        process.stderr.write(
          `[logger] failed to open log file "${cfg.file}": ${e instanceof Error ? e.message : String(e)}\n`,
        );
      }
    }
  }

  private emit(level: LogLevel, msg: string, data?: unknown): void {
    const now    = new Date();
    const num    = LEVEL_NUM[level];
    const label  = level.toUpperCase().padEnd(5);

    // Console
    if (num >= LEVEL_NUM[this.consoleLevel]) {
      const colored = `${LEVEL_COLOR[level]}${label}${C.reset}`;
      if (data !== undefined) {
        const block  = safeYaml(data).split('\n').map(l => '  ' + l).join('\n');
        process.stderr.write(`${colored} ${timestamp()} ${msg}\n${block}\n`);
      } else {
        process.stderr.write(`${colored} ${timestamp()} ${msg}\n`);
      }
    }

    // JSONL file
    if (this.fileStream && num >= LEVEL_NUM[this.fileLevel]) {
      const entry: Record<string, unknown> = { ts: now.toISOString(), level, msg };
      if (data !== undefined) entry['data'] = data;
      this.fileStream.write(JSON.stringify(entry) + '\n');
    }
  }

  trace(msg: string, data?: unknown): void { this.emit('trace', msg, data); }
  debug(msg: string, data?: unknown): void { this.emit('debug', msg, data); }
  info (msg: string, data?: unknown): void { this.emit('info',  msg, data); }
  warn (msg: string, data?: unknown): void { this.emit('warn',  msg, data); }
  error(msg: string, data?: unknown): void { this.emit('error', msg, data); }
}

// Singleton — import `logger` everywhere.
export const logger = new Logger();
