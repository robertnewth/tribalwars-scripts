/*
 * Snipe Tool + Confirm Enhancer
 * made by Ricardo/Bottenkraker (fixed by Bobertini/Gamofe)
 *
 * Revised for the Script Library review ("Please separate UI mounting from data reads and start new reads only after a
 * manual action. Replace automatic retries with a Retry button and use a shared request limiter."):
 * - Opening the confirm screen only draws the tool. The commands to the target village are read only when the player
 *   clicks "Load commands" (and again only with "Reload commands").
 * - No automatic retries: a failed read shows the error and a "Retry" button.
 * - Every read goes through one shared request limiter (window.twRequestLimiter): one request at a time, at least
 *   200 ms between requests, shared with every script that uses the same limiter.
 * Also:
 * - The game's own timers are left alone (no override of Timing.tickHandlers): the countdowns are the tool's own.
 * - The read page is parsed with DOMParser and its <script> elements are removed: nothing from it runs.
 * - One animation frame loop instead of a 144 fps interval; it stops when the confirm screen is gone or the attack is sent.
 * - No globals besides the shared limiter, the map observer and enableIncomingsClicker.
 * - The server/computer time zone difference keeps its sign (it was Math.abs: wrong when the server is ahead).
 * - The delay is added once to a land time passed in the link (it was added twice).
 *
 * Optional settings before the script: timeColor, waitingColor, noDateColor, timeBarWidth.
 */
