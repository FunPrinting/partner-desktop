'use strict';
/**
 * Per-printer page order and job splitting rules. Pure; no I/O.
 *
 * Reverse order (last page first):
 *   A face-up output tray puts each new sheet on top, so the job is sent last page first for
 *   page 1 to finish on top. A face-down tray (most lasers) already stacks in order; reversing
 *   it makes the stack backwards. The default, in order of trust:
 *     1. what the printer reports (PWG 5100.3 page-delivery-default, PWG 5100.2 output-bin)
 *     2. the printer type, when the model name tells (inkjet: on, laser: off)
 *     3. on (the behaviour before this was per printer, right for the Epson L3250 and most inkjets)
 *   The shop can override it per printer.
 *
 * Single job ("one cohesive job"):
 *   Sends a mixed colour/B&W document as one colour job instead of one job per colour run.
 *   Added for inkjets that pause, clean or eject a page between jobs. It charges B&W pages
 *   as colour on printers that count colour clicks (colour lasers), so the default is on only
 *   for printers known to be inkjets. The shop can override it per printer.
 *
 * Sheet pairs (pages 1-2, 3-4, ... with a blank to finish an odd page count):
 *   Used only when the file is double-sided AND the printer reports two-sided printing
 *   (sides-supported). Otherwise pages are ordered one by one.
 */

/** Model-name patterns. Checked laser first, so "Color LaserJet" is a laser. */
const LASER = /laser|\bhl-l|\bmfc-l|\bdcp-l|\bhl-\d|imageclass|i-sensys|imagerunner|\blbp\d|\bmf\d{3}|ecosys|taskalfa|bizhub|phaser|versalink|workcentre|altalink|\bxpress\b|\bml-\d|\bclp-\d|\bsl-[mc]\d|lexmark|ricoh|\bmp c?\d{4}|aculaser|\bal-[mc]\d/i;
const INKJET = /\bink|inkjet|deskjet|officejet|envy|smart tank|pagewide|photosmart|pixma|maxify|\bg\d{4}\b|ecotank|workforce|expression|stylus|\bepson\s+(l|et-|xp-|wf-)\d|\bmfc-j|\bdcp-j|\bdcp-t|\bmfc-t|\bhl-j/i;

/** 'inkjet' | 'laser' | undefined, from the printer's make and model (driver) or name. */
function printerKind(printer) {
  const text = [printer?.driver, printer?.makeAndModel, printer?.displayName, printer?.name].filter(Boolean).join(' ');
  if (!text) return undefined;
  if (LASER.test(text)) return 'laser';
  if (INKJET.test(text)) return 'inkjet';
  return undefined;
}

const first = (v) => (Array.isArray(v) ? v[0] : v);
const list = (v) => (Array.isArray(v) ? v : v == null ? [] : [v]).map(String);

/**
 * Does the host need to reverse pages for this printer, according to what it reports?
 * true / false, or undefined when the printer does not say.
 *
 * page-delivery (PWG 5100.3) describes the finished stack:
 *   same-order-face-up      sheets land face up in sending order: page N on top -> reverse
 *   reverse-order-face-up   the printer reverses itself: page 1 on top          -> don't
 *   same-order-face-down    face down in order: page 1 on top when turned over  -> don't
 *   reverse-order-face-down the printer reverses face down: backwards           -> reverse
 * output-bin (PWG 5100.2): 'face-up' -> reverse, 'face-down' -> don't.
 */
function reportedReverse(caps) {
  if (!caps) return undefined;
  const delivery = first(caps.pageDeliveryDefault);
  const fromDelivery = {
    'same-order-face-up': true,
    'reverse-order-face-down': true,
    'reverse-order-face-up': false,
    'same-order-face-down': false,
  }[delivery];
  if (fromDelivery !== undefined) return fromDelivery;
  const bin = first(caps.outputBinDefault);
  if (bin === 'face-up') return true;
  if (bin === 'face-down') return false;
  // No usable default: a printer with only face-up (or only face-down) bins
  const bins = list(caps.outputBinSupported);
  const up = bins.includes('face-up');
  const down = bins.includes('face-down');
  if (up && !down) return true;
  if (down && !up) return false;
  return undefined;
}

/** { value, source: 'printer' | 'type' | 'default' } */
function reverseOrderDefault(printer) {
  const reported = reportedReverse(printer?.caps);
  if (reported !== undefined) return { value: reported, source: 'printer' };
  const kind = printerKind(printer);
  if (kind === 'inkjet') return { value: true, source: 'type' };
  if (kind === 'laser') return { value: false, source: 'type' };
  return { value: true, source: 'default' };
}

/** { value, source: 'type' | 'default' } */
function singleJobDefault(printer) {
  return printerKind(printer) === 'inkjet' ? { value: true, source: 'type' } : { value: false, source: 'default' };
}

/**
 * Effective settings for one printer: the shop's choice when it made one, else the default.
 * @param {object} printer  registry entry ({ name, driver, caps })
 * @param {object} [saved]  stored per-printer settings ({ reverseOrder?, singleJob? })
 */
function printSettings(printer, saved = {}) {
  const rev = reverseOrderDefault(printer);
  const single = singleJobDefault(printer);
  const kind = printerKind(printer);
  return {
    kind,
    reverseOrder: typeof saved.reverseOrder === 'boolean' ? saved.reverseOrder : rev.value,
    reverseOrderSource: typeof saved.reverseOrder === 'boolean' ? 'shop' : rev.source,
    reverseOrderDefault: rev.value,
    singleJob: typeof saved.singleJob === 'boolean' ? saved.singleJob : single.value,
    singleJobSource: typeof saved.singleJob === 'boolean' ? 'shop' : single.source,
    singleJobDefault: single.value,
  };
}

/** Sheet-pair order only for a double-sided file on a printer that reports two-sided printing. */
function usesSheetPairs(file, printer) {
  return file?.sided === 'double' && printer?.caps?.duplex === true;
}

/** How to lay out one file for the printer chosen for it. */
function layoutFor(file, printer) {
  return {
    reverseOrder: Boolean(printer?.reverseOrder),
    cohesive: Boolean(printer?.singleJob),
    pairs: usesSheetPairs(file, printer),
  };
}

module.exports = { printerKind, reportedReverse, reverseOrderDefault, singleJobDefault, printSettings, usesSheetPairs, layoutFor };
