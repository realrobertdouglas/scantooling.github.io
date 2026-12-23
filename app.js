// The page: buttons, the grid of pages, and the words on screen.
//
// What lives where:
//   scanner.js  talks to the iX500 over USB
//   worker.js   cleans pages, draws them in a look, and writes the PDF, off to one side
//   pages.js    the list of pages and the words about it (tested)

import * as P from './pages.js';
import { Scanner } from './scanner.js';

const el = (id) => document.getElementById(id);

// A browser lets a page reach a scanner only over https (or on localhost),
// so a visit over plain http moves to the https address.
if (!window.isSecureContext && location.protocol === 'http:') {
  location.replace(location.href.replace(/^http:/, 'https:'));
}

// ---- choices, kept between visits -------------------------------------------

const DEFAULTS = {
  paper: 'letter', dpi: 300, bothSides: true, blanks: true, straighten: true, startLook: 'clean', buttonScans: true,
  seeLeftOut: true,
};
const settings = { ...DEFAULTS };
try {
  const stored = JSON.parse(localStorage.getItem('scantooling.settings') || '{}');
  Object.assign(settings, stored, { startLook: P.startLook(stored) });
  delete settings.whiten; // the switch that Clean and Scanned replaced
} catch {
  // Choices that cannot be read are left at their defaults.
}
const keep = () => localStorage.setItem('scantooling.settings', JSON.stringify(settings));

// ---- what the page holds ----------------------------------------------------

const state = {
  list: [],          // every page, in order; see pages.js
  seeLeftOut: settings.seeLeftOut, // blank and removed faces are drawn beside their sheet, dimmed
  scanning: false,
  stopAsked: false,
  saved: true,       // the kept pages are all in a file somewhere
  seq: 0,
  nextId: 0,
  undo: null,        // the list as it was before New document
  sensors: null,     // the scanner's last answer about paper and cover
  viewing: null,     // id of the page open in the big view
  changingAll: false, // every kept page is being drawn again in one look
};

let bytes = null;    // bytes.json
let scanner = null;
let quietUntil = 0;  // the scanner's button is not listened to before this

// ---- the workers ------------------------------------------------------------

class Pool {
  constructor(size) {
    this.jobs = new Map();
    this.id = 0;
    this.turn = 0;
    this.busy = 0;
    this.waiting = [];
    this.workers = Array.from({ length: size }, () => {
      const worker = new Worker('worker.js');
      worker.onmessage = ({ data }) => this.done(data);
      return worker;
    });
  }

  run(message, transfer = []) {
    const id = ++this.id;
    const worker = this.workers[this.turn++ % this.workers.length];
    this.busy += 1;
    return new Promise((ok, fail) => {
      this.jobs.set(id, { ok, fail });
      worker.postMessage({ ...message, id }, transfer);
    });
  }

  done({ id, error, ...result }) {
    const job = this.jobs.get(id);
    this.jobs.delete(id);
    this.busy -= 1;
    this.waiting.splice(0).forEach((wake) => wake());
    if (!job) return;
    if (error) job.fail(new Error(error));
    else job.ok(result);
  }

  /// Wait until fewer than `most` jobs are running.
  async room(most) {
    while (this.busy >= most) await new Promise((wake) => this.waiting.push(wake));
  }

  idle() {
    return this.room(1);
  }
}

const cores = navigator.hardwareConcurrency || 2;
const pool = new Pool(Math.max(1, Math.min(3, cores - 1)));

// ---- words on screen --------------------------------------------------------

function say(words, kind = '') {
  el('state-words').textContent = words;
  el('state').className = kind;
  el('undo').hidden = true;
}

const sheets = (n) => (n === 1 ? '1 sheet' : `${n} sheets`);
const pages = (n) => (n === 1 ? '1 page' : `${n} pages`);

