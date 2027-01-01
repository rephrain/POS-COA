import { installJobs } from './jobs.ts';
import { migrate } from './migrate.ts';
import { databaseUrl } from './settings.ts';

const url = databaseUrl('MIGRATION_DATABASE_URL');

const applied = await migrate(url);
await installJobs(url);
console.log(applied.length ? `Applied: ${applied.join(', ')}` : 'Database is up to date');
