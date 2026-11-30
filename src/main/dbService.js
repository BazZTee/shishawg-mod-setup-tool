const fs = require('fs');
const path = require('path');
const https = require('https');
const { app } = require('electron');
const { decryptAddress, isEncrypted } = require('./crypto');
const { CATALOG_CATEGORIES, applyCatalogChange, catalogCloudKey, catalogItemName } = require('../shared/catalogChange');
const { findSimilarCatalogEntry } = require('../renderer/fuzzy');

const HOOKAHTOOLS_SUPABASE_HOST = 'qgusfuyfuwsdshsdruen.supabase.co';
const HOOKAHTOOLS_SUPABASE_KEY = 'sb_publishable_XtRceZwP5FsZu2-GNuWkeQ_5AD_AU9y';

function formatHookahToolsTobacco(brandName, line, flavorName) {
  const b = (brandName || '').trim();
  const l = (line || '').trim();
  const n = (flavorName || '').trim();
  if (!n) return '';

  let prefix = b;
  if (l && l.toLowerCase() !== 'main' && l.toLowerCase() !== 'standard' && l.toLowerCase() !== b.toLowerCase()) {
    prefix = `${b} ${l}`.trim();
  }

  if (!prefix) return n;

  if (n.toLowerCase().startsWith(prefix.toLowerCase() + ' - ')) {
    return n;
  }
  if (n.toLowerCase().startsWith(prefix.toLowerCase())) {
    const rest = n.slice(prefix.length).replace(/^[\s\-:]+/, '').trim();
    return `${prefix} - ${rest || n}`;
  }

  return `${prefix} - ${n}`;
}

// Cache schema 2: every flavor keeps its HookahTools aliases (other names of the
// same tobacco, e.g. "Sebero Black - Wonder" for "Sebero Black - Vanilla").
const HOOKAHTOOLS_CACHE_SCHEMA = 2;

function capitalizeAlias(name) {
  if (name !== name.toLowerCase()) return name;
  return name.replace(/(^|[\s\-(])(\p{L})/gu, (match, sep, ch) => sep + ch.toUpperCase());
}

function formatHookahToolsAliases(brandName, line, aliases, mainName) {
  if (!Array.isArray(aliases)) return [];
  const seen = new Set([String(mainName || '').toLowerCase()]);
  const result = [];
  for (const alias of aliases) {
    const raw = typeof alias === 'string' ? alias : alias?.name;
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const formatted = formatHookahToolsTobacco(brandName, line, capitalizeAlias(raw.replace(/\s+/g, ' ').trim()));
    const key = formatted.toLowerCase();
    if (!formatted || seen.has(key)) continue;
    seen.add(key);
    result.push(formatted);
  }
  return result;
}

function toHookahToolsCacheEntry(brandName, flavor) {
  const name = formatHookahToolsTobacco(brandName, flavor.line, flavor.name);
  if (!name) return null;
  const entry = { name, flavor: formatFlavorNotes(flavor.base_notes, flavor.description) || null };
  const aliases = formatHookahToolsAliases(brandName, flavor.line, flavor.aliases, name);
  if (aliases.length) entry.aliases = aliases;
  return entry;
}

// Merges cache entries by display name; later entries win, aliases are kept.
function mergeHookahToolsEntries(...lists) {
  const byName = new Map();
  for (const list of lists) {
    for (const item of (list || [])) {
      const name = (typeof item === 'string' ? item : item?.name || '').trim();
      if (!name) continue;
      const flavor = typeof item === 'object' ? (item.flavor || null) : null;
      const aliases = typeof item === 'object' && Array.isArray(item.aliases) ? item.aliases : [];
      const previous = byName.get(name);
      const merged = [...new Set([...(previous?.aliases || []), ...aliases])];
      const entry = { name, flavor: flavor || previous?.flavor || null };
      if (merged.length) entry.aliases = merged;
      byName.set(name, entry);
    }
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name, 'de'));
}

const NOTE_TRANSLATIONS = {
  strawberry: 'Erdbeere',
  raspberry: 'Himbeere',
  grapefruit: 'Grapefruit',
  green_apple: 'Grüner Apfel',
  apple_green: 'Grüner Apfel',
  apple: 'Apfel',
  pear: 'Birne',
  kiwi: 'Kiwi',
  watermelon: 'Wassermelone',
  melon: 'Melone',
  peach: 'Pfirsich',
  mango: 'Mango',
  passion_fruit: 'Maracuja',
  passionfruit: 'Maracuja',
  lemon: 'Zitrone',
  lime: 'Limette',
  blood_orange: 'Blutorange',
  orange: 'Orange',
  grape: 'Traube',
  mint: 'Minze',
  peppermint: 'Pfefferminze',
  ice: 'Ice',
  blueberry: 'Blaubeere',
  blackberry: 'Brombeere',
  cherry: 'Kirsche',
  banana: 'Banane',
  pineapple: 'Ananas',
  coconut: 'Kokosnuss',
  vanilla: 'Vanille',
  caramel: 'Karamell',
  chocolate: 'Schokolade',
  coffee: 'Kaffee',
  cookie: 'Keks',
  biscuit: 'Keks',
  cinnamon: 'Zimt',
  cola: 'Cola',
  bubblegum: 'Kaugummi',
  gum_bubble: 'Kaugummi',
  gum: 'Kaugummi',
  tea_green: 'Grüner Tee',
  tea_black: 'Schwarzer Tee',
  tea: 'Tee',
  pistachio: 'Pistazie',
  hazelnut: 'Haselnuss',
  almond: 'Mandel',
  pomegranate: 'Granatapfel',
  guava: 'Guave',
  lychee: 'Litschi',
  berry: 'Beerenmix',
  fruit: 'Früchtemix',
  sweet: 'Süß',
  cheesecake: 'Käsekuchen',
  cream: 'Sahne',
  milk: 'Milch',
  rose: 'Rose',
  basil: 'Basilikum',
  cucumber: 'Gurke',
  ginger: 'Ingwer',
  apricot: 'Aprikose',
  plum: 'Pflaume',
  gooseberry: 'Stachelbeere',
  lemongrass: 'Zitronengras',
  honey: 'Honig',
  jasmine: 'Jasmin',
  rosemary: 'Rosmarin',
  champagne: 'Champagner',
  starfruit: 'Sternfrucht',
  double_apple: 'Doppelapfel'
};

function formatFlavorNotes(baseNotes, description) {
  if (Array.isArray(baseNotes) && baseNotes.length > 0) {
    const translated = baseNotes
      .map(n => typeof n === 'string' ? (NOTE_TRANSLATIONS[n.toLowerCase()] || n.charAt(0).toUpperCase() + n.slice(1)) : '')
      .filter(Boolean);
    if (translated.length > 0) {
      return [...new Set(translated)].join(', ');
    }
  }
  if (description && typeof description === 'string' && description.trim()) {
    return description.trim().replace(/^[^:]+:\s*/, '');
  }
  return null;
}