function sayReady() {
  if (state.scanning) return;
  if (!Scanner.supported()) {
    say('This browser cannot talk to a scanner. Open this page in Chrome or Edge.', 'bad');
  } else if (!scanner.connected) {
    say('Not connected.');
  } else if (!state.sensors) {
    say('iX500 connected.', 'ready');
  } else if (state.sensors.coverOpen) {
    say("The scanner's cover is open.", 'bad');
  } else if (state.sensors.feederEmpty) {
    say('iX500 ready. Load paper to scan.', 'ready');
  } else {
    say('iX500 ready, paper loaded.', 'ready');
  }
}

// ---- drawing ----------------------------------------------------------------

function drawButtons() {
  const usb = Scanner.supported();
  const main = el('scan');
  main.hidden = !usb;
  if (state.scanning) {
    main.textContent = state.stopAsked ? 'Stopping…' : 'Stop after this sheet';
    main.disabled = state.stopAsked;
  } else {
    main.textContent = scanner && scanner.connected ? 'Scan' : 'Connect the scanner';
    main.disabled = false;
  }
  const count = P.counts(state.list);
  el('download').textContent = P.downloadLabel(count.kept, 'showSaveFilePicker' in window);
  el('download').disabled = count.kept === 0 || state.scanning;
  el('new').disabled = state.list.length === 0 || state.scanning;
  el('add').disabled = state.scanning;

  el('left-out').textContent = P.leftOutLine(count);
  el('show-left-out').hidden = count.blank + count.removed === 0;
  el('show-left-out').textContent = state.seeLeftOut ? 'Hide them' : 'Show them';
  const size = P.kept(state.list).reduce((sum, page) => sum + page.picture.size, 0);
  el('totals').textContent = count.kept ? `${pages(count.kept)}, about ${P.sizeWords(size)}` : '';
}

function card({ page, number }) {
  const out = page.out !== null;
  const side = P.sideWord(page);
  const name = P.faceWords(page, state.list);
  const box = document.createElement('div');
  box.className = out ? 'page out' : 'page';

  // The top line says which face this is and where it stands.
  const top = document.createElement('div');
  top.className = 'top';
  if (side) {
    const chip = document.createElement('span');
    chip.className = `side ${side.toLowerCase()}`;
    chip.textContent = side;
    top.append(chip);
  }
  const where = document.createElement('span');
  where.className = 'where';
  where.textContent = P.standing(page, number);
  top.append(where);

  const sheet = document.createElement('button');
  sheet.className = 'sheet';
  sheet.setAttribute('aria-label', `Open ${name}`);
  sheet.onclick = () => openViewer(page.id);
  const img = document.createElement('img');
  img.src = page.thumb;
  img.alt = '';
  img.loading = 'lazy';
  sheet.append(img);

  // A page drawn another way than new pages start says so. The rest stay quiet.
  const look = document.createElement('div');
  look.className = 'look';
  look.textContent = P.lookLine(page, settings);
  look.title = look.textContent;

  const row = document.createElement('div');
  row.className = 'row';
  const act = document.createElement('button');
  act.textContent = out ? 'Put back' : 'Remove';
  act.setAttribute('aria-label', `${out ? 'Put back' : 'Remove'} ${name}`);
  act.onclick = () => (out ? putBack(page.id) : remove(page.id));
  row.append(act);

  box.append(top, sheet, look, row);
  return box;
}

function group(one) {
  const box = document.createElement('section');
  box.className = 'group';
  const title = document.createElement('h2');
  title.textContent = P.groupTitle(one);
  const faces = document.createElement('div');
  faces.className = 'faces';
  faces.append(...one.faces.map(card));
  box.append(title, faces);
  return box;
}

function drawGrid() {
  const grid = el('grid');
  const seen = P.groups(state.list, state.seeLeftOut);
  if (seen.length === 0) {
    const empty = document.createElement('p');
    empty.id = 'empty';
    empty.textContent = P.emptyWords({
      usb: Scanner.supported(),
      connected: !!scanner && scanner.connected,
      paper: !!state.sensors && !state.sensors.feederEmpty,
    });
    grid.replaceChildren(empty);
    return;
  }
  grid.replaceChildren(...seen.map(group));
}

function draw() {
  drawButtons();
  drawGrid();
  drawViewer();
}

// ---- the big view -----------------------------------------------------------

