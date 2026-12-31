#!/usr/bin/env node
// Builds the static card database used by the site from the free TCGdex API
// (https://tcgdex.dev). Run with:  node scripts/build-data.mjs [--lang=ja] [setId ...]
//   Languages: en (default), ja, zh-tw, th, id. Non-English catalogues go to data/<lang>/ and their
//   set/card ids are prefixed with "<lang>/" so they never clash with English ids.
//
// Output:
//   data/sets.json        – index of every set (grouped by series/era)
//   data/sets/<id>.json   – master-set card list for one set (all variants,
//                           stamps, foils, jumbos) with current prices

import { mkdir, writeFile, readFile, unlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fillGaps } from './fill-gaps.mjs';
import { addStamps, completeJapanese } from './add-stamps.mjs';
import { fillImages } from './fill-images.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LANG = (process.argv.find((a) => a.startsWith('--lang=')) || '--lang=en').slice(7);
const OUT = LANG === 'en' ? path.join(ROOT, 'data') : path.join(ROOT, 'data', LANG);
const API = `https://api.tcgdex.net/v2/${LANG}`;
const PREFIX = LANG === 'en' ? '' : `${LANG}/`;
// English names for TCGdex's non-English series ids
const SERIES_EN = {
  PMCG: 'Original era', neo: 'Neo', VS: 'VS', web: 'Web', e: 'e-Card', E: 'e-Card', ADV: 'ADV (EX era)', PCG: 'PCG (EX era)',
  DP: 'Diamond & Pearl', DPt: 'Platinum', L: 'LEGEND (HGSS)', BW: 'Black & White', XY: 'XY', XYb: 'XY BREAK',
  SM: 'Sun & Moon', S: 'Sword & Shield', SV: 'Scarlet & Violet', M: 'Mega Evolution', CS: 'Chinese exclusive',
};
let SPECIES = {}; // Pokédex number -> English name, so non-English cards can be searched in English
async function loadSpecies() {
  try {
    const r = await (await fetch('https://pokeapi.co/api/v2/pokemon-species?limit=2000')).json();
    r.results.forEach((x, i) => {
      SPECIES[i + 1] = x.name.split('-').map((w) => w[0].toUpperCase() + w.slice(1)).join(' ')
        .replace(/^Nidoran F$/, 'Nidoran♀').replace(/^Nidoran M$/, 'Nidoran♂').replace(/^Mr Mime$/, 'Mr. Mime').replace(/^Mime Jr$/, 'Mime Jr.').replace(/^Mr Rime$/, 'Mr. Rime');
    });
  } catch (e) {
    console.warn('Could not load English Pokémon names:', e.message);
  }
}
const CONCURRENCY = Number(process.env.CONCURRENCY || 12);
// Pokémon TCG Pocket is a digital game – not physical cards, so skip it.
const SKIP_SERIES = new Set(['tcgp']);
// Must match EUR_TO_USD in js/app.js.
const EUR_TO_USD = 1.1;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const safeDecode = (x) => {
  try {
    return decodeURIComponent(x);
  } catch {
    return x;
  }
};

async function get(url, tries = 7) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { headers: { accept: 'application/json' } });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (e) {
      last = e;
      await sleep(500 * 2 ** i);
    }
  }
  throw new Error(`Failed ${url}: ${last}`);
}

async function pool(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (i < items.length) {
        const idx = i++;
        out[idx] = await fn(items[idx], idx);
      }
    }),
  );
  return out;
}

const round = (n) => (typeof n === 'number' && n > 0 ? Math.round(n * 100) / 100 : null);

