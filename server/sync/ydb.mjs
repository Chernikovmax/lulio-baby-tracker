import { ydbStore } from './store.mjs';

// No client-controlled endpoint, anonymous provider, disk credential or shared token cache.
export async function withDatabase(context, role, operation) {
  const address = process.env.SYNC_YDB;
  const host = 'grpcs://ydb.serverless.yandexcloud.net:2135';
  const testPath = process.env.SYNC_YDB_TEST_PATH;
  const token = context?.token?.access_token;
  if (process.env.SYNC_ROLE !== role || process.env.SYNC_ENABLED !== 'true' || !token ||
      !testPath || !testPath.startsWith('/ru-central1/') ||
      (address !== host + testPath && address !== `${host}/?database=${testPath}`)) {
    throw new Error('Configuration unavailable');
  }
  const [{ Driver }, { AccessTokenCredentialsProvider }, { QueryClient }] = await Promise.all([
    import('@ydbjs/core'), import('@ydbjs/auth/access-token'), import('@ydbjs/query/client'),
  ]);
  const driver = new Driver(address, { credentialsProvider: new AccessTokenCredentialsProvider({ token }) });
  try {
    const client = new QueryClient(driver);
    try { return await operation(ydbStore(client)); }
    finally { await client.close(); }
  } finally { driver.close(); }
}
