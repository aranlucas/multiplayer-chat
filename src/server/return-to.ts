/** Keeps a post-sign-in destination on Relay: only a same-origin path survives, else "/". */
export function safeReturnTo(value: string | null | undefined): string {
  const base = "https://relay.invalid";
  const candidate = value?.slice(0, 1_000);

  if (!candidate?.startsWith("/") || new URL(candidate, base).origin !== base) {
    return "/";
  }

  return candidate;
}