// ---- pricing -------------------------------------------------------------
function tcgplayerPrice(tp, v) {
  if (!tp) return null;
  const keys = Object.keys(tp).filter((k) => tp[k] && typeof tp[k] === 'object');
  if (!keys.length) return null;
  const first = (v.stamp || []).includes('1st-edition');
  const prefs = [];
  if (first) prefs.push(v.type === 'normal' ? '1st-edition-normal' : '1st-edition-holofoil', '1st-edition');
  if (v.type === 'reverse') prefs.push('reverse-holofoil');
  else if (v.type === 'normal') prefs.push('normal', 'unlimited');
  else prefs.push('holofoil', 'unlimited-holofoil', 'normal', 'unlimited');
  for (const k of prefs) {
    const p = tp[k];
    if (p) return round(p.marketPrice ?? p.midPrice ?? p.lowPrice);
  }
  // Only fall back to "any price" if the card has a single priced printing.
  if (keys.length === 1) {
    const p = tp[keys[0]];
    return round(p.marketPrice ?? p.midPrice ?? p.lowPrice);
  }
  return null;
}

function cardmarketPrice(cm, v) {
  if (!cm) return null;
  if (v.type === 'reverse') return round(cm['trend-holo'] || cm['avg30-holo'] || cm['avg-holo']);
  return round(cm.trend || cm.avg30 || cm.avg);
}

function isPlain(v) {
  return (
    !(v.stamp && v.stamp.length) &&
    !v.foil &&
    (v.size || 'standard') === 'standard' &&
    (!v.subtype || v.subtype === 'unlimited')
  );
}

// ---- variants ------------------------------------------------------------
const TYPE_RANK = { normal: 0, holo: 1, reverse: 2 };
function variantRank(v) {
  const stamps = v.stamp || [];
  const first = stamps.includes('1st-edition') ? 0 : 1;
  const sub = !v.subtype ? 1 : v.subtype === 'shadowless' ? 0 : v.subtype === 'unlimited' ? 1 : 2;
  const otherStamps = stamps.filter((s) => s !== '1st-edition').length ? 1 : 0;
  return [
    (v.size || 'standard') === 'standard' ? 0 : 1,
    otherStamps,
    first,
    sub,
    TYPE_RANK[v.type] ?? 3,
    v.foil ? 1 : 0,
    (v.foil || '') + stamps.join(','),
  ];
}
function cmpRank(a, b) {
  const ra = variantRank(a);
  const rb = variantRank(b);
  for (let i = 0; i < ra.length; i++) {
    if (ra[i] < rb[i]) return -1;
    if (ra[i] > rb[i]) return 1;
  }
  return 0;
}

function variantKey(v) {
  let k = v.type;
  if (v.subtype) k += '~' + v.subtype;
  if (v.foil) k += ':' + v.foil;
  if (v.stamp && v.stamp.length) k += '#' + v.stamp.join('+');
  if (v.size && v.size !== 'standard') k += '@' + v.size;
  return k;
}

function variantsFor(card) {
  let list = Array.isArray(card.variants_detailed) && card.variants_detailed.length ? card.variants_detailed : null;
  if (!list) {
    const f = card.variants || {};
    list = [];
    if (f.firstEdition) list.push({ type: f.holo ? 'holo' : 'normal', stamp: ['1st-edition'] });
    if (f.normal) list.push({ type: 'normal' });
    if (f.holo) list.push({ type: 'holo' });
    if (f.reverse) list.push({ type: 'reverse' });
    if (f.wPromo) list.push({ type: 'holo', stamp: ['w-promo'] });
    if (!list.length) list.push({ type: 'normal' });
  }
  const seen = new Set();
  const out = [];
  for (const v of [...list].sort(cmpRank)) {
    const k = variantKey(v);
    if (seen.has(k)) continue;
    seen.add(k);
    const own = v.pricing || null;
    const fallback = isPlain(v) ? card.pricing || null : null;
    const usd = tcgplayerPrice(own?.tcgplayer, v) ?? tcgplayerPrice(fallback?.tcgplayer, v);
    const eur = cardmarketPrice(own?.cardmarket, v) ?? cardmarketPrice(fallback?.cardmarket, v);
    const o = { k, t: v.type };
    if (v.subtype) o.sub = v.subtype;
    if (v.foil) o.f = v.foil;
    if (v.stamp && v.stamp.length) o.s = v.stamp;
    if (v.size && v.size !== 'standard') o.z = v.size;
    if (usd != null) o.u = usd;
    if (eur != null) o.e = eur;
    out.push(o);
  }
  return out;
}

