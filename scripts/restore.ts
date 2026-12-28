/** npm run restore -- --from <backup folder> --confirm <project id> [--overwrite] [--recreate-logins] */
import { parseArgs } from 'node:util';
import { readBackup, restoreBackup } from './lib/backup.js';

const { values } = parseArgs({ options: { from: { type: 'string' }, confirm: { type: 'string' }, overwrite: { type: 'boolean', default: false }, 'recreate-logins': { type: 'boolean', default: false } } });
const fail = (message: string): never => { console.error(message); process.exit(1); };
const project = process.env.FIREBASE_PROJECT_ID;
const from = values.from ?? fail('Pass --from <backup folder>.');

try {
  const { manifest } = await readBackup(from);
  console.log(`Backup of "${manifest.projectId}" from ${manifest.createdAt} verified. Target project: "${project}".`);
  if (values.confirm !== project) fail(`Nothing was written. To restore, run again with --confirm ${project}`);
  const result = await restoreBackup(from, { overwrite: values.overwrite, recreateLogins: values['recreate-logins'] });
  console.log(`Restored ${result.documents} documents and recreated ${result.logins} logins.`);
  if (result.logins) console.log('Recreated logins have no known password: everyone must use "Forgot password" on the sign-in page.');
  process.exit(0);
} catch (error) { fail(error instanceof Error ? error.message : String(error)); }
