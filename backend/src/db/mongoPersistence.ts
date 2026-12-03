import { MongoClient, Collection } from 'mongodb';

interface StateDoc {
  _id: string;
  data: any;
  updatedAt: string;
}

const SECTION_KEYS = [
  'devices',
  'policies',
  'commands',
  'logs',
  'appUsage',
  'installedApps',
  'photos',
  'recordings',
  'callLogs',
  'actionLogs',
  'releases',
] as const;

const META_KEYS = [
  'latestRelease',
  'biometrics',
  'authLockout',
  'authAuditLogs',
] as const;

class MongoPersistence {
  private client: MongoClient | null = null;
  private collection: Collection<StateDoc> | null = null;
  private connected = false;
  private saveTimer: NodeJS.Timeout | null = null;
  private pendingData: Record<string, any> | null = null;
  private isFlushing = false;

  public isConnected(): boolean {
    return this.connected && this.collection !== null;
  }

  public async connect(): Promise<boolean> {
    const uri = (process.env.MONGODB_URI || process.env.MONGO_URI || '').trim();
    if (!uri) {
      console.log('[DB] MONGODB_URI not configured — using local JSON file persistence.');
      return false;
    }

    try {
      const dbName = (process.env.MONGODB_DB_NAME || 'phone_edr').trim();
      this.client = new MongoClient(uri, {
        serverSelectionTimeoutMS: 8000,
        connectTimeoutMS: 8000,
      });
      await this.client.connect();
      const mongoDb = this.client.db(dbName);
      this.collection = mongoDb.collection<StateDoc>('edr_state');
      this.connected = true;
      console.log(`[DB] Connected to MongoDB persistence (db: ${dbName}, collection: edr_state).`);
      return true;
    } catch (err: any) {
      console.error('[DB] Failed to connect to MongoDB, falling back to local JSON:', err?.message || err);
      this.connected = false;
      this.collection = null;
      return false;
    }
  }

  public async loadState(): Promise<Record<string, any> | null> {
    if (!this.isConnected() || !this.collection) return null;

    try {
      const docs = await this.collection.find({}).toArray();
      if (!docs || docs.length === 0) {
        return null;
      }

      const hydrated: Record<string, any> = {};
      for (const doc of docs) {
        if (doc._id === 'meta' && doc.data && typeof doc.data === 'object') {
          Object.assign(hydrated, doc.data);
        } else if (doc._id) {
          hydrated[doc._id] = doc.data;
        }
      }
      return hydrated;
    } catch (err: any) {
      console.error('[DB] Error loading state from MongoDB:', err?.message || err);
      return null;
    }
  }

  public scheduleSave(fullData: Record<string, any>): void {
    if (!this.isConnected()) return;
    this.pendingData = fullData;
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
    }
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void this.flush();
    }, 400);
  }

  public async flush(explicitData?: Record<string, any>): Promise<void> {
    if (!this.isConnected() || !this.collection) return;
    const dataToWrite = explicitData || this.pendingData;
    if (!dataToWrite || this.isFlushing) return;

    this.pendingData = null;
    this.isFlushing = true;

    try {
      const now = new Date().toISOString();
      const ops: any[] = [];

      for (const key of SECTION_KEYS) {
        if (dataToWrite[key] !== undefined) {
          ops.push({
            updateOne: {
              filter: { _id: key },
              update: { $set: { data: dataToWrite[key], updatedAt: now } },
              upsert: true,
            },
          });
        }
      }

      const metaObj: Record<string, any> = {};
      for (const key of META_KEYS) {
        if (dataToWrite[key] !== undefined) {
          metaObj[key] = dataToWrite[key];
        }
      }
      ops.push({
        updateOne: {
          filter: { _id: 'meta' },
          update: { $set: { data: metaObj, updatedAt: now } },
          upsert: true,
        },
      });

      if (ops.length > 0) {
        await this.collection.bulkWrite(ops, { ordered: false });
      }
    } catch (err: any) {
      console.error('[DB] Failed flushing state to MongoDB:', err?.message || err);
    } finally {
      this.isFlushing = false;
      if (this.pendingData) {
        void this.flush();
      }
    }
  }

  public async close(): Promise<void> {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    await this.flush();
    if (this.client) {
      await this.client.close().catch(() => {});
      this.client = null;
    }
    this.connected = false;
  }
}

export const mongoPersistence = new MongoPersistence();
