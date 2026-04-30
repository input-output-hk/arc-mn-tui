import * as fs   from 'node:fs';
import * as path from 'node:path';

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
    if (cfg.file) {
      this.fileLevel = cfg.fileLevel ?? cfg.consoleLevel ?? this.consoleLevel;
      fs.mkdirSync(path.dirname(path.resolve(cfg.file)), { recursive: true });
      this.fileStream = fs.createWriteStream(path.resolve(cfg.file), { flags: 'a' });
    }
  }

  private emit(level: LogLevel, msg: string, data?: unknown): void {
    const now    = new Date();
    const num    = LEVEL_NUM[level];
    const label  = level.toUpperCase().padEnd(5);

    // Console
    if (num >= LEVEL_NUM[this.consoleLevel]) {
      const colored = `${LEVEL_COLOR[level]}${label}${C.reset}`;
      const suffix  = data !== undefined ? ` ${safeJson(data)}` : '';
      process.stderr.write(`${colored} ${timestamp()} ${msg}${suffix}\n`);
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