let viewerUrl = null;
let viewerShows = null; // the picture the big view was made from
let holding = false;    // the kept scan is on show in place of the page
let scanView = { scan: null, turns: 0, url: null };

const viewed = () => state.list.find((p) => p.id === state.viewing);

function openViewer(id) {
  state.viewing = id;
  drawViewer();
  if (!el('viewer').open) el('viewer').showModal();
}

function closeViewer() {
  state.viewing = null;
  if (el('viewer').open) el('viewer').close();
  drawViewer();
}

function forgetScanView() {
  if (scanView.url) URL.revokeObjectURL(scanView.url);
  scanView = { scan: null, turns: 0, url: null };
}

function drawViewer() {
  const page = viewed();
  if (!page) {
    if (el('viewer').open) el('viewer').close();
    if (viewerUrl) URL.revokeObjectURL(viewerUrl);
    viewerUrl = null;
    viewerShows = null;
    holding = false;
    forgetScanView();
    state.viewing = null;
    return;
  }
  if (viewerShows !== page.picture) {
    if (viewerUrl) URL.revokeObjectURL(viewerUrl);
    viewerUrl = URL.createObjectURL(page.picture);
    viewerShows = page.picture;
    if (!holding) el('viewer-img').src = viewerUrl;
  }
  const keptPages = P.kept(state.list);
  const at = keptPages.findIndex((p) => p.id === page.id);
  const name = P.faceWords(page, state.list);
  el('viewer-title').textContent =
    page.out === null ? `${name} · Page ${at + 1} of ${keptPages.length}` : `${name} · ${P.standing(page, 0)}`;
  el('viewer-remove').textContent = page.out === null ? 'Remove' : 'Put back';

  // How this page is drawn. Nothing here can be pressed while it is drawing.
  const busy = !!page.busy || state.changingAll;
  for (const button of el('looks').children) {
    button.setAttribute('aria-pressed', String(button.dataset.look === page.look));
    button.disabled = busy;
  }
  el('look-says').textContent = P.lookSays({ ...page, bytes: page.picture.size });
  el('page-straight').checked = page.straight;
  el('page-straight').disabled = busy;
  const all = P.useOnAllLabel(state.list, page.look);
  el('look-all').hidden = all === '';
  el('look-all').textContent = all;
  el('look-all').disabled = busy || P.notYet(state.list, page.look).length === 0;
  el('turn-left').disabled = busy;
  el('turn-right').disabled = busy;
}

// The face as it came from the scanner, turned the way the page is turned.
async function scanUrl(page) {
  if (scanView.scan === page.scan && scanView.turns === page.turns) return scanView.url;
  let picture = page.scan;
  if (page.turns) {
    const whole = await createImageBitmap(page.scan);
    const sideways = page.turns % 2 === 1;
    const canvas = new OffscreenCanvas(sideways ? whole.height : whole.width, sideways ? whole.width : whole.height);
    const pen = canvas.getContext('2d');
    pen.translate(canvas.width / 2, canvas.height / 2);
    pen.rotate((page.turns * Math.PI) / 2);
    pen.drawImage(whole, -whole.width / 2, -whole.height / 2);
    whole.close();
    picture = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.9 });
  }
  forgetScanView();
  scanView = { scan: page.scan, turns: page.turns, url: URL.createObjectURL(picture) };
  return scanView.url;
}

// While the button is held, the kept scan stands in for the page.
async function hold(on) {
  const page = viewed();
  if (!page || holding === on) return;
  holding = on;
  el('hold-scan').setAttribute('aria-pressed', String(on));
  el('viewer-pic').classList.toggle('holding', on);
  if (!on) {
    el('viewer-img').src = viewerUrl;
    return;
  }
  try {
    const url = await scanUrl(page);
    if (holding && state.viewing === page.id) el('viewer-img').src = url;
  } catch (error) {
    holding = false;
    say(`The scan could not be shown: ${error.message}`, 'bad');
  }
}

// Step to the page before or after, among the pages on screen.
function step(by) {
  const seen = state.list.filter((page) => state.seeLeftOut || page.out === null || page.id === state.viewing);
  const at = seen.findIndex((page) => page.id === state.viewing);
  const next = seen[at + by];
  if (next) openViewer(next.id);
}

