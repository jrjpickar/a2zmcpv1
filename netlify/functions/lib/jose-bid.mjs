// Writing a bid by talking. Pure functions, no I/O: they turn what the operator says into scope lines, sizes and a price.
//
// The operator's own words are the scope. Nothing here adds work, sizes or prices that were not said. The bid being written is
// { jobId, jobName, title, lines: [{ text, dims }], price, ask, saved: [text] }. saved holds the lines already in the Desk, so a
// later correction replaces them instead of adding a second copy.
export const BID_MS = 30 * 60000;
export const MAX_LINES = 40;
const clean = (value, max = 300) => String(value ?? '').replace(/[–—]/g, '-').replace(/\s+/g, ' ').trim().slice(0, max);
const norm = value => clean(value).toLowerCase();

// ---------- numbers and sizes ----------
const SMALL = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15,
  sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
const WORD = '(?:' + Object.keys(SMALL).sort((a, b) => b.length - a.length).join('|') + '|hundred|thousand)';
const spokenNumber = new RegExp('\\b' + WORD + '(?:[\\s-]+(?:and\\s+)?' + WORD + ')*\\b', 'gi');
// "one hundred thirty six" -> 136. Only used where a unit or a money word follows, so "one wall" stays as said.
function wordsToNumber(text) {
  let total = 0, part = 0;
  for (const word of text.toLowerCase().split(/[\s-]+/)) {
    if (word === 'and') continue;
    if (word === 'hundred') part = (part || 1) * 100;
    else if (word === 'thousand') { total += (part || 1) * 1000; part = 0; }
    else part += SMALL[word];
  }
  return total + part;
}
const digits = text => String(text || '').replace(/[’‘]/g, "'").replace(spokenNumber, (said, at, all) =>
  /^[\s-]*(?:feet|foot|ft|inch(?:es)?|yards?|square|sq|linear|lineal|dollars|bucks|by|x)\b/i.test(all.slice(at + said.length)) ? String(wordsToNumber(said)) : said);

