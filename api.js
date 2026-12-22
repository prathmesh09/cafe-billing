// Talks to the sheet script. Every request is a POST with the passcode in the body.
//
// Content-Type is text/plain on purpose: it keeps the browser from sending a preflight
// request, which Apps Script cannot answer.
//
// Errors thrown by send():
//   not_configured  no script address saved
//   bad_address     the address is not a full web address, so nothing was sent
//   offline         the request failed and the phone says it has no connection
//   unreachable     the request failed although the phone is online. Google's sign-in
//                   and error pages cannot be read from a web page, so a wrong address
//                   or a deployment that is not shared with "Anyone" ends up here too.
//   bad_response    something answered, but not the sheet script

import { BHUKUM } from './store.js';

const WEB_ADDRESS = /^https?:\/\//i;

const usableItem = (i) => Boolean(i)
  && typeof i.item === 'string' && i.item !== ''
  && typeof i.kitchen === 'string'
  && typeof i.category === 'string'
  && Number.isFinite(i.price) && i.price > 0;

// The café the sheet says this phone belongs to (see OUTLETS in apps-script/Code.gs), or
// null when what it says is damaged, which leaves the phone as it is. A sheet that names
// no café at all is Bhukum's, whose script predates the names: saying so (instead of
// leaving the phone as it is) is what turns a phone that was once on another café's
// sheet back into a Bhukum phone.
const usableTables = (t) => Array.isArray(t) && t.length > 0 && t.every((f) => Array.isArray(f) && f.length === 3
  && typeof f[0] === 'string' && typeof f[1] === 'string' && f[1] !== '' && Number.isInteger(f[2]) && f[2] > 0);
function usableOutlet(o) {
  if (!o || typeof o !== 'object' || typeof o.name !== 'string' || !o.name.trim()) return null;
  if (!usableTables(o.tables) || typeof o.tickets !== 'boolean') return null;
  return { name: o.name.trim(), tables: o.tables, tickets: o.tickets };
}

// The script waits up to 20 seconds for the sheet's lock before it runs a write, then takes
// a few seconds more. A phone that gives up sooner would send the message again while the
// script still runs the first copy. A read can simply be asked again, so reads stay short.
const READS = new Set(['getMenu', 'getToday', 'getOpen', 'getTickets', 'getBoard', 'getDashboard', 'firebaseToken']);
const READ_TIMEOUT_MS = 15000;
const WRITE_TIMEOUT_MS = 35000;
export const timeoutFor = (action) => (READS.has(action) ? READ_TIMEOUT_MS : WRITE_TIMEOUT_MS);

export function createApi({ fetch, getSettings, timeoutMs = null, isOnline = () => true, fb = null }) {
  async function send(message) {
    if (fb) {
      try {
        if (message.action === 'addTicket' && message.ticket) {
          fb.pushTickets([message.ticket]).catch(() => {});
        } else if (message.action === 'markReady' && message.ticketId) {
          fb.markTicketReady(message.ticketId).catch(() => {});
        } else if (message.action === 'putOpen' && message.order) {
          fb.saveOpenOrder(message.order).catch(() => {});
        } else if (message.action === 'closeOpen' && message.orderId) {
          fb.closeOpenOrder(message.orderId).catch(() => {});
        }
      } catch {
        // Realtime mirror failure never blocks primary sheet upload
      }
    }
    const { scriptUrl, passcode } = getSettings();
    const url = scriptUrl.trim();
    if (!url) throw new Error('not_configured');
    // Without this, "script.google.com/..." would be read as a path on the app's own
    // site and the passcode would be posted there.
    if (!WEB_ADDRESS.test(url)) throw new Error('bad_address');

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs ?? timeoutFor(message.action));
    let response;
    let text;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        redirect: 'follow',
        body: JSON.stringify({ key: passcode, ...message }),
        signal: controller.signal,
      });
      text = await response.text();
    } catch {
      throw new Error(isOnline() ? 'unreachable' : 'offline');
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) throw new Error('bad_response');
    let reply;
    try {
      reply = JSON.parse(text);
    } catch {
      throw new Error('bad_response');
    }
    if (reply === null || typeof reply !== 'object' || typeof reply.ok !== 'boolean') {
      throw new Error('bad_response');
    }
    return reply;
  }

  // Only ever returns a non-empty list of well-formed items, so a damaged or half-edited
  // Menu tab can never replace the menu saved on the phone.
  async function getMenu() {
    const reply = await send({ action: 'getMenu' });
    if (!reply.ok) throw new Error(reply.error || 'bad_response');
    if (!Array.isArray(reply.items) || !reply.items.every(usableItem)) throw new Error('bad_response');
    if (reply.items.length === 0) throw new Error('empty_menu');
    const outlet = reply.outlet === undefined || reply.outlet === null ? { ...BHUKUM } : usableOutlet(reply.outlet);
    return { items: reply.items, outlet };
  }

  // Today's bills for one outlet, from every phone, as the sheet has them.
  async function getToday(date, outlet) {
    const reply = await send({ action: 'getToday', date, outlet });
    if (!reply.ok) throw new Error(reply.error || 'bad_response');
    if (!Array.isArray(reply.bills)) throw new Error('bad_response');
    return reply.bills;
  }

  // The tables still waiting to pay, shared by every phone.
  async function getOpen() {
    const reply = await send({ action: 'getOpen' });
    if (!reply.ok) throw new Error(reply.error || 'bad_response');
    if (!Array.isArray(reply.orders)) throw new Error('bad_response');
    return reply.orders;
  }

  // The tickets one kitchen still has to make.
  async function getTickets(kitchen) {
    const reply = await send({ action: 'getTickets', kitchen });
    if (!reply.ok) throw new Error(reply.error || 'bad_response');
    if (!Array.isArray(reply.tickets)) throw new Error('bad_response');
    return reply.tickets;
  }

  // Every kitchen's waiting orders: the same list the TV shows.
  async function getBoard() {
    const reply = await send({ action: 'getBoard' });
    if (!reply.ok) throw new Error(reply.error || 'bad_response');
    if (!Array.isArray(reply.tickets)) throw new Error('bad_response');
    return reply.tickets;
  }

  // A sign-in pass for the live-orders database, for this phone and its kitchen.
  async function getFirebasePass(kitchen, device) {
    const reply = await send({ action: 'firebaseToken', kitchen, device });
    if (!reply.ok) throw new Error(reply.error || 'bad_response');
    if (typeof reply.token !== 'string' || !reply.token) throw new Error('bad_response');
    return reply.token;
  }

  // The owner's dashboard for one day (owner passcode only).
  async function getDashboard(date) {
    const reply = await send({ action: 'getDashboard', date });
    if (!reply.ok) throw new Error(reply.error || 'bad_response');
    if (!reply.dashboard || typeof reply.dashboard !== 'object' || reply.dashboard.date !== date) throw new Error('bad_response');
    return reply.dashboard;
  }

  return { send, getMenu, getToday, getOpen, getTickets, getBoard, getFirebasePass, getDashboard };
}
