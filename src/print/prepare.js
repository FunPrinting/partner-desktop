'use strict';
const fsp = require('node:fs/promises');
const path = require('node:path');
const { buildRequest } = require('./request');
const { pageCount, pageOrder, composeFile } = require('./pdf');
/**
 * Builds what to send to the printer for one file of a job: the PDF path and the request
 * (settings + colour runs), laid out for the printer chosen for it (src/print/stackOrder.js).
 * The cached download is never modified; when the cover sheet is added, pages are reversed
 * for a face-up tray, or a blank is added to finish the last sheet, the processed PDF is
 * written to `workDir`.
 *
 * Layout:
 *  - reverseOrder off (face-down output): cover sheet first (with a blank back when two-sided),
 *    then the document in order.
 *  - reverseOrder on (face-up output): the document last page first, then the cover sheet,
 *    so the cover ends on top of the stack.
 *  - pairs (two-sided file on a printer that duplexes): pages go by sheet; an odd document
 *    gets a blank last page so every copy starts on a new sheet. Without pairs pages are
 *    ordered one by one.
 *  - colour runs follow the pages wherever the layout puts them (colorPages are document pages).
 *
 * @param {object} args
 * @param {object} args.file          the server job file
 * @param {string} args.cachedPath    the downloaded print-ready PDF
 * @param {string} args.workDir
 * @param {string} args.name          unique base name for files in workDir (e.g. jobId-fileIndex)
 * @param {Buffer} [args.summary]     cover sheet PDF to include
 * @param {boolean} [args.cohesive=false] send mixed documents as one single continuous job
 * @param {boolean} [args.reverseOrder=false] last page first, cover sheet last (face-up trays)
 * @param {boolean} [args.pairs]      sheet-pair order (default: the file is double-sided)
 * @param {'fit'|'shrink'|'none'|'fill'} [args.scaling='fit'] page scaling mode
 * @returns {Promise<{ sourcePath: string, request: object, cleanup: () => Promise<void> }>}
 */
async function prepareFile({ file, cachedPath, workDir, name, summary, cohesive = false, reverseOrder = false, pairs, scaling = 'fit' }) {
  const bytes = await fsp.readFile(cachedPath);
  const sheetPairs = pairs ?? file.sided === 'double';
  const count = await pageCount(bytes);
  const order = pageOrder(count, { reverse: reverseOrder, pairs: sheetPairs });
  const unchanged = !summary && order.length === count && order.every((p, i) => p === i);
  if (unchanged) {
    const request = buildRequest(file, { pageCount: count, cohesive, scaling, pairs: sheetPairs });
    return { sourcePath: cachedPath, request, cleanup: async () => {} };
  }
  const composed = await composeFile(bytes, {
    order,
    summaryBytes: summary,
    position: reverseOrder ? 'suffix' : 'prefix',
    pairs: sheetPairs,
    media: file.pageSize === 'A3' ? 'A3' : 'A4',
  });
  await fsp.mkdir(workDir, { recursive: true });
  const sourcePath = path.join(workDir, `${name.replace(/[^\w.-]+/g, '_')}${summary ? '' : '.laid'}.pdf`);
  await fsp.writeFile(sourcePath, composed.bytes);
  const request = buildRequest(file, {
    pageCount: count,
    prefixPages: composed.prefixPages,
    suffixPages: composed.suffixPages,
    cohesive,
    scaling,
    order,
    pairs: sheetPairs,
  });
  return { sourcePath, request, cleanup: () => fsp.rm(sourcePath, { force: true }) };
}
module.exports = { prepareFile };
