/** npm run backup [-- --out <folder>] */
import { parseArgs } from 'node:util';
import { createBackup } from './lib/backup.js';

const { values } = parseArgs({ options: { out: { type: 'string', default: '../backups' } } });
const { dir, manifest } = await createBackup(values.out);
console.table(Object.fromEntries(Object.entries(manifest.collections).map(([k, v]) => [k, { records: v.count }])));
console.log(`\nBackup written to ${dir}\nIt contains salaries and personal data: encrypt it and move it off this computer (see README, "Backup and restore").`);
process.exit(0);
