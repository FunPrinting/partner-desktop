/**
 * Pure helpers for the shop's job tools (Jobs page, order window, Settings and Shop pages):
 * which buttons a job gets, and the text around them. No DOM here, so the rules are
 * unit-tested (test/ui/jobTools.test.js). Loaded as a plain script in the windows and
 * with require() in tests.
 */

const JOB_ACTION_LABEL = {
  retry: 'Retry',
  cancel: 'Cancel & refund',
  dismiss_attention: 'Mark handled',
  reprint: 'Print again',
};

/**
 * The shop actions to offer for a print job, in display order.
 *   failed                         Retry, Cancel & refund
 *   needs attention, waiting       Retry, Cancel & refund, Mark handled
 *   needs attention, elsewhere     Mark handled
 *   printed                        Print again
 * Nothing for a job this computer is printing right now, or a cancelled one.
 */
function jobActionsFor(job, { currentJobId = null } = {}) {
  if (!job || !job.jobId || job.status === 'cancelled') return [];
  const attention = Boolean(job.needsAttention);
  if (job.jobId === currentJobId) return [];
  const out = [];
  if (job.status === 'printed') out.push('reprint');
  else if (job.status === 'failed' || (attention && job.status === 'queued')) out.push('retry', 'cancel');
  if (attention) out.push('dismiss_attention');
  return out;
}

/** "Failed 3 times · Paper jam", or '' when nothing went wrong. */
function jobProblemText(job) {
  if (!job) return '';
  const parts = [];
  const failures = Number(job.failureCount) || 0;
  if (failures > 0) parts.push(`Failed ${failures} ${failures === 1 ? 'time' : 'times'}`);
  if (job.lastError) parts.push(String(job.lastError));
  if (typeof job.needsAttention === 'string' && job.needsAttention && !parts.some((p) => job.needsAttention.includes(p))) parts.push(job.needsAttention);
  return parts.join(' · ');
}

/** "Printed again 2 times", or ''. */
function reprintText(job) {
  const n = Number(job?.reprintCount) || 0;
  return n > 0 ? `Printed again ${n} ${n === 1 ? 'time' : 'times'}` : '';
}

/** What cancelling does to the customer's money, for the confirm dialog. */
function cancelExplanation(paymentMethod) {
  if (paymentMethod === 'cod') return 'This is a Cash on Pickup order: nothing was paid online, so the order is just cancelled. Tell the customer not to come for it.';
  return 'The customer paid online, so they are refunded automatically. A refund can take a few days to reach their account.';
}

/** The toast after a cancel. */
function cancelResultText(result, paymentMethod) {
  if (paymentMethod === 'cod') return 'Order cancelled.';
  if (result?.refundPending) return 'Order cancelled. The refund is being processed.';
  if (result?.refundId) return 'Order cancelled and the customer refunded.';
  return 'Order cancelled.';
}

/** The server could not be reached at all (so a local reprint may be offered). */
function isNetworkFailure(result) {
  return Boolean(result && !result.ok && (result.network || result.status === 0));
}

/** "Print again" is a server reprint, offered for printed orders with a print job. */
function canReprintOrder(order) {
  return Boolean(order?.job?.jobId && order.job.status === 'printed' && !['cancelled', 'refunded'].includes(order.status));
}

/** Shops that can take orders. */
function activeShops(shops) {
  return (Array.isArray(shops) ? shops : []).filter((s) => s && s._id && s.isActive !== false);
}

/** Hint under "This computer is at": shown when several shops exist and none is chosen. */
function deviceShopHint(shops, selectedShopId) {
  if (activeShops(shops).length > 1 && !selectedShopId) return 'Orders from all shops will print here.';
  return '';
}

if (typeof module === 'object' && module.exports) {
  module.exports = {
    JOB_ACTION_LABEL,
    jobActionsFor,
    jobProblemText,
    reprintText,
    cancelExplanation,
    cancelResultText,
    isNetworkFailure,
    canReprintOrder,
    activeShops,
    deviceShopHint,
  };
}
