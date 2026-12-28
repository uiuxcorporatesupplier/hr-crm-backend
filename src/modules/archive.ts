import type { FastifyInstance } from 'fastify';
import { FieldValue, type DocumentData } from 'firebase-admin/firestore';
import type { Permission } from '../config/constants.js';
import { db } from '../config/firebase.js';
import type { CurrentUser } from '../types/index.js';
import { audit, getRecord, updatedMeta } from '../utils/records.js';
import { idParams, okId, send } from '../utils/schema.js';

interface ArchiveOptions {
  collection: string;
  label: string;
  perm: Permission;
  nameOf: (record: DocumentData) => string;
  /** Record-level access and business checks; throw to refuse. */
  check?: (user: CurrentUser, record: DocumentData, archiving: boolean) => Promise<void> | void;
  after?: (record: DocumentData) => Promise<unknown>;
}

/** DELETE archives and POST /:id/restore brings back. Business records are never physically deleted. */
export function archiveRoutes(app: FastifyInstance, o: ArchiveOptions): void {
  const handle = (archiving: boolean) => async (req: { user: CurrentUser; params: unknown }) => {
    const { id } = req.params as { id: string };
    const record = await getRecord(o.collection, id, o.label);
    await o.check?.(req.user, record, archiving);
    if (record.archived !== archiving) {
      const batch = db().batch();
      batch.update(db().collection(o.collection).doc(id), { archived: archiving, archivedAt: archiving ? FieldValue.serverTimestamp() : null, ...updatedMeta(req.user) });
      audit(batch, req.user, { action: archiving ? 'archive' : 'restore', entity: o.collection, entityId: id, summary: `${archiving ? 'Archived' : 'Restored'} ${o.label.toLowerCase()} ${o.nameOf(record)}` });
      await batch.commit();
      await o.after?.(record);
    }
    return send({ id });
  };
  const options = { config: { perm: o.perm }, schema: { params: idParams, response: okId } };
  app.delete('/:id', options, handle(true));
  app.post('/:id/restore', options, handle(false));
}