function fetchSupabaseEndpoint(pathStr) {
  return new Promise((resolve, reject) => {
    const options = {
      hostname: HOOKAHTOOLS_SUPABASE_HOST,
      path: `/rest/v1/${pathStr}`,
      method: 'GET',
      headers: {
        'apikey': HOOKAHTOOLS_SUPABASE_KEY,
        'Authorization': `Bearer ${HOOKAHTOOLS_SUPABASE_KEY}`,
        'User-Agent': 'ShishaWG-Mod-Setup-Tool'
      }
    };

    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          try {
            resolve(JSON.parse(data));
          } catch (err) {
            reject(err);
          }
        } else {
          reject(new Error(`Supabase error status ${res.statusCode}: ${data}`));
        }
      });
    });

    req.on('error', (err) => reject(err));
    req.end();
  });
}

function postHookahToolsRpc(name, params) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(params || {});
    const req = https.request({
      hostname: HOOKAHTOOLS_SUPABASE_HOST,
      path: `/rest/v1/rpc/${name}`,
      method: 'POST',
      headers: {
        'apikey': HOOKAHTOOLS_SUPABASE_KEY,
        'Authorization': `Bearer ${HOOKAHTOOLS_SUPABASE_KEY}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        'User-Agent': 'ShishaWG-Mod-Setup-Tool'
      }
    }, res => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          reject(new Error(`HookahTools antwortet mit HTTP ${res.statusCode}`));
          return;
        }
        try {
          resolve(JSON.parse(data));
        } catch (error) {
          reject(error);
        }
      });
    });
    req.setTimeout(10000, () => req.destroy(new Error('HookahTools antwortet nicht')));
    req.on('error', reject);
    req.end(body);
  });
}

// Accepts the stream overlay link from the streamer's HookahTools profile
// (https://hookahtools.de/stream/<token>) or the bare token.
function parseHookahToolsOverlayToken(input) {
  const raw = String(input || '').trim();
  if (!raw) return '';
  const match = raw.match(/\/stream\/([^/?#\s]+)/i);
  const token = match ? decodeURIComponent(match[1]) : raw;
  return /^[A-Za-z0-9_-]{8,128}$/.test(token) ? token : '';
}

class DatabaseService {
  // Reads the mix the streamer currently shows in the HookahTools stream overlay.
  // Returns null when the overlay has no mix selected.
  async fetchHookahToolsOverlayMix(overlayLink) {
    const token = parseHookahToolsOverlayToken(overlayLink);
    if (!token) throw new Error('Kein gültiger HookahTools-Overlay-Link im Streamer-Profil hinterlegt.');
    const overlay = await postHookahToolsRpc('get_stream_overlay', { p_token: token });
    if (!overlay || typeof overlay !== 'object') throw new Error('Ungültige Antwort von HookahTools');
    if (overlay.found === false) throw new Error('HookahTools kennt diesen Overlay-Link nicht (mehr). Bitte den aktuellen Link im Profil eintragen.');
    const mix = overlay.mix;
    if (!mix) return null;
    const sourceFlavors = Array.isArray(mix.flavors) ? mix.flavors : [];
    const flavorIds = sourceFlavors.map(flavor => flavor?.id);
    if (!flavorIds.length || flavorIds.some(id => typeof id !== 'string' || !id.trim())) {
      throw new Error('Der HookahTools-Mix enthält keine eindeutigen Tabaksorten');
    }
    const details = await fetchSupabaseEndpoint(`flavors?select=id,line&id=in.(${flavorIds.map(encodeURIComponent).join(',')})`);
    const flavorLines = new Map(details.map(flavor => [flavor.id, flavor.line]));
    const flavors = sourceFlavors.map(flavor => ({
      name: formatHookahToolsTobacco(
        typeof flavor?.brand === 'string' ? flavor.brand : '',
        flavorLines.get(flavor.id),
        typeof flavor?.name === 'string' ? flavor.name : ''
      ),
      percentage: Number(flavor?.percentage)
    }));
    if (flavors.some(flavor => !flavor.name || !Number.isFinite(flavor.percentage) || flavor.percentage <= 0 || flavor.percentage > 100)) {
      throw new Error('Der HookahTools-Mix enthält ungültige Tabaksorten oder Mischanteile');
    }
    return {
      mixId: mix.id,
      name: typeof mix.name === 'string' ? mix.name : '',
      nickname: typeof overlay.nickname === 'string' ? overlay.nickname : '',
      flavors
    };
  }


  constructor() {
    const userDataDir = (app && typeof app.getPath === 'function') ? app.getPath('userData') : path.join(process.cwd(), '.temp_user_data');
    this.dataPath = userDataDir;
    this.dbPath = path.join(userDataDir, 'setup_database.json');
    this.hookahToolsTobaccoCachePath = path.join(userDataDir, 'hookahtools_tobacco_cache.json');
    this.hookahToolsBrandsCachePath = path.join(userDataDir, 'hookahtools_brands_cache.json');
    this.hookahToolsSnapshotPath = path.join(__dirname, 'hookahtools_tobacco_snapshot.json');
    this.defaultCatalog = {
      persons: [
        'Marvin',
        'Basti',
        'Gary',
        'Janni',
        'Yanni',
        'Dennis',
        'Daniel',
        'Felix',
        'Kevin',
        'Tobi',
        'Niklas',
        'Tim',
        'Alex',
        'Chris',
        'Jan',
        'Max',
        'Sven',
        'Leon',
        'Robin',
        'Nils',
        'Lukas',
        'Jonas',
        'Paul'
      ],
      pipes: [
        'Aeon Edition 4',
        'Aeon Edition 6',
        'Alpha Hookah X Stratos',
        'Amotion Flash Bang',
        'Amotion Futr',
        'Amotion Pedal',
        'Amotion Valve',
        'Conceptic Smart',
        'Darkside Intro',
        'Maklaud Odysee',
        'Moze Breeze Pro',
        'Moze Breeze Two',
        'Moze Varity',
        'Ocean Hookah Kaif',
        'Union Hookah Fibonacci',
        'Vyro Specter',
        'VZ Custom Mini'
      ],
      bowls: [
        'Cosmo Bowl',
        'Cosmo Bowl Shot',
        'Darkside Shot',
        'Hookain LitBowl',
        'Kalifa Bowl',
        'Moon Phunnel',
        'Oblako M Phunnel',
        'Solaris Bowl',
        'Vandenberg V1',
        'Voskurimsya Mumiya Bowl',
        'Vosun Phunnel',
        { name: 'XKAH Lite', isElectric: true },
        { name: 'XKAH Pro', isElectric: true }
      ],
      vases: [
        'Caesar Crystal Rock',
        'Caesar Crystal Cone',
        'Ocean Steckglas',
        'Egermann Glas',
        'Moze Breeze Steckglas',
        'Crystal Drop Vase'
      ],
      hmds: [
        'ONMO Alu HMD',
        'Na Grani',
        'Kaloud Lotus I+ 2.0',
        'AO HMD',
        'Alpha FNX',
        'Locomotive HMD'
      ],
      tobacco: [
        'Darkside Base - Falling Star',
        'Darkside Base - Generis Raspberry',
        'Darkside Base - Hola',
        'Darkside Base - Superberry',
        'Darkside Base - Wild Forest',
        'MustH - Pynkman',
        'Blackburn - Haribo',
        'Holster - Ice Kaktuz',
        'Nameless - Black Nana',
        "Trofimoffs Terror - Dark Plum",
        'Trofimoffs Burley - Like Zaghoul',
        'Trofimoffs Burley - Anejo'
      ],
      charcoal: [
        'Magic Cubes (Zauberwürfel) !kohle',
        'Black Coco 26mm',
        'One Nation 26mm'
      ],
      tastings: [
        'Trofimoffs No Aroma Tasting'
      ],
      promos: [
        'Code SWG10 für 10% Rabatt',
        'Code SWG',
        'Code SWG5'
      ]
    };
    this.init();
  }

  _readFile(filename, defaultValue = []) {
    try {
      const filePath = path.join(this.dataPath, filename);
      if (fs.existsSync(filePath)) {
        return JSON.parse(fs.readFileSync(filePath, 'utf8'));
      }
      return defaultValue;
    } catch(e) {
      console.error('dbService read error (' + filename + '):', e.message);
      return defaultValue;
    }
  }

  _writeFile(filename, data) {
    try {
      const filePath = path.join(this.dataPath, filename);
      fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
      return true;
    } catch(e) {
      console.error('dbService write error (' + filename + '):', e.message);
      return false;
    }
  }

  init() {
    try {
      const dir = path.dirname(this.dbPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      if (!fs.existsSync(this.dbPath)) {
        fs.writeFileSync(this.dbPath, JSON.stringify(this.defaultCatalog, null, 2), 'utf-8');
      }
    } catch (err) {
      console.error('Failed to initialize database file:', err);
    }
  }

  getHookahToolsCacheData() {
    const result = {
      meta: {
        totalCount: 0,
        latestId: '',
        latestUpdatedAt: '',
        lastChecked: ''
      },
      flavors: []
    };

    // 1. Try local cache in userData
    const parsed = this._readFile('hookahtools_tobacco_cache.json', null);
    if (parsed && typeof parsed === 'object') {
      if (Array.isArray(parsed)) {
        const hasRich = parsed.some(f => typeof f === 'object' && f.flavor);
        if (hasRich) {
          result.flavors = parsed;
          result.meta.totalCount = parsed.length;
        }
      } else if (Array.isArray(parsed.flavors)) {
        const hasRich = parsed.flavors.some(f => typeof f === 'object' && f.flavor);
        if (hasRich) {
          result.flavors = parsed.flavors;
          result.meta = parsed.meta || result.meta;
        }
      }
    }

    // 1b. A cache from before 8.0.13 has no aliases: borrow them from the bundled snapshot
    // until the next online sync replaces the cache.
    if (result.flavors.length > 0 && !(Number(result.meta?.schema) >= HOOKAHTOOLS_CACHE_SCHEMA)) {
      try {
        const snapshot = JSON.parse(fs.readFileSync(this.hookahToolsSnapshotPath, 'utf-8'));
        const aliasesByName = new Map((snapshot?.flavors || [])
          .filter(entry => entry && Array.isArray(entry.aliases) && entry.aliases.length)
          .map(entry => [entry.name, entry.aliases]));
        if (aliasesByName.size) {
          result.flavors = result.flavors.map(entry => {
            const name = typeof entry === 'string' ? entry : entry?.name;
            const aliases = aliasesByName.get(name);
            if (!aliases || typeof entry !== 'object' || entry.aliases) return entry;
            return { ...entry, aliases };
          });
        }
      } catch (e) {}
    }

    // 2. If userData cache is empty, fall back to bundled snapshot
    if (result.flavors.length === 0) {
      try {
        if (fs.existsSync(this.hookahToolsSnapshotPath)) {
          const raw = fs.readFileSync(this.hookahToolsSnapshotPath, 'utf-8');
          const snapParsed = JSON.parse(raw);
          if (snapParsed && typeof snapParsed === 'object') {
            if (Array.isArray(snapParsed)) {
              result.flavors = snapParsed;
              result.meta.totalCount = snapParsed.length;
            } else if (Array.isArray(snapParsed.flavors)) {
              result.flavors = snapParsed.flavors;
              result.meta = snapParsed.meta || result.meta;
            }
          }
        }
      } catch(e) {}
    }

    return result;
  }

  getCatalog() {
    let customTobacco = [];
    let hasTobaccoList = false;
    let base = { ...this.defaultCatalog };
    const parsed = this._readFile('setup_database.json', null);
    if (parsed && typeof parsed === 'object') {
      base = {
        pipes: Array.isArray(parsed.pipes) ? parsed.pipes : this.defaultCatalog.pipes,
        bowls: Array.isArray(parsed.bowls) ? parsed.bowls : this.defaultCatalog.bowls,
        vases: Array.isArray(parsed.vases) ? parsed.vases : this.defaultCatalog.vases,
        hmds: Array.isArray(parsed.hmds) ? parsed.hmds : this.defaultCatalog.hmds,
        charcoal: Array.isArray(parsed.charcoal) ? parsed.charcoal : this.defaultCatalog.charcoal,
        persons: Array.isArray(parsed.persons) ? parsed.persons : this.defaultCatalog.persons,
        tastings: Array.isArray(parsed.tastings) ? parsed.tastings : this.defaultCatalog.tastings,
        promos: Array.isArray(parsed.promos) ? parsed.promos : this.defaultCatalog.promos
      };
      if (Array.isArray(parsed.customTobacco)) {
        customTobacco = parsed.customTobacco;
        hasTobaccoList = true;
      } else if (Array.isArray(parsed.tobacco)) {
        customTobacco = parsed.tobacco;
        hasTobaccoList = true;
      }
    }

    // Built-in defaults only fill a missing list. An intentionally emptied list stays empty.
    if (!hasTobaccoList) {
      customTobacco = this.defaultCatalog.customTobacco || [
        'MustH - Pynkman',
        'Blackburn - Haribo',
        'Holster - Ice Kaktuz',
        'Nameless - Black Nana',
        "Trofimoffs Terror - Dark Plum",
        'Trofimoffs Burley - Like Zaghoul',
        'Trofimoffs Burley - Anejo'
      ];
    }

    // Read HookahTools tobacco cache (smart local cache / bundled snapshot)
    const hookahData = this.getHookahToolsCacheData();
    const hookahTobacco = hookahData.flavors || [];

    // Build unified tobacco list
    // 1. Custom tobacco entries first (marked as source: 'custom', isCustom: true)
    const combinedTobacco = [];
    const seenNames = new Set();

    for (const item of customTobacco) {
      const name = (typeof item === 'string' ? item : item.name || '').trim();
      const flavor = (typeof item === 'object' && item.flavor) ? item.flavor : null;
      if (!name) continue;
      combinedTobacco.push({
        name,
        flavor: flavor ? String(flavor).trim() : null,
        source: 'custom',
        isCustom: true
      });
      seenNames.add(name.toLowerCase());
    }

    // 2. HookahTools tobacco entries (marked as source: 'hookahtools', isCustom: false)
    for (const item of hookahTobacco) {
      const name = (typeof item === 'string' ? item : item.name || '').trim();
      const flavor = (typeof item === 'object' && item.flavor) ? item.flavor : (typeof item === 'object' && item.description ? item.description : null);
      if (!name || seenNames.has(name.toLowerCase())) continue;
      combinedTobacco.push({
        name,
        flavor: flavor ? String(flavor).trim() : null,
        source: 'hookahtools',
        isCustom: false
      });
      seenNames.add(name.toLowerCase());
    }

    // 3. HookahTools aliases as own selectable entries ("Sebero Black - Wonder" → Vanilla).
    //    Real names win when an alias collides with an existing entry.
    for (const item of hookahTobacco) {
      if (!item || typeof item !== 'object' || !Array.isArray(item.aliases)) continue;
      const mainName = String(item.name || '').trim();
      if (!mainName) continue;
      for (const alias of item.aliases) {
        const name = typeof alias === 'string' ? alias.trim() : '';
        if (!name || seenNames.has(name.toLowerCase())) continue;
        combinedTobacco.push({
          name,
          flavor: item.flavor ? String(item.flavor).trim() : null,
          source: 'hookahtools',
          isCustom: false,
          aliasOf: mainName
        });
        seenNames.add(name.toLowerCase());
      }
    }

    return {
      ...base,
      customTobacco,
      hookahTobacco,
      tobacco: combinedTobacco
    };
  }

  saveCustomTobacco(customTobacco) {
    let currentData = this._readFile('setup_database.json', {});
    currentData.customTobacco = customTobacco;
    currentData.tobacco = customTobacco;
    return this._writeFile('setup_database.json', currentData);
  }

  saveCatalog(catalog) {
    const customTobaccoList = Array.isArray(catalog.customTobacco)
      ? catalog.customTobacco
      : (Array.isArray(catalog.tobacco) ? catalog.tobacco.filter(t => typeof t === 'string' || t.isCustom).map(t => typeof t === 'string' ? t : t.name) : []);

    const toSave = {
      pipes: catalog.pipes,
      bowls: catalog.bowls,
      vases: catalog.vases,
      hmds: catalog.hmds,
      charcoal: catalog.charcoal,
      persons: catalog.persons,
      tastings: catalog.tastings,
      promos: catalog.promos,
      customTobacco: customTobaccoList,
      tobacco: customTobaccoList
    };

    return this._writeFile('setup_database.json', toSave);
  }

  // The cloud list is authoritative. Local changes that have not reached the cloud yet
  // are kept in a queue and re-applied on top, so they survive until they are synced.
  getCatalogCategory(category) {
    const key = catalogCloudKey(category);
    const catalog = this.getCatalog();
    return key === 'tobacco' ? (catalog.customTobacco || []) : (catalog[key] || []);
  }

  setCatalogCategory(category, items) {
    const key = catalogCloudKey(category);
    if (key === 'tobacco') return this.saveCustomTobacco(items);
    const catalog = this.getCatalog();
    catalog[key] = items;
    return this.saveCatalog(catalog);
  }

  getPendingCatalogOps() {
    const ops = this._readFile('catalog_pending_ops.json', []);
    return Array.isArray(ops) ? ops : [];
  }

  savePendingCatalogOps(ops) {
    return this._writeFile('catalog_pending_ops.json', Array.isArray(ops) ? ops : []);
  }

  queueCatalogOp(change) {
    const op = { ...change, category: catalogCloudKey(change.category), queuedAt: Date.now(), attempts: 0 };
    this.savePendingCatalogOps([...this.getPendingCatalogOps(), op]);
    return op;
  }

  applyRemoteCatalog(remoteCatalog) {
    if (!remoteCatalog || typeof remoteCatalog !== 'object') return this.getCatalog();
    const pending = this.getPendingCatalogOps();
    const catalog = this.getCatalog();
    let changed = false;
    for (const key of CATALOG_CATEGORIES) {
      if (!Array.isArray(remoteCatalog[key])) continue;
      let items = remoteCatalog[key];
      for (const op of pending.filter(entry => entry.category === key)) {
        try { items = applyCatalogChange(items, op.op, op.item, op.newItem); } catch (err) {}
      }
      if (key === 'tobacco') catalog.customTobacco = items;
      else catalog[key] = items;
      changed = true;
    }
    if (changed) this.saveCatalog(catalog);
    return this.getCatalog();
  }

  addItem(category, item) {
    if (!item) return false;
    let itemName = typeof item === 'string' ? item.trim() : item.name.trim();
    if (!itemName) return false;

    if (category === 'tobacco' || category === 'customTobacco') {
      const catalog = this.getCatalog();
      const customTobacco = Array.isArray(catalog.customTobacco) ? [...catalog.customTobacco] : [];
      const hookahTobacco = Array.isArray(catalog.hookahTobacco) ? catalog.hookahTobacco : [];

      // If already in HookahTools, no need to duplicate into Custom
      const lowerName = itemName.toLowerCase();
      const existsInHT = hookahTobacco.some(i => (typeof i === 'string' ? i : i.name).toLowerCase() === lowerName
        || (Array.isArray(i?.aliases) && i.aliases.some(alias => String(alias).toLowerCase() === lowerName)));
      if (existsInHT) {
        return false;
      }

      const exists = customTobacco.some(i => (typeof i === 'string' ? i : i.name).toLowerCase() === itemName.toLowerCase());
      if (!exists) {
        customTobacco.push(itemName);
        customTobacco.sort((a, b) => catalogItemName(a).localeCompare(catalogItemName(b), 'de'));
        this.saveCustomTobacco(customTobacco);
        return true;
      }
      return false;
    }

    const catalog = this.getCatalog();
    if (!catalog[category]) catalog[category] = [];
    
    const exists = catalog[category].some(i => (typeof i === 'string' ? i : i.name).toLowerCase() === itemName.toLowerCase());
    if (!exists) {
      catalog[category].push(item);
      catalog[category].sort((a, b) => {
        const nameA = typeof a === 'string' ? a : a.name;
        const nameB = typeof b === 'string' ? b : b.name;
        return nameA.localeCompare(nameB, 'de');
      });
      this.saveCatalog(catalog);
      return true;
    }
    return false;
  }

  removeItem(category, item) {
    const targetName = typeof item === 'string' ? item.trim() : (item.name || item).trim();
    if (!targetName) return false;

    if (category === 'tobacco' || category === 'customTobacco') {
      let customTobacco = [];
      const parsed = this._readFile('setup_database.json', {});
      if (Array.isArray(parsed.customTobacco)) customTobacco = parsed.customTobacco;
      else if (Array.isArray(parsed.tobacco)) customTobacco = parsed.tobacco;

      const filtered = customTobacco.filter(i => (typeof i === 'string' ? i : i.name).trim().toLowerCase() !== targetName.toLowerCase());
      if (filtered.length !== customTobacco.length) {
        this.saveCustomTobacco(filtered);
        return true;
      }
      return false;
    }

    const catalog = this.getCatalog();
    if (catalog[category]) {
      catalog[category] = catalog[category].filter(i => (typeof i === 'string' ? i : i.name).trim().toLowerCase() !== targetName.toLowerCase());
      this.saveCatalog(catalog);
      return true;
    }
    return false;
  }

  editItem(category, oldItem, newItem) {
    if (!oldItem || !newItem) return false;
    const oldName = typeof oldItem === 'string' ? oldItem.trim() : (oldItem.name || oldItem).trim();
    const newName = typeof newItem === 'string' ? newItem.trim() : (newItem.name || newItem).trim();
    if (!oldName || !newName) return false;

    if (category === 'tobacco' || category === 'customTobacco') {
      let customTobacco = [];
      const parsed = this._readFile('setup_database.json', {});
      if (Array.isArray(parsed.customTobacco)) customTobacco = parsed.customTobacco;
      else if (Array.isArray(parsed.tobacco)) customTobacco = parsed.tobacco;

      const idx = customTobacco.findIndex(i => (typeof i === 'string' ? i : i.name).trim().toLowerCase() === oldName.toLowerCase());
      if (idx !== -1) {
        customTobacco[idx] = newName;
        customTobacco.sort((a, b) => catalogItemName(a).localeCompare(catalogItemName(b), 'de'));
        this.saveCustomTobacco(customTobacco);
        return true;
      }
      return false;
    }

    const catalog = this.getCatalog();
    if (catalog[category]) {
      const idx = catalog[category].findIndex(i => (typeof i === 'string' ? i : i.name).trim().toLowerCase() === oldName.toLowerCase());
      if (idx !== -1) {
        catalog[category][idx] = newItem;
        catalog[category].sort((a, b) => {
          const nameA = typeof a === 'string' ? a : a.name;
          const nameB = typeof b === 'string' ? b : b.name;
          return nameA.localeCompare(nameB, 'de');
        });
        this.saveCatalog(catalog);
        return true;
      }
    }
    return false;
  }

  autoLearnSetup(setupData) {
    if (!setupData) return { addedCount: 0, added: [], catalog: this.getCatalog() };
    let addedCount = 0;
    const added = [];

    const TOBACCO_FILTER = [
      'darkside', 'musthave', 'musth', 'pinkman', 'pynkman', 'black burn', 'burn', 'haribo',
      'holster', 'kaktuz', 'ice kaktuz', 'trofimoff', 'trofimoffs', 'zaghoul', 'anejo',
      'nameless', 'black nana', 'al massiva', 'massiva', 'handgemacht', 'tangiers',
      'fumari', 'social smoke', 'adalya', 'love 66', 'african queen', 'os tobacco',
      'fog your life', 'hookain', 'blaze', 'maridan', 'tingle tangle', 'revoshi', 'chaos',
      'superberry', 'intro', 'shot', 'falling star', 'wild forest', 'bounty hunter'
    ];

    const isTobaccoWord = (val) => {
      if (!val) return false;
      const str = val.toLowerCase().trim();
      return TOBACCO_FILTER.some(term => str === term || str.startsWith(term + ' ') || str.includes('darkside') || str.includes('musthave') || str.includes('trofimoff'));
    };

    // Zusatz-Info is free text (tasting, short description) and never a catalog entry.
    const extraText = typeof setupData.extra === 'string'
      ? setupData.extra.replace(/[\u0000-\u001F\u007F-\u009F]/g, '').trim().toLowerCase()
      : '';

    const addIfNew = (category, val) => {
      if (!val || typeof val !== 'string') return;
      const trimmed = val.replace(/[\u0000-\u001F\u007F-\u009F]/g, '').trim();
      if (trimmed.length < 2) return;
      if (extraText && trimmed.toLowerCase() === extraText) return;
      if ((category === 'pipes' || category === 'bowls') && isTobaccoWord(trimmed)) return;

      const currentCatalog = this.getCatalog();
      if (category === 'tobacco') {
        // Only learn as custom if nothing equal or similar exists in HookahTools or Custom
        if (!findSimilarCatalogEntry(trimmed, currentCatalog.tobacco || [])) {
          if (this.addItem('tobacco', trimmed)) {
            addedCount++;
            added.push({ category: 'tobacco', item: trimmed });
          }
        }
        return;
      }

      if (!currentCatalog[category]) currentCatalog[category] = [];
      // Variants such as "Blade Mini Rot" next to "Blade Mini" are never learned automatically.
      if (!findSimilarCatalogEntry(trimmed, currentCatalog[category])) {
        if (this.addItem(category, trimmed)) {
          addedCount++;
          added.push({ category, item: trimmed });
        }
      }
    };

    if (setupData.persons && Array.isArray(setupData.persons)) {
      for (const p of setupData.persons) {
        addIfNew('pipes', p.pipe);
        addIfNew('bowls', p.bowl);
        addIfNew('hmds', p.hmd);
        if (p.tobaccos && Array.isArray(p.tobaccos)) {
          for (const t of p.tobaccos) {
            addIfNew('tobacco', t);
          }
        }
      }
    }

    if (setupData.kohle) addIfNew('charcoal', setupData.kohle);

    return { addedCount, added, catalog: this.getCatalog() };
  }

  async fetchHookahToolsMetadata() {
    return new Promise((resolve) => {
      const options = {
        hostname: HOOKAHTOOLS_SUPABASE_HOST,
        path: '/rest/v1/flavors?select=id,updated_at&order=updated_at.desc&limit=1',
        method: 'GET',
        headers: {
          'apikey': HOOKAHTOOLS_SUPABASE_KEY,
          'Authorization': `Bearer ${HOOKAHTOOLS_SUPABASE_KEY}`,
          'Prefer': 'count=exact',
          'User-Agent': 'ShishaWG-Mod-Setup-Tool'
        }
      };

      const req = https.request(options, (res) => {
        let body = '';
        res.on('data', chunk => body += chunk);
        res.on('end', () => {
          try {
            let totalCount = 0;
            const range = res.headers['content-range'];
            if (range) {
              const match = range.match(/\/(\d+|\*)$/);
              if (match && match[1] !== '*') {
                totalCount = parseInt(match[1], 10);
              }
            }
            const parsed = JSON.parse(body || '[]');
            const latest = Array.isArray(parsed) && parsed.length > 0 ? parsed[0] : null;
            resolve({
              success: true,
              totalCount,
              latestId: latest ? latest.id : '',
              latestUpdatedAt: latest ? latest.updated_at : ''
            });
          } catch(e) {
            resolve({ success: false, totalCount: 0, latestId: '', latestUpdatedAt: '' });
          }
        });
      });

      req.on('error', () => {
        resolve({ success: false, totalCount: 0, latestId: '', latestUpdatedAt: '' });
      });

      req.end();
    });
  }

  async getBrandMap(forceRefresh = false) {
    let brandMap = {};
    if (!forceRefresh) {
      brandMap = this._readFile('hookahtools_brands_cache.json', {});
    }

    if (Object.keys(brandMap).length === 0 || forceRefresh) {
      try {
        const brands = await fetchSupabaseEndpoint('brands?select=id,name');
        if (Array.isArray(brands)) {
          brands.forEach(b => {
            if (b && b.id) brandMap[b.id] = (b.name || b.id).trim();
          });
          this._writeFile('hookahtools_brands_cache.json', brandMap);
        }
      } catch(e) {}
    }

    return brandMap;
  }

  async fetchHookahToolsTobacco(force = false) {
    const localCache = this.getHookahToolsCacheData();

    // 1. Smart Check & Delta-Sync (an older cache without aliases gets one full download)
    const hasCurrentSchema = Number(localCache.meta?.schema) >= HOOKAHTOOLS_CACHE_SCHEMA;
    if (!force && hasCurrentSchema && localCache.flavors && localCache.flavors.length > 0) {
      try {
        const meta = await this.fetchHookahToolsMetadata();
        if (meta.success) {
          const isSameCount = meta.totalCount > 0 && meta.totalCount === localCache.meta.totalCount;
          const isSameLatest = !meta.latestUpdatedAt || (meta.latestUpdatedAt === localCache.meta.latestUpdatedAt);

          // CASE 1: No changes at all -> 0 rows downloaded (~150 Bytes check)
          if (isSameCount && isSameLatest) {
            console.log(`[HookahTools SmartCache] Database is up to date (${meta.totalCount} flavors). Skipping download.`);
            const updatedCache = {
              meta: {
                ...localCache.meta,
                lastChecked: new Date().toISOString()
              },
              flavors: localCache.flavors
            };
            this._writeFile('hookahtools_tobacco_cache.json', updatedCache);

            return localCache.flavors;
          }

          // CASE 2: New items added -> DELTA SYNC (Only download new/updated items where updated_at > cachedLatestUpdatedAt)
          const isAdditionsOnly = meta.totalCount >= localCache.meta.totalCount && localCache.meta.latestUpdatedAt;
          if (isAdditionsOnly) {
            console.log(`[HookahTools DeltaSync] Fetching only new flavors added since ${localCache.meta.latestUpdatedAt}...`);
            const deltaFlavors = await fetchSupabaseEndpoint(`flavors?select=id,name,brand_id,line,description,base_notes,aliases,updated_at&updated_at=gt.${encodeURIComponent(localCache.meta.latestUpdatedAt)}&order=updated_at.asc`);

            if (Array.isArray(deltaFlavors) && deltaFlavors.length > 0) {
              const brandMap = await this.getBrandMap();
              const newFormatted = [];
              for (const f of deltaFlavors) {
                if (!f || !f.name) continue;
                let brand = (f.brand_id && brandMap[f.brand_id]) ? brandMap[f.brand_id] : (f.brand_id || '');
                if (!brand && f.brand_id) {
                  const refreshedBrands = await this.getBrandMap(true);
                  brand = (f.brand_id && refreshedBrands[f.brand_id]) ? refreshedBrands[f.brand_id] : f.brand_id;
                }
                const entry = toHookahToolsCacheEntry(brand, f);
                if (entry) newFormatted.push(entry);
              }

              // Updated flavors replace their old entry completely (aliases may have changed).
              const updatedNames = new Set(newFormatted.map(entry => entry.name));
              const kept = (localCache.flavors || []).filter(entry => !updatedNames.has((typeof entry === 'string' ? entry : entry?.name || '').trim()));
              const mergedList = mergeHookahToolsEntries(kept, newFormatted);

              const updatedCache = {
                meta: {
                  schema: HOOKAHTOOLS_CACHE_SCHEMA,
                  totalCount: meta.totalCount || mergedList.length,
                  latestId: meta.latestId || localCache.meta.latestId,
                  latestUpdatedAt: meta.latestUpdatedAt || localCache.meta.latestUpdatedAt,
                  lastChecked: new Date().toISOString()
                },
                flavors: mergedList
              };

              this._writeFile('hookahtools_tobacco_cache.json', updatedCache);

              console.log(`[HookahTools DeltaSync] Added ${newFormatted.length} new flavor(s). Total: ${mergedList.length}.`);
              return mergedList;
            }
          }

          // CASE 3: Items deleted (meta.totalCount < localCache.meta.totalCount) -> Prune & Full refresh
          console.log(`[HookahTools PruneSync] Remote count (${meta.totalCount}) is less than local (${localCache.meta.totalCount}). Performing prune sync...`);
        }
      } catch (err) {
        console.warn('[HookahTools SmartCache] Metadata/Delta check failed, using local cache:', err.message);
        return localCache.flavors;
      }
    }

    // Full catalog download fallback (Initial download, force sync, or pruning deleted items)
    try {
      console.log('[HookahTools] Performing full catalog download from Supabase...');
      const brandMap = await this.getBrandMap(true);

      let allFlavors = [];
      let offset = 0;
      const limit = 1000;
      let hasMore = true;

      while (hasMore) {
        const page = await fetchSupabaseEndpoint(`flavors?select=id,name,brand_id,line,description,base_notes,aliases&order=name.asc&limit=${limit}&offset=${offset}`);
        if (!Array.isArray(page) || page.length === 0) {
          hasMore = false;
        } else {
          allFlavors = allFlavors.concat(page);
          offset += limit;
          if (page.length < limit) {
            hasMore = false;
          }
        }
      }

      const formattedList = [];
      for (const f of allFlavors) {
        if (!f || !f.name) continue;
        const brand = (f.brand_id && brandMap[f.brand_id]) ? brandMap[f.brand_id] : (f.brand_id || '');
        const entry = toHookahToolsCacheEntry(brand, f);
        if (entry) formattedList.push(entry);
      }

      const uniqueTobacco = mergeHookahToolsEntries(formattedList);
      if (uniqueTobacco.length > 0) {
        const meta = await this.fetchHookahToolsMetadata();
        const cachePayload = {
          meta: {
            schema: HOOKAHTOOLS_CACHE_SCHEMA,
            totalCount: meta.totalCount || allFlavors.length,
            latestId: meta.latestId || '',
            latestUpdatedAt: meta.latestUpdatedAt || '',
            lastChecked: new Date().toISOString()
          },
          flavors: uniqueTobacco
        };

        this._writeFile('hookahtools_tobacco_cache.json', cachePayload);
        return uniqueTobacco;
      }
    } catch (err) {
      console.error('Error fetching tobacco from HookahTools Supabase:', err);
    }

    return localCache.flavors && localCache.flavors.length > 0 ? localCache.flavors : null;
  }

  // Mod-Chat Messages (Local Offline Fallback)
  _normalizeChannel(channel = 'marved') {
    return String(channel || 'marved').toLowerCase().replace('#', '').trim();
  }

  _rowBelongsToChannel(row, channel = 'marved') {
    const cleanChan = this._normalizeChannel(channel);
    return this._normalizeChannel(row && row.channel ? row.channel : 'marved') === cleanChan;
  }

  async getModChatMessages(channel = 'marved') {
    const messages = this._readFile('mod_chat_messages.json', []);
    return Array.isArray(messages) ? messages.filter(msg => this._rowBelongsToChannel(msg, channel)) : [];
  }

  async sendModChatMessage(msgObj, channel = 'marved') {
    let msgs = this._readFile('mod_chat_messages.json', []);
    const cleanChan = this._normalizeChannel(channel);
    msgs.push({ ...msgObj, channel: cleanChan });
    const channelMessages = msgs.filter(msg => this._rowBelongsToChannel(msg, cleanChan));
    if (channelMessages.length > 100) {
      const removeIds = new Set(channelMessages.slice(0, channelMessages.length - 100).map(msg => msg.id));
      msgs = msgs.filter(msg => !this._rowBelongsToChannel(msg, cleanChan) || !removeIds.has(msg.id));
    }
    this._writeFile('mod_chat_messages.json', msgs);
    return msgs.filter(msg => this._rowBelongsToChannel(msg, cleanChan));
  }

  async clearModChatMessages(channel = 'marved') {
    const msgs = this._readFile('mod_chat_messages.json', []);
    const remaining = Array.isArray(msgs) ? msgs.filter(msg => !this._rowBelongsToChannel(msg, channel)) : [];
    this._writeFile('mod_chat_messages.json', remaining);
    return [];
  }

  // Watchlist (Local Offline Fallback)
  async getWatchlist(channel = 'marved') {
    const list = this._readFile('mod_watchlist.json', []);
    return Array.isArray(list) ? list.filter(item => this._rowBelongsToChannel(item, channel)) : [];
  }

  async saveWatchlist(list, channel = 'marved') {
    const cleanChan = this._normalizeChannel(channel);
    const current = this._readFile('mod_watchlist.json', []);
    const otherChannels = Array.isArray(current) ? current.filter(item => !this._rowBelongsToChannel(item, cleanChan)) : [];
    const scopedList = (Array.isArray(list) ? list : []).map(item => ({ ...item, channel: cleanChan }));
    this._writeFile('mod_watchlist.json', [...otherChannels, ...scopedList]);
    return scopedList;
  }

  // Stream Markers (Session Cache)
  getStreamMarkers() {
    return this._readFile('stream_markers.json', []);
  }

  saveStreamMarkers(markers) {
    this._writeFile('stream_markers.json', markers);
    return markers;
  }

  // Giveaway Winners & DSGVO Address Database (Local Offline Fallback)
  async getGiveawayWinners(channel = 'marved') {
    const decryptList = (arr) => {
      if (!Array.isArray(arr)) return [];
      return arr.map(w => {
        if (w && w.address && typeof w.address === 'string' && isEncrypted(w.address)) {
          return { ...w, address: decryptAddress(w.address) };
        }
        return w;
      });
    };

    const localList = this._readFile('giveaway_winners.json', []);
    return decryptList(localList).filter(winner => this._rowBelongsToChannel(winner, channel));
  }

  async saveGiveawayWinner(winnerObj, channel = 'marved') {
    let list = this._readFile('giveaway_winners.json', []);
    const cleanChan = this._normalizeChannel(channel);
    const scopedWinner = { ...winnerObj, channel: cleanChan };
    const idx = list.findIndex(w => w.id === winnerObj.id && this._rowBelongsToChannel(w, cleanChan));
    if (idx >= 0) {
      list[idx] = { ...list[idx], ...scopedWinner };
    } else {
      list.unshift(scopedWinner);
    }
    this._writeFile('giveaway_winners.json', list);
    return this.getGiveawayWinners(cleanChan);
  }

  async updateGiveawayWinner(id, updates, channel = 'marved') {
    let list = this._readFile('giveaway_winners.json', []);
    const cleanChan = this._normalizeChannel(channel);
    const idx = list.findIndex(w => w.id === id && this._rowBelongsToChannel(w, cleanChan));
    if (idx >= 0) {
      list[idx] = { ...list[idx], ...updates, channel: cleanChan };
      this._writeFile('giveaway_winners.json', list);
    }
    return this.getGiveawayWinners(cleanChan);
  }

  async deleteGiveawayWinner(id, channel = 'marved') {
    let list = this._readFile('giveaway_winners.json', []);
    const cleanChan = this._normalizeChannel(channel);
    list = list.filter(w => w.id !== id || !this._rowBelongsToChannel(w, cleanChan));
    this._writeFile('giveaway_winners.json', list);
    return this.getGiveawayWinners(cleanChan);
  }

  // Telegram Bot Dispatch
  sendTelegramMessage(text, botToken, chatId) {
    return new Promise((resolve) => {
      if (!botToken || !chatId || !text) {
        resolve({ success: false, error: 'Telegram Bot Token oder Chat-ID fehlt' });
        return;
      }

      const payload = JSON.stringify({
        chat_id: chatId,
        text: text,
        parse_mode: 'HTML'
      });

      const options = {
        hostname: 'api.telegram.org',
        path: `/bot${botToken}/sendMessage`,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload)
        }
      };

      const req = https.request(options, (res) => {
        let body = '';
        res.on('data', chunk => body += chunk);
        res.on('end', () => {
          try {
            const data = JSON.parse(body);
            if (data.ok) {
              resolve({ success: true, messageId: data.result ? data.result.message_id : null });
            } else {
              resolve({ success: false, error: data.description || 'Telegram API Fehler' });
            }
          } catch(e) {
            resolve({ success: res.statusCode === 200, error: body });
          }
        });
      });

      req.on('error', (err) => resolve({ success: false, error: err.message }));
      req.write(payload);
      req.end();
    });
  }

  // Telegram & Giveaway Portal Config (Local Offline Fallback)
  // F16: one file per channel. The old shared file belongs to the original channel
  // (marved) only, so another channel can never inherit its delivery target.
  _telegramConfigFile(channel) {
    const chan = this._normalizeChannel(channel).replace(/[^a-z0-9_]/g, '');
    if (!chan) throw new Error('Ungültiger Kanal für die Telegram-Konfiguration.');
    return `telegram_config_${chan}.json`;
  }

  async getTelegramConfig(channel = 'marved') {
    const chan = this._normalizeChannel(channel);
    let cfg = this._readFile(this._telegramConfigFile(chan), null);
    if ((!cfg || typeof cfg !== 'object') && chan === 'marved') {
      cfg = this._readFile('telegram_config.json', null);
    }
    if (!cfg || typeof cfg !== 'object') {
      cfg = { botToken: '', chatId: '', claimUrl: '' };
    }
    if (!cfg.claimUrl) {
      cfg.claimUrl = 'https://bazztee.github.io/shishawg-mod-setup-tool/claim.html';
    }
    return cfg;
  }

  async saveTelegramConfig(cfg, channel = 'marved') {
    this._writeFile(this._telegramConfigFile(channel), cfg);
    return cfg;
  }

  // --- Q&A Questions & Moderation (Local Offline Fallback) ---
  async getQnAQuestions(channel = 'marved') {
    const questions = this._readFile('qna_questions.json', []);
    return Array.isArray(questions) ? questions.filter(q => this._rowBelongsToChannel(q, channel)) : [];
  }

  async saveQnAQuestions(questions, channel = 'marved') {
    const now = Date.now();
    const cleanChan = this._normalizeChannel(channel);
    const updatedQuestions = (questions || []).map(q => ({
      ...q,
      channel: cleanChan,
      updatedAt: q.updatedAt || now
    }));
    const current = this._readFile('qna_questions.json', []);
    const otherChannels = Array.isArray(current) ? current.filter(q => !this._rowBelongsToChannel(q, cleanChan)) : [];
    this._writeFile('qna_questions.json', [...otherChannels, ...updatedQuestions]);
    return updatedQuestions;
  }

  async deleteQnAQuestion(questionId, channel = 'marved') {
    try {
      let questions = this._readFile('qna_questions.json', []);
      const cleanChan = this._normalizeChannel(channel);
      if (!Array.isArray(questions)) questions = [];
      questions = questions.filter(q => q.id !== questionId || !this._rowBelongsToChannel(q, cleanChan));
      return this._writeFile('qna_questions.json', questions);
    } catch(e) {
      return false;
    }
  }

  async deleteAllQnAQuestions(channel = 'marved') {
    const questions = this._readFile('qna_questions.json', []);
    const remaining = Array.isArray(questions) ? questions.filter(q => !this._rowBelongsToChannel(q, channel)) : [];
    return this._writeFile('qna_questions.json', remaining);
  }

  async deleteAnsweredQnAQuestions(channel = 'marved') {
    try {
      let questions = this._readFile('qna_questions.json', []);
      const cleanChan = this._normalizeChannel(channel);
      if (!Array.isArray(questions)) questions = [];
      questions = questions.filter(q => q.status !== 'answered' || !this._rowBelongsToChannel(q, cleanChan));
      return this._writeFile('qna_questions.json', questions);
    } catch(e) {
      return false;
    }
  }

  async getActiveQnAQuestion(channel = 'marved') {
    const cleanChan = this._normalizeChannel(channel);
    const raw = this._readFile('qna_active.json', { active: null, updatedAt: 0 });
    if (raw && raw.channels && typeof raw.channels === 'object') {
      return raw.channels[cleanChan]?.active || null;
    }
    if (cleanChan !== 'marved') return null;
    if (raw && typeof raw === 'object' && 'active' in raw) {
      return raw.active;
    }
    return (raw && raw.active !== undefined) ? raw.active : (raw || null);
  }

  async setActiveQnAQuestion(activeObj, channel = 'marved') {
    const cleanChan = this._normalizeChannel(channel);
    const raw = this._readFile('qna_active.json', { channels: {} });
    const channels = raw && raw.channels && typeof raw.channels === 'object' ? { ...raw.channels } : {};
    if (!raw.channels && (raw.active || raw.updatedAt)) {
      channels.marved = { active: raw.active || null, updatedAt: raw.updatedAt || 0 };
    }
    channels[cleanChan] = { active: activeObj, updatedAt: Date.now() };
    const data = { channels };
    this._writeFile('qna_active.json', data);
    return activeObj;
  }

  // --- Poll Templates (Presets + Custom local fallback) ---
  getDefaultPollTemplates() {
    return [
      {
        id: 'preset_setup_rating',
        title: 'Wie bewertet ihr das aktuelle Setup?',
        choices: ['10/10 Perfekt 🔥', '8/10 Sehr gut 👍', '5/10 Geht so 🤔', '0/10 Ausleeren 💀'],
        duration: 60,
        isPreset: true
      },
      {
        id: 'preset_next_bowl',
        title: 'Welcher Kopf soll als nächstes geraucht werden?',
        choices: ['Oblako Phunnel', 'Hookain LiT LiP', 'Vandenberg V1', 'Kaloud Samsaris'],
        duration: 60,
        isPreset: true
      },
      {
        id: 'preset_tobacco_direction',
        title: 'Welche Geschmacksrichtung soll in den Kopf?',
        choices: ['Fruchtig / Süß 🍇', 'Cremig / Teigig 🍦', 'Frisch / Ice ❄️', 'Doppelapfel / Anis 🍏'],
        duration: 60,
        isPreset: true
      },
      {
        id: 'preset_coal_check',
        title: 'Kohle nachlegen oder neuer Kopf?',
        choices: ['Neue Kohlen drauf! 🪵', 'Neuer Kopf muss her! 💨', 'Passt noch so 👍'],
        duration: 60,
        isPreset: true
      }
    ];
  }

  async getPollTemplates() {
    const defaultTemplates = this.getDefaultPollTemplates();
    const loaded = this._readFile('poll_templates.json', defaultTemplates);
    return (Array.isArray(loaded) && loaded.length > 0) ? loaded : defaultTemplates;
  }

  async savePollTemplates(templates) {
    this._writeFile('poll_templates.json', templates);
    return templates;
  }

  // --- Shisha Sessions Local Persistence ---
  getShishaSessions(channel = 'marved') {
    const loaded = this._readFile('shisha_sessions.json', []);
    return Array.isArray(loaded) ? loaded.filter(session => this._rowBelongsToChannel(session, channel)) : [];
  }

  saveShishaSessions(sessions, channel = 'marved') {
    const cleanChan = this._normalizeChannel(channel);
    const current = this._readFile('shisha_sessions.json', []);
    const otherChannels = Array.isArray(current) ? current.filter(session => !this._rowBelongsToChannel(session, cleanChan)) : [];
    const scopedSessions = (Array.isArray(sessions) ? sessions : []).map(session => ({ ...session, channel: cleanChan }));
    this._writeFile('shisha_sessions.json', [...otherChannels, ...scopedSessions]);
    return scopedSessions;
  }

  getActiveTimerState(channel = 'marved') {
    const cleanChan = this._normalizeChannel(channel);
    const raw = this._readFile('shisha_timer.json', null);
    if (raw && raw.channels && typeof raw.channels === 'object') return raw.channels[cleanChan] || null;
    return cleanChan === 'marved' ? raw : null;
  }

  saveActiveTimerState(timerState, channel = 'marved') {
    const cleanChan = this._normalizeChannel(channel);
    const raw = this._readFile('shisha_timer.json', null);
    const channels = raw && raw.channels && typeof raw.channels === 'object' ? { ...raw.channels } : {};
    if (raw && !raw.channels) channels.marved = raw;
    channels[cleanChan] = timerState;
    this._writeFile('shisha_timer.json', { channels });
    return timerState;
  }
}

module.exports = DatabaseService;
module.exports.parseHookahToolsOverlayToken = parseHookahToolsOverlayToken;