/**
 * Stamps that are a set's own marking rather than a stamped variant: TCGdex labels (almost) every
 * 30th Celebration card "30th-anniversary". Dropping it keeps keys "normal"/"holo", as they were
 * when people started collecting the set. (Only listed sets – changing keys orphans saved cards.)
 */
const SET_STAMPS = { '30th': ['30th-anniversary'], '30th-c': ['30th-anniversary'] };
function dropSetStamps(setId, cards) {
  const drop = SET_STAMPS[setId];
  if (!drop) return;
  for (const v of cards.flatMap((c) => c.v)) {
    if (!(v.s || []).some((x) => drop.includes(x))) continue;
    v.s = v.s.filter((x) => !drop.includes(x));
    if (!v.s.length) delete v.s;
    v.k = v.k.replace(/#[^@]*/, v.s ? '#' + v.s.join('+') : '');
  }
}

// ---- main ----------------------------------------------------------------
async function buildSet(brief, seriesOrder) {
  const set = await get(`${API}/sets/${encodeURIComponent(brief.id)}`);
  if (!set) return null;
  const serie = set.serie || { id: 'misc', name: 'Miscellaneous' };
  if (SKIP_SERIES.has(serie.id)) return null;
  const briefs = set.cards || [];
  const cards = await pool(briefs, CONCURRENCY, async (b) => {
    const c = (await get(`${API}/cards/${encodeURIComponent(b.id)}`)) || b;
    // ids stay as the card database has them (keys of saved cards); the printed number is decoded ("%3F" -> "?")
    const o = { id: PREFIX + (c.id || b.id), n: safeDecode(c.localId ?? b.localId), name: c.name ?? b.name };
    if (PREFIX && Array.isArray(c.dexId) && c.dexId.length) {
      const en = c.dexId.map((d) => SPECIES[d]).filter(Boolean);
      if (en.length) o.en = en.join(' & ');
    }
    if (c.image || b.image) o.img = c.image || b.image;
    if (c.rarity) o.r = c.rarity;
    if (c.category) o.cat = c.category;
    if (c.illustrator) o.ill = c.illustrator;
    if (c.types) o.ty = c.types;
    // TCGplayer product id (used to look up graded prices)
    const tp = c.thirdParty?.tcgplayer || (c.variants_detailed || []).map((v) => v.thirdParty?.tcgplayer).find(Boolean);
    if (tp) o.tp = tp;
    o.v = variantsFor(c);
    return o;
  });
  dropSetStamps(PREFIX + brief.id, cards);
  // When a printing has no price in one market, fall back to the other one
  // (converted), so set totals don't silently count it as zero.
  const sum = (key) =>
    Math.round(
      cards.reduce(
        (a, c) => a + c.v.reduce((b, v) => b + (v[key] ?? (key === 'u' ? (v.e ?? 0) * EUR_TO_USD : (v.u ?? 0) / EUR_TO_USD)), 0),
        0,
      ) * 100,
    ) / 100;
  const data = {
    id: PREFIX + set.id,
    name: set.name,
    lang: LANG,
    series: PREFIX + serie.id,
    seriesName: PREFIX ? SERIES_EN[serie.id] || serie.name : serie.name,
    releaseDate: set.releaseDate || null,
    logo: set.logo || null,
    symbol: set.symbol || null,
    code: set.abbreviation?.official || set.tcgOnline || null,
    official: set.cardCount?.official ?? cards.length,
    total: cards.length,
    variants: cards.reduce((a, c) => a + c.v.length, 0),
    valueUSD: sum('u'),
    valueEUR: sum('e'),
    updated: new Date().toISOString(),
    cards,
  };
  if (!cards.length) return null; // some non-English sets are listed without their cards
  await writeFile(path.join(OUT, 'sets', `${set.id}.json`), JSON.stringify(data));
  const { cards: _c, ...index } = data;
  index.seriesOrder = seriesOrder[PREFIX + serie.id] ?? 99;
  return index;
}

/**
 * Recount every set in the index from its set file, after all the extra steps (gap cards, stamps,
 * completed printings) have run. `regular` = printings that aren't stamped, for the site's
 * "Stamped: Hide" setting.
 */
/**
 * Jumbo (oversized) printings aren't part of a set's master set: move them out of every set into one
 * "Jumbo Cards" set. Card ids become "jumbo-<set>_<number>" (the site migrates owned keys the same way).
 * Re-running is safe: jumbos already moved stay in the jumbo set.
 */
async function extractJumbos(index) {
  const JUMBO = `${PREFIX}jumbo`;
  const jumboFile = path.join(OUT, 'sets', 'jumbo.json');
  const old = existsSync(jumboFile) ? JSON.parse(await readFile(jumboFile, 'utf8')).cards : [];
  const byId = new Map(old.map((c) => [c.id, c]));
  for (const meta of index.sets) {
    if (meta.id === JUMBO) continue;
    const file = path.join(OUT, 'sets', `${PREFIX ? meta.id.slice(PREFIX.length) : meta.id}.json`);
    if (!existsSync(file)) continue;
    const set = JSON.parse(await readFile(file, 'utf8'));
    let moved = false;
    for (const c of set.cards) {
      const jumbos = c.v.filter((v) => v.z === 'jumbo');
      if (!jumbos.length) continue;
      c.v = c.v.filter((v) => v.z !== 'jumbo');
      moved = true;
      const id = `${JUMBO}-${rawSetId(set.id)}_${c.n}`;
      const { v, idx, ...rest } = c;
      byId.set(id, { ...rest, id, src: 'jumbo', from: set.name, fromId: set.id, date: set.releaseDate || '', v: jumbos });
    }
    if (!moved) continue;
    set.cards = set.cards.filter((c) => c.v.length); // a card that only existed as a jumbo
    await writeFile(file, JSON.stringify(set));
  }
  if (!byId.size) return;
  const cards = [...byId.values()].sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id, undefined, { numeric: true }));
  const jumbo = {
    id: JUMBO, name: 'Jumbo Cards', lang: LANG, series: `${PREFIX}jumbo`, seriesName: 'Jumbo cards',
    releaseDate: cards[0].date || null, logo: null, symbol: null, code: null, official: cards.length, total: cards.length,
    variants: 0, valueUSD: 0, valueEUR: 0, updated: new Date().toISOString(), cards,
  };
  await writeFile(jumboFile, JSON.stringify(jumbo));
  const { cards: _c, ...meta } = jumbo;
  index.sets = index.sets.filter((s) => s.id !== JUMBO).concat({ ...meta, seriesOrder: 999 });
}
const rawSetId = (id) => (PREFIX && id.startsWith(PREFIX) ? id.slice(PREFIX.length) : id);

