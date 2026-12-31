const qrcodePath = new URL('../client/qrcode.js', import.meta.url).pathname;
await import(qrcodePath);

export default globalThis.qrcode;
