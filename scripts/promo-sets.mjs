#!/usr/bin/env node
// Which Black Star promos came out with which set, from Bulbapedia's promo lists (each card lists the
// product it came in, e.g. "Delta Reign Elite Trainer Box"). Writes data/promo-sets.json:
//   { "<main set id>": ["<promo card id>", …] }
// Run:  node scripts/promo-sets.mjs [--from=<dir with saved .wiki pages>]
// If Bulbapedia can't be reached the previous data/promo-sets.json is kept, page by page.

import { readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA = path.join(ROOT, 'data');
const FROM = (process.argv.find((a) => a.startsWith('--from=')) || '').slice(7);
const UA = 'PokeVault card tracker data build (static site; weekly)';

// our promo set -> Bulbapedia page, and the era whose sets its promos belong to
const PAGES = [
  { set: 'mep', page: 'MEP Black Star Promos (TCG)', series: 'me' },
  { set: 'svp', page: 'SVP Black Star Promos (TCG)', series: 'sv' },
  { set: 'swshp', page: 'SWSH Black Star Promos (TCG)', series: 'swsh' },
  { set: 'smp', page: 'SM Black Star Promos (TCG)', series: 'sm' },
  { set: 'xyp', page: 'XY Black Star Promos (TCG)', series: 'xy' },
  { set: 'bwp', page: 'BW Black Star Promos (TCG)', series: 'bw' },
  { set: 'hgssp', page: 'HGSS Black Star Promos (TCG)', series: 'hgss' },
  { set: 'dpp', page: 'DP Black Star Promos (TCG)', series: 'dp' },
];
// subsets, kits and other promo groups are never a promo's "home" set
const NOT_HOME = /promo|energ|trainer kit|mcdonald|gallery|shiny vault|classic collection|jumbo|futsal|my first battle/i;

// products that belong to the set they're named after
const SET_PRODUCT = /blister|elite trainer box|build (&|and) battle|prerelease|booster|launch|league|sleeved|checklane|marketing kit|collector'?s? tin/i;
const bare = (s) => norm(s).replace(/and/g, '');
const norm = (s) => String(s).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/&/g, 'and').replace(/[^a-z0-9]/g, '');
const numKey = (n) => String(n).trim().toUpperCase().replace(/^([A-Z]*)0+(?=\d)/, '$1');

async function wikitext(page) {
  if (FROM) {
    const f = path.join(FROM, page.split(' ')[0] + '.wiki');
    return existsSync(f) ? readFile(f, 'utf8') : null;
  }
  const url = `https://bulbapedia.bulbagarden.net/w/api.php?action=parse&format=json&prop=wikitext&page=${encodeURIComponent(page)}`;
  const r = await fetch(url, { headers: { 'User-Agent': UA } });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return (await r.json()).parse?.wikitext?.['*'] || null;
}