/**
 * Sub-sets that belong with their main set: their cards move in with a number prefix, e.g. the 30th
 * Celebration Classic Collection becomes 30th Celebration CC001–CC030 (card id "30th-CC001").
 * The site migrates owned keys the same way. Safe to re-run.
 */
// keep in step with MERGED in js/app.js. pad: numbers are zero-padded to 3 digits (CC001); Unown keep their letters (A, !, ?)
const MERGE_SETS = [
  { from: '30th-c', into: '30th', prefix: 'CC', pad: true },
  { from: 'exu', into: 'ex10', prefix: '', pad: false }, // Unown A–Z, !, ? are part of Unseen Forces on every checklist
];
async function mergeSubsets(index) {
  for (const m of MERGE_SETS) {
    const from = `${PREFIX}${m.from}`, into = `${PREFIX}${m.into}`;
    const fromFile = path.join(OUT, 'sets', `${m.from}.json`);
    const intoFile = path.join(OUT, 'sets', `${m.into}.json`);
    if (!existsSync(fromFile) || !existsSync(intoFile)) continue;
    const sub = JSON.parse(await readFile(fromFile, 'utf8'));
    const main = JSON.parse(await readFile(intoFile, 'utf8'));
    const moved = sub.cards.map((c) => {
      const raw = c.id.slice(c.id.lastIndexOf('-') + 1); // as in the card's id ("%3F" for "?")
      const num = (x) => `${m.prefix}${m.pad ? String(x).padStart(3, '0') : x}`;
      const { idx, ...rest } = c;
      return { ...rest, id: `${into}-${num(raw)}`, n: num(safeDecode(c.n)), sub: sub.name };
    });
    // replace the cards an earlier merge added
    main.cards = main.cards.filter((c) => c.sub !== sub.name && !(m.prefix && String(c.n).startsWith(m.prefix))).concat(moved);
    await writeFile(intoFile, JSON.stringify(main));
    await unlink(fromFile);
    index.sets = index.sets.filter((s) => s.id !== from);
    console.log(`Merged ${sub.name} into ${main.name} (${moved.length} cards)`);
  }
}

