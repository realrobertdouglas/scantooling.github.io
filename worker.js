// The slow work, off to one side so the page stays live: cleaning a scanned
// sheet, turning a page, and writing the PDF. All three are done by
// core.wasm, which is crates/web built for a browser.
//
// The page sends { id, kind, … } and gets back { id, … } or { id, error }.

let wasm = null;

async function load() {
  const { instance } = await WebAssembly.instantiateStreaming(fetch('core.wasm'), {});
  wasm = instance.exports;
  wasm.start();
}
let loading = load();

const words = (bytes) => new TextDecoder().decode(bytes);

// Copy bytes into the core's memory. The core takes them as its own.
function hand(bytes) {
  const ptr = wasm.alloc(bytes.length);
  new Uint8Array(wasm.memory.buffer, ptr, bytes.length).set(bytes);
  return ptr;
}

// An answer is [status][length][payload]. Copy it out and give it back.
function answer(ptr) {
  const head = new DataView(wasm.memory.buffer, ptr, 8);
  const status = head.getUint32(0, true);
  const length = head.getUint32(4, true);
  const payload = new Uint8Array(wasm.memory.buffer, ptr + 8, length).slice();
  wasm.release(ptr, 8 + length);
  if (status !== 0) throw new Error(words(payload));
  return payload;
}

// Run one call into the core. If the core crashes, say why and start a
// fresh copy of it, since a crashed copy cannot be trusted again.
async function call(work) {
  await loading;
  try {
    return answer(work());
  } catch (error) {
    if (!(error instanceof WebAssembly.RuntimeError)) throw error;
    let why = '';
    try {
      why = words(answer(wasm.last_panic()));
    } catch {
      // The reason is lost with the crash.
    }
    loading = load();
    throw new Error(why ? `The page clean-up crashed: ${why}` : 'The page clean-up crashed.');
  }
}

function readPages(payload) {
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  let at = 0;
  const number = () => {
    const n = view.getUint32(at, true);
    at += 4;
    return n;
  };
  const real = () => {
    const n = view.getFloat32(at, true);
    at += 4;
    return n;
  };
  const pages = [];
  const count = number();
  for (let i = 0; i < count; i++) {
    const page = { width: number(), height: number(), blank: number() !== 0, ink: real(), turned: real(), side: number() };
    const length = number();
    page.jpeg = payload.slice(at, at + length);
    at += length;
    pages.push(page);
  }
  return pages;
}

// A small picture of the page for the grid.
async function thumb(jpeg) {
  const whole = await createImageBitmap(new Blob([jpeg], { type: 'image/jpeg' }), {
    resizeWidth: 360,
    resizeQuality: 'medium',
  });
  const canvas = new OffscreenCanvas(whole.width, whole.height);
  canvas.getContext('2d').drawImage(whole, 0, 0);
  whole.close();
  return canvas.convertToBlob({ type: 'image/jpeg', quality: 0.82 });
}

async function finished(pages) {
  const out = [];
  for (const page of pages) {
    out.push({
      width: page.width,
      height: page.height,
      blank: page.blank,
      ink: page.ink,
      turned: page.turned,
      side: page.side,
      jpeg: new Blob([page.jpeg], { type: 'image/jpeg' }),
      thumb: await thumb(page.jpeg),
    });
  }
  return out;
}

// A picture file as rows of RGB.
async function decode(file) {
  const picture = await createImageBitmap(file);
  const { width, height } = picture;
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext('2d', { willReadFrequently: true });
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, width, height);
  context.drawImage(picture, 0, 0);
  picture.close();
  const rgba = context.getImageData(0, 0, width, height).data;
  const rgb = new Uint8Array(width * height * 3);
  for (let p = 0, q = 0; p < rgba.length; p += 4, q += 3) {
    rgb[q] = rgba[p];
    rgb[q + 1] = rgba[p + 1];
    rgb[q + 2] = rgba[p + 2];
  }
  return { rgb, width };
}

function pdfList(pages, date) {
  const stamp = new TextEncoder().encode(date);
  let total = 4 + stamp.length + 4;
  for (const page of pages) total += 16 + page.jpeg.byteLength;
  const list = new Uint8Array(total);
  const view = new DataView(list.buffer);
  let at = 0;
  const number = (n) => {
    view.setUint32(at, n, true);
    at += 4;
  };
  number(stamp.length);
  list.set(stamp, at);
  at += stamp.length;
  number(pages.length);
  for (const page of pages) {
    number(page.width);
    number(page.height);
    number(page.dpi);
    number(page.jpeg.byteLength);
    list.set(new Uint8Array(page.jpeg), at);
    at += page.jpeg.byteLength;
  }
  return list;
}

const jobs = {
  async sheet({ front, back, width, dpi, flags }) {
    const payload = await call(() => {
      const f = hand(front);
      const b = hand(back);
      return wasm.clean_sheet(f, front.length, b, back.length, width, dpi, flags);
    });
    return { pages: await finished(readPages(payload)) };
  },

  async picture({ file, dpi, flags }) {
    let decoded;
    try {
      decoded = await decode(file);
    } catch {
      throw new Error(`${file.name} is not a picture this browser can open.`);
    }
    const { rgb, width } = decoded;
    const payload = await call(() => wasm.clean_picture(hand(rgb), rgb.length, width, dpi, flags));
    return { pages: await finished(readPages(payload)) };
  },

  async turn({ jpeg, dpi, turn }) {
    const bytes = new Uint8Array(jpeg);
    const payload = await call(() => wasm.turn_page(hand(bytes), bytes.length, dpi, turn));
    return { pages: await finished(readPages(payload)) };
  },

  async pdf({ pages, date }) {
    const list = pdfList(pages, date);
    const pdf = await call(() => wasm.pdf(hand(list), list.length));
    return { pdf: pdf.buffer };
  },
};

self.onmessage = async ({ data }) => {
  const { id, kind } = data;
  try {
    const result = await jobs[kind](data);
    self.postMessage({ id, ...result }, result.pdf ? [result.pdf] : []);
  } catch (error) {
    self.postMessage({ id, error: String(error.message || error) });
  }
};
