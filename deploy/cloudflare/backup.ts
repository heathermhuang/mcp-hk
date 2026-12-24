/** Stream authenticated checkpoints; never buffer expanded inventory in Worker memory. */
export const MAX_BACKUP = 150_000_000;

export const RESOURCE_CHECKPOINT_RETENTION_HOURS = 48;
const rollingPrefix = 'rolling-resource-checkpoints/';
const historicalPrefix = 'backups/';
const generatedKey = /^(?:backups|rolling-resource-checkpoints)\/\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.snapshot\.tar\.gz$/;

export async function saveBackup(env: Pick<Env, 'BACKUPS'>, source: Request | Response, reason: string, scheduled = false, checkOwner: () => Promise<void> = async () => {}) {
  const length = Number(source.headers.get('content-length'));
  const sha256 = source.headers.get('x-snapshot-sha256') || '';
  if (!source.body || !Number.isSafeInteger(length) || length < 1 || length > MAX_BACKUP || !/^[a-f0-9]{64}$/.test(sha256)) throw new Error('Invalid checkpoint length/checksum');
  const createdAt = new Date().toISOString();
  const prefix = scheduled && reason === 'resources' && !source.headers.has('X-Racing-Candidate') ? rollingPrefix : historicalPrefix;
  const key = `${prefix}${createdAt.replaceAll(':', '-')}-${crypto.randomUUID()}.snapshot.tar.gz`;
  const metadata = {sha256, createdAt, reason};
  // FixedLengthStream fails on truncation/overflow. The authenticated producer
  // hashes its SQLite checkpoint; bootstrap independently verifies that checksum.
  const fixed = new FixedLengthStream(length);
  // Container RPC responses can expose TransformStream bodies. Workerd does not
  // implement inter-TransformStream pipeTo(), so pump bounded chunks explicitly.
  const reader = source.body.getReader(), writer = fixed.writable.getWriter();
  const transfer = (async () => {
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      await writer.write(value);
    }
    await writer.close();
  })();
  const stored = env.BACKUPS.put(key, fixed.readable, {customMetadata: metadata, httpMetadata: {contentType: 'application/gzip'}});
  try { await Promise.all([transfer, stored]); }
  catch (error) {
    await Promise.allSettled([reader.cancel(error), writer.abort(error)]);
    await Promise.allSettled([transfer, stored]);
    throw error;
  } finally { reader.releaseLock(); writer.releaseLock(); }
  const [saved, root, manifest] = await Promise.all([
    env.BACKUPS.get(key), env.BACKUPS.head('latest.snapshot.tar.gz'), env.BACKUPS.head('latest.json'),
  ]);
  if (!saved || saved.size !== length) throw new Error('Incomplete checkpoint upload');
  // Keep the legacy recovery pointer compatible with previously deployed images.
  // Check the owner after the slow transfer. If a newer writer wins after
  // this check, conditional writes cannot replace its newer pointers.
  const condition = (prior: R2Object | null) => prior
    ? {etagMatches:prior.etag} : new Headers({'If-None-Match':'*'});
  try {
    await checkOwner();
    const mirror = await env.BACKUPS.put('latest.snapshot.tar.gz', saved.body, {
      onlyIf:condition(root), customMetadata: {...metadata,backupKey:key},
      httpMetadata:{contentType:'application/gzip'},
    });
    if (!mirror) throw Error('Checkpoint mirror changed');
  } finally {
    if (!saved.body.locked) await saved.body.cancel().catch(()=>{});
  }
  const receipt = {key, sha256, createdAt, bytes: length, reason};
  await checkOwner();
  const published = await env.BACKUPS.put('latest.json', JSON.stringify(receipt), {
    onlyIf:condition(manifest), httpMetadata:{contentType:'application/json'},
  });
  if (!published) throw Error('Checkpoint manifest changed');
  return receipt;
}

/** Sweep one page per class per maintenance run, advancing only after successful deletes. */
export async function pruneCheckpoints(bucket: R2Bucket, storage: DurableObjectStorage, now = Date.now()) {
  const [root, manifest] = await Promise.all([bucket.head('latest.snapshot.tar.gz'), bucket.get('latest.json')]);
  if (!manifest || manifest.size > 4096) throw new Error('Checkpoint manifest unavailable');
  const receipt = await manifest.json<{key?: unknown}>();
  const rootKey = root?.customMetadata?.backupKey;
  const manifestKey = receipt?.key;
  if (!rootKey || !generatedKey.test(rootKey) || typeof manifestKey !== 'string' || !generatedKey.test(manifestKey)) {
    throw new Error('Invalid checkpoint retention pointers');
  }
  for (const [prefix, hours] of [[rollingPrefix, RESOURCE_CHECKPOINT_RETENTION_HOURS], [historicalPrefix, 30 * 24]] as const) {
    const cursorKey = 'checkpointPruneCursor:' + prefix;
    const cursor = await storage.get<string>(cursorKey);
    const page = await bucket.list({prefix, cursor, limit: 128});
    const expired = page.objects.filter(object =>
      object.key.startsWith(prefix) && generatedKey.test(object.key) &&
      object.key !== rootKey && object.key !== manifestKey && object.uploaded.getTime() < now - hours * 3600000
    ).map(object => object.key);
    if (expired.length) await bucket.delete(expired);
    if (page.truncated) await storage.put(cursorKey, page.cursor);
    else if (cursor) await storage.delete(cursorKey);
  }
}

/** Only the manifest commits a checkpoint. An interrupted mirror write
 * must never select different bytes for restart, restore or qualification. */
export async function committedBackup(env: Pick<Env,'BACKUPS'>) {
  const manifest = await env.BACKUPS.get('latest.json');
  if (!manifest || manifest.size > 4096) throw Error('Checkpoint manifest unavailable');
  const {key,sha256,bytes} = await manifest.json<{key:string;sha256:string;bytes:number}>();
  if (typeof key !== 'string' || !generatedKey.test(key) || typeof sha256 !== 'string' ||
      !/^[a-f0-9]{64}$/.test(sha256) || !Number.isSafeInteger(bytes) || bytes<1 || bytes>MAX_BACKUP) {
    throw Error('Invalid checkpoint manifest');
  }
  const object = await env.BACKUPS.get(key);
  if (!object || object.size!==bytes || object.customMetadata?.sha256!==sha256) {
    await object?.body.cancel().catch(()=>{});
    throw Error('Accepted checkpoint changed or is missing');
  }
  return object;
}

export async function requireCheckpoint(env: Pick<Env, 'BACKUPS'>, sha256: string) {
  if (!/^[a-f0-9]{64}$/.test(sha256)) throw new Error('Expected checkpoint checksum required');
  const object = await committedBackup(env);
  await object.body.cancel();
  if (object.customMetadata?.sha256 !== sha256) throw new Error('Accepted checkpoint changed or is missing');
  return object;
}

export function safeOperationError(error: unknown, token: string): string {
  let message = error instanceof Error ? error.message : 'Unknown checkpoint error';
  if (token) message = message.replaceAll(token, '[redacted]');
  return message.replace(/Bearer\s+\S+/gi, 'Bearer [redacted]').slice(0, 500);
}
