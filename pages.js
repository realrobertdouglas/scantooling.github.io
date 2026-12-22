// The list of pages a person is holding, and the words about it.
//
// Nothing here touches the screen, the scanner or a file, so all of it is
// covered by pages.test.js.
//
// A page is { id, seq, side, width, height, dpi, blank, out }. `seq` is the
// order its sheet came in and `side` is 0 for a front, 1 for a back. `out`
// says why a page is left out of the PDF: null (it is kept), 'blank' (the
// clean-up judged it empty) or 'removed' (a person removed it).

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
export function cleanFlags({ straighten, blanks, whiten, bothSides }, fromScanner) {
  return (
    (straighten ? 1 : 0) | (blanks ? 2 : 0) | (whiten ? 4 : 0) | (fromScanner ? 8 : 0) | (bothSides ? 16 : 0)
  );
}

/// A size in words: "630 KB", "33 MB".
export function sizeWords(bytes) {
  if (bytes < 1e6) return `${Math.max(1, Math.round(bytes / 1e3))} KB`;
  return `${(bytes / 1e6).toFixed(bytes < 1e7 ? 1 : 0)} MB`;
}