const UNIT = "(?:square\\s+(?:feet|foot|yards?)|sq\\.?\\s*(?:ft|feet|yd)\\.?|sf|lin(?:ear|eal)\\s+(?:feet|foot)|lf|feet|foot|ft\\.?|inch(?:es)?|yards?|')";
const KINDS = { tall: 'height', high: 'height', height: 'height', long: 'length', length: 'length', wide: 'width', width: 'width', thick: 'depth', deep: 'depth', depth: 'depth' };
const SIZE = new RegExp('(\\d[\\d,]*(?:\\.\\d+)?)[\\s-]*(' + UNIT + ')(?![a-z])(?:[\\s-]*(?:in\\s+)?(tall|high|height|long|length|wide|width|thick|deep|depth)\\b)?', 'gi');
const BY = new RegExp('(\\d[\\d,]*(?:\\.\\d+)?)[\\s-]*(' + UNIT + ')?(?:\\s*(?:tall|high|long|wide))?\\s*(?:by|x)\\s*(\\d[\\d,]*(?:\\.\\d+)?)[\\s-]*(' + UNIT + ')(?:\\s*(?:tall|high|long|wide))?', 'i');
const unitOf = unit => /^(?:sq|sf)/i.test(unit) ? (/y/i.test(unit) ? 'sq yd' : 'sq ft') : /^l/i.test(unit) ? 'linear ft' : /^in/i.test(unit) ? 'in' : /^y/i.test(unit) ? 'yd' : 'ft';
const num = value => Number(String(value).replace(/,/g, ''));
const size = ({ n, unit }) => n.toLocaleString('en-US') + ' ' + unit;
const FILLER = /\b(?:it|it's|its|is|about|around|approximately|approx|roughly|and|by|a|an|the|of|that|which|make|with|in|total|so|sorry|no|actually|i|mean|meant|should|be|was|say|ok|okay|yes|yeah)\b|'s\b/gi;

// Sizes said on their own: "Eight feet tall, 100 feet tall." or "136 foot long wall." right after a line about a wall.
// null when the words name other work, so "6 inch concrete slab" becomes its own line.
export function sizesIn(text, about = '') {
  const said = digits(text);
  const dims = {}, extra = [];
  const by = BY.exec(said);
  let rest = said;
  const explicit = [...said.matchAll(SIZE)].filter(m => m[3]).length;
  if (by && explicit < 2) {
    dims.raw = size({ n: num(by[1]), unit: unitOf(by[2] || by[4]) }) + ' x ' + size({ n: num(by[3]), unit: unitOf(by[4]) });
    rest = rest.replace(by[0], ' ');
  }
  rest = rest.replace(SIZE, (_all, n, unit, word) => {
    const value = { n: num(n), unit: unitOf(unit) };
    const kind = word ? KINDS[word.toLowerCase()] : value.unit.startsWith('sq') ? 'area' : value.unit === 'linear ft' ? 'length' : 'size';
    // The same measure twice in one breath is a slip of the tongue, so Jose asks about the second one.
    if (dims[kind] && size(dims[kind]) !== size(value)) extra.push({ kind, value }); else dims[kind] = value;
    return ' ';
  });
  if (!Object.keys(dims).length) return null;
  const known = new Set(norm(about).split(/\W+/).map(word => word.replace(/s$/, '')));
  const left = rest.replace(FILLER, ' ').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean).filter(word => !known.has(word.replace(/s$/, '')));
  return left.length ? null : { dims, extra };
}
const LABEL = { height: 'high', length: 'long', width: 'wide', depth: 'thick' };
export const lineText = line => {
  const d = line.dims || {};
  const sizes = [...['height', 'length', 'width', 'depth'].filter(kind => d[kind]).map(kind => size(d[kind]) + (d[kind].unit === 'linear ft' ? '' : ' ' + LABEL[kind])), ...(d.size ? [size(d.size)] : []), ...(d.raw ? [d.raw] : [])].join(' x ');
  return clean([line.text, sizes, d.area && size(d.area)].filter(Boolean).join(', '), 300);
};

// ---------- price ----------
const MONEY = /(?:\$\s?(\d[\d,]*(?:\.\d+)?)\s?(k|thousand|grand)?|\b(\d[\d,]*(?:\.\d+)?)\s?(k|thousand|grand)\b(?:\s+(?:dollars|bucks))?|\b(\d[\d,]*(?:\.\d+)?)\s?(?:dollars|bucks)\b)/i;
export function bidPrice(text) {
  const said = digits(text).replace(new RegExp('\\b(' + WORD + '(?:[\\s-]+(?:and\\s+)?' + WORD + ')*)\\s+(grand|k)\\b', 'gi'), (_a, words, k) => wordsToNumber(words) + ' ' + k);
  const m = MONEY.exec(said);
  if (m) return { amount: Math.round(num(m[1] || m[3] || m[5]) * (m[2] || m[4] ? 1000 : 1) * 100) / 100, said, match: m[0] };
  const bare = /\b(?:price|total|bid|amount|cost)\s+(?:is|at|of|to|should be|will be|:)\s*(\d[\d,]*(?:\.\d+)?)\s*[.!]?$/i.exec(said);
  return bare ? { amount: num(bare[1]), said, match: bare[0] } : null;
}
export const usd = n => '$' + Number(n).toLocaleString('en-US', { maximumFractionDigits: 2 });

