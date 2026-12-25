// Loaded into the app servers before Next (node --import, see up.mjs): they reach this PC and public photos, nothing else.
import http from 'node:http';
import net from 'node:net';
import { isLocal, isPhoto, PW_COOKIE } from './config.mjs';

function refuse(what) {
  console.error(`refused: ${what}`);
  throw new TypeError(`local stack: ${what} is outside this PC, nothing was sent`);
}
const realFetch = globalThis.fetch;
let photos = 0; // being asked for right now: only then may a connection go to the storage they come from
globalThis.fetch = async (input, init) => {
  const url = String(input instanceof Request ? input.url : input);
  const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
  if (isLocal(new URL(url).hostname)) return realFetch(input, init);
  if (!isPhoto(method, url)) refuse(`${method} ${url}`);
  photos++;
  try { return await realFetch(input, init); } finally { photos--; }
};
// Everything that does not go through fetch.
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const o = Array.isArray(args[0]) ? args[0][0] : args[0];
  const host = o && typeof o === 'object' ? o.host : typeof args[1] === 'string' ? args[1] : undefined;
  if (host && !isLocal(host) && !(photos && /^[a-z0-9]{20}\.supabase\.co$/.test(host))) refuse(host);
  return connect.apply(this, args);
};
// The pages too: an ordinary browser would load the real Stripe.js. The browser of pw.mjs has its own lock, and a fake Stripe.js.
const PC = 'http://localhost:* http://127.0.0.1:* ws://localhost:* ws://127.0.0.1:* data: blob:';
const PAGES = `default-src 'self' 'unsafe-inline' 'unsafe-eval' ${PC}; img-src 'self' ${PC} https://*.supabase.co`;
// The first header is for up.mjs and pw.mjs, to tell this app from one that was built or started for the live project.
const writeHead = http.ServerResponse.prototype.writeHead;
http.ServerResponse.prototype.writeHead = function (...args) {
  this.setHeader('x-local-stack', '1');
  if (!this.req?.headers?.cookie?.includes(`${PW_COOKIE}=1`)) this.setHeader('content-security-policy', PAGES);
  return writeHead.apply(this, args);
};
