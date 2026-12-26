// IndexedDB: the only state shared by pages and the service worker. Every read-modify-write runs in one readwrite
// transaction (IDB serializes those per store across contexts) with a synchronous mutator, so it can't auto-commit
// halfway.
export type Store = 'kv' | 'offers' | 'games' | 'events' | 'outbox' | 'log' | 'local';

export const NAME = 'rj';
let dbp: Promise<IDBDatabase> | null = null;

function open(): Promise<IDBDatabase> {
  return (dbp ??= new Promise((res, rej) => {
    const r = indexedDB.open(NAME, 2);
    // Additive only: a later version adds stores and indexes and never drops data (the identity lives in kv).
    r.onupgradeneeded = () => {
      const d = r.result;
      const store = (name: string, o?: IDBObjectStoreParameters, index?: string) => {
        if (d.objectStoreNames.contains(name)) return;
        const s = d.createObjectStore(name, o);
        if (index) s.createIndex(index, index);
      };
      store('kv');
      store('offers', { keyPath: 'id' });
      store('games', { keyPath: 'id' });
      store('events', { keyPath: 'id' }, 'game');
      store('outbox', { keyPath: 'id' }, 'game');
      store('log', { autoIncrement: true }, 'game');
      store('local', { keyPath: 'id' });
    };
    r.onsuccess = () => {
      const d = r.result;
      d.onversionchange = () => { d.close(); dbp = null; };
      d.onclose = () => { dbp = null; };
      res(d);
    };
    r.onerror = () => { dbp = null; rej(r.error); };
    r.onblocked = () => console.warn('idb open blocked');
  }));
}

const req = <T>(r: IDBRequest<T>) => new Promise<T>((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const done = (t: IDBTransaction) => new Promise<void>((res, rej) => { t.oncomplete = () => res(); t.onerror = t.onabort = () => rej(t.error); });
// 'strict' flushes to disk before completing: keys, own events and the outbox ("no move is ever lost").
const mode = (strict: boolean): IDBTransactionOptions => ({ durability: strict ? 'strict' : 'default' });

/** WebKit drops the connection when an installed app resumes ("Connection to Indexed Database server lost"; DESIGN
 *  §5): such an operation is retried once on a fresh connection (its transaction never committed). */
const lost = (e: unknown) => e instanceof DOMException && (e.name === 'InvalidStateError' || e.name === 'UnknownError' || /connection|closed/i.test(e.message));

async function withDb<T>(f: (d: IDBDatabase) => Promise<T>): Promise<T> {
  try { return await f(await open()); }
  catch (e) {
    if (!lost(e)) throw e;
    dbp = null;
    return f(await open());
  }
}

export function get<T>(store: Store, key: IDBValidKey): Promise<T | undefined> {
  return withDb(d => req(d.transaction(store).objectStore(store).get(key)));
}

export function all<T>(store: Store, index?: string, query?: IDBValidKey | IDBKeyRange): Promise<T[]> {
  return withDb(d => { const s = d.transaction(store).objectStore(store); return req((index ? s.index(index) : s).getAll(query)); });
}

/** The newest `n` records of an auto-increment store, newest first. */
export function latest<T>(store: Store, n: number): Promise<T[]> {
  return withDb(d => new Promise((res, rej) => {
    const out: T[] = [];
    const c = d.transaction(store).objectStore(store).openCursor(null, 'prev');
    c.onsuccess = () => { const cur = c.result; if (cur && out.length < n) { out.push(cur.value); cur.continue(); } else res(out); };
    c.onerror = () => rej(c.error);
  }));
}

export function put(store: Store, value: unknown, key?: IDBValidKey, strict = false): Promise<void> {
  return withDb(d => { const t = d.transaction(store, 'readwrite', mode(strict)); t.objectStore(store).put(value, key); return done(t); });
}

export function del(store: Store, key: IDBValidKey): Promise<void> {
  return withDb(d => { const t = d.transaction(store, 'readwrite'); t.objectStore(store).delete(key); return done(t); });
}

/** Atomic read-modify-write of one record; `fn` returning undefined leaves it as is. */
export function update<T>(store: Store, key: IDBValidKey, fn: (v: T | undefined) => T | undefined, strict = false): Promise<T | undefined> {
  return withDb(async d => {
    const t = d.transaction(store, 'readwrite', mode(strict));
    const s = t.objectStore(store);
    const cur = await req(s.get(key)) as T | undefined;
    const next = fn(cur);
    if (next !== undefined) store === 'kv' ? s.put(next, key) : s.put(next);
    await done(t);
    return next ?? cur;
  });
}

export type Tx = {
  get: <T>(s: Store, k: IDBValidKey) => Promise<T | undefined>;
  keys: (s: Store) => Promise<IDBValidKey[]>;
  put: (s: Store, v: unknown, k?: IDBValidKey) => void;
  del: (s: Store, k: IDBValidKey) => void;
};

/** Several stores in one transaction, for writes that must land together (event + game + outbox + log). Only IDB
 *  requests may be awaited inside `fn`, and it may run twice (a lost connection's retry). */
export function txn<R>(stores: Store[], fn: (tx: Tx) => Promise<R>, strict = false): Promise<R> {
  return withDb(async d => {
    const t = d.transaction(stores, 'readwrite', mode(strict));
    const r = await fn({
      get: (s, k) => req(t.objectStore(s).get(k)),
      keys: s => req(t.objectStore(s).getAllKeys()),
      put: (s, v, k) => { t.objectStore(s).put(v, k); },
      del: (s, k) => { t.objectStore(s).delete(k); },
    });
    await done(t);
    return r;
  });
}

export function count(store: Store): Promise<number> {
  return withDb(d => req(d.transaction(store).objectStore(store).count()));
}

export function keys(store: Store): Promise<IDBValidKey[]> {
  return withDb(d => req(d.transaction(store).objectStore(store).getAllKeys()));
}

/** Deletes the oldest `n` records of an auto-increment store. */
export function trim(store: Store, n: number): Promise<void> {
  return withDb(async d => {
    const t = d.transaction(store, 'readwrite');
    const ks = await req(t.objectStore(store).getAllKeys(null, n));
    if (ks.length) t.objectStore(store).delete(IDBKeyRange.upperBound(ks[ks.length - 1]));
    await done(t);
  });
}

/** Sets kv `key` if unset; true for the one caller across contexts that set it. */
export async function claim(key: string): Promise<boolean> {
  const token = Date.now() + Math.random();
  return (await kv.update<number>(key, v => v ?? token)) === token;
}

export const kv = {
  get: <T>(k: string) => get<T>('kv', k),
  set: (k: string, v: unknown, strict = false) => put('kv', v, k, strict),
  update: <T>(k: string, fn: (v: T | undefined) => T | undefined, strict = false) => update<T>('kv', k, fn, strict),
  del: (k: string) => del('kv', k),
};

/** One row of the delivery log (debug view, "Report a problem"). */
export function log(row: { game?: string; ev: string; [k: string]: unknown }): Promise<void> {
  return put('log', { t: Date.now(), ...row }).catch(() => {});
}
