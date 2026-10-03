declare module 'erlpack' {
  export function pack(data: unknown): Buffer;
  export function unpack(data: Buffer): unknown;
}
