// Test doubles: an in-memory Firestore subset, a scripted fetch, and a Storage bucket.
import { Readable, Writable } from 'node:stream';

const clone = (v) => (v === undefined ? undefined : structuredClone(v));

/** Real Firestore refuses a write that holds undefined anywhere, or a list directly inside a list. */
function assertStorable(v, path = '', inList = false) {
  if (v === undefined) throw new Error(`Value for argument "data" is not a valid Firestore document. Cannot use "undefined" as a Firestore value (found in field "${path}").`);
  if (Array.isArray(v)) {
    if (inList) throw new Error(`Nested arrays are not supported (found in field "${path}").`);
    v.forEach((x, i) => assertStorable(x, `${path}.\`${i}\``, true));
  } else if (v && Object.getPrototypeOf(v) === Object.prototype) {
    for (const [k, x] of Object.entries(v)) assertStorable(x, path ? `${path}.${k}` : k);
  }
}

function setPath(obj, dotted, value) {
  const keys = dotted.split('.');
  let o = obj;
  for (const k of keys.slice(0, -1)) {
    if (!o[k] || typeof o[k] !== 'object') o[k] = {};
    o = o[k];
  }
  o[keys.at(-1)] = clone(value);
}
function deepMerge(into, from) {
  for (const [k, v] of Object.entries(from)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && into[k] && typeof into[k] === 'object') deepMerge(into[k], v);
    else into[k] = clone(v);
  }
  return into;
}
const getPath = (obj, dotted) => dotted.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);

export function fakeDb() {
  const docs = new Map(); // "coll/id" → data
  let autoId = 0;
  function docRef(coll, id) {
    const path = `${coll}/${id}`;
    const ref = {
      id, path,
      async get() { const d = docs.get(path); return { id, ref, exists: d !== undefined, data: () => clone(d) }; },
      async set(data, opts) { assertStorable(data); docs.set(path, opts?.merge ? deepMerge(docs.get(path) || {}, data) : clone(data)); },
      async update(patch) {
        assertStorable(patch);
        const d = docs.get(path);
        if (!d) throw new Error(`update on missing doc ${path}`);
        for (const [k, v] of Object.entries(patch)) setPath(d, k, v);
      },
      async delete() { docs.delete(path); },
    };
    return ref;
  }
  function query(coll, filters = [], order = null, lim = Infinity) {
    return {
      where: (f, op, v) => query(coll, [...filters, [f, op, v]], order, lim),
      orderBy: (f, dir = 'asc') => query(coll, filters, [f, dir], lim),
      limit: (n) => query(coll, filters, order, n),
      async get() {
        let rows = [...docs.entries()].filter(([p]) => p.startsWith(`${coll}/`) && !p.slice(coll.length + 1).includes('/'))
          .map(([p, d]) => ({ id: p.slice(coll.length + 1), d }));
        for (const [f, op, v] of filters) {
          rows = rows.filter(({ d }) => {
            const x = getPath(d, f);
            if (op === '==') return x === v;
            if (op === 'array-contains') return Array.isArray(x) && x.includes(v);
            if (op === 'in') return v.includes(x);
            if (typeof x !== typeof v || x === null) return false;
            if (op === '<=') return x <= v;
            if (op === '<') return x < v;
            if (op === '>=') return x >= v;
            if (op === '>') return x > v;
            throw new Error(`op ${op}`);
          });
        }
        if (order) rows.sort((a, b) => (getPath(a.d, order[0]) > getPath(b.d, order[0]) ? 1 : -1) * (order[1] === 'desc' ? -1 : 1));
        rows = rows.slice(0, lim);
        const out = rows.map(({ id, d }) => ({ id, ref: docRef(coll, id), exists: true, data: () => clone(d) }));
        return { empty: !out.length, docs: out, size: out.length };
      },
    };
  }
  return {
    docs,
    collection: (coll) => ({
      doc: (id) => docRef(coll, id ?? `auto${(autoId += 1)}`),
      async add(data) { const ref = docRef(coll, `auto${(autoId += 1)}`); await ref.set(data); return ref; },
      ...query(coll),
    }),
    async runTransaction(fn) {
      return fn({
        get: (ref) => ref.get(),
        set: (ref, data, opts) => { assertStorable(data); docs.set(ref.path, opts?.merge ? deepMerge(docs.get(ref.path) || {}, data) : clone(data)); },
        update: (ref, patch) => { assertStorable(patch); const d = docs.get(ref.path); for (const [k, v] of Object.entries(patch)) setPath(d, k, v); },
        delete: (ref) => { docs.delete(ref.path); },
      });
    },
    raw: (coll, id) => docs.get(`${coll}/${id}`),
  };
}

/**
 * Scripted fetch. routes: [{ method, match: string|RegExp, reply: (req) => Response|object }].
 * A route whose `times` is set is used that many times and then skipped. Every call is recorded.
 */
export function fakeFetch(routes) {
  const calls = [];
  const fn = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    let body = init.body;
    if (body instanceof FormData) {
      const o = {};
      for (const [k, v] of body.entries()) o[k] = typeof v === 'string' ? v : Buffer.from(await v.arrayBuffer());
      body = o;
    } else if (Buffer.isBuffer(body) || body instanceof Uint8Array) body = Buffer.from(body);
    const req = { url: String(url), method, headers: init.headers || {}, body };
    calls.push(req);
    const route = routes.find((r) => (r.method || 'GET') === method
      && (typeof r.match === 'string' ? req.url.startsWith(r.match) : r.match.test(req.url))
      && (r.times === undefined || r.times > 0));
    if (!route) throw new Error(`fakeFetch: no route for ${method} ${req.url}`);
    if (route.times !== undefined) route.times -= 1;
    const out = await route.reply(req);
    if (out instanceof Response) return out;
    return new Response(JSON.stringify(out), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  fn.calls = calls;
  return fn;
}

export const json = (status, data, headers = {}) => new Response(data == null ? null : JSON.stringify(data), { status, headers: { 'content-type': 'application/json', ...headers } });

export function fakeBucket(name = 'test-bucket') {
  const files = new Map();
  return {
    name, files,
    file(path) {
      return {
        createWriteStream(opts) {
          const parts = [];
          return new Writable({
            write(c, _e, cb) { parts.push(Buffer.from(c)); cb(); },
            final(cb) { files.set(path, { data: Buffer.concat(parts), opts }); cb(); },
          });
        },
        createReadStream() {
          const f = files.get(path);
          if (!f) throw new Error(`no file ${path}`);
          return Readable.from([f.data]);
        },
      };
    },
    async deleteFiles({ prefix }) { for (const k of [...files.keys()]) if (k.startsWith(prefix)) files.delete(k); },
  };
}

/** Minimal Express-like response. */
export function fakeRes() {
  const res = {
    statusCode: 200, headers: {}, body: undefined, contentType: null,
    set(k, v) { this.headers[k.toLowerCase()] = v; return this; },
    status(c) { this.statusCode = c; return this; },
    type(t) { this.contentType = t; return this; },
    json(b) { this.body = b; this.contentType = 'json'; return this; },
    send(b) { this.body = b; return this; },
  };
  return res;
}

export function fakeReq({ method = 'GET', path, headers = {}, query = {}, body } = {}) {
  const h = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return { method, path, query, body, headers: h, get: (n) => h[n.toLowerCase()] };
}

export const noSleep = async () => {};
