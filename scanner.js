// The iX500 from a browser, over WebUSB.
//
// This file holds the order the commands go in. The bytes themselves are in
// bytes.json, printed from the Rust driver (crates/ix500/examples/web_bytes.rs),
// so the driver's proto.rs stays the one place they are written. The loop
// below follows crates/ix500/src/scanner.rs step for step.

const SHORT = 5000; // ms to wait for a quick answer
const LONG = 30000; // loading a sheet and the lamp can take many seconds
const TRIES = 120;
const PAUSE = 500;

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join(' ');

function inTime(promise, ms, what) {
  let timer;
  const late = new Promise((_, fail) => {
    timer = setTimeout(() => fail(new Error(`The scanner did not answer in time (${what}).`)), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

function parseSense(d) {
  if (d.length < 14) return null;
  return {
    key: d[2] & 0x0f,
    eom: (d[2] & 0x40) !== 0,
    ili: (d[2] & 0x20) !== 0,
    info: ((d[3] << 24) | (d[4] << 16) | (d[5] << 8) | d[6]) >>> 0,
    asc: d[12],
    ascq: d[13],
  };
}

function condition(s) {
  const is = (k, a, q) => s.key === k && s.asc === a && (q === null || s.ascq === q);
  if (is(0, 0x80, null)) return 'fine';
  if (is(0, 0, 0)) return s.eom ? 'end of page' : s.ili ? 'short read' : 'fine';
  if (is(2, 0, 0)) return 'busy';
  if (is(3, 0x80, 0x01)) return 'jam';
  if (is(3, 0x80, 0x02)) return 'cover open';
  if (is(3, 0x80, 0x03)) return 'feeder empty';
  if (is(3, 0x80, 0x07)) return 'double feed';
  if (is(3, 0x80, 0x13)) return 'no data yet';
  if (is(3, 0x80, 0x20)) return 'stopped at scanner';
  return 'other';
}

function fault(sense, during) {
  const reasons = {
    'feeder empty': 'There is no paper in the feeder.',
    jam: 'Paper jammed. Open the scanner, clear the paper, and scan again from that sheet.',
    'cover open': "The scanner's cover is open.",
    'double feed': 'Two sheets fed together. Put them back in the feeder and scan again from that sheet.',
  };
  const code = `${sense.key.toString(16)}/${hex([sense.asc])}/${hex([sense.ascq])}`;
  return new Error(
    reasons[condition(sense)] ||
      `The scanner reported a fault it does not explain (sense ${code}) during ${during}.`,
  );
}

export class Scanner {
  /// `bytes` is bytes.json. `onGone` is called when the scanner is unplugged.
  constructor(bytes, onGone) {
    this.B = bytes;
    this.device = null;
    this.packet = 512;
    this.name = '';
    if (Scanner.supported()) {
      navigator.usb.addEventListener('disconnect', (event) => {
        if (event.device !== this.device) return;
        this.device = null;
        onGone();
      });
    }
  }

  static supported() {
    return 'usb' in navigator;
  }

  get connected() {
    return this.device !== null;
  }

  /// Take hold of the scanner. One already allowed for this page is taken
  /// without asking. With `ask`, the browser shows its list for a person to
  /// pick from, which has to start from a press. Answers whether it is held.
  async connect(ask) {
    const { B } = this;
    const known = await navigator.usb.getDevices();
    let found = known.find((d) => d.vendorId === B.vendorId && d.productId === B.productId);
    if (!found && !ask) return false;
    if (!found) {
      try {
        found = await navigator.usb.requestDevice({
          filters: [{ vendorId: B.vendorId, productId: B.productId }],
        });
      } catch (error) {
        if (error.name === 'NotFoundError') {
          throw new Error('No scanner was picked. Plug in the iX500, open its lid, and press Connect the scanner again.');
        }
        throw error;
      }
    }
    await found.open();
    if (found.configuration === null) await found.selectConfiguration(1);
    try {
      await found.claimInterface(B.interface);
    } catch (error) {
      await found.close().catch(() => {});
      throw new Error('Another app is holding the scanner. Quit ScanTooling, ScanSnap Home and VueScan, then connect again.');
    }
    this.device = found;
    const ends = found.configuration.interfaces[B.interface].alternate.endpoints;
    this.packet = (ends.find((e) => e.direction === 'in') || { packetSize: 512 }).packetSize;
    this.name = found.productName || 'scanner';
    return true;
  }

  // ---- the cable ----------------------------------------------------------

  async write(bytes, ms) {
    const { B, device } = this;
    const sent = await inTime(device.transferOut(B.endpointOut, new Uint8Array(bytes)), ms, 'sending');
    if (sent.status !== 'ok' || sent.bytesWritten !== bytes.length) {
      if (sent.status === 'stall') await device.clearHalt('out', B.endpointOut);
      throw new Error(`The USB link failed while sending: ${sent.status}, ${sent.bytesWritten} of ${bytes.length} bytes went out.`);
    }
  }

  // One transfer of at most maxLen bytes. A read asks for whole packets; the
  // scanner ends what it sends with a short packet.
  async read(maxLen, ms) {
    const { B, device } = this;
    const ask = Math.ceil(Math.max(maxLen, 1) / this.packet) * this.packet;
    const got = await inTime(device.transferIn(B.endpointIn, ask), ms, 'reading');
    if (got.status === 'stall') {
      await device.clearHalt('in', B.endpointIn);
      throw new Error('The USB link failed while reading: the scanner refused the read.');
    }
    if (got.status !== 'ok') throw new Error(`The USB link failed while reading: ${got.status}.`);
    const view = got.data;
    return view ? new Uint8Array(view.buffer, view.byteOffset, view.byteLength) : new Uint8Array(0);
  }

  // ---- one command --------------------------------------------------------

  wrap(cdb) {
    const block = Uint8Array.from(this.B.wrapper);
    block.set(cdb, this.B.cdbAt);
    return block;
  }

  // The letter S, eight zeros, the status, three zeros.
  statusOf(block) {
    const len = this.B.statusLen;
    if (block.length !== len || block[0] !== 0x53) return null;
    for (let i = 1; i < len; i++) if (i !== 9 && block[i] !== 0) return null;
    return block[9];
  }

  // The four steps of a command on the wire: the wrapped command, any data
  // out, any data in, and the status block.
  async exchange(cdb, out, inLen, ms) {
    const { B } = this;
    await this.write(this.wrap(cdb), SHORT);
    if (out) await this.write(out, ms);
    const data = inLen > 0 ? await this.read(inLen, ms) : new Uint8Array(0);

    // With less to send than was asked for, the status block can arrive
    // stuck to the end of the data.
    if (inLen > 0 && data.length < inLen && data.length >= B.statusLen) {
      const cut = data.length - B.statusLen;
      const status = cut % 512 === 0 ? this.statusOf(data.subarray(cut)) : null;
      if (status !== null) return { data: data.subarray(0, cut), status };
    }
    const block = await this.read(B.statusLen, ms);
    const status = this.statusOf(block);
    if (status === null) {
      throw new Error(`The scanner answered in a way this page does not understand: a status block of ${block.length} bytes (${hex(block)}).`);
    }
    return { data, status };
  }

  // Send a command. A status other than "good" is followed up with the
  // scanner's own account of what happened.
  async command(cdb, out, inLen, ms) {
    const { B } = this;
    const { data, status } = await this.exchange(cdb, out, inLen, ms);
    if (status === 0) return { data, sense: null };
    const told = await this.exchange(B.requestSense, null, B.senseLen, SHORT);
    const sense = parseSense(told.data);
    if (!sense) {
      throw new Error(`The scanner answered in a way this page does not understand: a sense report of ${told.data.length} bytes.`);
    }
    return { data, sense };
  }

  async expectFine(during, cdb, out, inLen, ms) {
    const reply = await this.command(cdb, out, inLen, ms);
    if (reply.sense && condition(reply.sense) !== 'fine') throw fault(reply.sense, during);
    return reply.data;
  }

  // ---- what a page asks ---------------------------------------------------

  async identify() {
    const { B } = this;
    const d = await this.expectFine('identify', B.inquiry, null, B.inquiryLen, SHORT);
    if (d.length < 36) {
      throw new Error(`The scanner answered in a way this page does not understand: an identity of ${d.length} bytes.`);
    }
    const text = (from, to) => new TextDecoder().decode(d.subarray(from, to)).trim();
    return { vendor: text(8, 16), product: text(16, 32), revision: text(32, 36) };
  }

  /// What the buttons and sensors say right now.
  async status() {
    const { B } = this;
    const d = await this.expectFine('status', B.hardwareStatus, null, B.hardwareStatusLen, SHORT);
    if (d.length < 8) {
      throw new Error(`The scanner answered in a way this page does not understand: a status of ${d.length} bytes.`);
    }
    return {
      feederEmpty: (d[3] & 0x80) !== 0,
      coverOpen: (d[3] & 0x20) !== 0,
      scanButton: (d[4] & 0x01) !== 0,
      asleep: (d[4] & 0x80) !== 0,
    };
  }

  async ready(face) {
    for (let i = 0; i < TRIES; i++) {
      const reply = await this.command(face.ready, null, 0, LONG);
      const how = reply.sense ? condition(reply.sense) : 'fine';
      if (how === 'fine') return;
      if (how !== 'busy' && how !== 'no data yet') throw fault(reply.sense, 'getting the page ready');
      await sleep(PAUSE);
    }
    throw new Error('The scanner did not answer in time (getting the page ready).');
  }

  /// Scan every sheet in the feeder. `mode` is one entry of bytes.json's
  /// `modes`. Each sheet is handed to `onSheet` as soon as both faces are in,
  /// as { number, width, dpi, front, back } with each face rows of RGB as the
  /// scanner sends them. `onSheet` is waited for, which is how a page that is
  /// behind on its clean-up holds the scanner back. `stopAsked()` true ends
  /// the run before the next sheet is pulled in.
  ///
  /// Answers { sheets, finish } with finish 'feeder empty' or 'stopped'.
  async scan(mode, onSheet, stopAsked) {
    const { B } = this;
    const who = await this.identify();
    if (!who.product.includes('iX500')) {
      throw new Error(`The device calls itself "${who.product}", not an iX500.`);
    }

    await this.expectFine('scan mode', B.preread, mode.prereadData, 0, SHORT);
    for (const page of B.modePages) {
      // A page this scanner does not keep is no reason to refuse a scan.
      try {
        await this.expectFine('mode page', page.cdb, page.data, 0, SHORT);
      } catch (error) {
        if (!/does not explain/.test(error.message)) throw error;
      }
    }
    await this.expectFine('scan area', B.setWindow, mode.setWindowData, 0, SHORT);
    await this.expectFine('tone table', B.sendLut, B.lutData, 0, SHORT);
    await this.expectFine('picture tables', B.sendQtable, B.qtableData, 0, SHORT);
    await this.expectFine('lamp', B.lampOn, null, 0, LONG);

    // The iX500 faults if told to load from an empty feeder at the start of a
    // run, so the feeder is looked at first.
    const status = await this.status();
    if (status.coverOpen) throw new Error("The scanner's cover is open.");
    if (status.feederEmpty) throw new Error('There is no paper in the feeder.');

    let sheets = 0;
    for (;;) {
      const loaded = await this.command(B.loadSheet, null, 0, LONG);
      const how = loaded.sense ? condition(loaded.sense) : 'fine';
      if (how === 'feeder empty' && sheets > 0) return { sheets, finish: 'feeder empty' };
      if (how !== 'fine') throw fault(loaded.sense, 'loading a sheet');
      await this.expectFine('starting the sheet', B.startScan, B.startScanFaces, 0, LONG);

      const sheet = await this.readSheet(mode, sheets + 1);
      sheets += 1;
      await onSheet(sheet);
      if (stopAsked()) return { sheets, finish: 'stopped' };
    }
  }

  async readSheet(mode, number) {
    const { B } = this;
    const told = await this.expectFine('picture size', B.pixelSize, null, B.pixelSizeLen, SHORT);
    const sizes = new DataView(told.buffer, told.byteOffset, told.byteLength);
    let width = mode.pixelsPerLine;
    if (told.length >= 8 && sizes.getUint32(0) > 0 && sizes.getUint32(4) > 0) width = sizes.getUint32(0);
    const line = width * 3;
    // No face is longer than twice the length asked for. Past that the
    // scanner and this page disagree, and reading on would never end.
    const most = (mode.lines * 2 + 64) * line;
    const keepWhatIsReal = (data, sense) =>
      sense.ili ? data.subarray(0, Math.max(0, mode.readLen - sense.info)) : data;

    const parts = [[], []];
    const lengths = [0, 0];
    const done = [false, false];
    let waits = 0;
    while (!(done[0] && done[1])) {
      for (let i = 0; i < 2; i++) {
        if (done[i]) continue;
        const face = mode.faces[i];
        await this.ready(face);
        const reply = await this.command(face.read, null, mode.readLen, LONG);
        let data = reply.data;
        const how = reply.sense ? condition(reply.sense) : 'fine';
        if (how === 'end of page') {
          data = keepWhatIsReal(data, reply.sense);
          done[i] = true;
        } else if (how === 'short read') {
          data = keepWhatIsReal(data, reply.sense);
        } else if (how === 'no data yet' || how === 'busy') {
          if (++waits > TRIES) throw new Error('The scanner did not answer in time (reading the page).');
          await sleep(PAUSE);
          continue;
        } else if (how !== 'fine') {
          throw fault(reply.sense, 'reading the page');
        }
        if (data.length === 0 && !done[i]) {
          if (++waits > TRIES) throw new Error('The scanner keeps sending empty reads.');
          await sleep(PAUSE);
        } else {
          waits = 0;
        }
        parts[i].push(data);
        lengths[i] += data.length;
        if (lengths[i] > most) throw new Error(`A face ran past ${most} bytes with no end.`);
      }
    }

    const whole = (chunks, length) => {
      const rows = Math.floor(length / line);
      const rgb = new Uint8Array(rows * line);
      let at = 0;
      for (const chunk of chunks) {
        const room = rgb.length - at;
        if (room <= 0) break;
        rgb.set(chunk.length > room ? chunk.subarray(0, room) : chunk, at);
        at += chunk.length;
      }
      return rgb;
    };
    return {
      number,
      width,
      dpi: mode.dpi,
      front: whole(parts[0], lengths[0]),
      back: whole(parts[1], lengths[1]),
    };
  }
}
