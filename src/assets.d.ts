// Files the bundler inlines as bytes (see scripts/web.mjs).
declare module '*.ogg' {
  const data: Uint8Array<ArrayBuffer>
  export default data
}