(() => {
  'use strict';

  const setting = (name, fallback) => (typeof window[name] !== 'undefined' ? window[name] : fallback);
  const timeColor = setting('timeColor', 'green');
  const waitingColor = setting('waitingColor', '#ff9933');
  const noDateColor = setting('noDateColor', 'green');
  const timeBarWidth = setting('timeBarWidth', false);

  // ---------- shared request limiter ----------
  // One queue for every script that uses it: one request at a time, at least GAP_MS between two requests. No retries.
  const GAP_MS = 200;
  const limiter = window.twRequestLimiter && typeof window.twRequestLimiter.run === 'function'
    ? window.twRequestLimiter
    : (window.twRequestLimiter = (() => {
      let chain = Promise.resolve();
      let last = 0;
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      return {
        run(task) {
          const job = chain.then(async () => {
            // a timer can fire a millisecond early: wait until the gap has really passed
            for (let wait = last + GAP_MS - Date.now(); wait > 0; wait = last + GAP_MS - Date.now()) await sleep(wait);
            try {
              return await task();
            } finally {
              last = Date.now();
            }
          });
          chain = job.catch(() => {});
          return job;
        },
      };
    })());
  // the page as text: jQuery neither parses nor runs anything in it
  const getText = (url) => limiter.run(() => new Promise((resolve, reject) => {
    $.ajax({ url, dataType: 'text' })
      .done((text) => resolve(text))
      .fail((xhr, status, error) => reject(new Error(error || status || 'request failed')));
  }));

  // ---------- helpers ----------
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const pad = (n) => String(n).padStart(2, '0');
  const serverNow = () => Math.round(Timing.getCurrentServerTime());
  const readJson = (key) => {
    try {
      return JSON.parse(localStorage.getItem(key)) || {};
    } catch (e) {
      return {};
    }
  };
  const refParam = (name) => {
    try {
      return new URL(document.referrer).searchParams.get(name);
    } catch (e) {
      return null;
    }
  };
  function msToDatetimeLocal(ms) {
    const d = new Date(ms);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }
  // The times typed or picked are the server's clock read as this computer's clock. The difference between the two
  // clocks, in whole hours and with its sign, turns them into real time.
  const serverWallClock = () => {
    const m = $('#serverTime').closest('p').text().match(/\d+/g) || [];
    if (m.length < 6) return null;
    const [hour, min, sec, day, month, year] = m;
    return new Date(year, month - 1, day, hour, min, sec).getTime();
  };
  const wall = serverWallClock();
  const serverOffset = wall === null ? 0 : Math.round((wall - serverNow()) / 36e5) * 36e5;
  const toReal = (wallMs) => wallMs - serverOffset;
  const countdown = (ms) => {
    if (ms <= 0) return null;
    const s = Math.floor(ms / 1000);
    return `${Math.floor(s / 3600)}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}`;
  };

  // ---------- settings ----------
  const SNIPE_KEY = `${game_data.world}snipesettings`;
  const CONFIRM_KEY = `${game_data.world}confirmenhancersettings`;
  const S = { msGoal: 0, timeGoal: 0, remember: false, delay: 0, remember2: false, duration: 0, sendReal: null, villageUrl: '', title: '', frame: 0, timer: 0, sound: false };
  function loadSettings() {
    const snipe = readJson(SNIPE_KEY);
    S.remember = !!snipe.remember;
    S.msGoal = +snipe.msGoal || 0;
    S.timeGoal = +snipe.timeGoal || 0;
    const confirm = readJson(CONFIRM_KEY);
    S.remember2 = !!confirm.remember;
    S.delay = parseInt(confirm.delay, 10) || 0;
  }
  function saveSnipe() {
    const s = S.remember ? { msGoal: S.msGoal, timeGoal: S.timeGoal, remember: true } : { msGoal: 0, timeGoal: 0, remember: false };
    localStorage.setItem(SNIPE_KEY, JSON.stringify(s));
  }
  function saveConfirm() {
    const s = S.remember2 ? { delay: S.delay, remember: true } : { delay: 0, remember: false };
    localStorage.setItem(CONFIRM_KEY, JSON.stringify(s));
  }

  // ---------- style ----------
  if (!document.getElementById('st_style')) {
    const style = document.createElement('style');
    style.id = 'st_style';
    style.textContent = '#progress_bar{width:100%;height:20px;background-color:grey}'
      + '#time{width:100%;height:20px;text-align:center;vertical-align:middle;padding-top:3px}'
      + '#bar{width:0%;background:green;height:20px;margin-top:-23px}'
      + '#watermark{font-size:6px;color:grey;text-align:right;margin-top:-10px}'
      + '#st_status{margin-left:6px}';
    document.head.appendChild(style);
  }

  // ---------- the tool on the confirm screen (drawing only, no reads) ----------
  function mount() {
    const arrival = document.getElementById('date_arrival');
    const form = document.getElementById('command-data-form');
    if (!arrival || !form || document.getElementById('progress_bar')) return; // not a confirm screen, or already there
    loadSettings();
    S.duration = (Number($('#date_arrival span').data('duration')) || 0) * 1000;
    S.title = document.title;
    S.sound = false;
    const anchor = form.querySelector('.village_anchor a');
    S.villageUrl = anchor ? anchor.href : '';

    arrival.insertAdjacentHTML('beforeend',
      '<div id="progress_bar"><div id="time"></div><div id="bar"></div></div>'
      + '<div>snipe time: <input type="datetime-local" max="9999-12-31T23:59:59" id="timegoal" step="1"></div>'
      + '<div>snipe ms: <input type="number" id="msgoal" style="width:100px"></div>'
      + '<div><label>remember: <input type="checkbox" id="remember"></label><div id="watermark">made by Ricardo/Bottenkraker.</div></div>');
    const tbody = form.querySelector('table tbody');
    if (tbody) tbody.insertAdjacentHTML('beforeend', '<tr id="sendtime"><td>Stuurtijd:</td><td></td></tr>');
    form.insertAdjacentHTML('beforeend',
      '<div style="height:20px"></div>'
      + '<div id="delayBar">delay: <input type="number" id="delay" style="width:100px"> remember: <input type="checkbox" id="remember2"> '
      + '<button type="button" class="btn" id="st_load">Load commands</button><span id="st_status"></span></div>'
      + '<div id="st_commands"></div>');

    const $id = (id) => document.getElementById(id);
    $id('remember').checked = S.remember;
    if (S.timeGoal) $id('timegoal').value = msToDatetimeLocal(S.timeGoal);
    $id('msgoal').value = S.msGoal;
    $id('remember2').checked = S.remember2;
    $id('delay').value = S.delay;

    $id('msgoal').addEventListener('input', () => {
      S.msGoal = parseInt($id('msgoal').value, 10) || 0;
      saveSnipe();
    });
    $id('timegoal').addEventListener('input', () => {
      S.timeGoal = new Date($id('timegoal').value).getTime();
      paintSendtime();
      saveSnipe();
    });
    $id('remember').addEventListener('input', () => {
      S.remember = $id('remember').checked;
      saveSnipe();
    });
    $id('delay').addEventListener('input', () => {
      S.delay = parseInt($id('delay').value, 10) || 0;
      saveConfirm();
    });
    $id('remember2').addEventListener('input', () => {
      S.remember2 = $id('remember2').checked;
      saveConfirm();
    });
    // a read only on this click
    $id('st_load').addEventListener('click', loadCommands);
    // a click on a loaded command takes its arrival time
    $id('st_commands').addEventListener('click', (e) => {
      const row = e.target.closest('tr.command-row');
      if (row) pickCommand(row);
    });
    window.enableIncomingsClicker = () => {}; // rows are always clickable now (one listener on the list)

    // only listens: the player sends the attack himself
    const send = $id('troop_confirm_submit');
    if (send) {
      send.addEventListener('click', () => {
        console.log('sent at', serverNow() % 1000, 'ms');
        stop();
        saveSnipe();
        saveConfirm();
      });
    }

    if (timeBarWidth) {
      $('.village_anchor').removeClass('village_anchor');
      $('#command-data-form .vis:first, #date_arrival').width(timeBarWidth);
    }

    // a land time passed in the link (from another tool): no read needed
    const passed = parseInt(refParam('arrivalTimestamp'), 10);
    if (!S.remember && Number.isFinite(passed)) fillSnipeTool(passed, true);

    paintSendtime();
    start();
  }

  // ---------- reading the commands: only after a click, with Retry on failure ----------
  async function loadCommands() {
    const btn = document.getElementById('st_load');
    const status = document.getElementById('st_status');
    const box = document.getElementById('st_commands');
    if (!btn || !status || !box || btn.disabled) return;
    let id = null;
    try {
      id = new URL(S.villageUrl, location.href).searchParams.get('id');
    } catch (e) {
      id = null;
    }
    if (!id) {
      status.textContent = 'The target village is not on this page.';
      status.style.color = 'red';
      return;
    }
    btn.disabled = true;
    status.textContent = 'Loading…';
    status.style.color = '';
    try {
      const html = await getText(`${game_data.link_base_pure}info_village&id=${encodeURIComponent(id)}`);
      showCommands(html, box);
      status.textContent = '';
      btn.textContent = 'Reload commands';
    } catch (err) {
      status.textContent = `Could not load the commands (${err && err.message ? err.message : 'error'}). `;
      status.style.color = 'red';
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'btn';
      retry.textContent = 'Retry';
      retry.addEventListener('click', loadCommands);
      status.appendChild(retry);
    } finally {
      btn.disabled = false;
    }
  }
  function showCommands(html, box) {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    doc.querySelectorAll('script').forEach((s) => s.remove());
    const tables = [...doc.querySelectorAll('.commands-container')];
    box.textContent = '';
    if (!tables.length) {
      box.textContent = 'No commands to this village.';
      return;
    }
    for (const t of tables) {
      const table = document.importNode(t, true);
      const head = table.querySelector('tr');
      if (head) head.insertAdjacentHTML('beforeend', '<th>Send in</th>');
      table.querySelectorAll('tr.command-row').forEach((row) => {
        row.style.cursor = 'pointer';
        const cells = row.querySelectorAll('td');
        const span = cells.length ? cells[cells.length - 1].querySelector('span[data-endtime]') : null;
        const end = span ? Number(span.getAttribute('data-endtime')) * 1000 - S.duration : NaN;
        row.insertAdjacentHTML('beforeend', `<td class="sendTime"><b><span class="st-countdown" style="color:darkblue" data-end="${Number.isFinite(end) ? end : ''}"></span></b></td>`);
      });
      table.querySelectorAll('.widget-command-timer[data-endtime]').forEach((el) => {
        el.classList.add('st-countdown');
        el.setAttribute('data-end', String(Number(el.getAttribute('data-endtime')) * 1000));
      });
      box.appendChild(table);
    }
    if (typeof window.enableCommandRowClick === 'function') window.enableCommandRowClick();
    paintCountdowns(serverNow());
  }
  function pickCommand(row) {
    const ths = [...row.closest('table').querySelectorAll('th')];
    let index = ths.findIndex((th) => (/Aankomst/.test(th.textContent) && !/Actuele Aankomst/.test(th.textContent)) || /Arrival/.test(th.textContent));
    if (index < 0) index = 1;
    row.closest('tbody').querySelectorAll('td').forEach((td) => { td.style.backgroundColor = ''; });
    row.querySelectorAll('td').forEach((td) => { td.style.backgroundColor = 'white'; });
    const cell = row.querySelectorAll('td')[index];
    if (cell) fillSnipeTool(cell.textContent);
  }

  // ---------- snipe time ----------
  function fillSnipeTool(time, isTimestamp) {
    let date;
    if (isTimestamp) date = new Date(time);
    else {
      const clock = String(time).match(/\d+:\d+:\d+.\d+|\d+:\d+:\d+/);
      if (!clock) return;
      const [hour, min, sec, ms] = clock[0].split(':');
      let [day, month, year] = $('#serverDate').text().split('/').map(Number);
      date = new Date(year, month - 1, day, hour, min, sec, ms ?? 0);
      const tomorrow = window.lang && window.lang['57d28d1b211fddbb7a499ead5bf23079'];
      if (tomorrow && time.includes(tomorrow.split(' ')[0])) {
        date = new Date(year, month - 1, day + 1, hour, min, sec, ms ?? 0);
      } else if (time.match(/\d+\.\d+\.\d+|\d+\.\d+|\d+\/\d+\/\d+/)) {
        [day, month, year] = time.includes('om') ? time.split('om')[0].match(/\d+/g) : time.match(/\d+/g);
        if (!year) year = new Date().getFullYear().toString();
        const prefix = new Date(date).getFullYear().toString().slice(0, 2);
        const fullYear = year.length === 4 ? year : prefix + year;
        date = new Date(fullYear, month - 1, day, hour, min, sec, ms ?? 0);
      }
    }
    date.setMilliseconds(date.getMilliseconds() + S.delay);
    const msInput = document.getElementById('msgoal');
    const timeInput = document.getElementById('timegoal');
    if (!msInput || !timeInput) return;
    msInput.value = date.getMilliseconds();
    timeInput.value = msToDatetimeLocal(date.getTime());
    msInput.dispatchEvent(new Event('input'));
    timeInput.dispatchEvent(new Event('input'));
  }
  function paintSendtime() {
    const row = document.getElementById('sendtime');
    if (!row) return;
    if (!S.timeGoal || Number.isNaN(S.timeGoal)) {
      row.innerHTML = '<td>Stuurtijd:</td><td></td>';
      S.sendReal = null;
      document.title = S.title;
      return;
    }
    const shown = new Date(S.timeGoal - S.duration); // the server's clock
    S.sendReal = toReal(S.timeGoal) - S.duration;
    S.sound = false;
    row.innerHTML = `<td>Stuurtijd:</td><td>${esc(shown.toLocaleDateString(undefined, { day: 'numeric', month: 'numeric' }))}&nbsp;<b>${esc(shown.toLocaleTimeString())}</b>`
      + `&nbsp;&nbsp;&nbsp;(<span class="st-countdown" id="timer2" data-end="${S.sendReal}"></span>)</td>`;
    paintCountdowns(serverNow());
  }

  // ---------- the bar and the countdowns ----------
  function paintCountdowns(now) {
    document.querySelectorAll('.st-countdown').forEach((el) => {
      const end = Number(el.getAttribute('data-end'));
      if (!el.getAttribute('data-end') || !Number.isFinite(end)) return;
      const text = countdown(end - now);
      if (text === null) {
        if (el.textContent !== 'Too Late!') {
          el.textContent = 'Too Late!';
          el.style.color = 'red';
        }
      } else if (el.textContent !== text) el.textContent = text;
    });
  }
  function tick() {
    if (!document.getElementById('progress_bar')) return stop();
    const now = serverNow();
    paintCountdowns(now);
    if (S.sendReal !== null) {
      const timer = document.getElementById('timer2');
      document.title = `Send in: ${timer ? timer.textContent : ''}`;
      if (refParam('endTimeWarning') === '1' && !S.sound && S.sendReal - now < 5000) {
        TribalWars.playSound('chat');
        S.sound = true;
      }
    }
    return undefined;
  }
  function frame() {
    S.frame = 0;
    const bar = document.getElementById('bar');
    if (!bar || !document.getElementById('date_arrival')) return stop();
    const now = serverNow();
    bar.style.width = `${((((now - S.msGoal) % 1000) + 1000) % 1000) / 10}%`;
    const rel = document.getElementsByClassName('relative_time')[0];
    const stamp = rel && (rel.innerHTML.match(/\w+\s+\w+\s+\d+:\d+:\d+/) || rel.innerHTML.match(/\w+\s+\d+\.\d+\.\s+\w+\s+\d+:\d+:\d+/));
    const timeEl = document.getElementById('time');
    if (stamp && timeEl && timeEl.textContent !== stamp[0].slice(-8)) timeEl.textContent = stamp[0].slice(-8);
    if (S.timeGoal && !Number.isNaN(S.timeGoal)) {
      const send = toReal(S.timeGoal) - S.duration + S.msGoal;
      bar.style.background = now > send - 1000 && now <= send ? timeColor : waitingColor;
    } else bar.style.background = noDateColor;
    S.frame = requestAnimationFrame(frame);
    return undefined;
  }
  function start() {
    if (!S.frame) S.frame = requestAnimationFrame(frame);
    if (!S.timer) S.timer = setInterval(tick, 250);
  }
  function stop() {
    if (S.frame) cancelAnimationFrame(S.frame);
    if (S.timer) clearInterval(S.timer);
    S.frame = 0;
    S.timer = 0;
  }

  // ---------- start ----------
  // On the rally point the confirm screen is there; on the map it opens later: the observer only draws the tool.
  if (window.snipeToolObserver) window.snipeToolObserver.disconnect();
  const body = document.getElementById('ds_body');
  if (body) {
    window.snipeToolObserver = new MutationObserver(() => {
      if (document.getElementById('date_arrival')) mount();
    });
    window.snipeToolObserver.observe(body, { childList: true });
  }
  mount();
})();
