/** Small JSON-schema vocabulary shared by all routes. */
type Schema = Record<string, unknown>;
export type Props = Record<string, Schema>;

export const text = (max = 200): Schema => ({ type: 'string', minLength: 1, maxLength: max, pattern: '\\S' });
export const optText = (max = 200): Schema => ({ type: ['string', 'null'], maxLength: max });
export const email: Schema = { type: 'string', format: 'email', maxLength: 254 };
export const optEmail: Schema = { type: ['string', 'null'], format: 'email', maxLength: 254 };
export const date: Schema = { type: 'string', format: 'date' };
export const optDate: Schema = { type: ['string', 'null'], format: 'date' };
export const optInstant: Schema = { type: ['string', 'null'], format: 'date-time' };
export const month: Schema = { type: 'string', pattern: '^20\\d{2}-(0[1-9]|1[0-2])$' };
export const time: Schema = { type: 'string', pattern: '^([01]\\d|2[0-3]):[0-5]\\d$' };
export const optTime: Schema = { type: ['string', 'null'], pattern: '^([01]\\d|2[0-3]):[0-5]\\d$' };
/** Integer in the smallest currency unit. */
export const money: Schema = { type: 'integer', minimum: 0, maximum: 1_000_000_000_000 };
export const id: Schema = { type: 'string', pattern: '^[A-Za-z0-9_-]{1,128}$' };
export const optId: Schema = { type: ['string', 'null'], pattern: '^[A-Za-z0-9_-]{1,128}$' };
export const bool: Schema = { type: 'boolean' };
export const int = (minimum: number, maximum: number): Schema => ({ type: 'integer', minimum, maximum });
export const oneOf = (values: readonly string[]): Schema => ({ type: 'string', enum: [...values] });

export const body = (properties: Props, required: string[] = []) => ({ type: 'object', additionalProperties: false, properties, required });
export const patch = (properties: Props) => ({ type: 'object', additionalProperties: false, properties, minProperties: 1 });
export const query = body;
export const idParams = body({ id }, ['id']);

const S = { type: 'string' }, NS = { type: ['string', 'null'] }, N = { type: 'number' }, NN = { type: ['number', 'null'] }, B = { type: 'boolean' };
export const out = { s: S, ns: NS, n: N, nn: NN, b: B, strings: { type: 'array', items: S }, numbers: { type: 'array', items: N } };

/** Turns input field definitions into output ones (types only; validation keywords do not apply to responses). */
export function asOutput(props: Props): Props {
  return Object.fromEntries(Object.entries(props).map(([k, v]) => [k, v.type === 'array' ? { type: 'array', items: { type: (v.items as Schema).type } } : { type: v.type === 'integer' ? 'number' : v.type }]));
}

export const META: Props = { id: S, createdAt: NS, updatedAt: NS, createdBy: NS, updatedBy: NS };
export const ARCHIVE: Props = { archived: B, archivedAt: NS };

export const obj = (properties: Props) => ({ type: 'object', properties });
export const arr = (items: object) => ({ type: 'array', items });

/** Success envelopes. Only listed properties are serialised, which is what keeps sensitive fields in. */
export const ok = (data: object) => ({ 200: obj({ success: B, data: data as Schema }) });
export const okList = (item: object) => ({ 200: obj({ success: B, data: arr(item) as Schema, meta: obj({ total: N, limit: N, nextCursor: NS }) as Schema }) });
export const okId = ok(obj({ id: S }));

export const send = <T>(data: T) => ({ success: true, data });
export const sendList = (r: { items: unknown[]; meta: unknown }) => ({ success: true, data: r.items, meta: r.meta });
