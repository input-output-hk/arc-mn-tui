// Re-export the shared logger so TUI files that import './logger.js'
// or '../logger.js' continue to work without modification.
export { logger, type LogLevel, type LogEntry, safeJson } from './core/logger.js';
