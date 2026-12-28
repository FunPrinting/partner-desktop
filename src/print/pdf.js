'use strict';

const { PDFDocument } = require('pdf-lib');

/** ISO page sizes in PDF points. */
const SIZES = { A4: [595.28, 841.89], A3: [841.89, 1190.55] };

async function load(bytes) {
  return PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
}

async function pageCount(bytes) {
  return (await load(bytes)).getPageCount();
}

/** A new PDF with only `pages` (1-based, in order) of the source. */
async function extractPages(bytes, pages) {
  const src = await load(bytes);
  const out = await PDFDocument.create();
  const copied = await out.copyPages(src, pages.map((p) => p - 1));
  copied.forEach((p) => out.addPage(p));
  return Buffer.from(await out.save({ useObjectStreams: true }));
}

/** Marks a blank page in a page order (it pads the last sheet of an odd double-sided document). */
const BLANK = -1;
/**
 * The order pages are sent in, as 0-based page indices of the document and BLANK.
 *
 * - pairs (double-sided on a printer that duplexes): the unit is a sheet (1,2), (3,4), ...; an
 *   odd page count gets a blank back so every copy starts on a new sheet: 5 pages -> sheets
 *   (1,2) (3,4) (5,blank).
 * - reverse (face-up tray): units are sent last first, so page 1 ends on top of the stack.
 *   5 pages single-sided -> 5,4,3,2,1. 5 pages in sheet pairs -> 5,blank,3,4,1,2.
 */
function pageOrder(total, { reverse = false, pairs = false } = {}) {
  const n = Math.max(0, Math.floor(total) || 0);
  const pages = Array.from({ length: n }, (_, i) => i);
  if (pairs && n % 2 === 1) pages.push(BLANK);
  if (!reverse) return pages;
  if (!pairs) return pages.reverse();
  const sheets = [];
  for (let i = 0; i < pages.length; i += 2) sheets.push(pages.slice(i, i + 2));
  return sheets.reverse().flat();
}
/** Reverse (face-up) order; `duplex` means sheet pairs. reversePageIndices(5, true) = [4, BLANK, 2, 3, 0, 1]. */
function reversePageIndices(total, duplex) {
  return pageOrder(total, { reverse: true, pairs: Boolean(duplex) });
}
/** Size of the source page next to a blank, so a blank back matches its front. */
function blankSize(doc, order, at, media) {
  const neighbour = order[at % 2 === 1 ? at - 1 : at + 1];
  if (Number.isInteger(neighbour) && neighbour >= 0) {
    const { width, height } = doc.getPage(neighbour).getSize();
    return [width, height];
  }
  return SIZES[media] || SIZES.A4;
}
/**
 * One file laid out for the printer: the document pages in `order` (from pageOrder), and the
 * cover sheet before it (face-down output) or after it (face-up output, so it ends on top).
 * A cover sheet placed first in double-sided printing gets a blank back, so the document
 * starts on a new sheet.
 *
 * Returns the bytes and where things are: prefixPages (cover + its blank back), docSlots
 * (document pages incl. blank padding), suffixPages (cover after the document).
 */
async function composeFile(docBytes, { order, summaryBytes, position = 'prefix', pairs = false, media = 'A4' } = {}) {
  const out = await PDFDocument.create();
  const doc = await load(docBytes);
  const docOrder = order || doc.getPageIndices();
  const summary = summaryBytes ? await load(summaryBytes) : null;
  let prefixPages = 0;
  let suffixPages = 0;
  if (summary && position === 'prefix') {
    for (const p of await out.copyPages(summary, summary.getPageIndices())) out.addPage(p);
    prefixPages = summary.getPageCount();
    if (pairs && prefixPages % 2 === 1) {
      out.addPage(SIZES[media] || SIZES.A4);
      prefixPages += 1;
    }
  }
  const real = docOrder.filter((i) => i !== BLANK);
  const copied = await out.copyPages(doc, real);
  let k = 0;
  docOrder.forEach((i, at) => {
    if (i === BLANK) out.addPage(blankSize(doc, docOrder, at, media));
    else out.addPage(copied[k++]);
  });
  if (summary && position === 'suffix') {
    for (const p of await out.copyPages(summary, summary.getPageIndices())) out.addPage(p);
    suffixPages = summary.getPageCount();
  }
  return { bytes: Buffer.from(await out.save({ useObjectStreams: true })), prefixPages, suffixPages, docSlots: docOrder.length, docPages: doc.getPageCount() };
}
/**
 * The summary sheet combined with the document (kept for callers of the earlier API).
 * - position 'prefix': summary first (face-down output). 'suffix': summary last (face-up output).
 * - reverseOrder: document pages last first; duplex: sheet pairs with blank padding.
 */
async function withSummary(docBytes, summaryBytes, { duplex, media = 'A4', position = 'prefix', reverseOrder = false } = {}) {
  const total = await pageCount(docBytes);
  const order = pageOrder(total, { reverse: reverseOrder, pairs: Boolean(duplex) && (reverseOrder || position === 'suffix') });
  return composeFile(docBytes, { order, summaryBytes, position, pairs: Boolean(duplex), media });
}
module.exports = { SIZES, BLANK, load, pageCount, extractPages, pageOrder, reversePageIndices, composeFile, withSummary, PDFDocument };
