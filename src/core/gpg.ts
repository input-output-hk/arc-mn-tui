import { spawn }    from 'node:child_process';
import * as readline from 'node:readline';

// ---------------------------------------------------------------------------
// GPG-agent-backed decryption of symmetric PGP messages.
// Falls back to openpgp (prompting for a passphrase) when the `gpg` binary
// is not available on PATH.
// ---------------------------------------------------------------------------

/** Returns true if the string looks like ASCII-armored PGP ciphertext
 *  (produced by `gpg -c --armor` or openpgp.encrypt with format:'armored'). */
export function isPgpArmored(s: string): boolean {
  return s.trimStart().startsWith('-----BEGIN PGP MESSAGE-----');
}

// ---------------------------------------------------------------------------
// Passphrase prompt (for the openpgp fallback path)
// ---------------------------------------------------------------------------

function promptPassphrase(prompt: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  // Suppress echo if the terminal supports it.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  if ((rl as any).stdoutMuted !== undefined) (rl as any).stdoutMuted = true;
  return new Promise(resolve => {
    process.stderr.write(prompt);
    rl.on('line', (line) => {
      process.stderr.write('\n');
      rl.close();
      resolve(line);
    });
  });
}

// ---------------------------------------------------------------------------
// openpgp fallback decryption
// ---------------------------------------------------------------------------

async function decryptWithOpenpgp(ciphertext: string): Promise<string> {
  const passphrase = await promptPassphrase('Passphrase (PGP fallback): ');
  // Dynamic import keeps openpgp out of the module graph when gpg is available.
  const openpgp = await import('openpgp');
  const message  = await openpgp.readMessage({ armoredMessage: ciphertext });
  const { data } = await openpgp.decrypt({ message, passwords: [passphrase] });
  return data as string;
}

// ---------------------------------------------------------------------------
// Primary: gpg binary
// ---------------------------------------------------------------------------

function tryGpg(ciphertext: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('gpg', ['--batch', '--quiet', '--decrypt'], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => { stdout += d.toString(); });
    child.stderr.on('data', (d: Buffer) => { stderr += d.toString(); });
    child.on('error', reject);
    child.stdin.write(ciphertext);
    child.stdin.end();
    child.on('close', (code) => {
      if (code === 0) {
        resolve(stdout.trim());
      } else {
        const detail = stderr.trim();
        reject(new Error(`gpg decrypt failed (exit ${code})${detail ? ': ' + detail : ''}`));
      }
    });
  });
}

/** Decrypt an ASCII-armored symmetric PGP message.
 *  Uses the system `gpg` binary (with gpg-agent passphrase caching) when
 *  available.  Falls back to the `openpgp` library with an interactive
 *  passphrase prompt when `gpg` is not on PATH. */
export async function decryptWithGpg(ciphertext: string): Promise<string> {
  try {
    return await tryGpg(ciphertext);
  } catch (err) {
    // ENOENT means gpg is not installed — fall back to openpgp.
    if (err instanceof Error && (err as NodeJS.ErrnoException).code === 'ENOENT') {
      process.stderr.write('[gpg] gpg binary not found — falling back to openpgp library\n');
      return decryptWithOpenpgp(ciphertext);
    }
    throw err;
  }
}
