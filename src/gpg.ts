import { spawn } from 'node:child_process';

// ---------------------------------------------------------------------------
// GPG-agent-backed decryption of symmetric PGP messages
// ---------------------------------------------------------------------------

/** Returns true if the string looks like ASCII-armored PGP ciphertext
 *  (produced by `gpg -c --armor` or openpgp.encrypt with format:'armored'). */
export function isPgpArmored(s: string): boolean {
  return s.trimStart().startsWith('-----BEGIN PGP MESSAGE-----');
}

/** Decrypt an ASCII-armored symmetric PGP message using the system `gpg` binary.
 *  Uses the gpg-agent for passphrase caching; falls back to pinentry if the
 *  passphrase is not cached.  Compatible with files produced by:
 *    gpg -c --armor --output encrypted.asc plaintext.txt
 *    gpg -c --armor -o - <<< "mnemonic words" */
export function decryptWithGpg(ciphertext: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('gpg', ['--batch', '--quiet', '--decrypt'], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => { stdout += d.toString(); });
    child.stderr.on('data', (d: Buffer) => { stderr += d.toString(); });
    child.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') reject(new Error('gpg binary not found — install GnuPG'));
      else reject(err);
    });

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
