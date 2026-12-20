// 端末内の保存（IndexedDB を生の API で使う）。ブラウザでだけ呼ぶ。
// Service Worker（_lib/sw-source.ts）も同じ DB・ストアを開くので、作り方（onupgradeneeded）をそろえること。

import { DB_NAME, DB_VERSION, STORE_KV, STORE_OUTBOX } from "./constants";
import type { OutboxItem } from "./outbox";

let dbPromise: Promise<IDBDatabase> | null = null;
// 後片付け（deleteDb）の後は、裏で動いている処理が DB を作り直さないよう開かせない（ページを開き直すと解除）
let deletedInThisPage = false;

export function openDb(): Promise<IDBDatabase> {
  if (deletedInThisPage) return Promise.reject(new Error("indexedDB was deleted in this page"));
  if (dbPromise) return dbPromise;
  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_KV)) db.createObjectStore(STORE_KV);
      if (!db.objectStoreNames.contains(STORE_OUTBOX)) {
        db.createObjectStore(STORE_OUTBOX, { keyPath: "client_uuid" });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      db.onclose = () => {
        dbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => {
      dbPromise = null;
      reject(req.error);
    };
    req.onblocked = () => {
      dbPromise = null;
      reject(new Error("indexedDB open blocked"));
    };
  });
  return dbPromise;
}

function run<T>(
  storeName: string,
  mode: IDBTransactionMode,
  body: (store: IDBObjectStore) => IDBRequest<T> | void,
): Promise<T | undefined> {
  return openDb().then(
    (db) =>
      new Promise<T | undefined>((resolve, reject) => {
        const tx = db.transaction(storeName, mode);
        const req = body(tx.objectStore(storeName));
        tx.oncomplete = () => resolve(req ? req.result : undefined);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error ?? new Error("transaction aborted"));
      }),
  );
}

export async function kvGet<T>(key: string): Promise<T | undefined> {
  return (await run<T>(STORE_KV, "readonly", (s) => s.get(key))) as
    | T
    | undefined;
}

export async function kvSet(key: string, value: unknown): Promise<void> {
  await run(STORE_KV, "readwrite", (s) => {
    s.put(value, key);
  });
}

/** 読み出しと書き込みを1つのトランザクションで行う（同時に起動したタブ・SW と上書きし合わない） */
export async function kvUpdate<T>(
  key: string,
  update: (current: T | undefined) => T,
): Promise<T> {
  let next: T | undefined;
  await run(STORE_KV, "readwrite", (s) => {
    const req = s.get(key);
    req.onsuccess = () => {
      next = update(req.result as T | undefined);
      s.put(next, key);
    };
  });
  return next as T;
}

export async function outboxAdd(item: OutboxItem): Promise<void> {
  await run(STORE_OUTBOX, "readwrite", (s) => {
    s.add(item);
  });
}

export async function outboxGetAll(): Promise<OutboxItem[]> {
  return (
    (await run<OutboxItem[]>(STORE_OUTBOX, "readonly", (s) => s.getAll())) ?? []
  );
}

export async function outboxUpdate(
  clientUuid: string,
  update: (current: OutboxItem) => OutboxItem,
): Promise<void> {
  await run(STORE_OUTBOX, "readwrite", (s) => {
    const req = s.get(clientUuid);
    req.onsuccess = () => {
      const current = req.result as OutboxItem | undefined;
      if (current) s.put(update(current));
    };
  });
}

/**
 * DB を消す（後片付け用）。このページの接続は先に閉じる。
 * ほかの画面・Service Worker が開いたままだと消えずに待つので、waitMs で待つのをやめて "blocked" を返す
 * （消す要求は残り、その接続が閉じたときに消える）。
 */
export async function deleteDb(waitMs = 5_000): Promise<"deleted" | "blocked"> {
  deletedInThisPage = true;
  const current = dbPromise;
  dbPromise = null;
  if (current) {
    await current.then((db) => db.close()).catch(() => undefined);
  }
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const req = indexedDB.deleteDatabase(DB_NAME);
    req.onsuccess = () => {
      if (timer !== null) clearTimeout(timer);
      resolve("deleted");
    };
    req.onerror = () => {
      if (timer !== null) clearTimeout(timer);
      reject(req.error ?? new Error("indexedDB delete failed"));
    };
    req.onblocked = () => {
      if (timer === null) timer = setTimeout(() => resolve("blocked"), waitMs);
    };
  });
}
