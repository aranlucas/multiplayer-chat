const encoder = new TextEncoder();

/**
 * Compares a received secret with the expected one without an early exit. Workers'
 * `crypto.subtle.timingSafeEqual` requires equal lengths, so both sides are hashed first, which
 * also keeps the expected secret's length private.
 */
export async function secretsEqual(received: string, expected: string): Promise<boolean> {
  const [left, right] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(received)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);

  return crypto.subtle.timingSafeEqual(left, right);
}