// ---- changing the list ------------------------------------------------------

function changed() {
  state.saved = P.counts(state.list).kept === 0;
  draw();
}

function remove(id) {
  // In the big view, removing moves on to the next page.
  if (state.viewing === id && !state.seeLeftOut) {
    const keptPages = P.kept(state.list);
    const at = keptPages.findIndex((p) => p.id === id);
    const next = keptPages[at + 1] || keptPages[at - 1];
    state.viewing = next ? next.id : null;
  }
  state.list = P.remove(state.list, id);
  changed();
}

function putBack(id) {
  state.list = P.putBack(state.list, id);
  changed();
}

function addPages(seq, cleaned, dpi, source, how) {
  const made = cleaned.map((page) => ({
    id: ++state.nextId,
    seq,
    source,
    side: page.side,
    width: page.width,
    height: page.height,
    dpi,
    blank: page.blank,
    picture: page.picture,
    form: page.form,
    thumb: URL.createObjectURL(page.thumb),
    scan: page.scan,
    look: how.look,
    straight: how.straight,
    turns: 0,
  }));
  state.list = P.addSheet(state.list, made, settings.blanks);
  changed();
}

// How new pages are drawn, as it stands at this moment.
const startingAs = () => ({ look: settings.startLook, straight: settings.straighten });

function forget(list) {
  for (const page of list) URL.revokeObjectURL(page.thumb);
}

// Draw a page again from its kept scan. `want` is any of { look, straight,
// turns }; what it leaves out stays as the page has it. Answers whether the
// page changed, and throws with the reason when it could not be drawn.
async function redraw(id, want) {
  const page = state.list.find((p) => p.id === id);
  if (!page || page.busy) return false;
  const how = { look: page.look, straight: page.straight, turns: page.turns, ...want };
  if (how.look === page.look && how.straight === page.straight && how.turns === page.turns) return false;
  state.list = P.replace(state.list, id, { busy: true });
  drawViewer();
  try {
    const scan = await page.scan.arrayBuffer();
    const { pages: drawn } = await pool.run(
      { kind: 'redraw', scan, dpi: page.dpi, look: P.lookOf(how.look).code, straight: how.straight, turns: how.turns },
      [scan],
    );
    const [now] = drawn;
    const thumb = URL.createObjectURL(now.thumb);
    if (!state.list.some((p) => p.id === id)) {
      URL.revokeObjectURL(thumb); // the page was cleared away meanwhile
      return false;
    }
    URL.revokeObjectURL(page.thumb);
    state.list = P.replace(state.list, id, {
      busy: false, ...how, width: now.width, height: now.height, picture: now.picture, form: now.form, thumb,
    });
    changed();
    return true;
  } catch (error) {
    state.list = P.replace(state.list, id, { busy: false });
    draw();
    throw error;
  }
}

// One page, changed from the big view.
async function change(id, want, failedWords) {
  try {
    await redraw(id, want);
  } catch (error) {
    say(`${failedWords}: ${error.message}`, 'bad');
  }
}

const turn = (id, way) => {
  const page = state.list.find((p) => p.id === id);
  if (page) change(id, { turns: P.turnsAfter(page.turns, way) }, 'The page could not be turned');
};

// Every kept page in one look. A page that cannot be drawn again does not
// stop the rest; it is named afterwards with its reason.
async function useOnAll(look) {
  if (state.changingAll) return;
  const todo = P.notYet(state.list, look);
  if (todo.length === 0) return;
  const { name } = P.lookOf(look);
  const total = todo.length;
  let done = 0;
  const failed = [];
  state.changingAll = true;
  const progress = () => say(`Changing ${pages(total)} to ${name}… ${done} done.`);
  progress();
  draw();
  const lane = async () => {
    while (todo.length) {
      const page = todo.shift();
      try {
        await redraw(page.id, { look });
        done += 1;
      } catch (error) {
        failed.push({ name: P.faceWords(page, state.list), reason: error.message });
      }
      progress();
    }
  };
  await Promise.all(pool.workers.map(lane));
  state.changingAll = false;
  say(P.useOnAllOutcome(look, done, failed), failed.length ? 'bad' : 'good');
  draw();
}

