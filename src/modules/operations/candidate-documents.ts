import type { FastifyInstance } from 'fastify';
import type { DocumentData } from 'firebase-admin/firestore';
import { db } from '../../config/firebase.js';
import { ApiError, badRequest, conflict, notFound } from '../../utils/errors.js';
import { audit, createdMeta, getRecord, toRecord } from '../../utils/records.js';
import * as s from '../../utils/schema.js';

/**
 * Candidate files are kept in Firestore, because the project has no Storage bucket. A Firestore record holds at most
 * 1 MiB, so each file is split into base64 parts. Only this API can read them; clients have no direct access.
 */
const MAX_BYTES = 5 * 1024 * 1024;
const MAX_FILES = 15;
const PART_BYTES = 690_000;
export const DOCUMENT_TYPES = ['resume', 'id_proof', 'address_proof', 'education', 'experience', 'offer_letter', 'photo', 'bank_details', 'other'] as const;

const files = () => db().collection('candidateDocuments');
const parts = () => db().collection('candidateDocumentParts');
const partRefs = (id: string, count: number) => Array.from({ length: count }, (_, i) => parts().doc(`${id}_${i}`));

/** The type comes from the contents; the browser's claim and the file extension are not trusted. */
function detect(b: Buffer): { mime: string; extension: string } | null {
  if (b.subarray(0, 5).toString('latin1') === '%PDF-') return { mime: 'application/pdf', extension: 'pdf' };
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { mime: 'image/jpeg', extension: 'jpg' };
  if (b.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return { mime: 'image/png', extension: 'png' };
  if (b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP') return { mime: 'image/webp', extension: 'webp' };
  if (b.subarray(0, 4).toString('hex') === '504b0304' && b.includes('word/document.xml')) return { mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', extension: 'docx' };
  return null;
}

function safeName(original: string, extension: string): string {
  const base = (original.split(/[\\/]/).pop() ?? '').replace(/\.[^.]*$/, '').replace(/[\p{C}"<>:|?*%;]/gu, ' ').replace(/\s+/g, ' ').trim();
  return `${Array.from(base).slice(0, 100).join('') || 'document'}.${extension}`;
}

const manage = { perm: 'employees.manage' } as const;
const documentParams = s.body({ id: s.id, documentId: s.id }, ['id', 'documentId']);
const item = s.obj({ id: s.out.s, type: s.out.s, fileName: s.out.s, size: s.out.n, uploadedByName: s.out.s, createdAt: s.out.s });

async function getFile(params: unknown): Promise<DocumentData> {
  const { id, documentId } = params as { id: string; documentId: string };
  const file = await getRecord('candidateDocuments', documentId, 'Document');
  if (file.candidateId !== id) throw notFound('Document');
  return file;
}

export async function candidateDocumentRoutes(app: FastifyInstance): Promise<void> {
  app.get('/:id/documents', { config: manage, schema: { params: s.idParams, response: s.ok(s.arr(item)) } }, async (req) => {
    const { id } = req.params as { id: string };
    await getRecord('candidates', id, 'Candidate');
    const rows = (await files().where('candidateId', '==', id).get()).docs.map(toRecord);
    return s.send(rows.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))));
  });

  app.post('/:id/documents', { config: manage, bodyLimit: MAX_BYTES + 1024 * 1024, schema: { params: s.idParams, response: s.okId } }, async (req) => {
    if (!req.isMultipart()) throw badRequest('Choose a file to upload.');
    let upload: { name: string; buffer: Buffer } | undefined;
    let type = '';
    for await (const part of req.parts({ limits: { files: 1, fields: 2, fileSize: MAX_BYTES, fieldSize: 100 } })) {
      if (part.type === 'file') {
        const buffer = await part.toBuffer().catch((error: { code?: string }) => {
          if (error.code === 'FST_REQ_FILE_TOO_LARGE') throw new ApiError(413, 'FILE_TOO_LARGE', 'The file must be 5 MB or smaller.');
          throw error;
        });
        upload = { name: part.filename, buffer };
      } else if (part.fieldname === 'type') type = String(part.value);
    }
    if (!upload?.buffer.length) throw badRequest('Choose a file that is not empty.');
    if (!(DOCUMENT_TYPES as readonly string[]).includes(type)) throw badRequest('Choose the document type.');
    const kind = detect(upload.buffer);
    if (!kind) throw badRequest('Upload a PDF, Word (.docx), JPG, PNG or WebP file.');

    const { id } = req.params as { id: string };
    const { buffer } = upload;
    const fileName = safeName(upload.name, kind.extension);
    const ref = files().doc();
    const count = Math.ceil(buffer.length / PART_BYTES);
    await db().runTransaction(async (tx) => {
      const candidate = await getRecord('candidates', id, 'Candidate', tx);
      if (candidate.archived) throw conflict('Restore the candidate before adding documents.');
      if ((await tx.get(files().where('candidateId', '==', id).select())).size >= MAX_FILES) throw conflict(`A candidate can have up to ${MAX_FILES} documents.`);
      tx.create(ref, { candidateId: id, type, fileName, mime: kind.mime, size: buffer.length, parts: count, uploadedByName: req.user.displayName, ...createdMeta(req.user) });
      partRefs(ref.id, count).forEach((part, i) => tx.create(part, { documentId: ref.id, data: buffer.subarray(i * PART_BYTES, (i + 1) * PART_BYTES).toString('base64') }));
      audit(tx, req.user, { action: 'create', entity: 'candidateDocuments', entityId: ref.id, summary: `Uploaded a document (${type.replaceAll('_', ' ')}) for candidate ${candidate.title}` });
    });
    return s.send({ id: ref.id });
  });

  app.get('/:id/documents/:documentId', { config: manage, schema: { params: documentParams } }, async (req, reply) => {
    const file = await getFile(req.params);
    const snaps = await db().getAll(...partRefs(file.id, file.parts));
    const buffer = Buffer.concat(snaps.map((d) => Buffer.from(d.data()?.data ?? '', 'base64')));
    if (buffer.length !== file.size) throw new ApiError(500, 'FILE_INCOMPLETE', 'This file is incomplete. Upload it again.');
    const batch = db().batch();
    audit(batch, req.user, { action: 'export', entity: 'candidateDocuments', entityId: file.id, summary: `Downloaded a candidate document (${String(file.type).replaceAll('_', ' ')})` });
    await batch.commit();
    // Always a download, never shown inline, so an uploaded file cannot run in the browser.
    return reply.header('content-type', file.mime)
      .header('content-disposition', `attachment; filename="${file.fileName.replace(/[^\x20-\x7e]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(file.fileName).replace(/['()]/g, escape)}`)
      .send(buffer);
  });

  app.delete('/:id/documents/:documentId', { config: manage, schema: { params: documentParams, response: s.okId } }, async (req) => {
    const file = await getFile(req.params);
    const batch = db().batch();
    batch.delete(files().doc(file.id));
    for (const part of partRefs(file.id, file.parts)) batch.delete(part);
    audit(batch, req.user, { action: 'delete', entity: 'candidateDocuments', entityId: file.id, summary: `Deleted a candidate document (${String(file.type).replaceAll('_', ' ')})` });
    await batch.commit();
    return s.send({ id: file.id });
  });
}