// sets that only re-list cards from other sets: card number -> the same card's id in its own set.
// keep in step with ALIASES in js/app.js
const DUP_SETS = {
  // "Yellow A Alternate": the yellow-"A" reprints, each already in its own set as "28a" etc.
  xya: { '24a': 'xy4-24a', '28a': 'g1-28a', '54a': 'xy10-54a', '55a': 'xy3-55a', '92a': 'xy6-92a', '107a': 'xy9-107a' },
};
async function dropDupSets(index) {
  for (const [id, map] of Object.entries(DUP_SETS)) {
    const file = path.join(OUT, 'sets', `${id}.json`);
    if (!existsSync(file)) continue;
    const set = JSON.parse(await readFile(file, 'utf8'));
    // only once every card is accounted for in its own set
    const homes = new Map();
    let ok = true;
    for (const c of set.cards) {
      const to = map[c.n];
      const homeFile = to && path.join(OUT, 'sets', `${to.slice(0, to.lastIndexOf('-'))}.json`);
      if (!to || !existsSync(homeFile)) { ok = false; break; }
      if (!homes.has(homeFile)) homes.set(homeFile, JSON.parse(await readFile(homeFile, 'utf8')));
      if (!homes.get(homeFile).cards.some((x) => x.id === to)) { ok = false; break; }
    }
    if (!ok) { console.log(`${set.name}: not every card is in its own set yet – kept`); continue; }
    await unlink(file);
    index.sets = index.sets.filter((s) => s.id !== `${PREFIX}${id}`);
    console.log(`Dropped ${set.name} (its ${set.cards.length} cards are in their own sets)`);
  }
}

// the card database shows the "a" reprint's picture for these cards; use TCGplayer's photo of the card itself
const WRONG_IMAGES = new Set(['g1-28', 'g1-73', 'xy4-65', 'xy6-92', 'xy10-43']);
const fixImages = (set) => {
  for (const c of set.cards)
    if (WRONG_IMAGES.has(c.id) && c.tp) {
      delete c.img;
      c.ims = `https://tcgplayer-cdn.tcgplayer.com/product/${c.tp}_200w.jpg`;
      c.iml = `https://tcgplayer-cdn.tcgplayer.com/product/${c.tp}_in_1000x1000.jpg`;
    }
};

// set names the card database has wrong (two different sets under one name)
const NAME_FIXES = { 'ja/SV4a': 'シャイニートレジャーex' };

