import { timingSafeEqual } from "node:crypto";

// Workers extends SubtleCrypto with timingSafeEqual; Node tests get the same check from node:crypto.
Object.defineProperty(crypto.subtle, "timingSafeEqual", {
  configurable: true,
  value: timingSafeEqual,
});