function newDocument() {
  if (state.list.length === 0) return;
  if (state.undo) forget(state.undo);
  const count = P.counts(state.list);
  state.undo = state.list;
  state.list = [];
  closeViewer();
  changed();
  say(`Cleared ${pages(count.kept)}.`);
  el('undo').hidden = false;
}

function undoNew() {
  if (!state.undo) return;
  forget(state.list);
  state.list = state.undo;
  state.undo = null;
  changed();
  sayReady();
}

// ---- the scanner ------------------------------------------------------------

// One thing talks to the scanner at a time.
let usbTail = Promise.resolve();
function usb(work) {
  const run = usbTail.then(work);
  usbTail = run.catch(() => {});
  return run;
}

async function connect(ask) {
  try {
    const held = await usb(() => scanner.connect(ask));
    if (held) state.sensors = await usb(() => scanner.status());
    sayReady();
  } catch (error) {
    say(error.message, 'bad');
  }
  draw();
}

function cleanFailed(error) {
  say(`A sheet could not be cleaned up and was left out: ${error.message}`, 'bad');
}

async function onSheet(sheet) {
  const seq = ++state.seq;
  const how = startingAs();
  say(`Scanning… ${sheets(sheet.number)} in.`);
  // The scanner is held back when the clean-up falls behind, so the tab
  // never holds more than a few sheets of raw picture at once.
  await pool.room(pool.workers.length + 1);
  pool
    .run(
      {
        kind: 'sheet', front: sheet.front, back: sheet.back, width: sheet.width, dpi: sheet.dpi,
        flags: P.cleanFlags(settings, true), look: P.lookOf(how.look).code,
      },
      [sheet.front.buffer, sheet.back.buffer],
    )
    .then(({ pages: cleaned }) => addPages(seq, cleaned, sheet.dpi, 'scan', how), cleanFailed);
}

async function startScan() {
  if (state.scanning || !scanner.connected) return;
  const mode = bytes.modes[`${settings.dpi}-${settings.paper}`];
  state.scanning = true;
  state.stopAsked = false;
  if (state.undo) forget(state.undo);
  state.undo = null;
  say('Scanning…');
  draw();
  const before = P.counts(state.list);
  let failed = null;
  let run = null;
  try {
    run = await usb(() => scanner.scan(mode, onSheet, () => state.stopAsked));
  } catch (error) {
    failed = error;
  }
  say(failed ? 'Finishing the pages that came in…' : 'Cleaning up the last pages…');
  await pool.idle();
  state.scanning = false;
  quietUntil = Date.now() + 2500;
  if (scanner.connected) {
    state.sensors = await usb(() => scanner.status()).catch(() => state.sensors);
  }
  const now = P.counts(state.list);
  const came = now.kept - before.kept;
  const blank = now.blank - before.blank;
  const tail = blank ? ` ${pages(blank)} blank and left out.` : '';
  if (failed) {
    say(`${failed.message} ${pages(came)} kept from this run.${tail}`, 'bad');
  } else {
    const how = run.finish === 'stopped' ? 'Stopped after' : 'Scanned';
    say(`${how} ${sheets(run.sheets)}: ${pages(came)} kept.${tail}`, 'good');
  }
  draw();
}

