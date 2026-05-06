import { existsSync, mkdirSync, renameSync, readdirSync, unlinkSync } from 'fs';
import { homedir } from 'os';
import { join }   from 'path';

// ---------------------------------------------------------------------------
// Cache root directory (XDG-compliant)
// ---------------------------------------------------------------------------

export const CACHE_DIR = join(
  process.env['XDG_CACHE_HOME'] ?? join(homedir(), '.cache'),
  'mn-tui',
);

/** Base directory for LevelDB private state stores.
 *  buildContractProviders in core/wallet.ts appends /{network}/{encPublicKey[:16]}. */
export const LEVEL_DB_BASE = join(CACHE_DIR, 'level-db');

// ---------------------------------------------------------------------------
// Sync-state path helpers
//
// Layout: {CACHE_DIR}/sync-state/{network}/{address}/{part}.dat
//   where part ∈ { shielded, unshielded, dust }
//
// This matches the file naming used by core/wallet.ts (loadSyncState /
// saveSyncState / evictSyncState), enabling the same wallet state files to be
// shared between DSL scenario runs and TUI sessions.
// ---------------------------------------------------------------------------

/** Return the directory that holds shielded.dat / unshielded.dat / dust.dat
 *  for a specific wallet on a given network. */
export function syncStateDirForWallet(network: string, address: string): string {
  return join(CACHE_DIR, 'sync-state', network, address);
}

// ---------------------------------------------------------------------------
// One-time migration: move files from the old flat layouts to the new one.
//
// Migrated layouts (in order of age):
//   OLD-1: {CACHE_DIR}/{network}/*.state  (pre-sub-tree)
//   OLD-2: {CACHE_DIR}/sync-state/{network}/{address}-{part}.state  (flat-file era)
//   NEW:   {CACHE_DIR}/sync-state/{network}/{address}/{part}.dat    (current)
// ---------------------------------------------------------------------------

const KNOWN_NETWORKS = ['mainnet', 'preprod', 'preview', 'undeployed'];
const KNOWN_PARTS    = ['shielded', 'unshielded', 'dust'] as const;
type WalletPart = typeof KNOWN_PARTS[number];

function migrateOldFlatRoots(): void {
  // OLD-1: {CACHE_DIR}/{network}/ → {CACHE_DIR}/sync-state/{network}/
  for (const net of KNOWN_NETWORKS) {
    const oldDir = join(CACHE_DIR, net);
    const newDir = join(CACHE_DIR, 'sync-state', net);
    try {
      if (existsSync(oldDir) && !existsSync(newDir)) {
        mkdirSync(join(CACHE_DIR, 'sync-state'), { recursive: true });
        renameSync(oldDir, newDir);
      }
    } catch { /* non-fatal */ }
  }
}

function migrateOldFlatFiles(): void {
  // OLD-2: {CACHE_DIR}/sync-state/{network}/{address}-{part}.state
  //  → NEW: {CACHE_DIR}/sync-state/{network}/{address}/{part}.dat
  for (const net of KNOWN_NETWORKS) {
    const netDir = join(CACHE_DIR, 'sync-state', net);
    if (!existsSync(netDir)) continue;
    let entries: string[];
    try { entries = readdirSync(netDir); } catch { continue; }

    for (const filename of entries) {
      // Match {address}-{part}.state — skip directories and .dat files.
      if (!filename.endsWith('.state')) continue;
      let matchedPart: WalletPart | null = null;
      for (const part of KNOWN_PARTS) {
        if (filename.endsWith(`-${part}.state`)) {
          matchedPart = part;
          break;
        }
      }
      if (!matchedPart) continue;
      const address = filename.slice(0, filename.length - `-${matchedPart}.state`.length);
      const oldFile = join(netDir, filename);
      const newDir  = join(netDir, address);
      const newFile = join(newDir, `${matchedPart}.dat`);
      try {
        if (!existsSync(newFile)) {
          mkdirSync(newDir, { recursive: true });
          renameSync(oldFile, newFile);
        } else {
          unlinkSync(oldFile); // new file already present — remove stale old one
        }
      } catch { /* non-fatal */ }
    }
  }
}

// Run migrations once when this module is first imported.
migrateOldFlatRoots();
migrateOldFlatFiles();

// ---------------------------------------------------------------------------
// Cache eviction
// ---------------------------------------------------------------------------

/** Delete the cached sync-state files for a wallet on a given network.
 *  Used by the Keys screen to force a full re-sync after a testnet reset. */
export function clearWalletCache(network: string, address: string): void {
  const dir = syncStateDirForWallet(network, address);
  for (const part of KNOWN_PARTS) {
    try { unlinkSync(join(dir, `${part}.dat`)); } catch { /* non-fatal */ }
  }
}
