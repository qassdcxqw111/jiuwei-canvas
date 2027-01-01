/* IndexedDB 本地持久化：项目/节点/连线 + 媒体 Blob。
   数据本地优先，不依赖任何服务器；服务器关了本地照常跑。 */
import type { ProjectDoc } from "./types";

const DB_NAME = "jiuwei-web";
const DB_VERSION = 1;

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("projects"))
        db.createObjectStore("projects", { keyPath: "id" });
      if (!db.objectStoreNames.contains("media"))
        db.createObjectStore("media", { keyPath: "id" });
      if (!db.objectStoreNames.contains("meta"))
        db.createObjectStore("meta", { keyPath: "key" });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx<T>(
  store: string,
  mode: IDBTransactionMode,
  run: (s: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const db = await openDb();
  return new Promise<T>((resolve, reject) => {
    const t = db.transaction(store, mode);
    const req = run(t.objectStore(store));
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    t.oncomplete = () => db.close();
  });
}

export const saveProject = (p: ProjectDoc) =>
  tx("projects", "readwrite", (s) => s.put(p));
export const loadProject = (id: string) =>
  tx<ProjectDoc | undefined>("projects", "readonly", (s) => s.get(id));
export const listProjects = async (): Promise<ProjectDoc[]> => {
  const all = await tx<ProjectDoc[]>("projects", "readonly", (s) => s.getAll());
  return (all ?? []).sort((a, b) => b.updatedAt - a.updatedAt);
};
export const deleteProject = (id: string) =>
  tx("projects", "readwrite", (s) => s.delete(id));

export interface MediaRecord {
  id: string;
  blob: Blob;
  name: string;
  type: string;
}
export const saveMedia = (m: MediaRecord) =>
  tx("media", "readwrite", (s) => s.put(m));
export const loadMedia = (id: string) =>
  tx<MediaRecord | undefined>("media", "readonly", (s) => s.get(id));

const objectUrls = new Map<string, string>();
export async function mediaObjectUrl(id: string): Promise<string | null> {
  const hit = objectUrls.get(id);
  if (hit) return hit;
  const rec = await loadMedia(id);
  if (!rec) return null;
  const url = URL.createObjectURL(rec.blob);
  objectUrls.set(id, url);
  return url;
}

export const deleteMedia = (id: string) =>
  tx("media", "readwrite", (s) => s.delete(id));
