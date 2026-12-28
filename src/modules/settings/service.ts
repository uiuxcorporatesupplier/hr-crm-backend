import { db } from '../../config/firebase.js';
import type { CompanySettings } from '../../types/index.js';
import { CACHE, cached } from '../../utils/cache.js';

export const DEFAULT_SETTINGS: CompanySettings = {
  companyName: 'Abior Corporate Suppliers', email: null, phone: null, address: null,
  currency: 'INR', timezone: 'Asia/Kolkata', workingDays: [1, 2, 3, 4, 5],
  officeStart: '09:00', officeEnd: '18:00', graceMinutes: 10, halfDayMinutes: 240,
  leaveAllowances: { casual: 12, sick: 8, paid: 15 },
};

export const settingsRef = () => db().collection('settings').doc('company');

/** Non-sensitive company configuration, used on almost every request. */
export const getSettings = (): Promise<CompanySettings> =>
  cached(CACHE.settings, 300, async () => {
    const data = (await settingsRef().get()).data() ?? {};
    return Object.fromEntries(Object.entries(DEFAULT_SETTINGS).map(([k, v]) => [k, data[k] ?? v])) as unknown as CompanySettings;
  });

export async function namesOf(collection: 'departments' | 'designations'): Promise<Map<string, string>> {
  const snap = await db().collection(collection).get();
  return new Map(snap.docs.map((d) => [d.id, d.data().name as string]));
}
