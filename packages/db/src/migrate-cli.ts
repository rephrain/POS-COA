import { installJobs } from './jobs.ts';
import { migrate } from './migrate.ts';

const url = process.env['MIGRATION_DATABASE_URL'];
if (!url) throw new Error('MIGRATION_DATABASE_URL is required');

const applied = await migrate(url);
await installJobs(url);
console.log(applied.length ? `Applied: ${applied.join(', ')}` : 'Database is up to date');
