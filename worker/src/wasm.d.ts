// Bundled wasm modules plus workerd typegen fixes: `wrangler types` omits WebAssembly.compile (referenced by
// crates/referee's shared browser loader, never called here) and emits C++'s `$public` for ECDH's `public` param.
declare module '*.wasm' {
  const mod: WebAssembly.Module;
  export default mod;
}
declare namespace WebAssembly {
  function compile(bytes: BufferSource): Promise<Module>;
}
interface SubtleCryptoDeriveKeyAlgorithm {
  public?: CryptoKey;
}
