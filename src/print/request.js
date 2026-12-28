'use strict';

const { planSlotRuns } = require('./colourRuns');
const { BLANK } = require('./pdf');

const MEDIA = new Set(['A4', 'A3']);
const MAX_COPIES = 100;

/**
 * Turns one order file into a print request: the settings for the whole file and the
 * ordered runs to send. Pure; no I/O.
 *
 * Page numbers in runs refer to the PDF that is printed.
 *
 * @param {object} file  server job file: { pageSize, color, sided, copies, pages, colorPages }
 * @param {object} [opts]
 * @param {number} [opts.pageCount]    real page count of the downloaded PDF (wins over file.pages)
 * @param {number} [opts.prefixPages]  summary pages placed before the document (0, 1, or 2 for duplex)
 * @param {number} [opts.suffixPages]  summary pages placed after the document (for face-up trays)
 * @param {boolean} [opts.cohesive]    send as one single cohesive run without splitting mixed color
 * @param {'fit'|'shrink'|'none'|'fill'} [opts.scaling='fit'] page scaling mode
 * @param {number[]} [opts.order]      how the document pages are laid out in the printed PDF (pdf.pageOrder:
 *                                     0-based indices, BLANK for padding); default: in order, no padding
 * @param {boolean} [opts.pairs]       colour runs by sheet (default: the file is double-sided)
 */
function buildRequest(file, { pageCount, prefixPages = 0, suffixPages = 0, cohesive = false, scaling = 'fit', order, pairs } = {}) {
  const media = MEDIA.has(file.pageSize) ? file.pageSize : 'A4';
  const duplex = file.sided === 'double';
  const copies = Math.min(MAX_COPIES, Math.max(1, Math.floor(Number(file.copies)) || 1));
  const colour = file.color === 'color' || file.color === 'mixed' ? file.color : 'bw';
  const docPages = Math.max(1, Math.floor(pageCount || file.pages) || 1);
  const prefix = Math.max(0, Math.floor(prefixPages) || 0);
  const suffix = Math.max(0, Math.floor(suffixPages) || 0);

  const slots = order ? order.map((i) => (i === BLANK ? null : i + 1)) : Array.from({ length: docPages }, (_, i) => i + 1);
  const docRuns = planSlotRuns({
    slots,
    colour,
    colorPages: colour === 'mixed' ? (file.colorPages || []) : [],
    pairs: pairs ?? duplex,
    copies,
    cohesive,
  }).map((r) => ({ ...r, pages: r.pages.map((p) => p + prefix) }));
  const runs = [];
  if (prefix > 0) {
    runs.push({ pages: Array.from({ length: prefix }, (_, i) => i + 1), colour: 'bw', copies: 1, summary: true });
  }
  runs.push(...docRuns);
  if (suffix > 0) {
    // Without an explicit order, an odd double-sided document is padded before a summary placed after it
    const totalBefore = prefix + (order ? slots.length : docPages + (duplex && docPages % 2 === 1 ? 1 : 0));
    runs.push({ pages: Array.from({ length: suffix }, (_, i) => totalBefore + i + 1), colour: 'bw', copies: 1, summary: true });
  }
  const totalPages = prefix + (order ? slots.length : docPages) + suffix;
  return { media, duplex, copies, colour, totalPages, prefixPages: prefix, suffixPages: suffix, runs, scaling };
}

/** Pages the summary takes: one, or two for double-sided so the document starts on a new sheet. */
function summaryPrefixPages(duplex) {
  return duplex ? 2 : 1;
}

module.exports = { buildRequest, summaryPrefixPages, MAX_COPIES };
