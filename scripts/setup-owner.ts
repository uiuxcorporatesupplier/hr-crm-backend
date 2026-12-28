/** npm run setup:owner -- --email you@company.com --name "Your Name" --company "Company" [--timezone Asia/Kolkata] [--currency INR] */
import { parseArgs } from 'node:util';
import { setupOwner } from './lib/owner.js';

const { values } = parseArgs({
  options: {
    email: { type: 'string' }, name: { type: 'string' }, company: { type: 'string' },
    timezone: { type: 'string', default: Intl.DateTimeFormat().resolvedOptions().timeZone }, currency: { type: 'string', default: 'INR' },
  },
});
if (!values.email || !values.name || !values.company) {
  console.error('Usage: npm run setup:owner -- --email you@company.com --name "Your Name" --company "Company name" [--timezone Asia/Kolkata] [--currency INR]');
  process.exit(1);
}
try {
  const { link } = await setupOwner({ email: values.email, name: values.name, company: values.company, timezone: values.timezone, currency: values.currency });
  console.log(`Owner created (${values.timezone}, ${values.currency}). Open this one-time link to choose your password. Do not share it:\n\n${link}\n`);
  process.exit(0);
} catch (error) { console.error(error instanceof Error ? error.message : error); process.exit(1); }
