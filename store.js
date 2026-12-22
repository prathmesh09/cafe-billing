// Everything the phone remembers. `storage` is localStorage or anything shaped like it.
//
// Bills, the upload queue and set-aside messages live under ONE key, so a bill and its
// queue entry are written together or not at all. Nothing is cached in memory: every
// call reads storage, so a failed write leaves the store's answers unchanged.
//
// How many times the sheet refused each queued message is kept under its own key
// (cb.uploads), so queue entries stay exactly as the sheet has always received them.

import { newTickets } from './tickets.js';

const KEYS = { settings: 'cb.settings', menu: 'cb.menu', sync: 'cb.sync', data: 'cb.data', sheetToday: 'cb.sheetToday', dashboard: 'cb.dashboard', uploads: 'cb.uploads' };
const KEEP_DASHBOARD_DAYS = 14;
// Until its sheet names another café, a phone is a Bhukum counter: tables G1-G9 and F1-F4,
// with kitchen tickets for Fresco and Pancham.
export const BHUKUM = { name: 'Bhukum', tables: [['Ground floor', 'G', 9], ['First floor', 'F', 4]], tickets: true };
const DEFAULT_SETTINGS = {
  outlet: BHUKUM.name, scriptUrl: '', passcode: '', tables: BHUKUM.tables, tickets: BHUKUM.tickets,
};
const DEFAULT_SYNC = { lastError: null, lastSuccessAt: null, lastErrorAt: null, lastErrorDetail: null };
const KEEP_DAYS = 7;
const CLOSED_KEEP_MS = KEEP_DAYS * 24 * 60 * 60 * 1000;

const pad = (n) => String(n).padStart(2, '0');

function daysBefore(date, days) {
  const [y, m, d] = date.split('-').map(Number);
  const then = new Date(y, m - 1, d - days);
  return `${then.getFullYear()}-${pad(then.getMonth() + 1)}-${pad(then.getDate())}`;
}

const billIdOf = (message) => (message.action === 'addBill' ? message.bill.id : message.billId);

// What makes two queue entries the same message. Newer entries carry an id (mid). Bill
// entries are one per bill. Older table entries have no id, so the whole entry is compared:
// two different tables never look the same.
export function messageKey(m) {
  if (m.mid) return `mid:${m.mid}`;
  if (m.action === 'addBill') return `bill:${m.bill?.id}`;
  if (m.action === 'cancelBill') return `cancel:${m.billId}`;
  return `json:${JSON.stringify(m)}`;
}
const sameMessage = (a, b) => Boolean(a && b) && messageKey(a) === messageKey(b);

const isBillMessage = (m) => m.action === 'addBill' || m.action === 'cancelBill';

let messageCount = 0;
const newMid = () => `m-${Date.now()}-${(messageCount += 1)}-${Math.random().toString(36).slice(2, 7)}`;
const tableMessage = (order) => ({ action: 'putOpen', mid: newMid(), order: { ...order } });
// billId is set when a table is closed by paying its bill: the sheet must not see the table
// closed before the bill is on it.
const closeMessage = (orderId, billId) => (billId
  ? { action: 'closeOpen', mid: newMid(), orderId, billId }
  : { action: 'closeOpen', mid: newMid(), orderId });
const ticketMessages = (tickets) => tickets.map((ticket) => ({ action: 'addTicket', mid: newMid(), ticket }));
const orderLabel = (o) => (o.table ? `Table ${o.table}` : `Order ${o.tag}`);

// Works out which items the kitchens have not been told about yet, remembers them on the
// order, and returns the messages that tell them. A café without a kitchen phone
// (settings.tickets false) tells nobody.
function sendToKitchens(order, time, ticketsOn) {
  if (!ticketsOn) return [];
  const { tickets, sent } = newTickets(order.lines, order.sent ?? {}, { label: orderLabel(order), time, idPrefix: newMid() });
  order.sent = sent;
  return ticketMessages(tickets);
}

const orderIdOf = (m) => (m.action === 'putOpen' ? m.order.id : m.action === 'closeOpen' ? m.orderId : null);

