import { join } from 'node:path';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
  export interface ProvidedContext {
    postgresUrl: string;
  }
}

/** Password of every role on the disposable test server. */
export const TEST_PASSWORD = 'test';

export default async function setup(project: TestProject) {
  const container = await new PostgreSqlContainer('postgres:18.7-alpine')
    .withPassword(TEST_PASSWORD)
    .withEnvironment({ DB_OWNER_PASSWORD: TEST_PASSWORD, DB_APP_PASSWORD: TEST_PASSWORD })
    .withCopyFilesToContainer([
      {
        source: join(import.meta.dirname, '../../../deploy/initdb/01-roles.sh'),
        target: '/docker-entrypoint-initdb.d/01-roles.sh',
      },
    ])
    .withTmpFs({ '/var/lib/postgresql': 'rw' })
    .withCommand(['postgres', '-c', 'fsync=off', '-c', 'max_connections=300'])
    .start();
  project.provide('postgresUrl', container.getConnectionUri());
  return async () => {
    await container.stop();
  };
}
