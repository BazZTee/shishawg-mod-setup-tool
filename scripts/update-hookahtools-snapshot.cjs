// Refreshes src/main/hookahtools_tobacco_snapshot.json (the offline tobacco list
// bundled with the app) with a full HookahTools download, aliases included.
// Usage: node scripts/update-hookahtools-snapshot.cjs
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const DatabaseService = require('../src/main/dbService');

async function main() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swg-ht-snapshot-'));
  try {
    const db = new DatabaseService();
    db.dataPath = tempDir;
    const flavors = await db.fetchHookahToolsTobacco(true);
    const cache = db._readFile('hookahtools_tobacco_cache.json', null);
    if (!Array.isArray(flavors) || !flavors.length || !cache || !Array.isArray(cache.flavors)) {
      throw new Error('HookahTools download failed, snapshot left unchanged');
    }
    const snapshot = {
      meta: { ...cache.meta, bundledAt: new Date().toISOString(), hasFlavors: true },
      flavors: cache.flavors
    };
    fs.writeFileSync(db.hookahToolsSnapshotPath, JSON.stringify(snapshot, null, 2) + '\n');
    const withAliases = cache.flavors.filter(entry => entry.aliases && entry.aliases.length).length;
    console.log(`Snapshot written: ${cache.flavors.length} flavors, ${withAliases} with aliases.`);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

main().catch(err => {
  console.error(err.message);
  process.exit(1);
});
