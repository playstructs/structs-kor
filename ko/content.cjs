// Checks the Korean for webapp's keyed copy and its Journal, which are not
// translated in place like the rest (strings/) but stand beside the English:
//
//   copy/<catalogue>.json              Korean for js/i18n/en/<catalogue>.js, by key
//   public/data/journal/ko/*.json   Korean for public/data/journal/en/*.json
//
// sources.json records the English each was translated from (the copy's text,
// the Journal file's hash), so a change upstream is reported as stale:
//
//   node ko/content.cjs --record    record the English of what is translated now
//
// audit.cjs runs check() with the rest of its report.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {UPSTREAM_SRC} = require('./translate.cjs');

const COPY_EN = path.join(UPSTREAM_SRC, 'js/i18n/en');
const COPY_ES = path.join(__dirname, 'copy');
const JOURNAL_EN = path.join(UPSTREAM_SRC, 'public/data/journal/en');
const JOURNAL_ES = path.join(__dirname, 'public/data/journal/ko');
const SOURCES = path.join(__dirname, 'sources.json');
// The guild's words in a translation, filled in at build time.
const GUILD_WORDS = /(?!)/g;
// Characters beyond ASCII that the page's fonts have; null when any will do.
const CHAR_OK = null;

const sha256 = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const readJson = file => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
};

/** An English catalogue: `export default {...}`, read without a bundler. */
function readCatalogue(file) {
  const code = fs.readFileSync(file, 'utf8').replace(/^\s*export\s+default\s+/m, 'module.exports = ');
  const sandbox = {module: {exports: {}}};
  vm.runInNewContext(code, sandbox, {filename: file});
  return sandbox.module.exports;
}

function catalogues() {
  return fs.readdirSync(COPY_EN).filter(file => file.endsWith('.js')).map(file => {
    const name = file.replace(/\.js$/, '');
    const esFile = path.join(COPY_ES, `${name}.json`);
    return {
      name,
      en: readCatalogue(path.join(COPY_EN, file)),
      esFile,
      es: fs.existsSync(esFile) ? JSON.parse(fs.readFileSync(esFile, 'utf8')) : null,
    };
  });
}

function journalFiles() {
  return fs.readdirSync(JOURNAL_EN).filter(file => file.endsWith('.json')).sort();
}

function readSources() {
  return fs.existsSync(SOURCES) ? JSON.parse(fs.readFileSync(SOURCES, 'utf8')) : {copy: {}, journal: {}};
}

// ---- What a translation must carry over ----

