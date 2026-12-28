import type { FastifyInstance } from 'fastify';
import { FieldValue } from 'firebase-admin/firestore';
import { db } from '../../config/firebase.js';
import { can } from '../../middleware/access.js';
import { notFound } from '../../utils/errors.js';
import { toRecord } from '../../utils/records.js';
import * as s from '../../utils/schema.js';
import { viewWhere } from '../crm/activities.js';

const col = () => db().collection('notifications');

export async function notificationRoutes(app: FastifyInstance): Promise<void> {
  app.get('/', {
    config: { signedIn: true },
    schema: {
      response: s.ok(s.obj({
        items: s.arr(s.obj({ id: s.out.s, title: s.out.s, body: s.out.s, link: s.out.s, readAt: s.out.ns, createdAt: s.out.s })) as never,
        unread: s.out.n, reminders: s.obj({ overdue: s.out.n, today: s.out.n }) as never,
      })),
    },
  }, async (req) => {
    const mine = col().where('userId', '==', req.user.uid);
    // Follow-up reminders are calculated from the user's own activities, so they are never stale.
    const remind = async (view: 'overdue' | 'today') => {
      if (!can(req.user, 'crm.access')) return 0;
      let q = db().collection('activities').where('archived', '==', false).where('assignedTo', '==', req.user.uid);
      for (const [f, op, v] of await viewWhere(view)) q = q.where(f, op, v);
      return (await q.count().get()).data().count;
    };
    const [items, unread, overdue, today] = await Promise.all([mine.orderBy('createdAt', 'desc').limit(30).get(), mine.where('readAt', '==', null).count().get(), remind('overdue'), remind('today')]);
    return s.send({ items: items.docs.map(toRecord), unread: unread.data().count, reminders: { overdue, today } });
  });

  app.post('/:id/read', { config: { signedIn: true }, schema: { params: s.idParams, response: s.okId } }, async (req) => {
    const { id } = req.params as { id: string };
    const snap = await col().doc(id).get();
    if (snap.data()?.userId !== req.user.uid) throw notFound('Notification');
    await snap.ref.update({ readAt: FieldValue.serverTimestamp() });
    return s.send({ id });
  });

  app.post('/read-all', { config: { signedIn: true }, schema: { response: s.ok(s.obj({ updated: s.out.n })) } }, async (req) => {
    const unread = await col().where('userId', '==', req.user.uid).where('readAt', '==', null).limit(500).get();
    const batch = db().batch();
    for (const doc of unread.docs) batch.update(doc.ref, { readAt: FieldValue.serverTimestamp() });
    await batch.commit();
    return s.send({ updated: unread.size });
  });
}
