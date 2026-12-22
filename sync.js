// Upload queue. Sends waiting kitchen tickets, table updates and bills to the sheet.
//
// One refused message never holds up the rest. The rules, in order:
// - Kitchen tickets go first, then table updates and bills in the order they were made.
// - A message the sheet refuses for now is skipped for the rest of this run, together with
//   every later message about the same bill, order or ticket, so those stay in order. It
//   stays queued and is counted, and the next run tries the messages that have been tried
//   least first, so a few repeat failures cannot starve the healthy ones.
// - Each run refuses only a limited number of messages (BUDGET), so a broken sheet is not
//   hammered.
// - A failure of the connection, the passcode or the address stops the run at once:
//   trying each message would only fail the same way.

import { messageKey } from './store.js';

// Replies that mean "this message will never be accepted". Set aside, never retried.
const PERMANENT = new Set(['bad_request', 'unknown_action']);
// Replies that mean the whole run is pointless: stop now.
const STOP = new Set(['bad_passcode', 'not_configured', 'bad_address', 'offline', 'unreachable', 'bad_response']);
// Of those, the ones that may be about this message in particular (a timeout or a broken
// reply from the script): that message is counted as tried, so it does not stay first forever.
const COUNTED_STOP = new Set(['unreachable', 'bad_response']);
// How many refused messages one run may try, per kind. Kitchen, table and bill refusals are
// counted apart, so bad table updates can never use up the budget for bills.
const BUDGET = { kitchen: 10, table: 10, bill: 20 };

const kindOf = (m) => {
  if (m.action === 'addTicket' || m.action === 'markReady') return 'kitchen';
  if (m.action === 'putOpen' || m.action === 'closeOpen') return 'table';
  return 'bill';
};

// The chain a message belongs to: messages sharing a key must go in queue order. `needs`
// lists chains that must be finished first: a table close waits for its bill.
function chainOf(m) {
  switch (m.action) {
    case 'addBill': return { own: [`bill:${m.bill?.id}`], needs: [] };
    case 'cancelBill': return { own: [`bill:${m.billId}`], needs: [] };
    case 'putOpen': return { own: [`order:${m.order?.id}`], needs: [] };
    case 'closeOpen': return { own: [`order:${m.orderId}`], needs: m.billId ? [`bill:${m.billId}`] : [] };
    case 'addTicket': return { own: [`ticket:${m.ticket?.id}`], needs: [] };
    case 'markReady': return { own: [`ticket:${m.ticketId}`], needs: [] };
    default: return { own: [`other:${messageKey(m)}`], needs: [] };
  }
}

// Which message to try next, or null. Only the first pending message of each chain is a
// candidate, and a chain that failed in this run is skipped. Among the candidates the
// least-tried goes first, then kitchen, then queue order.
function pick(box, blocked, budget) {
  const seen = new Set();
  const candidates = [];
  const entries = [
    ...box.kitchen.map((m, pos) => ({ m, pos, kitchen: 0 })),
    ...box.queue.map((m, pos) => ({ m, pos, kitchen: 1 })),
  ];
  for (const { m, pos, kitchen } of entries) {
    const { own, needs } = chainOf(m);
    const behindPending = own.some((k) => seen.has(k));
    const failedHere = own.some((k) => blocked.has(k));
    const waitingOn = needs.some((k) => blocked.has(k) || seen.has(k));
    own.forEach((k) => seen.add(k));
    if (behindPending || failedHere || waitingOn) continue;
    const kind = kindOf(m);
    if (budget[kind] <= 0) continue;
    const tries = box.uploads[messageKey(m)]?.tries ?? 0;
    candidates.push({ m, own, kind, tries, kitchen, pos });
  }
  candidates.sort((a, b) => a.tries - b.tries || a.kitchen - b.kitchen || a.pos - b.pos);
  return candidates[0] ?? null;
}

// `lock(run)` runs `run` while holding a phone-wide upload lock and resolves to its
// result, or resolves to null without running it when another copy of the app (a second
// tab, or the installed app next to a browser tab) is already uploading.
// `onProgress()` is called after every attempt, so the screen can count down.
export function createSync({ store, send, now = () => new Date(), lock = (run) => run(), onProgress = () => {} }) {
  let running = null;
  // A flush asked for while one is running is not dropped: the run goes round once more
  // when it ends, so nothing added at the last moment waits for the next retry.
  let again = false;
  // Set when a run stopped because the connection, passcode or address failed.
  let stoppedRun = false;

  async function attempt(m) {
    try {
      const reply = await send(m);
      return reply && typeof reply === 'object' ? reply : { ok: false, error: 'bad_response' };
    } catch (e) {
      return { ok: false, error: e.message || 'bad_response' };
    }
  }

  async function run() {
    const blocked = new Set();
    const budget = { ...BUDGET };
    let sent = 0;
    let error = null;
    let detail = null;
    stoppedRun = false;
    for (;;) {
      let next;
      let reply;
      try {
        next = pick(store.outbox(), blocked, budget);
        if (!next) break;
        reply = await attempt(next.m);
        const code = reply.ok ? null : (reply.error || 'bad_response');
        if (reply.ok) {
          if (next.kitchen === 0) store.dequeueKitchen(next.m);
          else { store.dequeue(next.m); sent += 1; }
        } else if (PERMANENT.has(code)) {
          store.rejectMessage(next.m, code);
        } else if (STOP.has(code)) {
          error = code;
          detail = reply.detail ?? null;
          if (COUNTED_STOP.has(code)) store.noteRefusal(next.m, code, detail);
          stoppedRun = true;
          break;
        } else {
          error = code;
          detail = reply.detail ?? null;
          store.noteRefusal(next.m, code, detail);
          next.own.forEach((k) => blocked.add(k));
          budget[next.kind] -= 1;
        }
      } catch {
        // The phone's storage refused a write. Stop: going on could send a bill twice.
        error = 'storage_failed';
        stoppedRun = true;
        break;
      }
      try { onProgress(); } catch { /* the screen is only told, never asked */ }
    }
    const at = now().toISOString();
    try {
      const patch = error
        ? { lastError: error, lastErrorAt: at, lastErrorDetail: detail }
        : { lastError: null, lastErrorDetail: null };
      if (sent > 0) patch.lastSuccessAt = at;
      store.setSyncState(patch);
    } catch {
      // the status lines will show the older state; the queue itself is safe
    }
    return { sent, remaining: store.queueLength(), error };
  }

  async function runIfFree() {
    stoppedRun = false;
    const result = await lock(run);
    return result ?? { sent: 0, remaining: store.queueLength(), error: null };
  }

  return {
    busy: () => running !== null,
    flush() {
      if (running) {
        again = true;
        return running;
      }
      // The run starts on the next tick, so `running` is already set when a send inside it
      // asks for another flush. Starting it at once would let two runs pick the same bill.
      running = Promise.resolve().then(async () => {
        let result;
        do {
          again = false;
          result = await runIfFree();
        } while (again && !stoppedRun);
        return result;
      }).finally(() => {
        running = null;
      });
      return running;
    },
  };
}