/** split a template's inside on top-level "|" (not inside {{ }} or [[ ]]) */
function splitArgs(s) {
  const out = [];
  let depth = 0, cur = '';
  for (let i = 0; i < s.length; i++) {
    const two = s.slice(i, i + 2);
    if (two === '{{' || two === '[[') ((depth++), (cur += two), i++);
    else if (two === '}}' || two === ']]') ((depth--), (cur += two), i++);
    else if (s[i] === '|' && depth === 0) ((out.push(cur)), (cur = ''));
    else cur += s[i];
  }
  out.push(cur);
  return out;
}
/** wiki markup -> plain text: {{TCG|X}} -> X, {{TCGMerch|…|X}} -> X, [[A|B]] -> B */
function plain(s) {
  let t = s.replace(/<!--[\s\S]*?-->/g, '').replace(/<br\s*\/?>/gi, '\n');
  for (let i = 0; i < 10 && /\{\{[^{}]*\}\}/.test(t); i++)
    t = t.replace(/\{\{([^{}]*)\}\}/g, (_, inner) => {
      const a = inner.split('|');
      return /^TCG ID$/i.test(a[0].trim()) ? '' : a.length > 1 ? a[a.length - 1] : '';
    });
  return t.replace(/\[\[(?:[^\]|]*\|)?([^\]]*)\]\]/g, '$1').replace(/<[^>]+>/g, '').replace(/'''?/g, '');
}
/** card number -> release text, for every entry in a promo list page */
function entries(wiki) {
  const out = [];
  let at = 0;
  const re = /\{\{Setlist\/(nm)?entry\|/g;
  let m;
  while ((m = re.exec(wiki))) {
    at = m.index;
    let depth = 0, end = at;
    for (; end < wiki.length; end++) {
      if (wiki.startsWith('{{', end)) ((depth++), end++);
      else if (wiki.startsWith('}}', end)) {
        depth--;
        end++;
        if (!depth) break;
      }
    }
    const args = splitArgs(wiki.slice(at + 2, end - 1));
    re.lastIndex = end;
    // Setlist/entry|number|rarity|name|type|||release ; the older pages' Setlist/nmentry has no rarity column
    const col = m[1] ? 6 : 7;
    const named = args.find((a) => a.startsWith(col + '='));
    const release = named ? named.slice(String(col).length + 1) : args[col];
    if (args[1] && release) out.push({ n: args[1].trim(), release: plain(release) });
  }
  return out;
}

async function main() {
  const index = JSON.parse(await readFile(path.join(DATA, 'sets.json'), 'utf8')).sets;
  const outPath = path.join(DATA, 'promo-sets.json');
  const prev = existsSync(outPath) ? JSON.parse(await readFile(outPath, 'utf8')) : {};
  const result = {};
  const keepPrev = (promoSet) => {
    for (const [home, ids] of Object.entries(prev)) for (const id of ids) if (id.startsWith(promoSet + '-')) (result[home] ||= []).push(id);
  };
  for (const { set, page, series } of PAGES) {
    const file = path.join(DATA, 'sets', `${set}.json`);
    if (!existsSync(file)) continue;
    let wiki;
    try {
      wiki = await wikitext(page);
    } catch (e) {
      console.log(`${set}: Bulbapedia unavailable (${e.message}) – keeping the previous list`);
      keepPrev(set);
      continue;
    }
    if (!wiki) {
      keepPrev(set);
      continue;
    }
    const promos = JSON.parse(await readFile(file, 'utf8')).cards;
    const byNum = new Map(promos.map((c) => [numKey(c.n), c]));
    // the era's sets, longest names first so "Phantasmal Flames" wins over a shorter name inside it
    const eraName = index.find((s) => s.series === series)?.seriesName;
    const homes = index
      .filter((s) => s.series === series && s.id !== set && !NOT_HOME.test(s.name))
      .map((s) => ({ id: s.id, name: s.name, key: norm(s.name), era: bare(s.name) === bare(eraName || '') }))
      .sort((a, b) => b.key.length - a.key.length);
    let placed = 0, total = 0;
    const unplaced = [];
    for (const e of entries(wiki)) {
      const card = byNum.get(numKey(e.n));
      if (!card) continue;
      total++;
      // the first product line is the card's own release; later lines are re-releases (other products, languages)
      const line = e.release.split('\n').find((l) => l.trim()) || '';
      const t = norm(line);
      const home = homes.find((h) => {
        // short names ("XY") must stand as a whole word, or "Galaxy" would match
        const named = h.key.length >= 5 ? t.includes(h.key) : new RegExp(`(^|[^a-z0-9])${h.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9]|$)`, 'i').test(line);
        if (!named) return false;
        // a base set shares the era's name ("Sword & Shield Ultra-Premium Collection" is an era product, not the set's)
        return h.era === false || SET_PRODUCT.test(line);
      });
      if (!home) {
        unplaced.push(`${e.n} ${card.name}`);
        continue;
      }
      (result[home.id] ||= []).push(card.id);
      placed++;
    }
    console.log(`${set}: ${placed}/${total} promos placed in a set${unplaced.length ? ` (not tied to a set: ${unplaced.slice(0, 8).join(', ')}${unplaced.length > 8 ? ' …' : ''})` : ''}`);
    await new Promise((r) => setTimeout(r, 1000)); // be gentle with Bulbapedia
  }
  for (const ids of Object.values(result)) ids.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  await writeFile(outPath, JSON.stringify(result));
  console.log(`Wrote promos for ${Object.keys(result).length} sets`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
