import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

/**
 * Compute the lowercase hex SHA-256 digest of a file on disk.
 */
export function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

/**
 * Compute the lowercase hex SHA-256 digest of a Buffer / Uint8Array / string.
 */
export function sha256Bytes(bytes: string | Buffer | Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Compute the lowercase hex SHA-256 digest of a value (string, Buffer, or Uint8Array).
 */
export function sha256Hex(value: string | Buffer | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}
