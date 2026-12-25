import fs from "fs";
import path from "path";
import { Item } from "@/types";
import { Redis } from "@upstash/redis";

const LOCAL_DATA_FILE = path.join(process.cwd(), "data", "items.json");
const TMP_DATA_FILE = path.join("/tmp", "items.json");
const KV_HASH_KEY = "where-is-my-stuff:items";

const KV_URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const KV_TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;

let redisClient: Redis | null = null;
if (KV_URL && KV_TOKEN) {
  try {
    redisClient = new Redis({
      url: KV_URL,
      token: KV_TOKEN,
    });
  } catch (err) {
    console.warn("Upstash Redis / Vercel KV initialization warning:", err);
  }
}

export function getStorageBackend(): "upstash-redis" | "serverless-tmp" | "local-file" {
  if (redisClient) return "upstash-redis";
  if (process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME) return "serverless-tmp";
  return "local-file";
}

function getLocalOrTmpFilePath(): string {
  const isServerless = Boolean(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME);
  if (isServerless) {
    if (!fs.existsSync(TMP_DATA_FILE) && fs.existsSync(LOCAL_DATA_FILE)) {
      try {
        const seedContent = fs.readFileSync(LOCAL_DATA_FILE, "utf-8");
        fs.writeFileSync(TMP_DATA_FILE, seedContent, "utf-8");
      } catch (err) {
        console.warn("Failed to copy seed to /tmp/items.json:", err);
      }
    }
    return TMP_DATA_FILE;
  }
  return LOCAL_DATA_FILE;
}

export function getStoredItemsSync(): Item[] {
  const filePath = getLocalOrTmpFilePath();
  try {
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, "utf-8"));
    }
    if (fs.existsSync(LOCAL_DATA_FILE)) {
      return JSON.parse(fs.readFileSync(LOCAL_DATA_FILE, "utf-8"));
    }
    return [];
  } catch (e) {
    console.error("getStoredItemsSync failed:", e);
    return [];
  }
}

function sortNewestFirst(items: Item[]): Item[] {
  return items.sort((a, b) => {
    const tA = new Date(a.capturedAt || 0).getTime();
    const tB = new Date(b.capturedAt || 0).getTime();
    return tB - tA;
  });
}

function writeLocalFile(items: Item[]): boolean {
  const filePath = getLocalOrTmpFilePath();
  try {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(filePath, JSON.stringify(items, null, 2), "utf-8");
    return true;
  } catch (fileError) {
    console.error(`Failed to write local file ${filePath}:`, fileError);
    if (filePath !== TMP_DATA_FILE) {
      try {
        fs.writeFileSync(TMP_DATA_FILE, JSON.stringify(items, null, 2), "utf-8");
        return true;
      } catch (tmpErr) {
        console.error("Failed to write to /tmp fallback:", tmpErr);
      }
    }
    return false;
  }
}

export async function getStoredItems(): Promise<Item[]> {
  if (redisClient) {
    try {
      const hashData = await redisClient.hgetall<Record<string, Item>>(KV_HASH_KEY);
      if (hashData && Object.keys(hashData).length > 0) {
        return sortNewestFirst(Object.values(hashData));
      }

      // First-time setup: seed hash from bundled data/items.json
      const seedItems = getStoredItemsSync();
      if (seedItems.length > 0) {
        const entries: Record<string, Item> = {};
        for (const item of seedItems) {
          entries[item.id] = item;
        }
        await redisClient.hset(KV_HASH_KEY, entries);
        return sortNewestFirst([...seedItems]);
      }
      return [];
    } catch (kvError) {
      console.warn("Upstash Redis read failed, falling back to local file:", kvError);
    }
  }

  return getStoredItemsSync();
}

export async function saveStoredItems(items: Item[]): Promise<boolean> {
  let kvSuccess = false;

  if (redisClient) {
    try {
      const entries: Record<string, Item> = {};
      for (const item of items) {
        entries[item.id] = item;
      }
      if (Object.keys(entries).length > 0) {
        await redisClient.hset(KV_HASH_KEY, entries);
      }
      kvSuccess = true;
    } catch (kvError) {
      console.warn("Upstash Redis write failed:", kvError);
    }
  }

  const fileSuccess = writeLocalFile(items);
  return redisClient ? kvSuccess : fileSuccess;
}

export async function upsertItem(item: Item): Promise<Item> {
  if (redisClient) {
    try {
      await redisClient.hset(KV_HASH_KEY, { [item.id]: item });
    } catch (kvError) {
      console.warn("Upstash Redis hset failed:", kvError);
    }
  }

  const current = getStoredItemsSync();
  const filtered = current.filter((i) => i.id !== item.id);
  writeLocalFile([item, ...filtered]);
  return item;
}

export async function addItem(item: Item): Promise<Item> {
  return upsertItem(item);
}

export async function addBatchItems(newItems: Item[]): Promise<Item[]> {
  if (redisClient && newItems.length > 0) {
    try {
      const entries: Record<string, Item> = {};
      for (const item of newItems) {
        entries[item.id] = item;
      }
      await redisClient.hset(KV_HASH_KEY, entries);
    } catch (kvError) {
      console.warn("Upstash Redis batch hset failed:", kvError);
    }
  }

  const current = getStoredItemsSync();
  const newIds = new Set(newItems.map((i) => i.id));
  const filtered = current.filter((i) => !newIds.has(i.id));
  writeLocalFile([...newItems, ...filtered]);
  return newItems;
}

export async function getItemById(id: string): Promise<Item | undefined> {
  if (redisClient) {
    try {
      const item = await redisClient.hget<Item>(KV_HASH_KEY, id);
      if (item) return item;
    } catch (kvError) {
      console.warn("Upstash Redis hget failed:", kvError);
    }
  }
  const current = getStoredItemsSync();
  return current.find((item) => item.id === id);
}
