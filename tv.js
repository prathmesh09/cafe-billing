// The orders screen on the kitchen TV: only looks, never bills or clears anything.
//
// Written in old-style JavaScript on purpose (var, function, XMLHttpRequest, no imports):
// cheap Android TVs are slow and often have a browser many years old. It asks the sheet
// for the waiting orders, and redraws only when the list has really changed.
/* eslint-disable no-var */
(function (root) {
  'use strict';

  var ASK_EVERY = 4000;     // pause between two asks
  var GIVE_UP = 15000;      // an ask without an answer
  var STALE_AFTER = 40000;  // no good answer this long: say the list may be old
  var SLOW = 10;            // minutes: amber
  var LATE = 15;            // minutes: red
  var NEW_FOR = 30000;      // a new order stays blue this long

  // The same link shape as setup-link.js: #c=<script>~<code>
  function parseLink(hash) {
    var m = /^#c=([^~&]+)~([^&]+)/.exec(hash || '');
    if (!m) return null;
    try {
      var script = decodeURIComponent(m[1]);
      var code = decodeURIComponent(m[2]);
      if (/^https?:\/\//i.test(script)) return { url: script, code: code };
      if (!/^[A-Za-z0-9_-]{20,}$/.test(script)) return null;
      return { url: 'https://script.google.com/macros/s/' + script + '/exec', code: code };
    } catch (e) {
      return null;
    }
  }

  function escapeHtml(value) {
    return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function mood(mins) { return mins >= LATE ? 'is-late' : mins >= SLOW ? 'is-slow' : ''; }

  function cardHtml(ticket, isNew) {
    var lines = '';
    for (var i = 0; i < ticket.items.length; i++) {
      lines += '<p><b>' + escapeHtml(ticket.items[i].qty) + '</b> ' + escapeHtml(ticket.items[i].item) + '</p>';
    }
    return '<div class="card ' + (isNew ? 'is-new' : mood(ticket.mins)) + '" data-id="' + escapeHtml(ticket.id) + '">' +
      '<div class="top"><span class="mins">' + (isNew ? 'NEW' : ticket.mins + ' min') + '</span>' +
      escapeHtml(ticket.label) + '</div>' + lines + '</div>';
  }

  // Which orders are on the screen. While this is the same nothing is laid out again, only
  // the minutes and colours change.
  function signature(reply) {
    var parts = [reply.kitchens.join()];
    for (var i = 0; i < reply.tickets.length; i++) parts.push(reply.tickets[i].id);
    return parts.join('|');
  }

  root.TvBoard = { parseLink: parseLink, cardHtml: cardHtml, signature: signature };
  if (!root.document) return;

  var doc = root.document;
  var place = doc.getElementById('kitchens');
  var bar = doc.getElementById('bar');
  var link = parseLink(root.location.hash);
  try {
    if (link) root.localStorage.setItem('cb.tv', root.location.hash);
    else link = parseLink(root.localStorage.getItem('cb.tv'));
  } catch (e) { /* no storage on this TV: the link itself still works */ }

  function text(id, value) {
    var el = doc.getElementById(id);
    if (el.textContent !== value) el.textContent = value;
  }

  var seen = null;      // id -> when it first appeared here; null until the first answer
  var drawn = '';
  var lastGood = 0;
  var lastError = '';
  var opened = new Date();

  function isNew(id) { return seen[id] > 0 && new Date().getTime() - seen[id] < NEW_FOR; }

  // Puts cards in the lanes from the oldest on, and returns how many did not fit.
  function fill(lanes, tickets) {
    var lane = 0;
    for (var i = 0; i < tickets.length; i++) {
      var holder = doc.createElement('div');
      holder.innerHTML = cardHtml(tickets[i], isNew(tickets[i].id));
      var card = holder.firstChild;
      lanes[lane].appendChild(card);
      // The first card of a lane always stays, however long it is.
      while (lanes[lane].children.length > 1 && card.offsetTop + card.offsetHeight > lanes[lane].clientHeight) {
        lanes[lane].removeChild(card);
        lane += 1;
        if (lane === lanes.length) return tickets.length - i;
        lanes[lane].appendChild(card);
      }
    }
    return 0;
  }

  function drawKitchen(name, index, count, tickets) {
    var box = doc.createElement('div');
    box.className = 'kitchen k' + (index % 3);
    box.style.left = (index * 100 / count) + '%';
    box.style.width = (100 / count) + '%';
    box.innerHTML = '<h1><span></span>' + escapeHtml(name) + '</h1>';
    place.appendChild(box);
    if (!tickets.length) {
      box.insertAdjacentHTML('beforeend', '<div class="lane big" style="left:0;width:100%"><p class="none">No orders waiting</p></div>');
      return;
    }
    // Large letters in one lane while everything fits, else smaller letters in two lanes.
    var hidden = 0;
    var sizes = [['big', 1], ['small', 2], ['tiny', 2]];
    for (var s = 0; s < sizes.length; s++) {
      var lanes = [];
      for (var l = 0; l < sizes[s][1]; l++) {
        var lane = doc.createElement('div');
        lane.className = 'lane ' + sizes[s][0];
        lane.style.left = (l * 100 / sizes[s][1]) + '%';
        lane.style.width = (100 / sizes[s][1]) + '%';
        box.appendChild(lane);
        lanes.push(lane);
      }
      hidden = fill(lanes, tickets);
      if (!hidden || s === sizes.length - 1) break;
      for (l = 0; l < lanes.length; l++) box.removeChild(lanes[l]);
    }
    box.querySelector('h1 span').textContent = hidden ? tickets.length + ' (' + hidden + ' not shown)' : String(tickets.length);
  }

  function refreshCards(tickets) {
    var cards = place.querySelectorAll('.card');
    for (var c = 0; c < cards.length; c++) {
      for (var t = 0; t < tickets.length; t++) {
        if (tickets[t].id !== cards[c].getAttribute('data-id')) continue;
        var fresh = isNew(tickets[t].id);
        var look = 'card ' + (fresh ? 'is-new' : mood(tickets[t].mins));
        var wait = fresh ? 'NEW' : tickets[t].mins + ' min';
        if (cards[c].className !== look) cards[c].className = look;
        var label = cards[c].querySelector('.mins');
        if (label.textContent !== wait) label.textContent = wait;
      }
    }
  }

  function draw(reply) {
    var now = new Date().getTime();
    var next = {};
    var fresh = false;
    for (var i = 0; i < reply.tickets.length; i++) {
      var id = reply.tickets[i].id;
      if (seen && seen[id] === undefined) fresh = true;
      next[id] = seen ? (seen[id] === undefined ? now : seen[id]) : 0; // 0: was here when the TV opened
    }
    seen = next;
    if (fresh) ring();
    var look = signature(reply);
    if (look === drawn) {
      refreshCards(reply.tickets);
      return;
    }
    drawn = look;
    text('message', '');
    place.innerHTML = '';
    for (var k = 0; k < reply.kitchens.length; k++) {
      var mine = [];
      for (var t = 0; t < reply.tickets.length; t++) if (reply.tickets[t].kitchen === reply.kitchens[k]) mine.push(reply.tickets[t]);
      drawKitchen(reply.kitchens[k], k, reply.kitchens.length, mine);
    }
  }

  // ---------- Sound: TVs allow it only after a button press ----------

  var Audio = root.AudioContext || root.webkitAudioContext;
  var audio = null;
  try { audio = Audio ? new Audio() : null; } catch (e) { audio = null; }

  function ring() {
    if (!audio || audio.state !== 'running') return;
    for (var n = 0; n < 6; n++) {
      var tone = audio.createOscillator();
      var gain = audio.createGain();
      tone.frequency.value = n % 2 ? 784 : 988;
      gain.gain.value = 0.4;
      tone.connect(gain);
      gain.connect(audio.destination);
      tone.start(audio.currentTime + n * 0.25);
      tone.stop(audio.currentTime + n * 0.25 + 0.18);
    }
  }

  function wakeSound() {
    if (!audio || audio.state === 'running') return;
    var woken = audio.resume && audio.resume();
    if (woken && woken.then) woken.then(function () { ring(); status(); });
  }
  doc.addEventListener('keydown', wakeSound);
  doc.addEventListener('click', wakeSound);

  // ---------- The line at the bottom ----------

  function status() {
    var now = new Date();
    var pad = function (n) { return (n < 10 ? '0' : '') + n; };
    text('clock', pad(now.getHours()) + ':' + pad(now.getMinutes()));
    var old = lastGood ? now.getTime() - lastGood > STALE_AFTER : now.getTime() - opened.getTime() > STALE_AFTER;
    if (lastError === 'bad_passcode') {
      bar.className = 'bad';
      text('status', 'This link no longer works. Get a new one from the sheet: Show the TV orders link.');
    } else if (old) {
      bar.className = 'bad';
      text('status', 'NO CONNECTION. This list may be old: ask the counter.');
    } else {
      bar.className = '';
      text('status', !lastGood ? 'Connecting...' : audio && audio.state !== 'running' ? 'Live. Press OK on the remote for sound.' : 'Live');
    }
  }

  // ---------- Asking the sheet ----------

  function ask() {
    var request = new root.XMLHttpRequest();
    var finished = false;
    function done(error, reply) {
      if (finished) return;
      finished = true;
      lastError = error;
      if (reply) {
        lastGood = new Date().getTime();
        draw(reply);
      }
      status();
      // A fresh start each morning: an old TV browser fills its memory over days.
      var now = new Date();
      if (reply && now.getHours() === 6 && now.getTime() - opened.getTime() > 7200000) {
        root.location.reload();
        return;
      }
      root.setTimeout(ask, error === 'bad_passcode' ? 60000 : ASK_EVERY);
    }
    request.onreadystatechange = function () {
      if (request.readyState !== 4) return;
      var reply = null;
      try { reply = JSON.parse(request.responseText); } catch (e) { /* not our answer */ }
      if (reply && reply.ok && reply.kitchens && reply.tickets) done('', reply);
      else done(reply && reply.error ? reply.error : 'network', null);
    };
    request.onerror = function () { done('network', null); };
    request.ontimeout = function () { done('network', null); };
    // text/plain keeps this a simple request; the Google script cannot answer a preflight.
    request.open('POST', link.url, true);
    request.timeout = GIVE_UP;
    request.setRequestHeader('Content-Type', 'text/plain;charset=utf-8');
    request.send(JSON.stringify({ action: 'getBoard', key: link.code }));
  }

  root.addEventListener('hashchange', function () { root.location.reload(); });
  if (!link) {
    text('message', 'This TV is not set up yet. Open the TV link from the billing sheet: Show the TV orders link.');
    return;
  }
  text('message', 'Loading orders...');
  status();
  root.setInterval(status, 5000);
  ask();
}(typeof window === 'undefined' ? globalThis : window));
