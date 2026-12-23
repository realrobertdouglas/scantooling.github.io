// The list of pages a person is holding, and the words about it.
//
// Nothing here touches the screen, the scanner or a file, so all of it is
// covered by pages.test.js.
//
// A page is { id, seq, side, source, width, height, dpi, blank, out, look,
// straight, turns }. `seq` is the order its sheet came in, `side` is 0 for a
// front, 1 for a back, and `source` is 'scan' for a sheet from the scanner or
// 'picture' for a file. `out` says why a page is left out of the PDF: null (it
// is kept), 'blank' (the clean-up judged it empty) or 'removed' (a person
// removed it). `look`, `straight` and `turns` say how the page is drawn from
// its kept scan: which look, straightened and trimmed or not, and how many
// quarter turns to the right.

/// Put the faces of one sheet into the list where the sheet belongs. Sheets
/// can finish their clean-up out of order, so the place is found by `seq`.
export function addSheet(list, pages, leaveOutBlanks) {
  if (pages.length === 0) return list;
  const seq = pages[0].seq;
  const placed = pages
    .map((page) => ({ ...page, out: page.blank && leaveOutBlanks ? 'blank' : null }))
    .sort((a, b) => a.side - b.side);
  let at = list.length;
  while (at > 0 && list[at - 1].seq > seq) at -= 1;
  return [...list.slice(0, at), ...placed, ...list.slice(at)];
}

export const kept = (list) => list.filter((page) => page.out === null);

export function counts(list) {
  const count = (out) => list.filter((page) => page.out === out).length;
  return { kept: count(null), blank: count('blank'), removed: count('removed') };
}

const change = (list, id, with_) => list.map((page) => (page.id === id ? { ...page, ...with_ } : page));

export const remove = (list, id) => change(list, id, { out: 'removed' });
export const putBack = (list, id) => change(list, id, { out: null });
export const replace = (list, id, with_) => change(list, id, with_);

/// Move a page one place earlier (by -1) or later (by +1) among the pages a
/// person can see. Left-out pages it passes keep their own places.
export function move(list, id, by, seeLeftOut) {
  const seen = (page) => seeLeftOut || page.out === null;
  const from = list.findIndex((page) => page.id === id);
  if (from < 0) return list;
  let to = from + by;
  while (to >= 0 && to < list.length && !seen(list[to])) to += by;
  if (to < 0 || to >= list.length) return list;
  const next = [...list];
  [next[from], next[to]] = [next[to], next[from]];
  return next;
}

const sourceOf = (page) => page.source || 'scan';

/// The number each sheet goes by: sheets from the scanner count 1, 2, 3 in
/// the order they were fed, and pictures count on their own.
export function sheetNumbers(list) {
  const numbers = new Map();
  for (const source of ['scan', 'picture']) {
    const seqs = [...new Set(list.filter((page) => sourceOf(page) === source).map((page) => page.seq))];
    seqs.sort((a, b) => a - b).forEach((seq, at) => numbers.set(seq, at + 1));
  }
  return numbers;
}

/// The pages on screen, gathered by sheet, so a front sits beside its back.
/// Faces of one sheet make one group while they are next to each other; a
/// face a person has moved away stands alone, still under its sheet's name.
/// Each face carries `number`, its page number in the PDF, or 0 when it is
/// left out.
export function groups(list, seeLeftOut) {
  const numbers = sheetNumbers(list);
  const out = [];
  let number = 0;
  for (const page of list) {
    const isKept = page.out === null;
    if (isKept) number += 1;
    if (!isKept && !seeLeftOut) continue;
    const face = { page, number: isKept ? number : 0 };
    const last = out[out.length - 1];
    if (last && last.seq === page.seq) last.faces.push(face);
    else out.push({ seq: page.seq, source: sourceOf(page), number: numbers.get(page.seq), faces: [face] });
  }
  return out;
}

/// "Sheet 3" or "Picture 2".
export const groupTitle = ({ source, number }) => `${source === 'picture' ? 'Picture' : 'Sheet'} ${number}`;

/// Which face of its sheet a page is: "Front", "Back", or '' for a picture.
export function sideWord(page) {
  if (sourceOf(page) === 'picture') return '';
  return page.side === 0 ? 'Front' : 'Back';
}

/// "Sheet 3, front" or "Picture 2".
export function faceWords(page, list) {
  const title = groupTitle({ source: sourceOf(page), number: sheetNumbers(list).get(page.seq) });
  const side = sideWord(page);
  return side ? `${title}, ${side.toLowerCase()}` : title;
}

/// Where a face stands: "Page 4", "Blank, left out" or "Removed".
export function standing(page, number) {
  if (page.out === 'blank') return 'Blank, left out';
  if (page.out === 'removed') return 'Removed';
  return `Page ${number}`;
}

const pages = (n) => (n === 1 ? '1 page' : `${n} pages`);

/// What the download button says. It names the act and its count.
export function downloadLabel(n, picker) {
  if (n === 0) return 'No pages to download';
  return `Download ${pages(n)} as PDF${picker ? '…' : ''}`;
}

