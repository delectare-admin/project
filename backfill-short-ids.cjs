'use strict';
// One-shot idempotent backfill for assigning shortId + videoLinks/{shortId}
// and syncing videoCatalog / creatorVideoIndex for existing videos.
// Usage:
//   node backfill-short-ids.cjs --dry-run
//   node backfill-short-ids.cjs
const { initializeApp, getApps } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');
const { getStorage } = require('firebase-admin/storage');
const {
  isValidShortId,
  generateShortId,
  validName,
  idFor,
  catalogEntry
} = require('./streaming-server/functions/media-plan.cjs');

const PROJECT_ID = 'testo-movie-site';
const BUCKET = 'testo-movie-site.firebasestorage.app';

async function claimVideoLink(db, name, visibility, ownerUid, preferredShortId = '') {
  const tryIds = isValidShortId(preferredShortId) ? [preferredShortId] : [];
  for (let attempt = 0; attempt < 8; attempt++) {
    const candidate = tryIds[attempt] || generateShortId();
    const ref = db.doc('videoLinks/' + candidate);
    const outcome = await db.runTransaction(async tx => {
      const snap = await tx.get(ref);
      if (!snap.exists) {
        tx.create(ref, {
          shortId: candidate,
          fullPath: name,
          visibility,
          uploaderUid: ownerUid || '',
          updatedAt: Date.now()
        });
        return 'created';
      }
      const existing = snap.data() || {};
      if (existing.fullPath === name) {
        if (
          existing.visibility !== visibility ||
          existing.uploaderUid !== (ownerUid || '') ||
          existing.shortId !== candidate
        ) {
          tx.set(ref, {
            shortId: candidate,
            fullPath: name,
            visibility,
            uploaderUid: ownerUid || '',
            updatedAt: Date.now()
          });
        }
        return 'reused';
      }
      return 'collision';
    });
    if (outcome !== 'collision') return { shortId: candidate, created: outcome === 'created' };
  }
  throw new Error('short-id-allocation-failed');
}

async function deleteVideoLink(db, name, shortId) {
  if (!isValidShortId(shortId)) return;
  const ref = db.doc('videoLinks/' + shortId);
  await db.runTransaction(async tx => {
    const snap = await tx.get(ref);
    if (snap.exists && snap.data()?.fullPath === name) tx.delete(ref);
  });
}

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  if (!getApps().length) initializeApp({ projectId: PROJECT_ID });
  const db = getFirestore();
  const bucket = getStorage().bucket(BUCKET);

  let pageToken;
  let scanned = 0;
  let assigned = 0;
  let synced = 0;
  let skipped = 0;
  let failed = 0;

  do {
    const [files, nextQuery] = await bucket.getFiles({
      prefix: 'videos/',
      maxResults: 100,
      autoPaginate: false,
      ...(pageToken ? { pageToken } : {})
    });
    pageToken = nextQuery?.pageToken;

    for (const file of files) {
      if (!validName(file.name)) {
        skipped++;
        continue;
      }
      scanned++;
      try {
        let [metadata] = await file.getMetadata();
        let entry = catalogEntry(file.name, metadata);
        if (!entry) {
          skipped++;
          continue;
        }
        const ownerUid =
          typeof entry.publicMetadata?.uploaderUid === 'string' &&
          entry.publicMetadata.uploaderUid &&
          entry.publicMetadata.uploaderUid.length <= 128 &&
          !entry.publicMetadata.uploaderUid.includes('/')
            ? entry.publicMetadata.uploaderUid
            : '';
        const existingShortId = metadata.metadata?.shortId;
        const needsAssign = !isValidShortId(existingShortId);

        if (dryRun) {
          if (needsAssign) {
            assigned++;
            console.log(`[dry-run] assign shortId -> ${file.name} (${entry.visibility})`);
          } else {
            synced++;
          }
          continue;
        }

        if (needsAssign) {
          let updated = null;
          for (let retry = 0; retry < 4; retry++) {
            const claimed = await claimVideoLink(db, file.name, entry.visibility, ownerUid);
            try {
              const [nextMeta] = await file.setMetadata(
                { metadata: { ...(metadata.metadata || {}), shortId: claimed.shortId } },
                { ifGenerationMatch: metadata.generation, ifMetagenerationMatch: metadata.metageneration }
              );
              updated = nextMeta || { ...metadata, metadata: { ...(metadata.metadata || {}), shortId: claimed.shortId } };
              break;
            } catch (error) {
              if (Number(error.code) !== 412) {
                if (claimed.created) await deleteVideoLink(db, file.name, claimed.shortId).catch(() => {});
                throw error;
              }
              const [latest] = await file.getMetadata();
              if (isValidShortId(latest.metadata?.shortId)) {
                if (claimed.created && latest.metadata.shortId !== claimed.shortId) {
                  await deleteVideoLink(db, file.name, claimed.shortId).catch(() => {});
                }
                updated = latest;
                await claimVideoLink(db, file.name, entry.visibility, ownerUid, latest.metadata.shortId);
                break;
              }
              metadata = latest;
            }
          }
          if (!updated) throw new Error('metadata-cas-exhausted');
          metadata = updated;
          entry = catalogEntry(file.name, metadata);
          assigned++;
          console.log(`[assigned] ${metadata.metadata?.shortId} -> ${file.name}`);
        } else {
          await claimVideoLink(db, file.name, entry.visibility, ownerUid, existingShortId);
          synced++;
        }

        const docId = idFor(file.name);
        const now = Date.now();
        const ops = [];
        if (entry.visibility === 'public') {
          const { visibility: _v, ...publicRecord } = entry;
          ops.push(db.doc('videoCatalog/' + docId).set({ ...publicRecord, observedAt: now }));
        } else {
          ops.push(db.doc('videoCatalog/' + docId).delete().catch(() => {}));
        }
        if (ownerUid) {
          ops.push(db.doc('creatorVideoIndex/' + ownerUid + '/items/' + docId).set({ ...entry, observedAt: now }));
        }
        await Promise.all(ops);
      } catch (error) {
        failed++;
        console.error(`[failed] ${file.name}:`, error?.message || error);
      }
    }
  } while (pageToken);

  console.log(JSON.stringify({ dryRun, scanned, assigned, synced, skipped, failed }));
  if (failed > 0) process.exitCode = 1;
}

if (require.main === module) {
  main().catch(error => {
    console.error(error);
    process.exit(1);
  });
}