// ---------- what the operator is asking for ----------
const POLITE = "(?:(?:hey|hi|hello|ok(?:ay)?|yes|yeah|yep|nice|great|cool|good|perfect|thanks|thank you|alright|all right|so|now|then|and|also|jose|please|just|well|no|actually|sorry)[,.!\\s]+)*";
const ASK = "(?:(?:(?:can|could|would|will) you|i (?:want|need|would like) you to|i'd like you to|let'?s|i (?:want|need) to|go ahead and|help me)\\s+)?(?:please\\s+|also\\s+|just\\s+)*";
const BID = '(?:bid|bin|proposal|quote|scope(?: of work)?)';
const other = /\b(?:change[- ]?orders?|c\.?o\.?s?\s*#?\d|e-?mails?|inbox|texts?|sms|slack|dispatch|cost ?sheets?|takeoffs?)\b/i;
const VERBS = "demolish|demolition of|demo|remove|removal of|saw ?cut|cut|break|haul|dispose|off-?haul|load|strip|clear|grade|excavate|dig|trench|backfill|protect|cap|furnish|provide|supply|install|clean|abate|salvage|jack ?hammer|chip|core|drill|scrape|grind|tear (?:out|down)|take (?:out|down)|knock (?:out|down)|pull (?:out|down)|shore|patch|disconnect|relocate|exclude|excludes|include|includes";
const startsWork = new RegExp('^\\s*' + POLITE + ASK + '(?:' + VERBS + ')\\b', 'i');
const startBid = new RegExp('^\\s*' + POLITE + ASK + "(?:write|draft|type up|fill (?:out|in)|do|(?:go\\s+)?back to|continue)\\b[^.?!]{0,30}?\\b(?:bid|proposal|quote)\\b", 'i');
// "Write the bid for me" opens or reopens a bid. It is never a line of scope.
const bareStart = new RegExp('^\\s*' + POLITE + ASK + "(?:write|draft|type up|fill (?:out|in)|do|(?:go\\s+)?back to|continue)(?:\\s+(?:up|out|me|us|on|with|the|a|an|this|that|my|our|new|whole|pdf|demo|demolition))*\\s+(?:bid|proposal|quote)\\b(?!\\s+(?:as|to say|that says)\\b)", 'i');
const inBid = new RegExp('^\\s*' + POLITE + '(?:in|on|to|for|under)\\s+(?:the|this|that|my|our)?\\s*(?:\\w+\\s+)?' + BID + '\\b[,:]?\\s+', 'i');
const toBid = new RegExp('\\s+(?:in|into|to|on|under)\\s+(?:the|this|that|my|our)\\s+(?:\\w+\\s+)?' + BID + '\\s*[.!]*$', 'i');
const WRITE_IT = /^(?:write|put|add|say|type|include|note|list|enter)\s+(?:down\s+|in\s+)?(?:(?:it|that|this)\s+(?:as|to say|like)\s+|(?:that|it)\s+says?\s+|(?:it|that|this|the following|line)\b[:,]?\s*)?/i;
const REPLACE = new RegExp('^\\s*' + POLITE + ASK + "(?:(?:write|put|say|word|phrase|list)\\s+(?:it|that|this)\\s+as|(?:change|switch|make|fix)\\s+(?:it|that|this|the last (?:line|one))\\s+(?:to(?: say)?|say)|it should (?:say|be))\\s+([\\s\\S]+)$", 'i');
const EDIT = new RegExp('^\\s*' + POLITE + ASK + '(?:change|replace|fix)\\s+(?:line|number|item)\\s*#?\\s*(\\d+)\\s+(?:to|with)\\s+([\\s\\S]+)$', 'i');
const DROP = new RegExp('^\\s*' + POLITE + ASK + '(?:delete|remove|scratch|drop|take (?:out|off)|erase)\\s+(?:(?:(?:the|that)\\s+)?(last)(?:\\s+(?:line|one|item))?|(?:line|number|item)\\s*#?\\s*(\\d+)|(that)(?:\\s+(?:line|one))?)\\s*[.!]*$', 'i');
const TITLE = new RegExp('^\\s*' + POLITE + ASK + '(?:(?:call|title|name)\\s+(?:the\\s+)?(?:scope|bid|it|this)|(?:the\\s+)?(?:scope\\s+)?title\\s+(?:is|should be))\\s+([\\s\\S]+)$', 'i');
const READ = /\b(?:read|show|give|tell)\b[^.?!]*\b(?:back|bid|so far|what you have)\b|\bwhat(?:'s| is| do we have| does)\b[^.?!]*\b(?:in the bid|bid say|so far)\b/i;
export const YES = /^\s*(?:(?:ok(?:ay)?|yes|yeah|yep|yup|sure|correct|right|please|perfect|great|good|nice)[,.\s]*)+$/i;
const NO = /^\s*(?:no|nope|nah)[\s.!]*$/i;
export const BID_SAVE = /^\s*(?:(?:ok(?:ay)?|yeah|yes|yep|yup|sure|please|perfect|great|good|nice|alright|now|jose|and)[,.\s]+)*(?:confirm(?:ed)?|save(?: (?:it|that|this|the bid|the proposal))?(?: (?:in|to) the (?:desk|estimating desk|job))?|do it|go ahead|(?:that|it|this)? ?(?:looks|sounds) (?:good|right|great)|that'?s (?:it|all|right|good|everything)|that works|approved?|done|(?:i'?m|we'?re) (?:done|good)|(?:write|create|submit|put) it(?: in(?:to)? the (?:desk|estimating desk|bid))?|yes|yeah|yep|yup|perfect)(?:[,\s]+(?:please|jose|now|thanks|thank you|for me|save it|go ahead))*[\s.!]*$/i;
export const BID_CANCEL = /^\s*(?:(?:ok(?:ay)?|no|jose|please)[,\s]+)*(?:cancel|never ?mind|stop|forget (?:it|that|the bid)|scrap (?:it|that|the bid)|start over|don'?t save(?: it)?)(?:\s+(?:it|that|the bid))?[\s.!]*$/i;
const questionWord = /^\s*(?:(?:hey|hi|ok(?:ay)?|jose)[,\s]+)*(?:how|what|which|when|why|who|where|did|does|is|are|were|was|show|list|count)\b/i;

export const isBidStart = text => startBid.test(text) && !other.test(text) && !questionWord.test(text);
const fresh = (state, now) => state?.joseIntent === 'bid' && Number(state.joseAt) > now - BID_MS;
export const inBidMode = (state, now = Date.now()) => fresh(state, now) && Boolean(state.jobId) && !state.joseNeedsJob;

// Words that belong to the bid being written. Anything else (another job, a question, a new request) goes its normal way.
export function isBidTalk(text, state, now = Date.now()) {
  if (!inBidMode(state, now)) return false;
  const t = String(text || '').trim(), bid = state.joseBid;
  if (!t) return false;
  if (READ.test(t) && !other.test(t)) return Boolean(bid?.lines?.length);
  if (questionWord.test(t) || bareStart.test(t)) return false;
  if (inBid.test(t) || toBid.test(t) || EDIT.test(t) || DROP.test(t) || TITLE.test(t) || startsWork.test(t)) return true;
  if (sizesIn(t, bid?.lines?.at(-1)?.text)) return true;
  if (other.test(t) || /\b(?:generate|regenerate|estimate)\b/i.test(t)) return false;
  if (REPLACE.test(t)) return true;
  if (bid?.ask && (YES.test(t) || NO.test(t) || /^\W*(?:the\s+)?(?:length|long|width|wide)\b/i.test(t))) return true;
  if (BID_SAVE.test(t) && (YES.test(t) || bid?.lines?.length)) return true;
  if (/\b(?:price|total|bid|amount)\b/i.test(t) || t.length < 40) { if (bidPrice(t)) return true; }
  return new RegExp('^\\s*' + POLITE + ASK + '(?:add|write|put|include|type|note)\\b', 'i').test(t) && !/\b(?:leads?|opportunit(?:y|ies)|tasks?|notes? to)\b/i.test(t);
}

const cap = text => text.charAt(0).toUpperCase() + text.slice(1);
const trimLine = text => clean(text.replace(/^["“']+|["”']+$/g, '').replace(/^[\s,:;-]+|[\s,:;.!-]+$/g, ''));
// The scope inside a sentence: "In the bid, I want you to write demolish exterior wall" -> "Demolish exterior wall".
function workIn(text) {
  let t = text.replace(inBid, '').replace(toBid, '');
  t = t.replace(new RegExp('^\\s*' + POLITE + ASK, 'i'), '');
  t = t.replace(WRITE_IT, '').replace(/^to\s+/i, '');
  return trimLine(t).replace(/^demo\b(?!l)/i, 'Demolish');
}
const pieces = text => text.split(/\r?\n|;|(?<=[a-z)][.!])\s+(?=[A-Z])/).map(part => part.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '').trim()).filter(Boolean);

// "write a bid for 9 Elm Ave to demolish the exterior wall for $12,000": the work said in the same breath.
export function openingWork(text, address = '') {
  const t = address ? text.replace(address, ' ') : text;
  const m = new RegExp('(?:\\bto\\s+|:\\s*|[,.]\\s*|\\bfor\\s+)((?:' + VERBS + ')\\b[\\s\\S]*)$', 'i').exec(t.replace(new RegExp('^[^.?!:]{0,60}?\\b(?:bid|proposal|quote)\\b', 'i'), ' '));
  return m ? m[1].trim() : '';
}

// Applies one turn. Returns { bid, note, read, changed }. The bid passed in is not modified.
export function applyBidTalk(text, before) {
  const bid = { title: '', price: 0, ask: null, saved: [], ...before, lines: (before?.lines || []).map(line => ({ ...line, dims: { ...line.dims } })) };
  const t = String(text || '').trim(), last = bid.lines.at(-1);
  const done = (changed, note = '') => ({ bid, changed, note });
  if (READ.test(t) && !other.test(t)) return { bid, changed: false, read: true, note: '' };
  const ask = bid.ask;
  if (ask && last) {
    if (NO.test(t)) { bid.ask = null; return done(true, 'Okay, I left ' + size(ask.value) + ' out.'); }
    const wide = /^\W*(?:the\s+)?(?:width|wide)\b/i.test(t);
    if (YES.test(t) || wide || /^\W*(?:yes[,\s]+)?(?:it'?s\s+|that'?s\s+)?(?:the\s+)?(?:length|long)\b/i.test(t)) {
      last.dims[wide ? 'width' : 'length'] = ask.value; bid.ask = null;
      return done(true);
    }
  }
  const drop = DROP.exec(t);
  if (drop) {
    const at = drop[2] ? Number(drop[2]) - 1 : bid.lines.length - 1;
    if (!bid.lines[at]) return done(false, "I don't have that line.");
    bid.lines.splice(at, 1); bid.ask = null;
    return done(true);
  }
  const title = TITLE.exec(t)?.[1];
  if (title && bid.saved.length) return done(false, 'That scope is already saved, so rename it in the Desk.');
  if (title) { bid.title = clean(cap(trimLine(title)), 200); return done(true); }
  const edit = EDIT.exec(t);
  if (edit) {
    const at = Number(edit[1]) - 1;
    if (!bid.lines[at]) return done(false, "I don't have a line " + edit[1] + '.');
    bid.lines[at] = { text: cap(trimLine(edit[2])), dims: {} };
    return done(true);
  }
  // Sizes for the line just said.
  const bare = t.replace(inBid, '').replace(toBid, '');
  const sizes = last && sizesIn(bare, last.text);
  if (sizes) {
    Object.assign(last.dims, sizes.dims);
    if (sizes.dims.raw) for (const kind of ['height', 'length', 'width', 'size']) delete last.dims[kind];
    else if (Object.keys(sizes.dims).some(kind => kind !== 'area')) delete last.dims.raw;
    const odd = sizes.extra[0];
    bid.ask = odd ? { value: odd.value, kind: odd.kind } : null;
    return done(true, odd ? 'I heard two ' + { height: 'heights', length: 'lengths', width: 'widths' }[odd.kind] + '.' : '');
  }
  // Price, alone or at the end of a line.
  const money = bidPrice(bare);
  let work = bare;
  if (money) {
    bid.price = money.amount;
    work = money.said.replace(new RegExp('[,\\s]*(?:\\b(?:for|at|and|with|the|a|price|total|bid|amount|cost|is|of|to|set|make|it|should be|will be|put|use|around|about)\\s+)*' + money.match.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?:\\s+(?:total|flat|even|for (?:the|this) (?:bid|job)))?', 'i'), ' ');
    if (!new RegExp('\\b(?:' + VERBS + ')\\b', 'i').test(work)) return done(true);
  }
  const reword = REPLACE.exec(work)?.[1];
  if (reword && last) {
    const said = trimLine(reword);
    // "write it as demolish" is about the verb: swap it in the last line and keep the rest.
    if (/^\S+$/.test(said)) {
      const verb = new RegExp('^(?:' + VERBS + ')\\b', 'i');
      last.text = verb.test(last.text) ? last.text.replace(verb, cap(said)) : cap(said) + ' ' + last.text.charAt(0).toLowerCase() + last.text.slice(1);
    } else bid.lines[bid.lines.length - 1] = { text: cap(said), dims: last.dims };
    return done(true);
  }
  let added = 0;
  for (const piece of pieces(work)) {
    const line = workIn(piece);
    if (!line || new RegExp('^(?:it|that|this|' + BID + ')$', 'i').test(line)) continue;
    const about = bid.lines.at(-1);
    const more = added && about ? sizesIn(line, about.text) : null;
    if (more) { Object.assign(about.dims, more.dims); continue; }
    if (bid.lines.length >= MAX_LINES) return done(added > 0, 'That is the most lines I can hold. Save this and add the rest in the Desk.');
    if (!bid.lines.some(have => norm(have.text) === norm(line))) bid.lines.push({ text: cap(line), dims: {} });
    added++;
  }
  if (added) bid.ask = null;
  return done(added > 0 || Boolean(money));
}

// What goes to the Desk. null when there is nothing new to save.
export function bidArgs(bid) {
  const now = bid.lines.map(lineText), gone = (bid.saved || []).filter(line => !now.some(have => norm(have) === norm(line)));
  const args = { jobId: bid.jobId, ...(bid.title ? { title: bid.title } : {}), lines: now.join('\n'), ...(bid.price ? { price: String(bid.price) } : {}), ...(gone.length ? { replaces: gone.join('\n') } : {}) };
  return now.length || bid.price || gone.length ? args : null;
}

// The bid read back. rows: the whole scope as the Desk would hold it, so lines an estimator wrote are heard too.
export function bidReadback(bid, { preview = null, voice = false, note = '' } = {}) {
  const rows = preview?.lines?.length ? preview.lines : bid.lines.map(lineText);
  const price = preview?.price || (bid.price ? usd(bid.price) : '');
  const list = voice ? rows.length > 3 ? rows.length + ' lines, the last is: ' + (bid.lines.length ? lineText(bid.lines.at(-1)) : rows.at(-1)) : rows.join('. ') : '\n' + rows.map((row, i) => (i + 1) + '. ' + row).join('\n');
  const question = bid.ask ? 'Is ' + size(bid.ask.value) + ' the length?'
    : price ? 'Say save it, or keep going.' : 'Add more, give me a price, or say save it.';
  return [note, 'Bid for ' + (preview?.jobName || bid.jobName || 'this job') + ': ' + (rows.length ? list : 'no scope yet') + (voice ? '.' : '\n') + (price ? ' Price ' + price + '.' : ' No price yet.'), question]
    .filter(Boolean).join(' ').replace(/\n /g, '\n').replace(/\.\./g, '.');
}
