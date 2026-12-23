// `buffer@6` types declare `class Buffer extends Uint8Array` without its own
// `subarray`, so under TypeScript 6's generic typed arrays slicing a Buffer
// narrows to a plain Uint8Array. Re-declare the covariant return here.
import 'buffer';

declare module 'buffer' {
  interface Buffer {
    subarray(begin?: number, end?: number): Buffer;
  }
}
