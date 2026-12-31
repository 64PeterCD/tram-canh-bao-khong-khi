/*
 * app.js : GIAO DIỆN của dashboard.
 *
 * Phần tính toán nằm ở logic.js (có bộ kiểm thử riêng: node tools/test-dashboard.js),
 * trạm đo giả lập nằm ở sim.js. File này chỉ lo ba việc: lấy dữ liệu, vẽ lên trang, nhận thao tác của người xem.
 */
(function () {
  'use strict';

  var L = window.Logic, S = window.Sim;
  if (!L || !S || !window.DASHBOARD_CONFIG) {
    var h = document.getElementById('headline'), line = document.getElementById('sourceLine');
    if (h) h.textContent = 'Trang tải chưa đủ, hãy tải lại trang.';
    if (line) {
      line.textContent = 'Nếu vẫn vậy thì ' + (!L || !S ? 'thiếu file logic.js hoặc sim.js' : 'file config.js bị thiếu hoặc sai dấu phẩy, dấu nháy') + '.';
    }
    return;
  }

  var SECOND = L.SECOND, MINUTE = L.MINUTE, HOUR = L.HOUR, DAY = L.DAY;
  var KEYS = L.METRIC_KEYS;
  var LEVEL_ICON = ['good', 'warn', 'danger'];
  var RANGES = [
    { ms: HOUR, label: '1 giờ', words: '1 giờ qua' },
    { ms: 6 * HOUR, label: '6 giờ', words: '6 giờ qua' },
    { ms: DAY, label: '24 giờ', words: '24 giờ qua' },
    { ms: 7 * DAY, label: '7 ngày', words: '7 ngày qua' }
  ];
  var PAGE_SIZE = 8000;            // số bản ghi nhiều nhất ThingSpeak trả về cho một lần hỏi
  var KEEP_MS = 8 * DAY;           // giữ trong bộ nhớ tối đa 8 ngày số đo
  var TABLE_STEP = 100, LOG_STEP = 10;
  var SAMPLE_HASH = '#mau';

  // ==========================================================================
  // TIỆN ÍCH
  // ==========================================================================
  function $(id) {
    return document.getElementById(id);
  }
  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function setText(el, text) {
    if (el.textContent !== text) el.textContent = text;
  }
  function setHtml(el, html) {
    if (el._html !== html) {
      el._html = html;
      el.innerHTML = html;
    }
  }
  function show(el, on) {
    if (el.hidden === on) el.hidden = !on;
  }
  function icon(name) {
    return '<svg class="ico" aria-hidden="true" focusable="false"><use href="#i-' + name + '"></use></svg>';
  }
  function loadPref(key, fallback) {
    try {
      var v = localStorage.getItem('dt3.' + key);
      return v === null ? fallback : v;
    } catch (e) {
      return fallback;
    }
  }
  function savePref(key, value) {
    try {
      localStorage.setItem('dt3.' + key, value);
    } catch (e) { /* trình duyệt chặn lưu: bỏ qua */ }
  }
  var dayStart = L.dayStart;
  function sameDay(a, b) {
    return dayStart(a) === dayStart(b);
  }
  function fmtShortDate(ms) {
    return L.fmtDate(ms).slice(0, 5);   // dd/mm
  }
  function fmtThreshold(v) {
    return L.fmtNum(v, v % 1 === 0 ? 0 : 1);
  }
  // "11:54" nếu là hôm nay, "11:54 ngày 21/12" nếu là ngày khác.
  function whenText(t) {
    return sameDay(t, state.now) ? L.fmtTime(t) : L.fmtTime(t) + ' ngày ' + fmtShortDate(t);
  }
  function friendly(message) {
    var e = new Error(message);
    e.friendly = true;
    return e;
  }

  // ==========================================================================
  // CẤU HÌNH (config.js)
  // ==========================================================================
  var RAW = window.DASHBOARD_CONFIG || {};
  var CFG = {
    stationName: typeof RAW.stationName === 'string' && RAW.stationName.trim() ? RAW.stationName.trim() : 'Trạm đo không khí và tiếng ồn',
    source: ['auto', 'thingspeak', 'local', 'sample'].indexOf(RAW.source) >= 0 ? RAW.source : 'auto',
    channelId: RAW.channelId === undefined || RAW.channelId === null ? '' : String(RAW.channelId).trim(),
    readApiKey: typeof RAW.readApiKey === 'string' ? RAW.readApiKey.trim() : '',
    server: typeof RAW.server === 'string' ? RAW.server.trim().replace(/\/+$/, '') : '',
    refreshSeconds: Math.min(300, Math.max(5, Number(RAW.refreshSeconds) || 15)),
    noiseZone: RAW.noiseZone === 'DE' ? 'DE' : 'ABC'
  };

  // Ngưỡng: lấy trong config.js nếu hợp lệ, không thì dùng mặc định (trùng với firmware).
  var TH = {}, SCALE = {};
  KEYS.forEach(function (k) {
    var def = L.DEFAULT_THRESHOLDS[k], meta = L.METRICS[k];
    var u = RAW.thresholds && typeof RAW.thresholds === 'object' ? RAW.thresholds[k] : null;
    var ok = u && L.isNum(u.warn) && L.isNum(u.danger) && u.warn > meta.scaleMin && u.danger > u.warn;
    TH[k] = ok ? { warn: u.warn, danger: u.danger, hyst: L.isNum(u.hyst) && u.hyst >= 0 ? u.hyst : def.hyst } : def;
    SCALE[k] = { min: meta.scaleMin, max: Math.max(meta.scaleMax, TH[k].danger * 1.25) };
  });

  // ==========================================================================
  // TRẠNG THÁI CỦA TRANG
  // ==========================================================================
  var state = {
    gen: 0,                 // tăng mỗi lần đổi nguồn, để bỏ qua kết quả tải về muộn của nguồn cũ
    kind: null,             // 'thingspeak' | 'local' | 'sample'
    realKind: null,         // nguồn số đo thật dùng được (null = chỉ có dữ liệu mẫu)
    source: null,
    configError: null,
    records: [],
    loadedFrom: null,       // đã hỏi dữ liệu từ thời điểm này trở đi
    now: Date.now(),
    loading: true,
    loadingOlder: false,
    polling: false,
    pollTimer: null,
    error: null,
    olderError: null,       // lỗi khi tải phần cũ hơn: để riêng, vì lần cập nhật sau đó thành công sẽ xoá error
    lastOk: null,           // lúc cập nhật thành công gần nhất (theo đồng hồ máy này)
    askedAt: 0,             // lúc gửi lần hỏi đang chờ, hoặc lần vừa xong
    lastAsk: null,          // lúc gửi lần hỏi thành công gần nhất
    tickAt: 0,              // lần tick() trước
    skew: 0,                // đồng hồ máy này nhanh hơn giờ của ThingSpeak bao nhiêu ms (0 = coi như đúng)
    lastSeen: null,         // bản ghi cuối của kênh, dùng khi 24 giờ qua trạm không gửi gì
    hasNoise: false,        // trong phần đã tải có số tiếng ồn hay không (để ẩn hiện cột trong bảng)
    rangeMs: DAY,
    view: 'chart',
    zone: CFG.noiseZone,
    hoverT: null,
    tableRows: TABLE_STEP,
    logRows: LOG_STEP,
    prevLevel: null,
    soundOn: false,
    audio: null
  };

  // ==========================================================================
  // NGUỒN DỮ LIỆU
  // ==========================================================================
  // Mọi nguồn có chung: load(fromMs, toMs, limitS) -> Promise<bản ghi trong khoảng>. toMs = null nghĩa là "đến bây giờ",
  // limitS là số giây chờ tối đa của mỗi lần hỏi.

  // ThingSpeak, hoặc máy chủ thử (tools/server.js) vốn giả lập đúng API đọc của ThingSpeak.
  function createRemoteSource(kind) {
    var base = kind === 'thingspeak' ? 'https://api.thingspeak.com' : CFG.server;
    var chan = kind === 'thingspeak' ? CFG.channelId : 'local';
    var where = kind === 'thingspeak' ? 'ThingSpeak' : 'Máy chủ thử';

    function get(params, limitS) {
      var q = Object.keys(params).map(function (k) {
        return encodeURIComponent(k) + '=' + encodeURIComponent(params[k]);
      });
      if (kind === 'thingspeak' && CFG.readApiKey) q.push('api_key=' + encodeURIComponent(CFG.readApiKey));
      var url = base + '/channels/' + encodeURIComponent(chan) + '/feeds.json?' + q.join('&');
      var ctl = typeof AbortController === 'function' ? new AbortController() : null;
      var timer = setTimeout(function () {
        if (ctl) ctl.abort();
      }, limitS * SECOND);
      return fetch(url, { cache: 'no-store', signal: ctl ? ctl.signal : undefined }).then(function (res) {
        return res.text().then(function (text) {
          var body = text.trim();
          if (res.status === 404) {
            throw friendly(kind === 'thingspeak'
              ? 'Không tìm thấy kênh ' + chan + ' trên ThingSpeak. Kiểm tra lại channelId trong file config.js.'
              : 'Máy chủ thử không có địa chỉ đọc dữ liệu. Hãy chạy đúng file tools/server.js.');
          }
          if (body === '-1' || res.status === 401 || res.status === 403) {
            throw friendly('Kênh ' + chan + ' đang để riêng tư. Vào ThingSpeak, thẻ Sharing, chọn chia sẻ với mọi người; hoặc điền readApiKey trong file config.js.');
          }
          if (!res.ok) throw friendly(where + ' trả lời lỗi ' + res.status + '.');
          try {
            return JSON.parse(body);
          } catch (e) {
            throw friendly(where + ' trả về dữ liệu không đọc được.');
          }
        });
      }).then(function (json) {
        clearTimeout(timer);
        return json;
      }, function (err) {
        clearTimeout(timer);
        if (err && err.friendly) throw err;
        if (err && err.name === 'AbortError') throw friendly(where + ' trả lời quá chậm (quá ' + limitS + ' giây).');
        throw friendly(kind === 'thingspeak'
          ? 'Không kết nối được tới ThingSpeak. Kiểm tra mạng Internet của máy này.'
          : 'Không kết nối được tới máy chủ thử. Kiểm tra cửa sổ đang chạy lệnh node tools/server.js.');
      });
    }

    // ThingSpeak trả tối đa 8000 bản ghi CUỐI của khoảng thời gian được hỏi.
    // Khoảng nào dài hơn thế (7 ngày ở chu kỳ 20 giây là khoảng 30.000 bản ghi) thì hỏi lùi dần về quá khứ.
    function load(fromMs, toMs, limitS) {
      var all = [], end = toMs, rounds = 0;
      function step() {
        var p = { results: PAGE_SIZE, start: L.fmtUtcParam(fromMs) };
        if (end !== null) p.end = L.fmtUtcParam(end);
        return get(p, limitS).then(function (json) {
          var recs = L.parseFeeds(json);
          all = all.length ? L.mergeRecords(recs, all) : recs;
          rounds++;
          if (recs.length < PAGE_SIZE || rounds >= 8) return all;
          end = recs[0].t - SECOND;
          return end <= fromMs ? all : step();
        });
      }
      return step();
    }

    // Bản ghi cuối cùng của kênh, dù cũ bao lâu (không kèm start thì ThingSpeak không giới hạn thời gian).
    function last() {
      return get({ results: 1 }, 20).then(L.parseFeeds);
    }

    return { kind: kind, load: load, last: last };
  }

  // Dữ liệu mẫu: trạm đo giả lập chạy ngay trong trình duyệt (sim.js). Mọi con số đều là số giả.
  function createSampleSource() {
    var UP = 20 * SECOND;
    var sim = S.createSimulator(), live = null, earliest = null;

    function stamp(recs) {
      for (var i = 0; i < recs.length; i++) recs[i].id = Math.round(recs[i].t / UP);
      return recs;
    }
    // Lúc nửa đêm của "ngày mẫu" mọi chỉ số đều ở mức tốt, nên mỗi ngày cũ sinh riêng được mà vẫn khớp nhau.
    function simulateSpan(startMs, endMs) {
      return stamp(S.createDevice(S.createSimulator(), startMs, { uploadS: UP / SECOND }).advanceTo(endMs));
    }

    return {
      kind: 'sample',
      load: function (fromMs, toMs) {
        if (!live) {
          earliest = dayStart(fromMs);
          live = S.createDevice(sim, earliest, { uploadS: UP / SECOND });
          return Promise.resolve(stamp(live.advanceTo(nowMs())));
        }
        if (toMs === null) return Promise.resolve(stamp(live.advanceTo(nowMs())));
        var out = [];
        while (earliest > fromMs) {
          var s = dayStart(earliest - 12 * HOUR);
          out = simulateSpan(s, earliest).concat(out);
          earliest = s;
        }
        return Promise.resolve(out);
      },
      pollSync: function (nowMs) {
        return live ? stamp(live.advanceTo(nowMs)) : [];
      },
      setScenario: function (name, nowMs) {
        sim.setScenario(name, nowMs);
      },
      scenario: function () {
        return sim.scenario();
      }
    };
  }

  // Trang đang được mở qua máy chủ thử hay không: hỏi thử địa chỉ đọc dữ liệu của nó.
  function probeLocal() {
    if (!CFG.server && !/^https?:$/.test(location.protocol)) return Promise.resolve(false);
    var ctl = typeof AbortController === 'function' ? new AbortController() : null;
    var timer = setTimeout(function () {
      if (ctl) ctl.abort();
    }, 2500);
    return fetch(CFG.server + '/channels/local/feeds.json?results=1', { cache: 'no-store', signal: ctl ? ctl.signal : undefined })
      .then(function (res) {
        return res.ok ? res.json() : null;
      })
      .then(function (json) {
        return !!(json && json.channel && Array.isArray(json.feeds));
      })
      .catch(function () {
        return false;
      })
      .then(function (ok) {
        clearTimeout(timer);
        return ok;
      });
  }

  function findRealKind() {
    if (CFG.source === 'sample') return Promise.resolve(null);
    if (CFG.source === 'thingspeak' || (CFG.source === 'auto' && CFG.channelId)) {
      if (/^\d+$/.test(CFG.channelId)) return Promise.resolve('thingspeak');
      state.configError = CFG.channelId
        ? 'Lưu ý: channelId trong file config.js phải là một dãy số, hiện đang là "' + CFG.channelId + '".'
        : 'Lưu ý: file config.js chọn nguồn ThingSpeak nhưng chưa điền channelId.';
      return Promise.resolve(null);
    }
    if (CFG.source === 'local') return Promise.resolve('local');
    return probeLocal().then(function (ok) {
      return ok ? 'local' : null;
    });
  }

  function nowMs() {
    return Date.now() - state.skew;
  }

  // Đồng hồ máy người xem có thể sai. Bản ghi mới không thể già hơn quãng từ lần hỏi trước, cũng không thể nằm ở
  // tương lai; gặp như vậy thì lấy độ lệch đó trừ ra khỏi mọi phép tính giờ của trang.
  // Máy chủ trả lời ở một lúc nào đó giữa lúc gửi câu hỏi và lúc xử lý câu trả lời. Khoá điện thoại giữa chừng thì
  // hai mốc này cách nhau rất xa, nên phải xét cả hai.
  function learnClock(recs) {
    var now = Date.now(), asked = state.askedAt, back = state.lastAsk !== null && asked < state.lastAsk;
    if (back) state.skew = 0;                                  // đồng hồ máy vừa được chỉnh lùi: độ lệch cũ không còn đúng
    var gap = state.lastAsk === null || back ? Infinity : asked - state.lastAsk;
    state.lastAsk = asked;
    state.lastOk = now - asked > 65 * SECOND ? asked : now;    // mỗi lần hỏi bị cắt sau tối đa 60 giây, lâu hơn là câu trả lời đã nằm chờ
    if (!recs.length) return;
    var last = recs[recs.length - 1].t;
    function fits(skew) {
      return now - skew - last >= -5 * SECOND && asked - skew - last <= gap + 30 * SECOND;
    }
    if (last - recs[0].t > gap + 30 * SECOND) return;          // bản ghi lùi ngày (virtual-device --history): không suy ra giờ được
    if (!fits(state.skew)) state.skew = fits(0) ? 0 : asked - last;
  }

  // Hỏi số mới. Chưa có bản ghi nào mà hỏi ra trống thì hỏi thêm bản ghi cuối của kênh, để nói được trạm tắt từ lúc nào.
  function fetchNew() {
    var gen = state.gen, src = state.source;
    state.askedAt = Date.now();
    var newest = state.records.length ? state.records[state.records.length - 1] : state.lastSeen;
    var from = newest ? newest.t + SECOND : state.loadedFrom;
    return src.load(from, null, nowMs() - from > HOUR ? 60 : 20).then(function (recs) {
      if (recs.length || newest || !src.last) return recs;
      return src.last().then(function (one) {
        if (gen === state.gen && one.length) state.lastSeen = L.fillLevels(one, TH)[0];
        return recs;
      });
    });
  }

  function addRecords(recs) {
    if (!recs || !recs.length) return;
    if (!state.hasNoise) {
      state.hasNoise = recs.some(function (r) {
        return L.isNum(r.noise);
      });
    }
    var cur = state.records;
    if (!cur.length) cur = recs;
    else if (recs[0].t > cur[cur.length - 1].t) cur = cur.concat(recs);
    else cur = L.mergeRecords(cur, recs);
    var cut = L.lowerBound(cur, nowMs() - KEEP_MS);
    state.records = L.fillLevels(cut > 0 ? cur.slice(cut) : cur, TH);
  }

  function startSource(kind) {
    state.gen++;
    var gen = state.gen;
    clearTimeout(state.pollTimer);
    state.kind = kind;
    state.source = kind === 'sample' ? createSampleSource() : createRemoteSource(kind);
    state.records = [];
    state.error = null;
    state.olderError = null;
    state.lastOk = null;
    state.lastAsk = null;      // độ lệch đồng hồ (skew) thì giữ: đổi nguồn không làm đồng hồ máy đúng lại
    state.lastSeen = null;
    state.hasNoise = false;
    state.loading = true;
    state.loadingOlder = false;
    state.polling = false;
    state.prevLevel = null;
    state.hoverT = null;
    state.tableRows = TABLE_STEP;
    state.logRows = LOG_STEP;
    state.now = nowMs();
    state.loadedFrom = state.now - DAY;   // bảng quy chuẩn và VN_AQI cần đủ 24 giờ; phần cũ hơn để ensureLoaded() tải tiếp
    renderAll();
    fetchNew().then(function (recs) {
      if (gen !== state.gen) return;
      state.loading = false;
      learnClock(recs);
      addRecords(recs);
      ensureLoaded();   // gọi trước khi vẽ, để chỗ trống nói đúng là còn đang tải phần cũ
      renderAll();
      schedulePoll();
    }, function (err) {
      if (gen !== state.gen) return;
      state.loading = false;
      state.error = err;
      renderAll();
      schedulePoll();
    });
  }

  function schedulePoll() {
    clearTimeout(state.pollTimer);
    if (state.kind === 'sample') return;   // dữ liệu mẫu được cập nhật trong tick()
    state.pollTimer = setTimeout(pollNow, CFG.refreshSeconds * SECOND);
  }

  function pollNow() {
    if (state.polling || state.loading || !state.source || state.kind === 'sample') return;
    var gen = state.gen;
    state.polling = true;
    clearTimeout(state.pollTimer);
    fetchNew().then(function (recs) {
      if (gen !== state.gen) return;
      state.polling = false;
      state.error = null;
      learnClock(recs);
      addRecords(recs);
      ensureLoaded();   // phần cũ lần trước tải lỗi thì thử lại
      renderAll();
      schedulePoll();
    }, function (err) {
      if (gen !== state.gen) return;
      state.polling = false;
      state.error = err;
      renderAll();
      schedulePoll();
    });
  }

  // Người xem chọn khoảng thời gian dài hơn phần đã tải: tải thêm phần cũ hơn, lùi dần từng ngày để lỡ có lỗi
  // giữa chừng thì phần đã tải không mất.
  function ensureLoaded() {
    if (!state.source || state.loading || state.loadingOlder || state.loadedFrom === null) return;
    var need = nowMs() - Math.max(state.rangeMs, DAY);
    if (need >= state.loadedFrom - MINUTE) return;
    need = Math.max(need, state.loadedFrom - DAY);
    var gen = state.gen, to = state.loadedFrom - SECOND;
    state.loadingOlder = true;
    state.source.load(need, to, 60).then(function (recs) {
      if (gen !== state.gen) return;
      state.loadingOlder = false;
      state.olderError = null;
      state.loadedFrom = need;
      addRecords(recs);
      ensureLoaded();
      renderAll();
    }, function (err) {
      if (gen !== state.gen) return;
      state.loadingOlder = false;
      state.olderError = err;
      renderAll();
    });
  }

  function tick() {
    if (!state.kind) return;
    var t = Date.now();
    if (t < state.tickAt - 5 * SECOND) {   // đồng hồ máy vừa được chỉnh lùi: độ lệch đã học không còn đúng
      state.skew = 0;
      if (state.lastOk !== null) state.lastOk -= state.tickAt - t;
    }
    state.tickAt = t;
    state.now = nowMs();
    if (state.kind === 'sample' && state.source && !state.loading) {
      var recs = state.source.pollSync(state.now);
      if (recs.length) {
        addRecords(recs);
        renderAll();
        return;
      }
    }
    renderNow(derive());
  }

  // ==========================================================================
  // SỐ LIỆU DÙNG CHUNG CHO CÁC PHẦN VẼ
  // ==========================================================================
  function derive() {
    var recs = state.records;
    var latest = recs.length ? recs[recs.length - 1] : state.lastSeen;
    var interval = L.typicalIntervalMs(recs);
    return { latest: latest, interval: interval, conn: L.connectionState(latest ? latest.t : null, state.now, interval) };
  }

  function currentRange() {
    for (var i = 0; i < RANGES.length; i++) if (RANGES[i].ms === state.rangeMs) return RANGES[i];
    return RANGES[2];
  }

  // 24 giờ qua trạm có gửi số tiếng ồn nào không. Không xét xa hơn: phần cũ có được tải hay không là tuỳ người xem bấm nút nào.
  function micSeen() {
    for (var i = state.records.length - 1; i >= 0 && state.records[i].t > state.now - DAY; i--) {
      if (L.isNum(state.records[i].noise)) return true;
    }
    return false;
  }

  // Trạm báo không có micro và 24 giờ qua không gửi số tiếng ồn nào: là chưa gắn micro, không phải trạm đang hỏng.
  function absentMetrics(d) {
    return d.latest && L.parseFlags(d.latest.flags).micFault && !micSeen() ? ['noise'] : [];
  }

  // Chỗ trống trong biểu đồ, bảng và nhật ký phải nói đúng lý do: trang chưa tải xong, tải lỗi, hay trạm thật sự không có số.
  // Đã lâu trang không hỏi được máy chủ (mất mạng, máy vừa ngủ dậy) thì phần mới nhất cũng là phần chưa tải.
  function pageBehind() {
    return state.kind !== 'sample' && state.lastOk !== null &&
      Date.now() - state.lastOk > Math.max(45, 3 * CFG.refreshSeconds) * SECOND;
  }
  function partlyLoaded(from) {
    return state.loadedFrom > from + 2 * MINUTE || pageBehind();
  }
  function emptyText(from, none) {
    if (state.loading) return 'Đang tải dữ liệu…';
    if (state.lastOk === null) return 'Chưa tải được dữ liệu.';
    if (partlyLoaded(from)) return state.loadingOlder ? 'Đang tải dữ liệu cũ hơn…' : 'Chưa có số đo trong phần đã tải.';
    return none;
  }

  function currentStatus(d) {
    if (!state.kind || (state.loading && !d.latest)) {
      return { state: 'loading', level: null, headline: 'Đang tải dữ liệu…', detail: '', causes: [] };
    }
    if (!d.latest && state.error) {
      return { state: 'error', level: null, headline: 'Không tải được dữ liệu', causes: [],
        detail: state.error.message + ' Trang sẽ tự thử lại sau ' + CFG.refreshSeconds + ' giây.' };
    }
    // Không có số mới vì chính trang này không hỏi được ThingSpeak (mất mạng, máy vừa ngủ dậy): không đổ cho trạm đo.
    if (d.latest && !d.conn.online && pageBehind()) {
      return { state: 'error', level: null, headline: 'Trang chưa lấy được số mới', causes: [],
        detail: 'Số đang hiện là của lúc ' + L.fmtTime(d.latest.t, true) + ' ngày ' + L.fmtDate(d.latest.t) +
          '. Chưa biết trạm đo còn chạy hay không.' };
    }
    var st = L.buildStatus(d.latest, d.conn, state.now, absentMetrics(d));
    if (st.state === 'empty' && state.kind === 'local') {
      st.detail = 'Máy chủ thử chưa nhận được bản ghi nào. Mở thêm một cửa sổ lệnh và chạy: ' +
        'node tools/virtual-device.js --history 24, hoặc cấp nguồn cho mạch thật đã nạp địa chỉ của máy này.';
    }
    return st;
  }

  // ==========================================================================
  // ĐẦU TRANG
  // ==========================================================================
  function renderHeader() {
    setText($('stationName'), CFG.stationName);
    var line, every = ' Trang tự cập nhật ' + CFG.refreshSeconds + ' giây một lần.';
    if (state.kind === 'thingspeak') line = 'Số đo đọc từ ThingSpeak, kênh ' + CFG.channelId + '.' + every;
    else if (state.kind === 'local') line = 'Số đo đọc từ máy chủ thử ' + (CFG.server || location.host) + '.' + every;
    else if (state.kind === 'sample') {
      line = state.realKind ? 'Dữ liệu mẫu, toàn bộ là số giả.'
        : 'Dữ liệu mẫu, toàn bộ là số giả. Muốn xem số đo thật: điền channelId của kênh ThingSpeak vào file config.js, hoặc mở trang qua máy chủ thử (node tools/server.js).';
    } else line = 'Đang tìm nguồn dữ liệu…';
    if (state.configError) line += ' ' + state.configError;
    setText($('sourceLine'), line);

    var btn = $('btnSource');
    show(btn, !!state.realKind && !!state.kind);
    setText(btn, state.kind === 'sample' ? 'Về số đo thật' : 'Xem dữ liệu mẫu');

    var isSample = state.kind === 'sample';
    show($('sampleBar'), isSample);
    if (isSample && state.source) {
      var cur = state.source.scenario() || '';
      var buttons = $('sampleBar').querySelectorAll('button[data-scn]');
      for (var i = 0; i < buttons.length; i++) {
        buttons[i].setAttribute('aria-pressed', buttons[i].getAttribute('data-scn') === cur ? 'true' : 'false');
      }
      show($('scnHint'), cur !== '');
    }
  }

  // ==========================================================================
  // TÌNH TRẠNG HIỆN TẠI: câu trạng thái, ba đèn, bốn thước đo
  // ==========================================================================
  var meterEls = {};

  function buildMeters() {
    var warnPct = L.WARN_POS * 100, dangerPct = L.DANGER_POS * 100, html = '';
    var names = document.querySelectorAll('.zone-name');
    if (names.length === 3) {
      names[0].style.cssText = 'left:0;width:' + warnPct + '%';
      names[1].style.cssText = 'left:' + warnPct + '%;width:' + (dangerPct - warnPct) + '%';
      names[2].style.cssText = 'left:' + dangerPct + '%;width:' + (100 - dangerPct) + '%';
    }
    KEYS.forEach(function (k) {
      var meta = L.METRICS[k], th = TH[k];
      html += '<div class="meter" data-key="' + k + '" data-level="0">' +
        '<div class="meter-name">' + esc(meta.name) + (meta.note ? '<span class="meter-note">' + esc(meta.note) + '</span>' : '') + '</div>' +
        '<div class="meter-value"><span class="num">--</span><span class="unit">' + esc(meta.unit) + '</span></div>' +
        '<div class="meter-scale">' +
          '<div class="track" role="img"><span class="fill"></span>' +
            '<span class="cut" style="left:' + warnPct + '%"></span><span class="cut" style="left:' + dangerPct + '%"></span>' +
            '<span class="tip" hidden></span></div>' +
          '<div class="scale-nums" aria-hidden="true"><span style="left:0">' + fmtThreshold(SCALE[k].min) + '</span>' +
            '<span style="left:' + warnPct + '%">' + fmtThreshold(th.warn) + '</span>' +
            '<span style="left:' + dangerPct + '%">' + fmtThreshold(th.danger) + '</span></div>' +
        '</div>' +
        '<div class="meter-level"></div>' +
      '</div>';
    });
    $('meterRows').innerHTML = html;
    KEYS.forEach(function (k) {
      var el = $('meterRows').querySelector('.meter[data-key="' + k + '"]');
      meterEls[k] = {
        el: el,
        num: el.querySelector('.num'),
        track: el.querySelector('.track'),
        fill: el.querySelector('.fill'),
        tip: el.querySelector('.tip'),
        level: el.querySelector('.meter-level')
      };
    });
  }

  function renderMeters(d, live) {
    KEYS.forEach(function (k) {
      var row = meterEls[k], meta = L.METRICS[k], th = TH[k];
      var v = d.latest ? d.latest[k] : null;
      var has = L.isNum(v);
      var lv = d.latest && d.latest.levels ? d.latest.levels[k] : 0;
      var pos = L.scalePos(v, SCALE[k].min, th.warn, th.danger, SCALE[k].max);
      setText(row.num, L.fmtNum(v, meta.decimals));
      var mark = live ? String(lv) : 'stale';
      if (row.el.getAttribute('data-level') !== mark) row.el.setAttribute('data-level', mark);
      var pct = pos === null ? '0%' : (pos * 100).toFixed(1) + '%';
      if (row.fill.style.width !== pct) row.fill.style.width = pct;
      if (row.tip.style.left !== pct) row.tip.style.left = pct;
      show(row.tip, pos !== null);
      var chip = '', spoken;
      if (!d.latest) spoken = 'chưa có số đo';
      else if (!has) {
        chip = icon('wait') + 'Chưa có số';
        spoken = 'chưa có số đo';
      } else if (!live) {
        chip = icon('off') + 'Số cũ';
        spoken = L.fmtNum(v, meta.decimals) + ' ' + meta.unit + ', số cũ';
      } else {
        chip = icon(LEVEL_ICON[lv]) + L.LEVELS[lv].name;
        spoken = L.fmtNum(v, meta.decimals) + ' ' + meta.unit + ', mức ' + L.LEVELS[lv].name.toLowerCase();
      }
      setHtml(row.level, chip);
      var label = meta.name + (meta.note ? ' ' + meta.note : '') + ': ' + spoken + '. Ngưỡng cảnh báo ' + fmtThreshold(th.warn) + ', ngưỡng nguy hại ' +
        fmtThreshold(th.danger) + ' ' + meta.unit + '.';
      if (row.track.getAttribute('aria-label') !== label) row.track.setAttribute('aria-label', label);
    });
  }

  function renderNow(d) {
    var st = currentStatus(d);
    var banner = $('banner');
    if (banner.getAttribute('data-state') !== st.state) banner.setAttribute('data-state', st.state);
    setText($('headline'), st.headline);
    setText($('detail'), st.detail || '');

    var live = st.level !== null;   // đang nhận số đều
    var upd = $('updated');
    if (live) setText(upd, 'Cập nhật lúc ' + L.fmtTime(d.latest.t, true) + ' (' + L.fmtAgo(d.conn.ageMs) + ')');
    show(upd, live);

    var notes = [];
    if (live) {
      var f = L.parseFlags(d.latest.flags);
      if (f.simulation && state.kind !== 'sample') notes.push('Thiết bị đang ở chế độ mô phỏng: các số gửi lên là số giả, không phải số đo.');
      if (f.warmup && st.state !== 'warming') notes.push('Cảm biến khí đang làm nóng (khoảng 3 phút sau khi cấp nguồn) nên chưa có số CO và CO₂.');
      if (f.uncalibrated) notes.push('Cảm biến khí chưa được hiệu chuẩn trong không khí sạch, số CO và CO₂ có thể lệch.');
      if (f.micFault) notes.push('Trạm ' + (state.hasNoise ? 'không đọc được' : 'chưa nhận được') + ' micro nên chưa có số tiếng ồn.');
      if (f.dustFault) notes.push('Thiết bị không đọc được cảm biến bụi.');
      if (f.gasFault) notes.push('Thiết bị không thấy tín hiệu của cảm biến khí MQ-7 hoặc MQ-135.');
      if (f.muted) notes.push('Còi trên thiết bị đang tắt tiếng.');
    }
    setHtml($('flags'), notes.map(function (n) {
      return '<li>' + icon('info') + '<span>' + esc(n) + '</span></li>';
    }).join(''));
    show($('flags'), notes.length > 0);

    var fe = $('fetchError');
    var showErr = !!state.error && !!d.latest;
    if (showErr) setText(fe, 'Lần cập nhật gần nhất bị lỗi: ' + state.error.message + ' Trang sẽ tự thử lại.');
    show(fe, showErr);

    renderMeters(d, live);

    var prefix = st.state === 'danger' ? 'Nguy hại | ' : st.state === 'warn' ? 'Cảnh báo | ' : st.state === 'offline' ? 'Mất kết nối | ' : '';
    var title = prefix + CFG.stationName;
    if (document.title !== title) document.title = title;

    if (live) {
      if (state.prevLevel !== null && st.level > state.prevLevel) beep(st.level);
      state.prevLevel = st.level;
    }
  }

  // ==========================================================================
  // VN_AQI
  // ==========================================================================
  var AQI_BOUNDS = [0, 50, 100, 150, 200, 300, 500];

  function renderAqi(d) {
    // Trạm mất kết nối thì chốt con số ở bản ghi cuối; tính theo giờ hiện tại thì số tự nhảy dù không có số đo mới.
    var stale = !!d.latest && !d.conn.online;
    var q = L.computeAqi(state.records, stale ? d.latest.t : state.now, d.interval);
    var sw = $('aqiSwatch'), marker = $('aqiMarker');
    if (q.aqi === null) {
      setText($('aqiNum'), '--');
      setText($('aqiBand'), 'Chưa đủ dữ liệu');
      show(sw, false);
      show(marker, false);
      setText($('aqiAdvice'), '');
      setText($('aqiBasis'), 'Cần ít nhất vài phút số đo bụi mịn trong giờ vừa qua.');
      return;
    }
    setText($('aqiNum'), String(q.aqi));
    setText($('aqiBand'), q.band.name);
    sw.style.background = 'rgb(' + q.band.rgb.join(',') + ')';
    show(sw, true);
    var i = 0;
    while (i < 5 && q.aqi > AQI_BOUNDS[i + 1]) i++;
    var pos = (i + (q.aqi - AQI_BOUNDS[i]) / (AQI_BOUNDS[i + 1] - AQI_BOUNDS[i])) / 6;
    marker.style.left = (Math.min(1, Math.max(0, pos)) * 100).toFixed(1) + '%';
    show(marker, true);
    setText($('aqiAdvice'), stale ? 'Số cũ, tính đến bản ghi cuối lúc ' + L.fmtTime(d.latest.t) + ' ngày ' + L.fmtDate(d.latest.t) + '.'
      : L.aqiAdvice(q, d.latest));

    var parts = [];
    if (q.pm) {
      parts.push((q.pm.basis === 'nowcast' ? 'bụi mịn theo NowCast 12 giờ là ' : 'bụi mịn trung bình ' + q.pm.minutes + ' phút có số trong 1 giờ qua là ') +
        L.fmtNum(q.pm.value, 0) + ' µg/m³, ứng với AQI ' + q.pm.aqi);
    }
    if (q.co) {
      parts.push('CO trung bình ' + (q.co.minutes >= 59 ? '1 giờ' : q.co.minutes + ' phút có số trong 1 giờ qua') + ' là ' +
        L.fmtNum(q.co.value, 1) + ' ppm, ứng với AQI ' + q.co.aqi);
    }
    var text = 'Cách tính: ' + parts.join('; ') + '.' + (parts.length > 1 ? ' VN_AQI lấy số lớn hơn.' : '');
    if (q.provisional) text += ' Đây là số tạm vì chưa đủ dữ liệu của 2 giờ gần nhất.';
    setText($('aqiBasis'), text);
  }

  // ==========================================================================
  // DIỄN BIẾN: bốn biểu đồ đường tự vẽ bằng SVG (không dùng thư viện ngoài, nên mở được cả khi không có mạng)
  // ==========================================================================
  var chartEls = {};
  var geom = {};    // hình học của từng biểu đồ, dùng cho phần rê chuột
  var shared = { points: [], step: 0, gapMs: 0, aggregated: false, tailFrom: null, interval: 20 * SECOND, from: 0, to: 0 };
  var TIME_STEPS = [5 * MINUTE, 10 * MINUTE, 15 * MINUTE, 30 * MINUTE, HOUR, 2 * HOUR, 3 * HOUR, 6 * HOUR, 12 * HOUR, DAY, 2 * DAY];

  function buildCharts() {
    var html = '';
    KEYS.forEach(function (k) {
      var meta = L.METRICS[k];
      html += '<figure class="chart" data-key="' + k + '">' +
        '<figcaption><span class="chart-title">' + esc(meta.name) + '</span><span class="chart-unit">' + esc(meta.unit + (meta.note ? ', ' + meta.note : '')) + '</span>' +
          '<span class="chart-peak"></span></figcaption>' +
        '<div class="plot" tabindex="0" role="img"><div class="svg-host"></div><div class="tip-box" hidden></div></div>' +
      '</figure>';
    });
    $('charts').innerHTML = html;
    KEYS.forEach(function (k) {
      var fig = $('charts').querySelector('.chart[data-key="' + k + '"]');
      chartEls[k] = {
        fig: fig,
        peak: fig.querySelector('.chart-peak'),
        plot: fig.querySelector('.plot'),
        svgHost: fig.querySelector('.svg-host'),
        tip: fig.querySelector('.tip-box')
      };
    });
  }

  function buildRangeButtons() {
    $('rangeButtons').innerHTML = RANGES.map(function (r) {
      return '<button type="button" data-range="' + r.ms + '" aria-pressed="false">' + r.label + '</button>';
    }).join('');
  }

  // Các vạch chia "tròn" cho trục đứng: bước 1, 2, 2,5, 5 hoặc 10 lần một luỹ thừa của 10.
  function niceTicks(lo, hi, count) {
    var raw = Math.max(hi - lo, 1e-9) / count;
    var pow = Math.pow(10, Math.floor(Math.log(raw) / Math.LN10));
    var unit = raw / pow;
    var step = (unit <= 1 ? 1 : unit <= 2 ? 2 : unit <= 2.5 ? 2.5 : unit <= 5 ? 5 : 10) * pow;
    var max = Math.ceil(hi / step - 1e-9) * step, values = [];
    for (var n = Math.ceil(lo / step - 1e-9); n * step <= max + step * 1e-6; n++) values.push(n * step);
    return { step: step, max: max, values: values };
  }

  // Các mốc trên trục thời gian, bám theo giờ Việt Nam (00:00, 03:00, ...).
  function timeTicks(from, to, maxCount) {
    var step = TIME_STEPS[TIME_STEPS.length - 1];
    for (var i = 0; i < TIME_STEPS.length; i++) {
      if ((to - from) / TIME_STEPS[i] <= maxCount) {
        step = TIME_STEPS[i];
        break;
      }
    }
    var values = [];
    for (var t = dayStart(from); t <= to; t += step) if (t >= from) values.push(t);
    return { step: step, values: values };
  }

  // rawTail: trên biểu đồ, ô thời gian đang dở được vẽ từng bản ghi để đầu mút của đường là số đo mới nhất.
  function computeShared(d, maxPoints, rawTail) {
    var to = state.now, from = to - state.rangeMs;
    var bk = L.bucketize(state.records, from, to, maxPoints, d.interval, rawTail);
    shared = { points: bk.points, step: bk.step, gapMs: bk.gapMs, aggregated: bk.aggregated, tailFrom: bk.tailFrom,
      interval: d.interval, from: from, to: to };
  }
  // Điểm này là một bản ghi gốc (true) hay là trung bình của một ô thời gian (false)?
  function isRawPoint(p) {
    return !shared.aggregated || (shared.tailFrom !== null && p.t >= shared.tailFrom);
  }

  function drawChart(key) {
    var el = chartEls[key];
    var W = Math.floor(el.plot.clientWidth);
    if (W < 120) return;
    var H = W < 420 ? 176 : 196;
    var m = { l: 40, r: 12, t: 16, b: 24 };
    var pw = W - m.l - m.r, ph = H - m.t - m.b, yb = m.t + ph;
    var th = TH[key], meta = L.METRICS[key];
    var pts = shared.points, from = shared.from, to = shared.to;
    var i, v, dataMax = null;

    for (i = 0; i < pts.length; i++) {
      v = pts[i].hi && L.isNum(pts[i].hi[key]) ? pts[i].hi[key] : pts[i][key];
      if (L.isNum(v) && (dataMax === null || v > dataMax)) dataMax = v;
    }
    // Trục đứng luôn chứa cả hai ngưỡng, để nhìn là biết số đo còn cách ngưỡng bao xa.
    var y0 = SCALE[key].min;
    var tk = niceTicks(y0, Math.max(th.danger * 1.12, dataMax === null ? 0 : dataMax * 1.04), 4);
    var y1 = tk.max;

    function X(t) {
      return m.l + (t - from) / (to - from) * pw;
    }
    function Y(val) {
      var c = val < y0 ? y0 : val > y1 ? y1 : val;
      return m.t + (1 - (c - y0) / (y1 - y0)) * ph;
    }
    function f(n) {
      return n.toFixed(1);
    }

    var s = ['<svg viewBox="0 0 ' + W + ' ' + H + '" width="' + W + '" height="' + H + '" aria-hidden="true" focusable="false">'];

    // 1. Nền màu: những lúc THIẾT BỊ báo cảnh báo / nguy hại cho chỉ số này (mức đã qua trễ và xác nhận)
    var run = null, bands = [];
    for (i = 0; i < pts.length; i++) {
      var lv = pts[i].levels ? pts[i].levels[key] : 0;
      var half = (isRawPoint(pts[i]) ? shared.interval : shared.step) / 2;
      var a = pts[i].t - half, b = pts[i].t + half;
      if (lv > 0 && run && run.lv === lv && a - run.b <= shared.step * 0.75) {
        run.b = b;
        continue;
      }
      if (run) bands.push(run);
      run = lv > 0 ? { lv: lv, a: a, b: b } : null;
    }
    if (run) bands.push(run);
    bands.forEach(function (bd) {
      var xa = X(Math.max(from, bd.a)), xb = X(Math.min(to, bd.b));
      if (xb <= xa) return;
      s.push('<rect class="c-band-' + bd.lv + '" x="' + f(xa) + '" y="' + m.t + '" width="' + f(Math.max(1.5, xb - xa)) + '" height="' + ph + '"/>');
    });

    // 2. Lưới ngang và số trên trục đứng
    tk.values.forEach(function (val) {
      var y = Y(val);
      s.push('<line class="c-grid" x1="' + m.l + '" x2="' + (W - m.r) + '" y1="' + f(y) + '" y2="' + f(y) + '"/>');
      s.push('<text class="c-tick" x="' + (m.l - 7) + '" y="' + f(y) + '" dy="0.32em" text-anchor="end">' +
        L.fmtNum(val, tk.step % 1 === 0 ? 0 : 1) + '</text>');
    });
    s.push('<line class="c-axis" x1="' + m.l + '" x2="' + (W - m.r) + '" y1="' + yb + '" y2="' + yb + '"/>');

    // 3. Trục thời gian
    var tt = timeTicks(from, to, Math.max(2, Math.floor(pw / 58)));
    tt.values.forEach(function (t) {
      var x = X(t), midnight = dayStart(t) === t;
      var anchor = x > W - m.r - 18 ? 'end' : x < m.l + 18 ? 'start' : 'middle';
      s.push('<line class="c-axis" x1="' + f(x) + '" x2="' + f(x) + '" y1="' + yb + '" y2="' + (yb + 4) + '"/>');
      s.push('<text class="c-tick" x="' + f(x) + '" y="' + (H - 5) + '" text-anchor="' + anchor + '">' +
        (tt.step >= DAY || midnight ? fmtShortDate(t) : L.fmtTime(t)) + '</text>');
    });

    // 4. Hai ngưỡng: nét đứt, có tên và con số ngay trên đường. Vẽ hai vạch trước rồi mới tới chữ, để vạch không gạch
    //    qua chữ. Sau một đỉnh cao, trục giãn ra làm hai vạch sát nhau: khi đó gộp thành một nhãn đặt trên vạch cao hơn.
    var yWarn = Y(th.warn), yDanger = Y(th.danger);
    function thresholdLabel(y, text) {
      s.push('<text class="c-thr-label" x="' + (m.l + 5) + '" y="' + f(y - 5) + '">' + text + '</text>');
    }
    [yWarn, yDanger].forEach(function (y) {
      s.push('<line class="c-thr" x1="' + m.l + '" x2="' + (W - m.r) + '" y1="' + f(y) + '" y2="' + f(y) + '"/>');
    });
    if (yWarn - yDanger < 16) {
      thresholdLabel(yDanger, 'Nguy hại ' + fmtThreshold(th.danger) + ', cảnh báo ' + fmtThreshold(th.warn));
    } else {
      thresholdLabel(yWarn, 'Cảnh báo ' + fmtThreshold(th.warn));
      thresholdLabel(yDanger, 'Nguy hại ' + fmtThreshold(th.danger));
    }

    // 5a. Vùng dao động: khi mỗi điểm là trung bình của một ô thời gian, tô nhạt từ số thấp nhất đến số cao nhất
    //     trong ô đó, để những đỉnh ngắn (thứ làm trạm báo động) không bị đường trung bình che mất.
    var upper = [], lower = [], prevEnvT = null;
    function closeEnvelope() {
      if (upper.length > 1) s.push('<path class="c-range" d="M' + upper.join('L') + 'L' + lower.reverse().join('L') + 'Z"/>');
      else if (upper.length === 1) {
        s.push('<line class="c-range-1" x1="' + upper[0].split(' ')[0] + '" x2="' + upper[0].split(' ')[0] +
          '" y1="' + upper[0].split(' ')[1] + '" y2="' + lower[0].split(' ')[1] + '"/>');
      }
      upper = [];
      lower = [];
    }
    for (i = 0; i < pts.length; i++) {
      var q = pts[i], has = q.hi && L.isNum(q.hi[key]) && L.isNum(q.lo[key]);
      if (!has || (prevEnvT !== null && q.t - prevEnvT > shared.gapMs)) closeEnvelope();
      if (!has) {
        prevEnvT = null;
        continue;
      }
      upper.push(f(X(q.t)) + ' ' + f(Y(q.hi[key])));
      lower.push(f(X(q.t)) + ' ' + f(Y(q.lo[key])));
      prevEnvT = q.t;
    }
    closeEnvelope();

    // 5b. Đường số đo; mất dữ liệu lâu hơn gapMs thì ngắt đường chứ không nối thẳng qua
    var path = '', segLen = 0, prevT = null, lastX = 0, lastY = 0, singles = [], endPt = null;
    function closeSeg() {
      if (segLen === 1) singles.push([lastX, lastY]);
      segLen = 0;
    }
    for (i = 0; i < pts.length; i++) {
      v = pts[i][key];
      if (!L.isNum(v)) {
        closeSeg();
        prevT = null;
        continue;
      }
      var px = X(pts[i].t), py = Y(v);
      if (prevT === null || pts[i].t - prevT > shared.gapMs) {
        closeSeg();
        path += 'M' + f(px) + ' ' + f(py);
      } else {
        path += 'L' + f(px) + ' ' + f(py);
      }
      segLen++;
      prevT = pts[i].t;
      lastX = px;
      lastY = py;
      endPt = [px, py];
    }
    closeSeg();
    if (path) s.push('<path class="c-line" d="' + path + '"/>');
    singles.forEach(function (c) {
      s.push('<circle class="c-dot" cx="' + f(c[0]) + '" cy="' + f(c[1]) + '" r="1.8"/>');
    });
    if (endPt) s.push('<circle class="c-end" cx="' + f(endPt[0]) + '" cy="' + f(endPt[1]) + '" r="3.5"/>');
    else s.push('<text class="c-empty" x="' + f(m.l + pw / 2) + '" y="' + f(yb - 14) + '" text-anchor="middle">' + esc(emptyText(from, 'Chưa có số đo trong khoảng này')) + '</text>');

    // 6. Lớp rê chuột: vạch đứng và chấm, được dời chỗ trong updateHover()
    s.push('<g class="c-hover" visibility="hidden"><line class="c-cross" y1="' + m.t + '" y2="' + yb + '"/><circle class="c-hover-dot" r="4"/></g>');
    s.push('</svg>');
    el.svgHost.innerHTML = s.join('');
    geom[key] = { X: X, Y: Y, m: m, W: W, pw: pw };

    // Giá trị cao nhất lấy từ bản ghi gốc, không lấy từ điểm đã gom trung bình
    var rows = L.sliceByTime(state.records, from, to), peak = null;
    for (i = 0; i < rows.length; i++) {
      v = rows[i][key];
      if (L.isNum(v) && (peak === null || v > peak.v)) peak = { v: v, t: rows[i].t };
    }
    var peakText = peak ? 'Cao nhất ' + L.fmtNum(peak.v, meta.decimals) + ' lúc ' + whenText(peak.t) : '';
    setText(el.peak, peakText);
    var label = 'Biểu đồ ' + meta.lower + ' trong ' + currentRange().words + ', đơn vị ' + meta.unit + '. ' +
      (peak ? peakText + '. ' : 'Chưa có số đo. ') +
      'Ngưỡng cảnh báo ' + fmtThreshold(th.warn) + ', ngưỡng nguy hại ' + fmtThreshold(th.danger) +
      '. Bấm phím mũi tên trái, phải để xem từng điểm; số liệu đầy đủ nằm ở nút Bảng số.';
    if (el.plot.getAttribute('aria-label') !== label) el.plot.setAttribute('aria-label', label);
  }

  function nearestIndex(pts, t) {
    if (!pts.length) return -1;
    var i = L.lowerBound(pts, t);
    if (i <= 0) return 0;
    if (i >= pts.length) return pts.length - 1;
    return t - pts[i - 1].t <= pts[i].t - t ? i - 1 : i;
  }

  function tipHtml(key, p, at) {
    var meta = L.METRICS[key];
    var datePart = sameDay(at, state.now) ? '' : fmtShortDate(at) + ' ';
    if (!p) return '<div class="tt-time">' + datePart + L.fmtTime(at) + '</div><div class="tt-sub">Không có số đo</div>';
    var time = isRawPoint(p) ? datePart + L.fmtTime(p.t, true)
      : datePart + L.fmtTime(p.t - shared.step / 2) + ' đến ' + L.fmtTime(p.t + shared.step / 2);
    var v = p[key], html = '<div class="tt-time">' + time + '</div>';
    if (!L.isNum(v)) return html + '<div class="tt-sub">Không có số đo</div>';
    html += '<div class="tt-val"><b>' + L.fmtNum(v, meta.decimals) + '</b> ' + esc(meta.unit) + '</div>';
    if (p.hi && L.isNum(p.hi[key]) && L.isNum(p.lo[key])) {
      html += '<div class="tt-sub">trung bình; thấp nhất ' + L.fmtNum(p.lo[key], meta.decimals) + ', cao nhất ' + L.fmtNum(p.hi[key], meta.decimals) + '</div>';
    }
    if (key === 'noise' && L.isNum(p.noiseMax)) html += '<div class="tt-sub">tức thời lớn nhất ' + L.fmtNum(p.noiseMax, 0) + ' ' + esc(meta.unit) + '</div>';
    var lv = p.levels ? p.levels[key] : 0;
    if (lv > 0) html += '<div class="tt-level">' + icon(LEVEL_ICON[lv]) + L.LEVELS[lv].name + '</div>';
    return html;
  }

  // Rê chuột trên một biểu đồ thì cả bốn cùng hiện vạch đứng và số đo tại thời điểm đó.
  function updateHover() {
    var pts = shared.points, t = state.hoverT;
    var idx = t === null ? -1 : nearestIndex(pts, t);
    var p = idx >= 0 ? pts[idx] : null;
    var far = !p || Math.abs(p.t - t) > Math.max(shared.gapMs, shared.step);
    if (far && t !== null && t < shared.from) state.hoverT = t = null;   // thời điểm đang xem đã trôi khỏi khung: ẩn ô số
    KEYS.forEach(function (k) {
      var el = chartEls[k], g = geom[k];
      var hov = g ? el.svgHost.querySelector('.c-hover') : null;
      if (!hov) return;
      if (t === null) {
        hov.setAttribute('visibility', 'hidden');
        show(el.tip, false);
        return;
      }
      var at = far ? t : p.t, x = g.X(at);
      var cross = hov.firstChild, dot = hov.lastChild;
      cross.setAttribute('x1', x.toFixed(1));
      cross.setAttribute('x2', x.toFixed(1));
      var v = far ? null : p[k];
      if (L.isNum(v)) {
        dot.setAttribute('cx', x.toFixed(1));
        dot.setAttribute('cy', g.Y(v).toFixed(1));
        dot.setAttribute('visibility', 'inherit');
      } else {
        dot.setAttribute('visibility', 'hidden');
      }
      hov.setAttribute('visibility', 'visible');
      el.tip.innerHTML = tipHtml(k, far ? null : p, at);
      show(el.tip, true);
      // Đặt ô số về phía còn rộng hơn và không cho rộng quá chỗ đó, để không tràn khỏi màn hình điện thoại.
      var room = Math.max(x, g.W - x) - 12, toRight = g.W - x >= x;
      el.tip.style.left = toRight ? Math.round(x + 12) + 'px' : 'auto';
      el.tip.style.right = toRight ? 'auto' : Math.round(g.W - x + 12) + 'px';
      el.tip.style.maxWidth = Math.floor(room) + 'px';
      el.tip.style.top = g.m.t + 'px';
    });
  }

  function clearHover() {
    if (state.hoverT === null) return;
    state.hoverT = null;
    updateHover();
  }

  function plotPointer(key, ev) {
    var g = geom[key];
    if (!g) return;
    var rect = chartEls[key].plot.getBoundingClientRect();
    var t = shared.from + (ev.clientX - rect.left - g.m.l) / g.pw * (shared.to - shared.from);
    state.hoverT = Math.min(shared.to, Math.max(shared.from, t));
    updateHover();
  }

  function plotKey(ev) {
    var pts = shared.points;
    if (ev.key === 'Escape') {
      clearHover();
      return;
    }
    // Mũi tên trái, phải: lùi, tiến một điểm (giữ Shift: 10 điểm). Home, End: về điểm đầu, điểm cuối.
    if (!pts.length || ['ArrowLeft', 'ArrowRight', 'Home', 'End'].indexOf(ev.key) < 0) return;
    ev.preventDefault();
    var idx = pts.length - 1;
    if (ev.key === 'Home') idx = 0;
    else if (ev.key !== 'End' && state.hoverT !== null) {
      idx = nearestIndex(pts, state.hoverT) + (ev.key === 'ArrowLeft' ? -1 : 1) * (ev.shiftKey ? 10 : 1);
    }
    state.hoverT = pts[Math.max(0, Math.min(pts.length - 1, idx))].t;
    updateHover();
  }

  function pointTime(p) {
    var raw = isRawPoint(p), a = raw ? p.t : p.t - shared.step / 2;
    return '<span class="day">' + L.fmtDate(a) + '</span> ' +
      (raw ? L.fmtTime(a, true) : L.fmtTime(a) + ' đến ' + L.fmtTime(a + shared.step));
  }

  function updateTableHint() {
    var wrap = $('tableView').querySelector('.table-wrap');
    show($('tableHint'), wrap.scrollWidth > wrap.clientWidth + 1);
  }

  function renderTable() {
    var pts = shared.points, n = Math.min(pts.length, state.tableRows), html = '';
    function cell(v, decimals, cls) {
      return '<td class="r' + (cls || '') + '">' + L.fmtNum(v, decimals) + '</td>';
    }
    for (var i = pts.length - 1; i >= pts.length - n; i--) {
      var p = pts[i], lv = L.isNum(p.level) ? p.level : 0;
      var lack = lv === 0 && !(L.isNum(p.dust) && L.isNum(p.co) && L.isNum(p.co2));   // chưa đo được tiếng ồn thì cột của nó đã để trống
      html += '<tr><td>' + pointTime(p) + '</td>' + cell(p.dust, 0) + cell(p.co, 1) + cell(p.co2, 0) +
        cell(p.noise, 1, ' of-noise') + cell(p.noiseMax, 1, ' of-noise') +
        '<td><span class="result">' + (lack ? icon('wait') + 'Thiếu số' : icon(LEVEL_ICON[lv]) + L.LEVELS[lv].name) + '</span></td></tr>';
    }
    if (!n) html = '<tr><td colspan="7">' + esc(emptyText(shared.from, 'Chưa có số đo trong khoảng này.')) + '</td></tr>';
    setHtml($('tableBody'), html);
    var wrap = $('tableView').querySelector('.table-wrap');
    wrap.classList.toggle('no-noise', !state.hasNoise);
    updateTableHint();
    var more = $('btnMoreRows');
    if (pts.length > n) setText(more, 'Hiện thêm ' + Math.min(TABLE_STEP, pts.length - n) + ' dòng');
    show(more, pts.length > n);
  }

  function renderHistoryNote(d) {
    var parts = [], full = state.loadedFrom !== null && state.loadedFrom <= shared.from + 2 * MINUTE;   // đã tải đủ khoảng đang xem
    if (state.loadingOlder) parts.push('Đang tải dữ liệu cũ hơn…');
    else if (state.olderError && state.loadedFrom > shared.from + MINUTE) {
      parts.push('Chưa tải được phần trước ' + L.fmtTime(state.loadedFrom) + ' ngày ' + L.fmtDate(state.loadedFrom) + '. ' +
        state.olderError.message + ' Trang sẽ tự thử lại.');
    }
    if (shared.points.length) {
      var unit = state.view === 'chart' ? 'Mỗi điểm' : 'Mỗi dòng';
      if (!shared.aggregated) parts.push(unit + ' là một bản ghi của trạm, ' + L.fmtDuration(d.interval) + ' một lần.');
      else if (shared.tailFrom !== null) parts.push(unit + ' là trung bình ' + L.fmtDuration(shared.step) + '; riêng đoạn mới nhất vẽ từng bản ghi.');
      else parts.push(unit + ' là trung bình ' + L.fmtDuration(shared.step) + '.');
    } else if (d.latest && full && !pageBehind()) {
      parts.push('Không có số đo nào trong ' + currentRange().words + '. Số đo gần nhất lúc ' + L.fmtTime(d.latest.t) + ' ngày ' +
        L.fmtDate(d.latest.t) + (d.latest.t > state.now - 7 * DAY ? ': bấm "7 ngày" để xem lại.' : '.'));
    }
    var first = state.records.length ? state.records[0].t : null;
    if (first !== null && full && first > shared.from + (shared.to - shared.from) * 0.03) {
      parts.push('Dữ liệu bắt đầu từ ' + L.fmtTime(first) + ' ngày ' + L.fmtDate(first) + '.');
    }
    setText($('historyNote'), parts.join(' '));
  }

  function renderHistory(d) {
    var chartsOn = state.view === 'chart';
    show($('charts'), chartsOn);
    show($('tableView'), !chartsOn);
    show(document.querySelector('.key'), chartsOn);
    var maxPoints = 300;
    if (chartsOn) maxPoints = Math.max(60, Math.round((chartEls[KEYS[0]].plot.clientWidth - 52) / 1.6));
    computeShared(d, maxPoints, chartsOn);
    show($('keyRange'), chartsOn && shared.aggregated && shared.points.length > 0);
    if (chartsOn) {
      KEYS.forEach(drawChart);
      updateHover();
    } else {
      renderTable();
    }
    renderHistoryNote(d);
    var i, b = $('rangeButtons').querySelectorAll('button');
    for (i = 0; i < b.length; i++) b[i].setAttribute('aria-pressed', Number(b[i].getAttribute('data-range')) === state.rangeMs ? 'true' : 'false');
    b = $('viewButtons').querySelectorAll('button');
    for (i = 0; i < b.length; i++) b[i].setAttribute('aria-pressed', b[i].getAttribute('data-view') === state.view ? 'true' : 'false');
  }

  // ==========================================================================
  // SO VỚI QUY CHUẨN
  // ==========================================================================
  function overText(r) {
    if (r.metric === 'noise') return r.diff < 1 ? 'Vượt dưới 1 dB' : 'Vượt ' + L.fmtNum(r.diff, 0) + ' dB';
    var pct = (r.ratio - 1) * 100;
    return pct < 1 ? 'Vượt dưới 1 %' : 'Vượt ' + L.fmtNum(pct, 0) + ' %';
  }

  function renderStandards(d) {
    var rows = L.standardRows(state.records, state.now, d.interval, state.zone), html = '';
    rows.forEach(function (r) {
      var measured = '--', result;
      if (r.value === null) {
        result = icon('wait') + 'Chưa có số đo';
      } else {
        measured = '<span class="nw">' + L.fmtNum(r.value, r.decimals) + ' ' + esc(r.unit) + '</span>';
        if (!r.enough) {
          measured += '<span class="sub">mới có ' + L.fmtDuration(r.coveredMs) + ' số đo</span>';
          result = icon('wait') + 'Chưa đủ dữ liệu';
        } else if (r.status === 'ok') {
          result = icon('good') + 'Dưới giới hạn';   // không ghi "Đạt": cảm biến giá rẻ không đủ để kết luận là đạt chuẩn
        } else {
          result = icon('warn') + overText(r);
        }
      }
      html += '<tr role="row"><td role="cell">' + esc(r.label) + '</td>' +
        '<td role="cell" class="r" data-label="Đo được">' + measured + '</td>' +
        '<td role="cell" data-label="Giới hạn">' + esc(r.limitText) + '</td>' +
        '<td role="cell" data-label="Kết quả"><span class="result">' + result + '</span></td>' +
        '<td role="cell" data-label="Căn cứ">' + esc(r.source) + '</td></tr>';
    });
    setHtml($('stdBody'), html);
    if ($('zone').value !== state.zone) $('zone').value = state.zone;
  }

  // ==========================================================================
  // NHẬT KÝ CẢNH BÁO
  // ==========================================================================
  function renderLog(d) {
    var from = state.now - state.rangeMs;
    var events = L.detectEvents(state.records, Math.max(5 * MINUTE, 4.5 * d.interval)).filter(function (e) {
      return e.end >= from;
    });
    var n = Math.min(events.length, state.logRows), html = '';
    function stamp(t) {
      return sameDay(t, state.now) ? L.fmtTime(t) : fmtShortDate(t) + ' ' + L.fmtTime(t);
    }
    for (var i = 0; i < n; i++) {
      var e = events[i], meta = L.METRICS[e.metric];
      var whole = e.level === 2 && e.end - e.start - e.dangerMs < d.interval / 2;   // nguy hại suốt từ đầu tới cuối
      var title = meta.name + (whole ? ' ở mức nguy hại' : e.level === 2 ? ' vượt ngưỡng, có lúc nguy hại' : ' vượt ngưỡng cảnh báo');
      var endText = (sameDay(e.start, e.end) ? '' : fmtShortDate(e.end) + ' ') + L.fmtTime(e.end);
      var going = e.ongoing && d.conn.online, lost = !going && (e.ongoing || e.endedBy === 'gap');
      // Bản ghi đầu tiên tải về đã ở mức cảnh báo: đợt này bắt đầu từ trước đó, không biết đúng lúc nào.
      var headCut = e.start === state.records[0].t && e.start - state.loadedFrom < 2 * d.interval;
      var span = (going ? state.now : e.end) - e.start;
      var part = e.dangerMs > 0 && !whole ? ', trong đó nguy hại ' + L.fmtDuration(e.dangerMs) : '';
      var when;
      if (going) when = (headCut ? 'Từ trước ' : 'Từ ') + stamp(e.start) + ', đang diễn ra';
      else if (!headCut && stamp(e.start) === stamp(e.end)) when = 'Lúc ' + stamp(e.start);   // gọn trong một phút
      else when = (headCut ? 'Từ trước ' : '') + stamp(e.start) + ' đến ' + endText;
      if (lost) when += ', sau đó mất dữ liệu';
      else if (!headCut && span > 0) when += ' (' + L.fmtDuration(span) + part + ')';   // chỉ một bản ghi thì không biết dài bao lâu
      if (e.peak !== null) when += '. Cao nhất ' + L.fmtNum(e.peak, meta.decimals) + ' ' + meta.unit;
      if (e.peakInstant !== null && e.peak !== null && Math.round(e.peakInstant) > Math.round(e.peak)) {
        when += ', tức thời tới ' + L.fmtNum(e.peakInstant, 0) + ' ' + meta.unit;
      }
      html += '<li class="log-item">' + icon(LEVEL_ICON[e.level]) + '<p class="log-title">' + esc(title) + '</p>' +
        '<p class="log-meta">' + esc(when) + '</p></li>';
    }
    setHtml($('logList'), html);
    var empty = $('logEmpty');
    if (!events.length) {
      var words = currentRange().words;
      if (!L.sliceByTime(state.records, from, state.now).length) words = emptyText(from, 'Chưa có số đo nào trong ' + words + '.');
      else words = partlyLoaded(from) ? 'Chưa thấy lần cảnh báo nào trong phần đã tải.' : 'Không có lần cảnh báo nào trong ' + words + '.';
      setText(empty, words);
    }
    show(empty, !events.length);
    var more = $('btnMoreLog');
    if (events.length > n) setText(more, 'Xem thêm ' + Math.min(LOG_STEP, events.length - n) + ' lần cảnh báo');
    show(more, events.length > n);
  }

  function renderFooter() {
    var parts = KEYS.map(function (k) {
      return L.METRICS[k].lower + ' ' + fmtThreshold(TH[k].warn) + ' và ' + fmtThreshold(TH[k].danger) + ' ' + L.METRICS[k].unit;
    });
    setText($('footThresholds'), 'Ngưỡng cảnh báo và ngưỡng nguy hại đang dùng: ' + parts.join('; ') +
      '. Trạm báo khi số đo vượt ngưỡng liền 3 giây, và chỉ hạ mức khi số đo xuống hẳn dưới ngưỡng liền 10 giây. ' +
      'Số trên trang là trung bình của mỗi chu kỳ gửi 20 giây, nên có lúc thấp hơn ngưỡng mà trạm vẫn đang báo.');
  }

  function renderAll() {
    state.now = nowMs();
    var d = derive();
    renderHeader();
    renderNow(d);
    renderAqi(d);
    renderHistory(d);
    renderStandards(d);
    renderLog(d);
  }

  // ==========================================================================
  // THAO TÁC CỦA NGƯỜI XEM
  // ==========================================================================
  function setRange(ms) {
    var ok = RANGES.some(function (r) {
      return r.ms === ms;
    });
    if (!ok || ms === state.rangeMs) return;
    state.rangeMs = ms;
    savePref('range', String(ms));
    state.tableRows = TABLE_STEP;
    state.logRows = LOG_STEP;
    state.hoverT = null;
    ensureLoaded();
    renderAll();
  }

  function effectiveTheme() {
    var a = document.documentElement.getAttribute('data-theme');
    if (a === 'dark' || a === 'light') return a;
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  function updateThemeButton() {
    setText($('btnTheme'), effectiveTheme() === 'dark' ? 'Nền sáng' : 'Nền tối');
  }
  function toggleTheme() {
    var next = effectiveTheme() === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    savePref('theme', next);
    updateThemeButton();
  }

  // Âm báo trên trình duyệt: 1 tiếng khi lên mức cảnh báo, 3 tiếng khi lên mức nguy hại.
  function beep(level) {
    var ctx = state.audio;
    if (!state.soundOn || !ctx) return;
    var count = level === 2 ? 3 : 1, freq = level === 2 ? 1320 : 880, t0 = ctx.currentTime + 0.03;
    for (var i = 0; i < count; i++) {
      var osc = ctx.createOscillator(), gain = ctx.createGain(), at = t0 + i * 0.28;
      osc.type = 'sine';
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, at);
      gain.gain.exponentialRampToValueAtTime(0.25, at + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.2);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(at);
      osc.stop(at + 0.22);
    }
  }
  function toggleSound() {
    var btn = $('btnSound');
    if (!state.soundOn) {
      var Ctor = window.AudioContext || window.webkitAudioContext;
      if (!Ctor) {
        setText(btn, 'Trình duyệt không phát được âm báo');
        btn.disabled = true;
        return;
      }
      if (!state.audio) state.audio = new Ctor();
      if (state.audio.state === 'suspended') state.audio.resume();
      state.soundOn = true;
      beep(1);   // phát thử một tiếng để người xem biết âm báo nghe ra sao
    } else {
      state.soundOn = false;
    }
    btn.setAttribute('aria-pressed', state.soundOn ? 'true' : 'false');
    setText(btn, state.soundOn ? 'Âm báo: bật' : 'Âm báo: tắt');
  }

  function toggleSource() {
    if (!state.realKind) return;
    var next = state.kind === 'sample' ? state.realKind : 'sample';
    try {
      history.replaceState(null, '', next === 'sample' ? SAMPLE_HASH : location.pathname + location.search);
    } catch (e) {
      location.hash = next === 'sample' ? SAMPLE_HASH : '';
    }
    startSource(next);
  }

  function wire() {
    $('rangeButtons').addEventListener('click', function (ev) {
      var b = ev.target.closest('button[data-range]');
      if (b) setRange(Number(b.getAttribute('data-range')));
    });
    $('viewButtons').addEventListener('click', function (ev) {
      var b = ev.target.closest('button[data-view]');
      if (!b || b.getAttribute('data-view') === state.view) return;
      state.view = b.getAttribute('data-view');
      savePref('view', state.view);
      state.hoverT = null;
      state.tableRows = TABLE_STEP;
      renderHistory(derive());
    });
    $('zone').addEventListener('change', function () {
      state.zone = $('zone').value === 'DE' ? 'DE' : 'ABC';
      savePref('zone', state.zone);
      renderStandards(derive());
    });
    $('btnTheme').addEventListener('click', toggleTheme);
    $('btnSound').addEventListener('click', toggleSound);
    $('btnSource').addEventListener('click', toggleSource);
    $('sampleBar').addEventListener('click', function (ev) {
      var b = ev.target.closest('button[data-scn]');
      if (!b || state.kind !== 'sample' || !state.source) return;
      state.source.setScenario(b.getAttribute('data-scn') || null, nowMs());
      renderHeader();
    });
    $('btnMoreRows').addEventListener('click', function () {
      state.tableRows += TABLE_STEP;
      renderTable();
    });
    $('btnMoreLog').addEventListener('click', function () {
      state.logRows += LOG_STEP;
      renderLog(derive());
    });

    KEYS.forEach(function (k) {
      var plot = chartEls[k].plot;
      plot.addEventListener('pointermove', function (ev) {
        plotPointer(k, ev);
      });
      plot.addEventListener('pointerdown', function (ev) {
        plotPointer(k, ev);
      });
      plot.addEventListener('pointerleave', function (ev) {
        if (ev.pointerType !== 'touch') clearHover();   // trên màn hình cảm ứng, số vừa chạm được giữ lại
      });
      plot.addEventListener('keydown', plotKey);
      plot.addEventListener('pointercancel', clearHover);   // ngón tay vuốt để cuộn trang chứ không phải để xem số
      plot.addEventListener('blur', function (ev) {
        if (!ev.relatedTarget || !ev.relatedTarget.closest('.plot')) clearHover();   // chạm sang biểu đồ khác thì giữ số
      });
    });
    document.addEventListener('pointerdown', function (ev) {
      if (!ev.target.closest || !ev.target.closest('.plot')) clearHover();
    });

    // Quay lại thẻ trình duyệt này thì hỏi số mới ngay, không chờ hết chu kỳ.
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) pollNow();
    });

    // Đổi bề rộng cửa sổ thì vẽ lại biểu đồ cho vừa.
    var lastWidth = 0, raf = 0;
    function onResize() {
      var w = $('charts').clientWidth;
      if (w === lastWidth) return;
      lastWidth = w;
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(function () {
        renderHistory(derive());
      });
    }
    if (typeof ResizeObserver === 'function') {
      new ResizeObserver(onResize).observe($('charts'));
      var hintWatch = new ResizeObserver(updateTableHint), wrap = $('tableView').querySelector('.table-wrap');
      hintWatch.observe(wrap);                     // xoay máy
      hintWatch.observe(wrap.firstElementChild);   // phông chữ tải về muộn làm bảng rộng ra
    } else window.addEventListener('resize', onResize);

    if (window.matchMedia) {
      var mq = window.matchMedia('(prefers-color-scheme: dark)');
      if (mq.addEventListener) mq.addEventListener('change', updateThemeButton);
    }
  }

  // ==========================================================================
  // KHỞI ĐỘNG
  // ==========================================================================
  function boot() {
    var savedRange = Number(loadPref('range', ''));
    if (RANGES.some(function (r) {
      return r.ms === savedRange;
    })) state.rangeMs = savedRange;
    if (loadPref('view', 'chart') === 'table') state.view = 'table';
    var savedZone = loadPref('zone', '');
    if (savedZone === 'ABC' || savedZone === 'DE') state.zone = savedZone;

    buildMeters();
    buildCharts();
    buildRangeButtons();
    renderFooter();
    updateThemeButton();
    wire();
    renderAll();

    findRealKind().then(function (real) {
      state.realKind = real;
      startSource(!real || location.hash === SAMPLE_HASH ? 'sample' : real);
    });
    setInterval(tick, SECOND);
  }

  boot();
})();