async function finalizeIndex() {
  const indexPath = path.join(OUT, 'sets.json');
  if (!existsSync(indexPath)) return;
  const index = JSON.parse(await readFile(indexPath, 'utf8'));
  for (const meta of index.sets) if (NAME_FIXES[meta.id]) meta.name = NAME_FIXES[meta.id];
  await mergeSubsets(index);
  await dropDupSets(index);
  await extractJumbos(index);
  const stamped = (v) => (v.s || []).some((x) => x !== '1st-edition') && !(v.t === 'reverse' && v.s.length === 1 && v.s[0] === 'set-logo');
  // tin / blister / box versions (Cosmos, Galaxy, Cracked Ice… holos and metal cards) – part of the
  // "true" master set but not the standard one. Only from 2003 on: older data uses these flags for regular prints.
  const EXTRA_FOILS = new Set(['cosmos', 'galaxy', 'cracked-ice', 'cracked_ice', 'wave', 'league', 'player-reward', 'professor-program']);
  // regular sub-printings; anything else (no e-Reader, misprints, peelable Ditto…) is an error/variation – true master set only
  const REGULAR_SUBS = new Set(['unlimited', 'shadowless', '1999-2000-copyright', '1999-copyright', 'no-rarity']);
  const extra = (v, date) => {
    if (v.std) return false; // TCGplayer sells this as the card's regular printing
    if (v.dup) return true;
    if (v.sub && !REGULAR_SUBS.has(v.sub)) return true;
    // the set logo on reverse holos is the regular reverse only in the EX era; later it's a stamp
    if (v.t === 'reverse' && (v.s || []).join() === 'set-logo' && (date || '') >= '2007') return true;
    return (date || '') >= '2003' && !stamped(v) && (EXTRA_FOILS.has(v.f) || v.t === 'metal');
  };
  for (const meta of index.sets) {
    const file = path.join(OUT, 'sets', `${PREFIX ? meta.id.slice(PREFIX.length) : meta.id}.json`);
    if (!existsSync(file)) continue;
    const set = JSON.parse(await readFile(file, 'utf8'));
    if (!PREFIX) fixImages(set);
    const vs = set.cards.flatMap((c) => c.v);
    for (const v of vs) {
      if (extra(v, set.releaseDate)) v.x = 1;
      else delete v.x;
    }
    // a card always keeps at least one standard printing (a promo that only exists stamped keeps its first one)
    for (const c of set.cards) {
      for (const v of c.v) if (v.std === 2) delete v.std;
      if (c.v.some((v) => v.std || (!stamped(v) && !v.x))) continue;
      const v = c.v.find((x) => !stamped(x) && !x.dup) || c.v.find((x) => !stamped(x)) || c.v.find((x) => !x.z);
      if (!v) continue;
      delete v.x;
      if (stamped(v)) v.std = 2; // 2 = set here, recomputed every build
    }
    // every jumbo is its own card – the Jumbo Cards set shows all of them in the Standard view too
    if (set.id === `${PREFIX}jumbo`) for (const v of vs) if (!v.dup) (delete v.x, stamped(v) && !v.std && (v.std = 2));
    // one spelling per card name in a set ("Jolteon EX" / "Jolteon-EX", "Rocket's" / "Rocket’s" come from different sources)
    const spellKey = (n) => n.toLowerCase().replace(/’/g, "'").replace(/[\s-]+/g, '');
    const spellings = new Map();
    for (const c of set.cards) {
      const k = spellKey(c.name);
      if (!spellings.has(k)) spellings.set(k, new Map());
      const m = spellings.get(k);
      m.set(c.name, (m.get(c.name) || 0) + (c.src ? 1 : 10)); // the card database's own spelling wins
    }
    for (const c of set.cards) {
      const m = spellings.get(spellKey(c.name));
      if (m.size > 1) c.name = [...m].sort((a, b) => b[1] - a[1])[0][0];
    }
    // gold Hyper Rares are sometimes listed twice (plain holo + gold holo) – the plain one is the duplicate
    for (const c of set.cards) {
      const plain = (v) => !stamped(v) && !v.z && !(v.s || []).length;
      if (!c.v.some((v) => v.f === 'gold' && v.t === 'holo' && plain(v))) continue;
      for (const v of c.v) if (v.t === 'holo' && !v.f && plain(v)) (v.x = 1), (v.dup = 1);
    }
    // a Cardmarket price far below TCGplayer's (launch week) isn't trusted – same rule as the site
    const eur = (v) => (v.e != null && !(v.u >= 5 && v.e * EUR_TO_USD < v.u * 0.2) ? v.e : (v.u ?? 0) / EUR_TO_USD);
    const sum = (key) => Math.round(vs.filter((v) => !v.dup).reduce((a, v) => a + (key === 'u' ? v.u ?? (v.e ?? 0) * EUR_TO_USD : eur(v)), 0) * 100) / 100;
    const real = vs.filter((v) => !v.dup); // duplicate listings aren't real printings
    if (NAME_FIXES[set.id]) set.name = NAME_FIXES[set.id];
    Object.assign(set, { total: set.cards.length, variants: real.length, valueUSD: sum('u'), valueEUR: sum('e') });
    await writeFile(file, JSON.stringify(set));
    Object.assign(meta, { total: set.total, variants: set.variants, regular: real.filter((v) => !stamped(v)).length, standard: vs.filter((v) => v.std || (!stamped(v) && !v.x)).length, valueUSD: set.valueUSD, valueEUR: set.valueEUR });
  }
  await writeFile(indexPath, JSON.stringify(index));
}

