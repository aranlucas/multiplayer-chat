import { timingSafeEqual } from "node:crypto";

// Workers extends SubtleCrypto with timingSafeEqual; Node tests get the same check from node:crypto.
Object.defineProperty(crypto.subtle, "timingSafeEqual", {
  configurable: true,
  value: (left: ArrayBuffer | ArrayBufferView, right: ArrayBuffer | ArrayBufferView) =>
    timingSafeEqual(bytes(left), bytes(right)),
});

function bytes(value: ArrayBuffer | ArrayBufferView): Uint8Array {
  return ArrayBuffer.isView(value)
    ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
    : new Uint8Array(value);
}