// While idle, ask the scanner now and then about its paper, cover and button.
async function watch() {
  if (scanner && scanner.connected && !state.scanning && document.visibilityState === 'visible') {
    try {
      const sensors = await usb(() => (state.scanning ? state.sensors : scanner.status()));
      const was = JSON.stringify(state.sensors);
      state.sensors = sensors;
      const pressed = sensors.scanButton && settings.buttonScans && Date.now() > quietUntil;
      if (pressed && !sensors.feederEmpty && !state.scanning) {
        startScan();
      } else if (was !== JSON.stringify(sensors) && !state.scanning) {
        // Only the scanner's own line is rewritten, never a result or a fault.
        if (/^(iX500|Not connected|The scanner's cover)/.test(el('state-words').textContent)) sayReady();
        drawGrid();
      }
    } catch {
      // A missed look is no fault. The next one is a moment away.
    }
  }
  setTimeout(watch, 700);
}

// ---- pictures from files ----------------------------------------------------

async function addFiles(files) {
  if (files.length === 0) return;
  say(`Adding ${files.length === 1 ? '1 picture' : `${files.length} pictures`}…`);
  let failed = null;
  const flags = P.cleanFlags({ ...settings, bothSides: false }, false);
  const how = startingAs();
  const work = [...files].map((file) => {
    const seq = ++state.seq;
    return pool
      .run({ kind: 'picture', file, dpi: settings.dpi, flags, look: P.lookOf(how.look).code })
      .then(
        ({ pages: cleaned }) => addPages(seq, cleaned, settings.dpi, 'picture', how),
        (error) => (failed = error),
      );
  });
  await Promise.all(work);
  if (failed) say(failed.message, 'bad');
  else sayReady();
  draw();
}

// ---- the PDF ----------------------------------------------------------------

async function makePdf() {
  const keptPages = P.kept(state.list);
  const list = await Promise.all(
    keptPages.map(async (page) => ({
      width: page.width, height: page.height, dpi: page.dpi, form: page.form,
      picture: await page.picture.arrayBuffer(),
    })),
  );
  const { pdf } = await pool.run(
    { kind: 'pdf', pages: list, date: P.pdfDate(new Date()) },
    list.map((page) => page.picture),
  );
  return new Blob([pdf], { type: 'application/pdf' });
}

async function download() {
  const count = P.counts(state.list).kept;
  if (count === 0) return;
  const name = P.fileName(new Date());

  // Where to put the file is asked first, while the press still counts.
  let file = null;
  if ('showSaveFilePicker' in window) {
    try {
      file = await window.showSaveFilePicker({
        suggestedName: name,
        types: [{ description: 'PDF', accept: { 'application/pdf': ['.pdf'] } }],
      });
    } catch (error) {
      if (error.name === 'AbortError') return; // the person closed the window
    }
  }

  el('download').disabled = true;
  say(`Writing ${pages(count)}…`);
  try {
    const pdf = await makePdf();
    if (file) {
      const out = await file.createWritable();
      await out.write(pdf);
      await out.close();
      say(`Saved ${pages(count)} to ${file.name} (${P.sizeWords(pdf.size)}).`, 'good');
    } else {
      const link = document.createElement('a');
      link.href = URL.createObjectURL(pdf);
      link.download = name;
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
      say(`Downloaded ${name} (${P.sizeWords(pdf.size)}). Look in your Downloads folder.`, 'good');
    }
    state.saved = true;
  } catch (error) {
    say(`The PDF could not be saved: ${error.message}`, 'bad');
  }
  draw();
}

// ---- wiring -----------------------------------------------------------------

function wireChoices() {
  el('paper').value = settings.paper;
  el('paper').onchange = (event) => {
    settings.paper = event.target.value;
    keep();
  };
  for (const radio of document.querySelectorAll('input[name=dpi]')) {
    radio.checked = Number(radio.value) === settings.dpi;
    radio.onchange = () => {
      settings.dpi = Number(radio.value);
      keep();
    };
  }
  for (const radio of document.querySelectorAll('input[name=sides]')) {
    radio.checked = (radio.value === 'both') === settings.bothSides;
    radio.onchange = () => {
      settings.bothSides = radio.value === 'both';
      keep();
    };
  }
  for (const id of ['blanks', 'straighten', 'buttonScans']) {
    el(id).checked = settings[id];
    el(id).onchange = (event) => {
      settings[id] = event.target.checked;
      keep();
      drawGrid(); // a page says how it differs from these choices
    };
  }
  el('startLook').replaceChildren(...P.LOOKS.map((look) => new Option(look.name, look.id)));
  el('startLook').value = settings.startLook;
  el('startLook').onchange = (event) => {
    settings.startLook = event.target.value;
    keep();
    drawGrid();
  };
}

function wireLooks() {
  el('looks').replaceChildren(
    ...P.LOOKS.map((look) => {
      const button = document.createElement('button');
      button.textContent = look.name;
      button.dataset.look = look.id;
      button.onclick = () => change(state.viewing, { look: look.id }, 'The look could not be changed');
      return button;
    }),
  );
  el('page-straight').onchange = (event) => {
    change(state.viewing, { straight: event.target.checked }, 'The page could not be drawn again');
  };
  el('look-all').onclick = () => {
    const page = viewed();
    if (page) useOnAll(page.look);
  };
  // The scan shows for as long as the button is held, by finger, mouse or key.
  const button = el('hold-scan');
  button.onpointerdown = (event) => {
    button.setPointerCapture(event.pointerId);
    hold(true);
  };
  for (const end of ['pointerup', 'pointercancel', 'lostpointercapture', 'blur']) {
    button.addEventListener(end, () => hold(false));
  }
  button.oncontextmenu = (event) => event.preventDefault(); // a long press on a phone
  button.onkeydown = (event) => {
    if ((event.key === ' ' || event.key === 'Enter') && !event.repeat) hold(true);
  };
  button.onkeyup = () => hold(false);
}

function wireButtons() {
  el('scan').onclick = () => {
    if (state.scanning) {
      state.stopAsked = true;
      drawButtons();
    } else if (scanner.connected) {
      startScan();
    } else {
      connect(true);
    }
  };
  el('new').onclick = newDocument;
  el('undo').onclick = undoNew;
  el('add').onclick = () => el('files').click();
  el('files').onchange = (event) => {
    const files = [...event.target.files];
    event.target.value = '';
    addFiles(files);
  };
  el('download').onclick = download;
  el('show-left-out').onclick = () => {
    state.seeLeftOut = !state.seeLeftOut;
    settings.seeLeftOut = state.seeLeftOut;
    keep();
    draw();
  };

  wireLooks();
  el('viewer-close').onclick = closeViewer;
  el('viewer').addEventListener('close', () => {
    state.viewing = null;
    drawViewer();
  });
  el('viewer').addEventListener('click', (event) => {
    if (event.target === el('viewer')) closeViewer(); // a press outside the picture
  });
  el('viewer-remove').onclick = () => {
    const page = viewed();
    if (!page) return;
    if (page.out === null) remove(page.id);
    else putBack(page.id);
  };
  el('turn-left').onclick = () => turn(state.viewing, 0);
  el('turn-right').onclick = () => turn(state.viewing, 1);
  const moveBy = (by) => {
    state.list = P.move(state.list, state.viewing, by, state.seeLeftOut);
    changed();
  };
  el('earlier').onclick = () => moveBy(-1);
  el('later').onclick = () => moveBy(1);
  el('viewer').addEventListener('keydown', (event) => {
    if (event.target.matches('select, input')) return;
    if (event.key === 'ArrowLeft') step(-1);
    else if (event.key === 'ArrowRight') step(1);
    else if (event.key === 'Delete' || event.key === 'Backspace') el('viewer-remove').click();
    else return;
    event.preventDefault();
  });

  // Pages live only in this tab, so closing it with unsaved pages asks first.
  window.addEventListener('beforeunload', (event) => {
    if (!state.saved) event.preventDefault();
  });
}

async function begin() {
  // On a narrow screen the choices start folded away, to leave room for pages.
  el('choices').open = !window.matchMedia('(max-width: 760px)').matches;
  wireChoices();
  try {
    bytes = await (await fetch('bytes.json')).json();
  } catch (error) {
    say(`The page could not load its scanner tables (bytes.json): ${error.message}`, 'bad');
    return;
  }
  scanner = new Scanner(bytes, () => {
    state.sensors = null;
    if (!state.scanning) say('The scanner was unplugged or switched off.', 'bad');
    draw();
  });
  wireButtons();
  draw();
  sayReady();
  if (Scanner.supported()) {
    await connect(false);
    watch();
  }
}

// For checking the page from a script: nothing here is used by the page itself.
window.scanTooling = { state, settings, addFiles, addPages, makePdf, pool, redraw, useOnAll };

begin();
