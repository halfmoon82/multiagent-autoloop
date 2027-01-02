import { createHash } from 'node:crypto';

// Include surrounding source so the same words elsewhere remain subject to the guard.
export function literalFingerprint(file, source, literal) {
  const context = source.slice(Math.max(0, literal.start - 80), Math.min(source.length, literal.end + 80));
  return createHash('sha256').update(file).update('\0').update(context).digest('hex');
}
