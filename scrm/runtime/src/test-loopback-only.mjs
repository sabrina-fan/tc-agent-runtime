import net from 'node:net';
import dns from 'node:dns';
import dgram from 'node:dgram';
import { syncBuiltinESMExports } from 'node:module';

// Test-process isolation, not a substitute for a host firewall or permission to access servers.
const installed = Symbol.for('scrm.test.loopback-only');
if (!globalThis[installed]) {
  globalThis[installed] = true;
  const allowed = host => ['127.0.0.1', '::1', '[::1]', 'localhost'].includes(host);
  const denied = () => { throw new Error('SCRM_TEST_EXTERNAL_NETWORK_BLOCKED'); };
  const check = host => { if (!allowed(host)) denied(); };
  for (const key of Object.keys(process.env)) {
    if (/^(?:https?|all|no)_proxy$/iu.test(key)) delete process.env[key];
  }
  process.env.NODE_USE_ENV_PROXY = '0';
  process.env.MASTRA_TELEMETRY_DISABLED = '1';
  process.env.MASTRA_OFFLINE = '1';
  process.env.OTEL_SDK_DISABLED = 'true';
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...args) {
    const normalized = Array.isArray(args[0]) ? args[0] : args;
    const value = normalized[0];
    if (value && typeof value === 'object') {
      // Local IPC sockets are used by the Node test runner and tsx.
      if (!value.path) {
        check(value.host ?? 'localhost');
        if (value.host === 'localhost' || value.host === undefined) value.host = '127.0.0.1';
      }
    } else if (typeof value === 'number' || /^\d+$/u.test(String(value))) {
      check(typeof normalized[1] === 'string' ? normalized[1] : 'localhost');
    } else if (typeof value !== 'string') denied();
    return Reflect.apply(connect, this, args);
  };
  const fetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    // The model SDK decodes inline image data through fetch without opening a socket.
    if (url.protocol === 'data:') return fetch(input, init);
    check(url.hostname);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) denied();
    return fetch(input, init);
  };
  const lookup = dns.lookup;
  dns.lookup = function (hostname, ...args) {
    check(hostname);
    return Reflect.apply(lookup, this, [hostname, ...args]);
  };
  for (const method of Object.keys(dns)) {
    if (method.startsWith('resolve') && typeof dns[method] === 'function') dns[method] = denied;
  }
  for (const method of Object.keys(dns.promises)) {
    if (method.startsWith('resolve') && typeof dns.promises[method] === 'function') dns.promises[method] = async () => denied();
  }
  const promiseLookup = dns.promises.lookup;
  dns.promises.lookup = async (hostname, ...args) => {
    check(hostname);
    return promiseLookup(hostname, ...args);
  };
  for (const method of ['send', 'connect']) {
    // Runtime tests need HTTP/TCP and local IPC, never UDP or external DNS resolution.
    dgram.Socket.prototype[method] = denied;
  }
  syncBuiltinESMExports();
}
