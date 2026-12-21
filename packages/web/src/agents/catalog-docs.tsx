import { useEffect, useState } from 'react';
import { loadCatalogDocument } from '../api.js';
import { useT } from '../i18n/index.js';
import { CatalogMarkdown } from './CatalogMarkdown.js';

/**
 * A Proxy's guides (`documentation.*`): Host routes serving the signed
 * catalog's documents, so opening one makes no outside request. Cached per
 * catalog generation; a failed read is not cached.
 */
const docCache = new Map<string, Promise<string | null>>();

export function loadCatalogDoc(url: string, generation: number | null): Promise<string | null> {
  const key = `${generation ?? 'none'}:${url}`;
  let cached = docCache.get(key);
  if (!cached) {
    cached = loadCatalogDocument(url).catch(error => {
      docCache.delete(key);
      throw error;
    });
    docCache.set(key, cached);
  }
  return cached;
}

export function __resetCatalogDocCache(): void {
  docCache.clear();
}

type DocState =
  | { state: 'loading' }
  | { state: 'ready'; text: string }
  | { state: 'missing' }
  | { state: 'error' };

function useCatalogDoc(url: string, generation: number | null): DocState {
  const key = `${generation ?? 'none'}:${url}`;
  const [doc, setDoc] = useState<{ key: string; value: DocState }>({ key, value: { state: 'loading' } });
  useEffect(() => {
    let alive = true;
    setDoc({ key, value: { state: 'loading' } });
    loadCatalogDoc(url, generation)
      .then(text => { if (alive) setDoc({ key, value: text === null ? { state: 'missing' } : { state: 'ready', text } }); })
      .catch(() => { if (alive) setDoc({ key, value: { state: 'error' } }); });
    return () => { alive = false; };
  }, [url, generation, key]);
  return doc.key === key ? doc.value : { state: 'loading' };
}

export function CatalogDocBody({ url, generation }: { url: string; generation: number | null }) {
  const t = useT();
  const doc = useCatalogDoc(url, generation);
  if (doc.state === 'ready') return <CatalogMarkdown source={doc.text} />;
  return <p className="agp-muted agp-small">{t(`agents.proxy.doc.${doc.state}`)}</p>;
}