/// The line about pages left out, or '' when none are.
export function leftOutLine({ blank, removed }) {
  const parts = [];
  if (blank) parts.push(`${blank} blank`);
  if (removed) parts.push(`${removed} removed`);
  if (parts.length === 0) return '';
  return `${pages(blank + removed)} left out: ${parts.join(', ')}.`;
}

/// What the empty page area says. It names the next press.
export function emptyWords({ usb, connected, paper }) {
  if (!usb) return 'This browser cannot talk to a scanner. Open this page in Chrome or Edge, or press Add pictures….';
  if (!connected) return 'No pages yet. Press Connect the scanner, or Add pictures….';
  if (!paper) return 'No pages yet. Load paper in the scanner, then press Scan.';
  return 'No pages yet. Press Scan.';
}

const two = (n) => String(n).padStart(2, '0');

/// "Scan 2026-12-22 1430.pdf", in the person's own time.
export function fileName(date) {
  const day = `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
  return `Scan ${day} ${two(date.getHours())}${two(date.getMinutes())}.pdf`;
}

/// The date as a PDF writes it: D:YYYYMMDDHHMMSS.
export function pdfDate(date) {
  return (
    `D:${date.getFullYear()}${two(date.getMonth() + 1)}${two(date.getDate())}` +
    `${two(date.getHours())}${two(date.getMinutes())}${two(date.getSeconds())}`
  );
}

/// The switches the clean-up takes, as the one number the core reads.
/// These values are the constants at the top of crates/web/src/lib.rs.
export function cleanFlags({ straighten, blanks, bothSides }, fromScanner) {
  return (straighten ? 1 : 0) | (blanks ? 2 : 0) | (fromScanner ? 8 : 0) | (bothSides ? 16 : 0);
}

// ---- looks ------------------------------------------------------------------

/// The looks a page can take, in the order their buttons stand. `code` is the
/// number the core reads (crates/web/src/lib.rs).
export const LOOKS = [
  { id: 'scanned', code: 0, name: 'Scanned', says: 'The page as the scanner saw it.' },
  { id: 'clean', code: 1, name: 'Clean', says: 'The paper is lifted to white. Colour stays.' },
  { id: 'grey', code: 2, name: 'Grey', says: 'Clean, with the colour taken out.' },
  { id: 'bw', code: 3, name: 'Black and white', says: 'Pure black on white, stored bit for bit.' },
];

/// One look by its id. An id nobody knows reads as Clean.
export const lookOf = (id) => LOOKS.find((look) => look.id === id) || LOOKS[1];

/// The look new pages start in, from the choices kept between visits. Before
/// looks there was only a "Whiten the paper" switch: off meant what Scanned
/// means now.
export function startLook(stored) {
  if (LOOKS.some((look) => look.id === stored.startLook)) return stored.startLook;
  return stored.whiten === false ? 'scanned' : 'clean';
}

/// A page's quarter turns after one more: `way` is 0 for left, 1 for right.
export const turnsAfter = (turns, way) => (turns + (way === 1 ? 1 : 3)) % 4;

/// The kept pages that are not yet in `look`.
export const notYet = (list, look) => kept(list).filter((page) => page.look !== look);

/// What the button that sets every kept page to one look says, or '' when
/// there is no such press to offer: one page or none is kept.
export function useOnAllLabel(list, look) {
  const count = kept(list).length;
  if (count < 2) return '';
  const { name } = lookOf(look);
  if (notYet(list, look).length === 0) return `All ${count} pages are ${name}`;
  return `Use ${name} on all ${count} pages`;
}

/// What a page says under its picture: how it differs from the way new pages
/// start. A page drawn the usual way says nothing.
export function lookLine(page, { startLook: usual, straighten }) {
  const parts = [];
  if (page.look !== usual) parts.push(lookOf(page.look).name);
  if (page.straight !== straighten) parts.push(page.straight ? 'straightened' : 'not straightened');
  const line = parts.join(', ');
  return line.charAt(0).toUpperCase() + line.slice(1);
}

/// What the big view says under the look buttons.
export function lookSays(page) {
  if (page.busy) return 'Drawing the page again…';
  return `${lookOf(page.look).says} This page is ${sizeWords(page.bytes)}.`;
}

/// How a run that set many pages to one look ended. `failed` is a list of
/// { name, reason } for the pages that could not be drawn again.
export function useOnAllOutcome(look, done, failed) {
  const { name } = lookOf(look);
  const good = done === 1 ? `1 page is now ${name}.` : `${done} pages are now ${name}.`;
  if (failed.length === 0) return good;
  const bad = failed.map(({ name: which, reason }) => `${which} could not be drawn again: ${reason}`).join(' ');
  return done === 0 ? bad : `${good} ${bad}`;
}

/// A size in words: "630 KB", "33 MB".
export function sizeWords(bytes) {
  if (bytes < 1e6) return `${Math.max(1, Math.round(bytes / 1e3))} KB`;
  return `${(bytes / 1e6).toFixed(bytes < 1e7 ? 1 : 0)} MB`;
}
