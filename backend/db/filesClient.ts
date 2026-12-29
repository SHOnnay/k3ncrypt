import { MongoClient, ServerApiVersion } from 'mongodb';

/**
 * K3-209 D: the one way to build the client of the files cluster; it does not connect. A malformed URI throws here.
 * Not strict, unlike the main client: dbStats, which the global cap needs, is outside the stable API.
 */
export const createFilesClient = (uri: string): MongoClient => new MongoClient(uri, {
  maxPoolSize: 5, serverSelectionTimeoutMS: 5000, connectTimeoutMS: 5000, waitQueueTimeoutMS: 5000, socketTimeoutMS: 30_000,
  serverApi: { version: ServerApiVersion.v1, strict: false, deprecationErrors: true },
});
