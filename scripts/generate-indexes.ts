/** Writes ../firestore.indexes.json from src/config/lists.ts. Run after changing a filter or sort. */
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { EXTRA_INDEXES, LISTS, type ListSpec } from '../src/config/lists.js';

interface Field { fieldPath: string; order?: 'ASCENDING' | 'DESCENDING'; arrayConfig?: 'CONTAINS' }
const order = (spec: string): Field => { const [fieldPath, dir] = spec.split(':') as [string, string?]; return { fieldPath, order: dir === 'desc' ? 'DESCENDING' : 'ASCENDING' }; };

export function buildIndexes() {
  const seen = new Set<string>();
  const indexes: { collectionGroup: string; queryScope: 'COLLECTION'; fields: Field[] }[] = [];
  const add = (collectionGroup: string, fields: Field[]) => {
    const key = collectionGroup + JSON.stringify(fields);
    if (!seen.has(key)) { seen.add(key); indexes.push({ collectionGroup, queryScope: 'COLLECTION', fields }); }
  };
  for (const spec of Object.values(LISTS) as ListSpec[]) {
    for (const sort of spec.sorts) {
      for (const filter of [...(spec.archivable ? ['archived'] : []), ...spec.filters]) if (filter !== sort.split(':')[0]) {
        const field: Field = spec.collection === 'users' && filter === 'role' ? { fieldPath: 'roles', arrayConfig: 'CONTAINS' } : order(filter);
        add(spec.collection, [field, order(sort)]);
      }
      if (spec.search) add(spec.collection, [{ fieldPath: 'searchTokens', arrayConfig: 'CONTAINS' }, order(sort)]);
    }
  }
  for (const [collection, ...fields] of EXTRA_INDEXES) add(collection, fields.map(order));
  return { indexes, fieldOverrides: [] };
}

if (import.meta.url === pathToFileURL(process.argv[1]!).href) {
  const result = buildIndexes();
  writeFileSync(new URL('../../firestore.indexes.json', import.meta.url), `${JSON.stringify(result, null, 2)}\n`);
  console.log(`Wrote ${result.indexes.length} composite indexes.`);
}