async function main() {
  await mkdir(path.join(OUT, 'sets'), { recursive: true });
  if (process.argv.includes('--finalize-only')) return finalizeIndex();
  const only = process.argv.slice(2).filter((a) => !a.startsWith('--'));
  if (PREFIX) await loadSpecies();
  const [sets, series] = await Promise.all([get(`${API}/sets`), get(`${API}/series`)]);
  const seriesOrder = Object.fromEntries(series.map((s, i) => [PREFIX + s.id, i]));
  const todo = only.length ? sets.filter((s) => only.includes(s.id)) : sets;

  // Keep previously built sets when doing a partial rebuild.
  const indexPath = path.join(OUT, 'sets.json');
  const prev = existsSync(indexPath) ? JSON.parse(await readFile(indexPath, 'utf8')).sets : [];
  const byId = new Map(prev.map((s) => [s.id, s]));

  let done = 0;
  for (const brief of todo) {
    try {
      const idx = await buildSet(brief, seriesOrder);
      done++;
      if (idx) {
        byId.set(idx.id, idx);
        console.log(`[${done}/${todo.length}] ${idx.id} ${idx.name}: ${idx.total} cards, ${idx.variants} master-set slots`);
      } else {
        byId.delete(PREFIX + brief.id);
        console.log(`[${done}/${todo.length}] ${brief.id} skipped`);
      }
    } catch (e) {
      done++;
      console.error(`[${done}/${todo.length}] ${brief.id} FAILED: ${e.message}`);
    }
  }

  const order = new Map(sets.map((s, i) => [PREFIX + s.id, i]));
  const all = [...byId.values()].sort(
    (a, b) => (a.releaseDate || '9999').localeCompare(b.releaseDate || '9999') || (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0),
  );
  await writeFile(
    indexPath,
    JSON.stringify({ updated: new Date().toISOString(), lang: LANG, source: 'TCGdex (tcgdex.dev)', sets: all }, null, 0),
  );
  console.log(`Wrote ${all.length} sets`);
  // add cards TCGdex is missing from pokemontcg.io (failure here keeps the TCGdex data)
  try {
    if (LANG === 'en') await fillGaps();
  } catch (e) {
    console.error('Filling gaps from pokemontcg.io failed:', e.message);
  }
  // pictures TCGdex doesn't have (pokemontcg.io / TCGplayer / the Japanese print)
  try {
    await fillImages(LANG);
  } catch (e) {
    console.error('Filling images failed:', e.message);
  }
  // stamped / exclusive / missing regular printings from TCGplayer's catalogue
  try {
    if (LANG === 'en') await addStamps();
    if (LANG === 'ja') await completeJapanese();
  } catch (e) {
    console.error('Completing printings from TCGplayer failed:', e.message);
  }
  await finalizeIndex();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