export function createStore(storage) {
  const read = (key, fallback) => {
    const raw = storage.getItem(key);
    return raw === null ? fallback : JSON.parse(raw);
  };
  const write = (key, value) => storage.setItem(key, JSON.stringify(value));

  // `open` holds orders kept for people who pay after eating. They are not bills yet.
  // `kitchen` is a separate queue for kitchen tickets, sent before anything else so the
  // kitchens hear about an order as fast as possible. `closed` remembers tables this phone
  // closed, so a sheet copy that still shows them open cannot bring them back.
  // `tableVersion` goes up on every change to open tables, so a sheet read that started
  // before a change can be thrown away.
  const ticketsOn = () => read(KEYS.settings, {}).tickets !== false;
  const readData = () => ({ bills: [], queue: [], rejected: [], open: [], kitchen: [], closed: [], tableVersion: 0, ...read(KEYS.data, {}) });
  // If the phone is full, the dashboard cache (fetched again whenever there is signal) makes
  // room. Still full after that: the error goes up, and the staff see "not saved".
  const writeData = (data) => {
    try {
      write(KEYS.data, data);
    } catch {
      storage.removeItem(KEYS.dashboard);
      write(KEYS.data, data);
    }
  };
  const touchTables = (data) => { data.tableVersion += 1; };
  const closeLocally = (data, id) => { data.closed.push({ id, at: Date.now() }); };
  // Forgets the try count of a message that has gone. Best effort: a stale count is harmless.
  const forget = (sent) => {
    try {
      const uploads = read(KEYS.uploads, {});
      const key = messageKey(sent);
      if (!(key in uploads)) return;
      delete uploads[key];
      write(KEYS.uploads, uploads);
    } catch {
      // nothing to forget, or storage refused: the count is only used for ordering
    }
  };
  // Removes the one message that matches `sent`, wherever it sits, and returns it.
  const takeOut = (list, sent) => {
    const i = list.findIndex((m) => sameMessage(m, sent));
    return i < 0 ? null : list.splice(i, 1)[0];
  };

  return {
    getSettings: () => ({ ...DEFAULT_SETTINGS, ...read(KEYS.settings, {}) }),
    saveSettings: (partial) => write(KEYS.settings, { ...read(KEYS.settings, {}), ...partial }),

    // A scanned setup code: { scriptUrl, passcode, kitchen }. The same sheet again (a new
    // passcode, or counter to kitchen) only updates the settings. Another café's sheet
    // must not inherit anything: bills and tables waiting here would be uploaded into the
    // wrong café's sheet, so the phone stays where it is ('unsent') until they have gone.
    // Then the old café's name, tables, menu, open tables and bills are all forgotten;
    // the new sheet sends its own.
    connect(code) {
      const old = read(KEYS.settings, {});
      if (!old.scriptUrl || old.scriptUrl === code.scriptUrl) {
        write(KEYS.settings, { ...old, ...code });
        return 'ok';
      }
      const data = readData();
      if (data.queue.length + data.kitchen.length > 0) return 'unsent';
      writeData({ ...data, bills: [], open: [], closed: [] });
      [KEYS.menu, KEYS.sheetToday, KEYS.dashboard, KEYS.sync, KEYS.uploads].forEach((key) => storage.removeItem(key));
      write(KEYS.settings, { ...code });
      return 'ok';
    },

    getMenu() {
      const menu = read(KEYS.menu, null);
      return menu && Array.isArray(menu.items) ? menu : { items: [], fetchedAt: null };
    },
    saveMenu: (items, fetchedAt) => write(KEYS.menu, { items, fetchedAt }),

    // The owner's dashboard, last loaded copy per day, so it opens without signal.
    getDashboardCache: (date) => read(KEYS.dashboard, {})[date] ?? null,
    setDashboardCache(date, bundle) {
      const all = { ...read(KEYS.dashboard, {}), [date]: bundle };
      const keep = Object.keys(all).sort().slice(-KEEP_DASHBOARD_DAYS);
      write(KEYS.dashboard, Object.fromEntries(keep.map((d) => [d, all[d]])));
    },

    // Counts on from the highest number seen today, on this phone or in the sheet, so a
    // phone that was wiped or rescanned does not start again at 1.
    nextBillNo(date) {
      const sheet = read(KEYS.sheetToday, null);
      const fromSheet = sheet && sheet.date === date ? sheet.bills : [];
      const numbers = [...readData().bills, ...fromSheet].filter((b) => b.date === date).map((b) => b.billNo);
      return Math.max(0, ...numbers) + 1;
    },

    // The sheet's copy of today's bills, as last fetched. Only one day is kept.
    saveSheetToday: (date, bills, fetchedAt) => write(KEYS.sheetToday, { date, bills, fetchedAt }),
    getSheetToday(date) {
      const sheet = read(KEYS.sheetToday, null);
      return sheet && sheet.date === date ? sheet : null;
    },

    // Today's bills from every phone: the sheet's copy plus this phone's bills (which may
    // not have reached the sheet yet). A cancel made on this phone wins.
    todayBills(date) {
      const byId = new Map();
      const sheet = read(KEYS.sheetToday, null);
      if (sheet && sheet.date === date) sheet.bills.forEach((b) => byId.set(b.id, b));
      readData().bills.filter((b) => b.date === date).forEach((b) => {
        const known = byId.get(b.id);
        if (!known || b.status === 'Cancelled') byId.set(b.id, b);
      });
      return [...byId.values()].sort((x, y) => y.billNo - x.billNo);
    },

    // Pass openId when the bill settles an open order: the order is closed in the same
    // write, so it can never be left open after it has been paid. If that order is no
    // longer open here (paid or closed on another phone), nothing is saved and 'order_gone'
    // is thrown, so the staff can be asked first: billing it again may bill the table twice.
    // `goneOrder` is their "bill it anyway": the order as it was when it was opened, so the
    // kitchens are not sent again what they already have.
    recordBill(bill, openId, { goneOrder = null } = {}) {
      const data = readData();
      const order = openId ? (data.open.find((o) => o.id === openId) ?? goneOrder) : null;
      if (openId && !order) throw new Error('order_gone');
      data.bills.push(bill);
      data.queue.push({ action: 'addBill', bill });
      if (openId) {
        data.open = data.open.filter((o) => o.id !== openId);
        data.queue.push(closeMessage(openId, bill.id));
        closeLocally(data, openId);
        touchTables(data);
      }
      // Whatever the kitchens have not had yet: everything for a counter bill, only the
      // last additions for a table.
      const label = order ? orderLabel(order) : `Bill #${bill.billNo}`;
      if (ticketsOn()) {
        const { tickets } = newTickets(bill.lines, order?.sent ?? {}, { label, time: bill.time, idPrefix: newMid() });
        data.kitchen.push(...ticketMessages(tickets));
      }
      writeData(data);
    },

    recordCancel(billId) {
      const data = readData();
      let bill = data.bills.find((b) => b.id === billId);
      if (!bill) {
        // A bill made on another phone, known from the sheet.
        const sheet = read(KEYS.sheetToday, null);
        const fromSheet = sheet ? sheet.bills.find((b) => b.id === billId) : null;
        if (!fromSheet) throw new Error('not_found');
        bill = { ...fromSheet };
        data.bills.push(bill);
      }
      bill.status = 'Cancelled';
      data.queue.push({ action: 'cancelBill', billId });
      writeData(data);
    },

    // Keeps an order open. A new order gets the next number (1, 2, 3 ... restarting once
    // nothing is open); an order that is already open is updated in place.
    // With a table, a new order for a table that already has one is added to it.
    // `sent` is given when an order that has gone is opened again: what its kitchens already
    // have, so nothing is cooked twice.
    holdOrder({ id, lines, table = null, sent = {} }, time) {
      const data = readData();
      touchTables(data);
      const existing = data.open.find((o) => o.id === id);
      if (existing) {
        existing.lines = lines;
        if (table) existing.table = table;
        data.kitchen.push(...sendToKitchens(existing, time, ticketsOn()));
        data.queue.push(tableMessage(existing));
        writeData(data);
        return existing.id;
      }
      const atTable = table ? data.open.find((o) => o.table === table) : null;
      if (atTable) {
        lines.forEach((line) => {
          const same = atTable.lines.find((l) => l.item === line.item && l.kitchen === line.kitchen);
          if (same) same.qty += line.qty;
          else atTable.lines.push({ ...line });
        });
        atTable.sent = { ...(atTable.sent ?? {}) };
        Object.entries(sent).forEach(([key, qty]) => { atTable.sent[key] = (atTable.sent[key] ?? 0) + qty; });
        data.kitchen.push(...sendToKitchens(atTable, time, ticketsOn()));
        data.queue.push(tableMessage(atTable));
        writeData(data);
        return atTable.id;
      }
      const tag = Math.max(0, ...data.open.map((o) => o.tag)) + 1;
      const order = { id: `open-${Date.now()}-${tag}-${Math.random().toString(36).slice(2, 6)}`, tag, time, lines, table, sent: { ...sent } };
      data.open.push(order);
      data.kitchen.push(...sendToKitchens(order, time, ticketsOn()));
      data.queue.push(tableMessage(order));
      writeData(data);
      return order.id;
    },

    // Moves an open order to another table. A free table just takes the order's new name;
    // a busy one gets the lines added to its own order and what its kitchens were sent
    // is added up too, so nothing is cooked twice and later additions still send only the
    // difference. Kitchens that already have the order get a notice saying where it went,
    // because their waiting tickets still carry the old table name.
    moveOrder(id, toTable, time) {
      const data = readData();
      const order = data.open.find((o) => o.id === id);
      if (!order) throw new Error('not_found');
      if (order.table === toTable) return { id, merged: false };
      touchTables(data);
      const was = order.table || `order ${order.tag}`;
      const kitchensTold = [...new Set(Object.entries(order.sent ?? {})
        .filter(([, qty]) => qty > 0).map(([key]) => key.split('|')[0]))];
      const target = data.open.find((o) => o.id !== id && o.table === toTable);
      let kept = order;
      if (target) {
        order.lines.forEach((line) => {
          const same = target.lines.find((l) => l.item === line.item && l.kitchen === line.kitchen);
          if (same) same.qty += line.qty;
          else target.lines.push({ ...line });
        });
        target.sent = { ...(target.sent ?? {}) };
        Object.entries(order.sent ?? {}).forEach(([key, qty]) => { target.sent[key] = (target.sent[key] ?? 0) + qty; });
        data.open = data.open.filter((o) => o.id !== id);
        kept = target;
        closeLocally(data, id);
      } else {
        order.table = toTable;
      }
      data.queue.push(tableMessage(kept));
      if (target) data.queue.push(closeMessage(id));
      const prefix = newMid();
      kitchensTold.forEach((kitchen) => {
        data.kitchen.push({ action: 'addTicket', mid: `${prefix}-${kitchen}`, ticket: {
          id: `${prefix}-${kitchen}`, kitchen, label: `Table ${toTable}`, time,
          items: [{ item: `Moved from ${was} to ${toTable}`, qty: 1 }],
        } });
      });
      writeData(data);
      return { id: kept.id, merged: Boolean(target) };
    },

    getOpenOrders: () => readData().open,

    // The counter for changes to open tables (see mergeSheetOpen).
    tableVersion: () => readData().tableVersion,

    // On a kitchen screen: a ticket made is queued as ready for the sheet.
    markTicketReady(ticketId) {
      const data = readData();
      data.kitchen.push({ action: 'markReady', mid: newMid(), ticketId });
      writeData(data);
    },

    dropOrder(id) {
      const data = readData();
      touchTables(data);
      data.open = data.open.filter((o) => o.id !== id);
      data.queue.push(closeMessage(id));
      closeLocally(data, id);
      writeData(data);
    },

    // Takes the sheet's list of open tables (shared by every phone). `sinceVersion` is
    // tableVersion() from before the sheet was asked: if a table changed here since, the
    // answer may be out of date, so it is not used and this returns false.
    // Tables changed or closed here but not yet uploaded (or set aside) keep this phone's
    // version, and tables closed here stay closed whatever the sheet says.
    mergeSheetOpen(sheetOrders, sinceVersion) {
      const data = readData();
      if (sinceVersion !== undefined && sinceVersion !== data.tableVersion) return false;
      const pending = new Set([...data.queue, ...data.rejected.map((r) => r.message)].map(orderIdOf).filter(Boolean));
      const closed = new Set(data.closed.map((c) => c.id));
      const mine = data.open.filter((o) => pending.has(o.id));
      // What the kitchens already have is never forgotten: the larger count wins, so a
      // sheet copy without it (or an older one) cannot make a table be sent again.
      const known = new Map(data.open.map((o) => [o.id, o.sent ?? {}]));
      const fromSheet = sheetOrders.filter((o) => !pending.has(o.id) && !closed.has(o.id)).map((o) => {
        const sent = { ...(o.sent ?? {}) };
        Object.entries(known.get(o.id) ?? {}).forEach(([key, qty]) => { sent[key] = Math.max(sent[key] ?? 0, qty); });
        return { ...o, sent };
      });
      data.open = [...fromSheet, ...mine];
      writeData(data);
      return true;
    },

    getBills(date) {
      const bills = readData().bills.reverse();
      return date === undefined ? bills : bills.filter((b) => b.date === date);
    },

    peekKitchen: () => readData().kitchen[0] ?? null,
    kitchenLength: () => readData().kitchen.length,
    // Kitchen tickets and bill messages as they are now, plus how often the sheet has
    // refused each one. Read once per step of an upload run.
    outbox: () => {
      const data = readData();
      return { kitchen: data.kitchen, queue: data.queue, uploads: read(KEYS.uploads, {}) };
    },
    dequeueKitchen(sent) {
      const data = readData();
      if (!takeOut(data.kitchen, sent)) return;
      writeData(data);
      forget(sent);
    },

    peekQueue: () => readData().queue[0] ?? null,
    queueLength: () => readData().queue.length,
    rejectedCount: () => readData().rejected.length,

    // `sent` is the message that was just delivered. Exactly that message is removed,
    // wherever it sits in the queue: the app can be open twice on one phone (installed app
    // plus a browser tab), and the other copy may have removed it already. Removing
    // "whatever is first" would then throw away a bill that was never uploaded.
    dequeue(sent) {
      const data = readData();
      if (!takeOut(data.queue, sent)) return;
      // A sheet read that started before this table reached the sheet does not know about it.
      if (orderIdOf(sent)) touchTables(data);
      writeData(data);
      forget(sent);
    },

    // The sheet refused this message for good. It is kept, aside, so nothing is lost.
    rejectMessage(sent, error) {
      const data = readData();
      const message = takeOut(data.queue, sent) ?? takeOut(data.kitchen, sent);
      if (!message) return;
      data.rejected.push({ message, error });
      writeData(data);
      forget(sent);
    },

    // The sheet refused this message for now. Counted, and kept where it is for the next try.
    noteRefusal(sent, error, detail = null) {
      const uploads = read(KEYS.uploads, {});
      const key = messageKey(sent);
      const tries = (uploads[key]?.tries ?? 0) + 1;
      uploads[key] = { tries, error, detail, at: new Date().toISOString() };
      write(KEYS.uploads, uploads);
      return tries;
    },

    // What is waiting, in the terms the counter staff see: bills (sales and cancels), table
    // updates, kitchen tickets, how many have been refused, and the oldest bill still waiting.
    backlog() {
      const data = readData();
      const uploads = read(KEYS.uploads, {});
      const refused = [...data.queue, ...data.kitchen].filter((m) => (uploads[messageKey(m)]?.tries ?? 0) > 0).length;
      const oldest = data.queue.find((m) => m.action === 'addBill');
      return {
        bills: data.queue.filter(isBillMessage).length,
        tables: data.queue.filter((m) => m.action === 'putOpen' || m.action === 'closeOpen').length,
        kitchen: data.kitchen.length,
        refused,
        rejectedBills: data.rejected.filter((r) => isBillMessage(r.message)).length,
        rejectedOther: data.rejected.filter((r) => !isBillMessage(r.message)).length,
        oldestBill: oldest ? { date: oldest.bill.date, time: oldest.bill.time } : null,
      };
    },

    getSyncState: () => ({ ...DEFAULT_SYNC, ...read(KEYS.sync, {}) }),
    setSyncState: (partial) => write(KEYS.sync, { ...read(KEYS.sync, {}), ...partial }),

    prune(today) {
      const data = readData();
      const cutoff = daysBefore(today, KEEP_DAYS);
      const waiting = new Set(data.queue.map(billIdOf));
      const kept = data.bills.filter((b) => b.date >= cutoff || waiting.has(b.id));
      const closedSince = Date.now() - CLOSED_KEEP_MS;
      const closed = data.closed.filter((c) => c.at >= closedSince);
      if (kept.length === data.bills.length && closed.length === data.closed.length) return;
      writeData({ ...data, bills: kept, closed });
    },
  };
}