const multiset = values => [...values].sort().join('\u0000');
/** RichText markup: {var} and {icon:…}, **…**, [[…]] (js/util/RichText.js). */
const tokens = text => multiset([
  ...[...text.matchAll(/{[^{}]*}/g)].map(([token]) => token),
  ...Array(text.split('**').length - 1).fill('**'),
  ...Array(text.split('[[').length - 1).fill('[['),
  // [[term|tip]]: a tooltip where the English has one (its tip is plain text).
  ...[...text.matchAll(/\[\[[^\]|]*\|/g)].map(() => '[[|'),
  ...Array(text.split(']]').length - 1).fill(']]'),
  ...Array(text.split('\n\n').length - 1).fill('¶'),
]);
const guildWords = text => text.replace(GUILD_WORDS, '');
const undrawn = (from, to) => CHAR_OK && [...guildWords(to)].find(char => char > '~' && !CHAR_OK(char) && !from.includes(char));
/** Spanish left English: the same text, with words in it. */
const sameAsEnglish = (from, to) => from === to && /[A-Za-z]{3,}/.test(from.replace(/{[^{}]*}/g, ''));

function textProblem(from, to, {allowSame = false} = {}) {
  if (typeof to !== 'string') return 'not a string';
  if (from !== '' && to === '') return 'empty';
  if (tokens(from) !== tokens(guildWords(to))) return 'markup differs ({…}, **, [[ ]], blank lines)';
  const char = undrawn(from, to);
  if (char) return `${char} is not in the page's fonts`;
  if (!allowSame && sameAsEnglish(from, to)) return 'still English';
  return null;
}

// ---- Journal ----

const TEXT_FIELDS = new Set(['text', 'alt', 'title']);

/** Every non-text value of a Journal file, in order, which Spanish must keep. */
function shape(value, at = '') {
  if (Array.isArray(value)) return value.flatMap((item, index) => shape(item, `${at}[${index}]`));
  if (value && typeof value === 'object') {
    return Object.keys(value).sort().flatMap(key => TEXT_FIELDS.has(key) && typeof value[key] === 'string'
      ? [`${at}.${key}:text`]
      : shape(value[key], `${at}.${key}`));
  }
  return [`${at}=${JSON.stringify(value)}`];
}

/** [where, english, spanish] for each text field, paired by position. */
function texts(en, es, at = '') {
  if (Array.isArray(en)) return en.flatMap((item, index) => texts(item, es?.[index], `${at}[${index}]`));
  if (en && typeof en === 'object') {
    return Object.keys(en).flatMap(key => TEXT_FIELDS.has(key) && typeof en[key] === 'string'
      ? [[`${at}.${key}`, en[key], es?.[key]]]
      : texts(en[key], es?.[key], `${at}.${key}`));
  }
  return [];
}

/** index.json: its list titles and every entry's title are text; the ids are not. */
function indexTexts(en, es) {
  const pairs = [];
  for (const [list, sections] of Object.entries(en.lists ?? {})) {
    sections.forEach((section, index) => pairs.push([`lists.${list}[${index}].title`, section.title, es.lists?.[list]?.[index]?.title]));
  }
  for (const [id, title] of Object.entries(en.titles ?? {})) {
    pairs.push([`titles.${id}`, title, es.titles?.[id]]);
  }
  return pairs;
}

function indexShape(index) {
  return JSON.stringify({
    lists: Object.fromEntries(Object.entries(index.lists ?? {}).map(([list, sections]) => [list, sections.map(section => section.ids)])),
    titles: Object.keys(index.titles ?? {}).sort(),
  });
}

/**
 * @param {Set<string>} keep English kept on purpose (keep.json)
 * @return {{stale: object[], untranslated: object[], orphans: string[], mismatches: object[]}}
 */
function check(keep = new Set()) {
  const report = {stale: [], untranslated: [], orphans: [], mismatches: []};
  const sources = readSources();

  for (const {name, en, esFile, es} of catalogues()) {
    const file = `js/i18n/en/${name}.js`;
    if (!es) {
      report.untranslated.push({file, line: 0, text: `no ko/copy/${name}.json`});
      continue;
    }
    for (const [key, english] of Object.entries(en)) {
      // Copy still being written upstream is empty, and its lines are skipped.
      if (english === '') continue;
      if (!(key in es)) {
        report.untranslated.push({file, line: 0, text: `${key}: ${english}`});
        continue;
      }
      const problem = textProblem(english, es[key], {allowSame: keep.has(english)});
      if (problem) report.mismatches.push({file, text: key, problem});
      const recorded = sources.copy?.[key];
      if (recorded !== undefined && recorded !== english) {
        report.stale.push({file, text: `${key}: English changed to ${JSON.stringify(english)}`});
      }
    }
    for (const key of Object.keys(es)) {
      if (!(key in en)) report.stale.push({file, text: `${key}: no longer in upstream copy (ko/copy/${name}.json)`});
    }
    void esFile;
  }

  const enFiles = journalFiles();
  for (const name of enFiles) {
    const file = `public/data/journal/en/${name}`;
    const esFile = path.join(JOURNAL_ES, name);
    if (!fs.existsSync(esFile)) {
      report.untranslated.push({file, line: 0, text: `no ko/public/data/journal/ko/${name}`});
      continue;
    }
    const en = JSON.parse(fs.readFileSync(path.join(JOURNAL_EN, name), 'utf8'));
    let es;
    try {
      es = JSON.parse(fs.readFileSync(esFile, 'utf8'));
    } catch (error) {
      report.mismatches.push({file, text: name, problem: `not JSON: ${error.message}`});
      continue;
    }
    const isIndex = name === 'index.json';
    if (isIndex ? indexShape(en) !== indexShape(es) : multiset(shape(en)) !== multiset(shape(es))) {
      report.mismatches.push({file, text: name, problem: 'ids, blocks, icons or sizes differ from the English'});
    }
    for (const [where, english, spanish] of isIndex ? indexTexts(en, es) : texts(en, es)) {
      const problem = textProblem(english, spanish ?? '', {allowSame: keep.has(english)});
      if (problem) report.mismatches.push({file, text: `${name} ${where}`, problem});
    }
    // As in the English, an entry's title is its title in index.json.
    const index = isIndex ? null : readJson(path.join(JOURNAL_ES, 'index.json'));
    if (index?.titles && es.title !== index.titles[es.id]) {
      report.mismatches.push({file, text: name, problem: `title ${JSON.stringify(es.title)} differs from index.json's ${JSON.stringify(index.titles[es.id])}`});
    }
    const recorded = sources.journal?.[name];
    if (recorded !== undefined && recorded !== sha256(path.join(JOURNAL_EN, name))) {
      report.stale.push({file, text: `the English changed upstream: update ko/public/data/journal/ko/${name}`});
    }
  }
  if (fs.existsSync(JOURNAL_ES)) {
    for (const name of fs.readdirSync(JOURNAL_ES)) {
      if (!enFiles.includes(name)) report.orphans.push(`public/data/journal/ko/${name}`);
    }
  }
  return report;
}

/** Records the English of everything translated now, as the base for stale reports. */
function record() {
  const sources = {copy: {}, journal: {}};
  for (const {en, es} of catalogues()) {
    for (const key of Object.keys(es ?? {})) {
      if (key in en) sources.copy[key] = en[key];
    }
  }
  for (const name of journalFiles()) {
    if (fs.existsSync(path.join(JOURNAL_ES, name))) sources.journal[name] = sha256(path.join(JOURNAL_EN, name));
  }
  fs.writeFileSync(SOURCES, JSON.stringify(sources, null, 2) + '\n');
  console.log(`recorded ${Object.keys(sources.copy).length} copy keys and ${Object.keys(sources.journal).length} Journal files`);
}

module.exports = {check, record};

if (require.main === module) {
  if (process.argv.includes('--record')) {
    record();
  } else {
    const report = check();
    for (const {file, text} of report.stale) console.log(`stale        ${file}: ${text}`);
    for (const file of report.orphans) console.log(`orphan       ko/${file}`);
    for (const {file, text, problem} of report.mismatches) console.log(`mismatch     ${file}: ${problem}: ${text}`);
    for (const {file, text} of report.untranslated) console.log(`untranslated ${file}: ${text}`);
    console.log(`\n${report.stale.length} stale, ${report.orphans.length} orphaned, ${report.mismatches.length} mismatched, ${report.untranslated.length} untranslated`);
  }
}
