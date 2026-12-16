// Workers extends SubtleCrypto with timingSafeEqual. The WebWorker library types this project also
// loads take precedence over @cloudflare/workers-types for `crypto`, so declare it here.
// https://developers.cloudflare.com/workers/runtime-apis/web-crypto/#timingsafeequal
interface SubtleCrypto {
  timingSafeEqual(a: ArrayBuffer | ArrayBufferView, b: ArrayBuffer | ArrayBufferView): boolean;
}
