/*
 * logic.js : phần TÍNH TOÁN của dashboard (không đụng tới giao diện).
 *
 * Gồm: luật xét mức cảnh báo (bản JavaScript của firmware/de_tai_3/logic.h), đọc dữ liệu kiểu ThingSpeak,
 * trung bình theo thời gian, VN_AQI, so sánh với quy chuẩn, nhật ký cảnh báo, định dạng số và ngày giờ.
 * Chạy được cả trong trình duyệt (window.Logic) lẫn Node (require), nên kiểm thử được bằng
 *     node tools/test-dashboard.js
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Logic = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var SECOND = 1000, MINUTE = 60 * SECOND, HOUR = 60 * MINUTE, DAY = 24 * HOUR;

  // Trạm đặt ở Việt Nam nên mọi giờ trên trang là giờ Việt Nam (UTC+7), dù máy người xem để múi giờ nào.
  var VN_OFFSET = 7 * HOUR;
  function vnDate(ms) {
    return new Date(ms + VN_OFFSET);   // đọc bằng các hàm getUTC...
  }
  function dayStart(ms) {
    return Math.floor((ms + VN_OFFSET) / DAY) * DAY - VN_OFFSET;
  }

  // ==========================================================================
  // 1. CHỈ SỐ VÀ NGƯỠNG
  // ==========================================================================
  var METRIC_KEYS = ['dust', 'co', 'co2', 'noise'];

  // scaleMin / scaleMax: hai đầu của thước đo trên màn hình (không phải ngưỡng).
  // note: MQ-135 không đo riêng CO₂, số CO₂ chỉ là quy đổi, nên đi kèm chữ "ước tính" (OLED của trạm cũng ghi "ước").
  var METRICS = {
    dust: { key: 'dust', name: 'Bụi mịn', lower: 'bụi mịn', unit: 'µg/m³', decimals: 0, scaleMin: 0, scaleMax: 160 },
    co: { key: 'co', name: 'Khí CO', lower: 'khí CO', unit: 'ppm', decimals: 1, scaleMin: 0, scaleMax: 52 },
    co2: { key: 'co2', name: 'Khí CO₂', lower: 'khí CO₂', unit: 'ppm', note: 'ước tính', decimals: 0, scaleMin: 400, scaleMax: 4000 },
    noise: { key: 'noise', name: 'Tiếng ồn', lower: 'tiếng ồn', unit: 'dBA', decimals: 0, scaleMin: 30, scaleMax: 100 }
  };

  // Phải khớp với firmware/de_tai_3/config.h. Căn cứ từng con số: huong-dan.html, mục "Ngưỡng cảnh báo".
  var DEFAULT_THRESHOLDS = {
    dust: { warn: 45, danger: 80, hyst: 5 },
    co: { warn: 9, danger: 26, hyst: 1 },
    co2: { warn: 1000, danger: 2000, hyst: 100 },
    noise: { warn: 70, danger: 85, hyst: 2 }
  };

  var LEVELS = [
    { key: 'good', name: 'Tốt' },
    { key: 'warn', name: 'Cảnh báo' },
    { key: 'danger', name: 'Nguy hại' }
  ];

  function isNum(v) {
    return typeof v === 'number' && isFinite(v);
  }

  function clampLevel(v) {
    var n = Math.round(v);
    return n < 0 ? 0 : n > 2 ? 2 : n;
  }

  // Mức tức thời, không xét khoảng trễ (dùng khi dữ liệu không kèm mức do thiết bị gửi).
  function instantLevel(v, th) {
    if (!isNum(v)) return 0;
    if (v >= th.danger) return 2;
    return v >= th.warn ? 1 : 0;
  }

  // Giống hệt levelWithHysteresis() trong logic.h.
  function levelWithHysteresis(v, th, current) {
    if (!isNum(v)) return 0;
    var downWarn = th.warn - th.hyst, downDanger = th.danger - th.hyst;
    if (current === 2) {
      if (v >= downDanger) return 2;
      return v < downWarn ? 0 : 1;
    }
    if (current === 1) {
      if (v >= th.danger) return 2;
      return v < downWarn ? 0 : 1;
    }
    if (v >= th.danger) return 2;
    return v >= th.warn ? 1 : 0;
  }

  // Giống hệt struct LevelTracker trong logic.h: tăng mức sau confirmUp lần liên tiếp, giảm sau confirmDown lần.
  function LevelTracker() {
    this.level = 0;
    this.dir = 0;
    this.count = 0;
    this.bound = 0;
  }
  LevelTracker.prototype.update = function (v, th, confirmUp, confirmDown) {
    var inst = levelWithHysteresis(v, th, this.level);
    if (inst === this.level) {
      this.dir = 0;
      this.count = 0;
      return false;
    }
    var d = inst > this.level ? 1 : -1;
    if (d !== this.dir) {
      this.dir = d;
      this.count = 0;
      this.bound = inst;
    }
    if (d > 0 ? inst < this.bound : inst > this.bound) this.bound = inst;
    if (++this.count >= (d > 0 ? confirmUp : confirmDown)) {
      this.level = this.bound;
      this.dir = 0;
      this.count = 0;
      return true;
    }
    return false;
  };
  LevelTracker.prototype.reset = function () {
    this.level = 0;
    this.dir = 0;
    this.count = 0;
  };

  // Giống hệt struct CyclePeak trong logic.h: mức cao nhất trạm đã báo trong một chu kỳ gửi.
  function CyclePeak() {
    this.peak = 0;
  }
  CyclePeak.prototype.add = function (v, th, held) {
    this.peak = Math.max(this.peak, Math.min(held, levelWithHysteresis(v, th, held)));
  };
  CyclePeak.prototype.take = function () {
    var p = this.peak;
    this.peak = 0;
    return p;
  };

  // field7: bốn mức gói thành một số 4 chữ số (bụi, CO, CO2, tiếng ồn). Ví dụ 2010.
  function packLevels(l) {
    return l.dust * 1000 + l.co * 100 + l.co2 * 10 + l.noise;
  }
  function unpackLevels(code) {
    if (!isNum(code)) return null;
    var n = Math.round(code);
    function digit(k) {
      return clampLevel(Math.floor(n / k) % 10);
    }
    return { dust: digit(1000), co: digit(100), co2: digit(10), noise: digit(1) };
  }

  // field8: các bit trạng thái thiết bị (enum StatusFlag trong logic.h).
  var FLAG = { WARMUP: 1, SIMULATION: 2, UNCALIBRATED: 4, MIC_FAULT: 8, DUST_FAULT: 16, MUTED: 32, GAS_FAULT: 64 };
  function parseFlags(n) {
    var v = isNum(n) ? Math.round(n) : 0;
    return {
      warmup: (v & FLAG.WARMUP) !== 0,
      simulation: (v & FLAG.SIMULATION) !== 0,
      uncalibrated: (v & FLAG.UNCALIBRATED) !== 0,
      micFault: (v & FLAG.MIC_FAULT) !== 0,
      dustFault: (v & FLAG.DUST_FAULT) !== 0,
      gasFault: (v & FLAG.GAS_FAULT) !== 0,
      muted: (v & FLAG.MUTED) !== 0
    };
  }

  // ==========================================================================
  // 2. ĐỌC DỮ LIỆU KIỂU THINGSPEAK
  // ==========================================================================
  function num(x) {
    if (x === null || x === undefined || x === '') return null;
    var v = Number(x);
    return isFinite(v) ? v : null;
  }

  // Một bản ghi của ThingSpeak -> bản ghi dùng trong dashboard. Ô trống thành null.
  function parseFeed(f) {
    if (!f || !f.created_at) return null;
    var t = Date.parse(f.created_at);
    if (isNaN(t)) return null;
    var level = num(f.field6), flags = num(f.field8);
    return {
      id: num(f.entry_id),
      t: t,
      dust: num(f.field1),
      co: num(f.field2),
      co2: num(f.field3),
      noise: num(f.field4),
      noiseMax: num(f.field5),
      level: level === null ? null : clampLevel(level),
      levels: unpackLevels(num(f.field7)),
      flags: flags === null ? null : Math.round(flags)
    };
  }

  function parseFeeds(json) {
    var feeds = json && Array.isArray(json.feeds) ? json.feeds : [];
    var out = [];
    for (var i = 0; i < feeds.length; i++) {
      var r = parseFeed(feeds[i]);
      if (r) out.push(r);
    }
    return mergeRecords([], out);
  }

  // Gộp hai danh sách bản ghi, xếp theo thời gian, bỏ bản trùng (cùng entry_id, hoặc cùng thời điểm).
  function mergeRecords(a, b) {
    var all = a.concat(b);
    all.sort(function (x, y) {
      return x.t - y.t || (x.id || 0) - (y.id || 0);
    });
    var out = [], seenId = Object.create(null);
    for (var i = 0; i < all.length; i++) {
      var r = all[i];
      if (r.id !== null && r.id !== undefined) {
        if (seenId[r.id]) continue;
        seenId[r.id] = true;
      } else if (out.length && out[out.length - 1].t === r.t) {
        continue;
      }
      out.push(r);
    }
    return out;
  }

  // Thiết bị gửi kèm mức đã xác nhận (field6, field7). Dữ liệu nào thiếu thì tự xét mức tức thời theo ngưỡng.
  // Mức gửi kèm là mức ở đúng giây gửi, còn số đo là trung bình cả chu kỳ gửi: đợt báo động vừa hạ thì mức đã thấp
  // mà trung bình vẫn cao. Khi đó lấy mức theo số đo, để con số và chữ trên trang không trái nhau.
  function fillLevels(records, thresholds) {
    for (var i = 0; i < records.length; i++) {
      var r = records[i], fromDevice = !!r.levels, worst = isNum(r.level) ? r.level : 0;
      if (!fromDevice) r.levels = { dust: 0, co: 0, co2: 0, noise: 0 };
      if (r.levelFromDevice === undefined) r.levelFromDevice = fromDevice;
      for (var k = 0; k < METRIC_KEYS.length; k++) {
        var key = METRIC_KEYS[k];
        r.levels[key] = Math.max(r.levels[key], instantLevel(r[key], thresholds[key]));
        if (r.levels[key] > worst) worst = r.levels[key];
      }
      r.level = worst;
    }
    return records;
  }

  // Trạm gửi bao lâu một bản ghi, đoán từ tối đa 200 khoảng cách gần nhất giữa hai bản ghi.
  function typicalIntervalMs(records) {
    var n = records.length, d = [], usual = 20 * SECOND;   // UPLOAD_INTERVAL_S trong config.h của firmware
    for (var i = Math.max(1, n - 200); i < n; i++) d.push(records[i].t - records[i - 1].t);
    d.sort(function (x, y) {
      return x - y;
    });
    // Lúc trạm tắt chỉ làm khoảng cách dài ra, nên chu kỳ thật nằm ở phía các số nhỏ. Trạm gửi đều thì phần lớn khoảng
    // cách gần bằng nhau; không thấy vậy (mới có vài bản ghi, trạm bật tắt nhiều lần) thì dùng chu kỳ mặc định.
    var low = d[Math.floor(d.length / 4)];
    var near = d.filter(function (x) {
      return x > low / 1.5 && x < low * 1.5;
    });
    if (near.length < 3 || near.length < d.length / 2) return usual;
    return Math.min(10 * MINUTE, Math.max(5 * SECOND, near[Math.floor(near.length / 2)]));
  }

  // Vị trí đầu tiên có t >= ms (records đã xếp theo thời gian).
  function lowerBound(records, ms) {
    var lo = 0, hi = records.length;
    while (lo < hi) {
      var mid = (lo + hi) >> 1;
      if (records[mid].t < ms) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  // Các bản ghi có fromMs <= t <= toMs.
  function sliceByTime(records, fromMs, toMs) {
    return records.slice(lowerBound(records, fromMs), lowerBound(records, toMs + 1));
  }

  // ==========================================================================
  // 3. TRUNG BÌNH THEO THỜI GIAN
  // ==========================================================================
  function dbToEnergy(db) {
    return Math.pow(10, db / 10);
  }
  function energyToDb(e) {
    return e > 0 ? 10 * Math.log(e) / Math.LN10 : null;
  }

  // Trung bình của một chỉ số trong [fromMs, toMs]. Tiếng ồn lấy trung bình theo NĂNG LƯỢNG (Leq), không phải
  // trung bình cộng của số dB. coverage = phần của khoảng thời gian thật sự có dữ liệu (0 đến 1).
  function windowStats(records, key, fromMs, toMs, intervalMs) {
    var rows = sliceByTime(records, fromMs, toMs);
    var sum = 0, n = 0, max = null;
    for (var i = 0; i < rows.length; i++) {
      var v = rows[i][key];
      if (!isNum(v)) continue;
      sum += key === 'noise' ? dbToEnergy(v) : v;
      n++;
      if (max === null || v > max) max = v;
    }
    var value = null;
    if (n > 0) value = key === 'noise' ? energyToDb(sum / n) : sum / n;
    var span = Math.max(1, toMs - fromMs);
    return { value: value, n: n, max: max, coverage: Math.min(1, n * intervalMs / span) };
  }

  // Trung bình từng giờ của `hours` giờ gần nhất: phần tử 0 là giờ vừa qua [now - 1 h, now].
  // Giờ nào có dữ liệu phủ dưới minCoverage thì coi như không có (null).
  function hourlyMeans(records, key, nowMs, intervalMs, hours, minCoverage) {
    hours = hours || 12;
    if (minCoverage === undefined) minCoverage = 0.5;
    var out = [];
    for (var i = 0; i < hours; i++) {
      var s = windowStats(records, key, nowMs - (i + 1) * HOUR + 1, nowMs - i * HOUR, intervalMs);
      out.push(s.n > 0 && s.coverage >= minCoverage ? s.value : null);
    }
    return out;
  }

  // Gom dữ liệu thành các ô đều nhau để vẽ biểu đồ không quá maxPoints điểm.
  // Trả về { points, step, gapMs, aggregated, tailFrom }: hai điểm cách nhau quá gapMs thì đường vẽ bị ngắt (mất dữ liệu).
  // rawTail = true: ô đang dở (ô chứa thời điểm toMs) không gom mà giữ nguyên từng bản ghi, để đầu mút của đường
  // luôn là số đo mới nhất chứ không phải trung bình của vài phút. tailFrom là thời điểm bắt đầu đoạn giữ nguyên đó.
  // Mỗi điểm đã gom còn mang lo / hi: số thấp nhất và cao nhất của từng chỉ số trong ô, để biểu đồ vẽ được
  // vùng dao động quanh đường trung bình (trung bình 1 giờ làm mất các đỉnh ngắn, mà đỉnh mới là thứ gây cảnh báo).
  var NICE_STEPS = [10 * SECOND, 20 * SECOND, 30 * SECOND, MINUTE, 2 * MINUTE, 5 * MINUTE, 10 * MINUTE,
    15 * MINUTE, 30 * MINUTE, HOUR, 2 * HOUR, 3 * HOUR, 6 * HOUR];

  function bucketize(records, fromMs, toMs, maxPoints, intervalMs, rawTail) {
    var rows = sliceByTime(records, fromMs, toMs);
    var want = (toMs - fromMs) / Math.max(1, maxPoints);
    if (want <= intervalMs * 1.5) {
      return { points: rows, step: intervalMs, gapMs: Math.max(intervalMs * 3.5, 90 * SECOND), aggregated: false, tailFrom: null };
    }
    var step = NICE_STEPS[NICE_STEPS.length - 1];
    for (var s = 0; s < NICE_STEPS.length; s++) {
      if (NICE_STEPS[s] >= want) {
        step = NICE_STEPS[s];
        break;
      }
    }
    var points = [], cur = null;
    function flush() {
      if (!cur) return;
      var p = { t: cur.start + step / 2, n: cur.n, levels: cur.levels, level: cur.level, lo: cur.lo, hi: cur.hi };
      for (var k = 0; k < 3; k++) {
        var key = METRIC_KEYS[k];
        p[key] = cur.cnt[key] ? cur.sum[key] / cur.cnt[key] : null;
      }
      p.noise = cur.cnt.noise ? energyToDb(cur.sum.noise / cur.cnt.noise) : null;
      p.noiseMax = cur.noiseMax;
      points.push(p);
      cur = null;
    }
    var tailFrom = rawTail ? Math.floor(toMs / step) * step : null;
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i];
      if (tailFrom !== null && r.t >= tailFrom) {
        flush();
        points.push(r);
        continue;
      }
      var start = Math.floor(r.t / step) * step;
      if (!cur || cur.start !== start) {
        flush();
        cur = { start: start, n: 0, sum: { dust: 0, co: 0, co2: 0, noise: 0 }, cnt: { dust: 0, co: 0, co2: 0, noise: 0 },
          noiseMax: null, level: 0, levels: { dust: 0, co: 0, co2: 0, noise: 0 },
          lo: { dust: null, co: null, co2: null, noise: null }, hi: { dust: null, co: null, co2: null, noise: null } };
      }
      cur.n++;
      for (var m = 0; m < 4; m++) {
        var mk = METRIC_KEYS[m], val = r[mk];
        if (!isNum(val)) continue;
        cur.sum[mk] += mk === 'noise' ? dbToEnergy(val) : val;   // tiếng ồn cộng theo năng lượng, không cộng dB
        cur.cnt[mk]++;
        if (cur.lo[mk] === null || val < cur.lo[mk]) cur.lo[mk] = val;
        if (cur.hi[mk] === null || val > cur.hi[mk]) cur.hi[mk] = val;
      }
      if (isNum(r.noiseMax) && (cur.noiseMax === null || r.noiseMax > cur.noiseMax)) cur.noiseMax = r.noiseMax;
      if (r.levels) {
        for (var q = 0; q < 4; q++) {
          var lk = METRIC_KEYS[q];
          if (r.levels[lk] > cur.levels[lk]) cur.levels[lk] = r.levels[lk];
        }
      }
      if (isNum(r.level) && r.level > cur.level) cur.level = r.level;
    }
    flush();
    return { points: points, step: step, gapMs: Math.max(step * 2.5, intervalMs * 3.5), aggregated: true, tailFrom: tailFrom };
  }

  // ==========================================================================
  // 4. VN_AQI (Quyết định 1459/QĐ-TCMT ngày 12/11/2019)
  // ==========================================================================
  var AQI_I = [0, 50, 100, 150, 200, 300, 400, 500];
  var AQI_BP = {
    pm25: [0, 25, 50, 80, 150, 250, 350, 500],                        // µg/m³
    co: [0, 10000, 30000, 45000, 60000, 90000, 120000, 150000]        // µg/m³
  };

  // AQIx = (I[i+1] - I[i]) / (BP[i+1] - BP[i]) * (C - BP[i]) + I[i], làm tròn thành số nguyên.
  function aqiFromConcentration(c, bp) {
    if (!isNum(c) || c < 0) return null;
    if (c >= bp[7]) return 500;
    for (var i = 0; i < 7; i++) {
      if (c <= bp[i + 1]) return Math.round((AQI_I[i + 1] - AQI_I[i]) / (bp[i + 1] - bp[i]) * (c - bp[i]) + AQI_I[i]);
    }
    return 500;
  }

  // NowCast của bụi: c[0] là trung bình giờ gần nhất, tối đa 12 giờ. Cần ít nhất 2 trong 3 giờ gần nhất.
  // Trọng số w = Cmin / Cmax, không nhỏ hơn 1/2. Ở đây luôn chia cho tổng trọng số của các giờ CÓ dữ liệu;
  // khi đủ 12 giờ kết quả trùng với công thức in trong quyết định (lệch dưới 0,03 %).
  function nowcast(c) {
    var have3 = 0, i;
    for (i = 0; i < 3; i++) if (isNum(c[i])) have3++;
    if (have3 < 2) return null;
    var mn = Infinity, mx = -Infinity;
    for (i = 0; i < 12 && i < c.length; i++) {
      if (!isNum(c[i])) continue;
      if (c[i] < mn) mn = c[i];
      if (c[i] > mx) mx = c[i];
    }
    if (mx <= 0) return 0;
    var w = Math.max(0.5, mn / mx), s = 0, sw = 0;
    for (i = 0; i < 12 && i < c.length; i++) {
      if (!isNum(c[i])) continue;
      var wi = Math.pow(w, i);
      s += wi * c[i];
      sw += wi;
    }
    return s / sw;
  }

  // Tên và màu theo Bảng 1 của quyết định; lời khuyên là bản tóm tắt ngắn gọn của Bảng 4 và 5.
  var AQI_BANDS = [
    { max: 50, name: 'Tốt', rgb: [0, 228, 0], advice: 'Không khí tốt, sinh hoạt ngoài trời bình thường.' },
    { max: 100, name: 'Trung bình', rgb: [255, 255, 0], advice: 'Chấp nhận được. Người nhạy cảm (người già, trẻ em, người có bệnh hô hấp, tim mạch) nên để ý triệu chứng.' },
    { max: 150, name: 'Kém', rgb: [255, 126, 0], advice: 'Người nhạy cảm nên giảm vận động mạnh và bớt thời gian ở ngoài trời.' },
    { max: 200, name: 'Xấu', rgb: [255, 0, 0], advice: 'Mọi người nên giảm vận động mạnh ngoài trời. Người nhạy cảm nên ở trong nhà.' },
    { max: 300, name: 'Rất xấu', rgb: [143, 63, 151], advice: 'Hạn chế tối đa ra ngoài. Cần ra ngoài thì đeo khẩu trang đạt chuẩn.' },
    { max: 500, name: 'Nguy hại', rgb: [126, 0, 35], advice: 'Ở trong nhà, đóng cửa. Cần ra ngoài thì đeo khẩu trang đạt chuẩn.' }
  ];
  function aqiBand(aqi) {
    if (!isNum(aqi)) return null;
    for (var i = 0; i < AQI_BANDS.length; i++) if (aqi <= AQI_BANDS[i].max) return AQI_BANDS[i];
    return AQI_BANDS[AQI_BANDS.length - 1];
  }

  // Câu đặt cạnh số VN_AQI. Lời khuyên của quyết định viết cho bụi ngoài trời ("ở trong nhà, đóng cửa"), nên không dùng
  // khi khí CO trong giờ vừa qua cao, đang vượt ngưỡng, hoặc chưa biết. AQI là trung bình nên cũng có lúc khác tình trạng hiện tại.
  function aqiAdvice(q, latest) {
    if (!q || q.aqi === null) return '';
    if (q.co && q.co.aqi > 100) return 'Khí CO trong giờ vừa qua ở mức cao: mở cửa cho thoáng, đừng ở trong phòng kín.';
    var lv = latest.levels || { dust: 0, co: 0, co2: 0 };
    if (lv.co > 0 || lv.co2 > 0 || !isNum(latest.co) || (lv.dust > 0) !== (q.aqi > 100)) {
      return 'Đây là trung bình của thời gian vừa qua. Tình trạng lúc này xem ở đầu trang.';
    }
    return q.band.advice;
  }

  // Đổi ppm sang µg/m³ ở 25 °C, 1 atm (điều kiện chuẩn của QCVN 05:2023): µg/m³ = ppm x M / 24,45 x 1000.
  var MOLAR = { co: 28.01, co2: 44.01 };
  function ppmToUgM3(ppm, molarMass) {
    return isNum(ppm) ? ppm * molarMass / 24.45 * 1000 : null;
  }
  function ugM3ToPpm(ug, molarMass) {
    return isNum(ug) ? ug * 24.45 / molarMass / 1000 : null;
  }

  // VN_AQI giờ, ước tính từ hai thông số trạm này đo được: bụi (NowCast) và CO (trung bình 1 giờ).
  // Chưa đủ 2 giờ dữ liệu thì tạm tính từ trung bình của phần dữ liệu đang có trong giờ vừa qua (provisional).
  // Không có số bụi thì không tính: một mình CO thấp chưa nói được là không khí tốt.
  function computeAqi(records, nowMs, intervalMs) {
    var out = { aqi: null, band: null, dominant: null, provisional: false, pm: null, co: null };
    var nc = nowcast(hourlyMeans(records, 'dust', nowMs, intervalMs, 12, 0.5));
    var lastHourDust = windowStats(records, 'dust', nowMs - HOUR + 1, nowMs, intervalMs);
    if (nc !== null) {
      out.pm = { value: nc, basis: 'nowcast', aqi: aqiFromConcentration(nc, AQI_BP.pm25) };
    } else if (lastHourDust.n >= 3) {
      out.pm = { value: lastHourDust.value, basis: 'partial', minutes: Math.max(1, Math.round(lastHourDust.coverage * 60)),
        aqi: aqiFromConcentration(lastHourDust.value, AQI_BP.pm25) };
      out.provisional = true;
    }
    var co1 = windowStats(records, 'co', nowMs - HOUR + 1, nowMs, intervalMs);
    if (co1.n >= 3) {
      var ug = ppmToUgM3(co1.value, MOLAR.co);
      out.co = { value: co1.value, ug: ug, minutes: Math.max(1, Math.round(co1.coverage * 60)), aqi: aqiFromConcentration(ug, AQI_BP.co) };
      if (co1.coverage < 0.5) out.provisional = true;
    }
    if (out.pm && out.pm.aqi !== null) {
      out.aqi = out.pm.aqi;
      out.dominant = 'dust';
    }
    if (out.aqi !== null && out.co && out.co.aqi !== null && out.co.aqi > out.aqi) {
      out.aqi = out.co.aqi;
      out.dominant = 'co';
    }
    out.band = aqiBand(out.aqi);
    return out;
  }

  // ==========================================================================
  // 5. SO VỚI QUY CHUẨN
  // ==========================================================================
  // QCVN 26:2025/BNNMT, Bảng 3, dòng "Cơ sở sản xuất, kinh doanh dịch vụ và hoạt động dân sinh khác" (dBA).
  // Quy chuẩn gắn giới hạn với từng loại nguồn ồn, không có một giới hạn chung cho tiếng ồn nền,
  // nên dashboard chỉ so sánh tham khảo với dòng này.
  var NOISE_GROUPS = {
    ABC: { key: 'ABC', label: 'Khu vực A, B, C', hint: 'trường học, bệnh viện, cơ quan, nhà ở, khách sạn', limits: [55, 50, 45] },
    DE: { key: 'DE', label: 'Khu vực D, E', hint: 'chợ, cửa hàng, công viên, nhà ga, khu sản xuất', limits: [65, 60, 55] }
  };
  var NOISE_PERIODS = [
    { name: 'ban ngày', range: '06:00 đến trước 18:00' },
    { name: 'tối', range: '18:00 đến trước 22:00' },
    { name: 'ban đêm', range: '22:00 đến trước 06:00' }
  ];
  function noisePeriodIndex(ms) {
    var h = vnDate(ms).getUTCHours();
    if (h >= 6 && h < 18) return 0;
    if (h >= 18 && h < 22) return 1;
    return 2;
  }

  var CO_LIMIT_1H_UG = 30000, CO_LIMIT_8H_UG = 10000;   // QCVN 05:2023/BTNMT, µg/Nm³
  var PM25_LIMIT_24H = 45;                               // QCVN 05:2023/BTNMT, áp dụng từ 01/01/2026 (trước đó 50)
  var CO2_LIMIT_INDOOR = 1000;                           // TCVN 13521:2022, ppm
  var NOISE_LIMIT_WORK_8H = 85;                          // QCVN 24:2016/BYT, dBA

  // Mỗi dòng: trung bình của số đo trên đúng khoảng thời gian mà quy chuẩn quy định, đem so với giới hạn.
  // enough = dữ liệu phủ được ít nhất 3/4 khoảng thời gian đó (chưa đủ thì chỉ coi là số tạm).
  function standardRows(records, nowMs, intervalMs, noiseGroupKey) {
    var group = NOISE_GROUPS[noiseGroupKey] || NOISE_GROUPS.ABC;
    var period = noisePeriodIndex(nowMs);
    var defs = [
      { id: 'pm24', metric: 'dust', label: 'Bụi mịn, trung bình 24 giờ', windowMs: DAY, unit: 'µg/m³', decimals: 0,
        limit: PM25_LIMIT_24H, limitText: '45 µg/Nm³', source: 'QCVN 05:2023/BTNMT' },
      { id: 'co1', metric: 'co', label: 'CO, trung bình 1 giờ', windowMs: HOUR, unit: 'ppm', decimals: 1,
        limit: ugM3ToPpm(CO_LIMIT_1H_UG, MOLAR.co), limitText: '30.000 µg/Nm³ (26 ppm)', source: 'QCVN 05:2023/BTNMT' },
      { id: 'co8', metric: 'co', label: 'CO, trung bình 8 giờ', windowMs: 8 * HOUR, unit: 'ppm', decimals: 1,
        limit: ugM3ToPpm(CO_LIMIT_8H_UG, MOLAR.co), limitText: '10.000 µg/Nm³ (8,7 ppm)', source: 'QCVN 05:2023/BTNMT' },
      { id: 'co2_8', metric: 'co2', label: 'CO₂ ước tính, trung bình 8 giờ', windowMs: 8 * HOUR, unit: 'ppm', decimals: 0,
        limit: CO2_LIMIT_INDOOR, limitText: '1000 ppm', source: 'TCVN 13521:2022 (trong nhà)' },
      { id: 'noise15', metric: 'noise', label: 'Tiếng ồn, Leq 15 phút', windowMs: 15 * MINUTE, unit: 'dBA', decimals: 0,
        limit: group.limits[period], limitText: group.limits[period] + ' dBA (' + NOISE_PERIODS[period].name + ')',
        source: 'QCVN 26:2025/BNNMT, Bảng 3, ' + group.label.charAt(0).toLowerCase() + group.label.slice(1) },
      { id: 'noise8', metric: 'noise', label: 'Tiếng ồn, Leq 8 giờ', windowMs: 8 * HOUR, unit: 'dBA', decimals: 0,
        limit: NOISE_LIMIT_WORK_8H, limitText: '85 dBA', source: 'QCVN 24:2016/BYT (nơi làm việc)' }
    ];
    return defs.map(function (d) {
      var s = windowStats(records, d.metric, nowMs - d.windowMs + 1, nowMs, intervalMs);
      d.value = s.value;
      d.coverage = s.coverage;
      d.coveredMs = s.coverage * d.windowMs;
      d.enough = s.coverage >= 0.75;
      d.status = s.value === null ? 'nodata' : (s.value > d.limit ? 'over' : 'ok');
      // Thang dB là thang logarit nên không tính "phần trăm của giới hạn"; mọi dòng dùng chung phép so sánh hiệu số.
      d.diff = s.value === null ? null : s.value - d.limit;
      d.ratio = s.value === null ? null : (d.metric === 'noise' ? null : s.value / d.limit);
      return d;
    });
  }

  // ==========================================================================
  // 6. NHẬT KÝ CẢNH BÁO
  // ==========================================================================
  // Mỗi sự kiện là một quãng liên tục mà MỘT chỉ số ở mức cảnh báo hoặc nguy hại.
  // peak = số đo cao nhất trong quãng đó (với tiếng ồn là Leq, cùng đại lượng với ngưỡng và biểu đồ).
  // dangerMs = phần thời gian ở mức nguy hại, vì một quãng thường chỉ có lúc nguy hại chứ không phải cả quãng.
  // Mất dữ liệu lâu hơn gapMs, hoặc chỉ số đó mất số (tuột dây, máy khởi động lại), thì quãng kết thúc ở số đo cuối
  // trước khi mất và mang endedBy = 'gap': không được hiểu là đã hết cảnh báo.
  // Hai quãng của cùng một chỉ số cách nhau không quá mergeMs (mặc định 2 phút) được gộp làm một,
  // để lúc số đo chập chờn quanh ngưỡng nhật ký không bị vụn.
  function detectEvents(records, gapMs, mergeMs) {
    if (mergeMs === undefined) mergeMs = 2 * MINUTE;
    var events = [];
    function push(e) {
      var last = events.length ? events[events.length - 1] : null;
      if (last && last.metric === e.metric && e.start - last.end <= mergeMs) {
        last.end = e.end;
        last.dangerMs += e.dangerMs;
        last.endedBy = e.endedBy;
        last.ongoing = e.ongoing;
        if (e.level > last.level) last.level = e.level;
        if (e.peak !== null && (last.peak === null || e.peak > last.peak)) {
          last.peak = e.peak;
          last.peakT = e.peakT;
        }
        if (e.peakInstant !== null && (last.peakInstant === null || e.peakInstant > last.peakInstant)) last.peakInstant = e.peakInstant;
      } else {
        events.push(e);
      }
    }
    for (var k = 0; k < METRIC_KEYS.length; k++) {
      var key = METRIC_KEYS[k], cur = null, prev = null;
      for (var i = 0; i < records.length; i++) {
        var r = records[i];
        if (cur && prev && r.t - prev.t > gapMs) {
          cur.end = prev.t;
          cur.endedBy = 'gap';
          push(cur);
          cur = null;
        }
        var lv = r.levels ? r.levels[key] : 0, wasDanger = cur && prev.levels && prev.levels[key] === 2;
        if (lv > 0) {
          if (!cur) {
            cur = { metric: key, start: r.t, end: null, level: lv, peak: null, peakT: null, peakInstant: null,
              dangerMs: 0, endedBy: null, ongoing: false };
          }
          if (wasDanger) cur.dangerMs += r.t - prev.t;
          if (lv > cur.level) cur.level = lv;
          var v = r[key];
          if (isNum(v) && (cur.peak === null || v > cur.peak)) {
            cur.peak = v;
            cur.peakT = r.t;
          }
          // Riêng tiếng ồn: giữ thêm mức tức thời lớn nhất (field5), vì nó có thể cao hơn hẳn mức trung bình Leq.
          if (key === 'noise' && isNum(r.noiseMax) && (cur.peakInstant === null || r.noiseMax > cur.peakInstant)) {
            cur.peakInstant = r.noiseMax;
          }
        } else if (cur) {
          // Bản ghi đầu tiên sau khi tuột dây vẫn còn số (trung bình vài giây đầu chu kỳ), nên phải xem cả bản ghi kế tiếp.
          var has = isNum(r[key]), next = records[i + 1];
          cur.end = has ? r.t : prev.t;
          cur.endedBy = !has || (next && !isNum(next[key])) ? 'gap' : 'cleared';
          if (wasDanger) cur.dangerMs += cur.end - prev.t;
          push(cur);
          cur = null;
        }
        prev = r;
      }
      if (cur) {
        cur.end = prev.t;
        cur.ongoing = true;
        push(cur);
      }
    }
    events.sort(function (a, b) {
      return b.start - a.start || METRIC_KEYS.indexOf(a.metric) - METRIC_KEYS.indexOf(b.metric);
    });
    return events;
  }

  // ==========================================================================
  // 7. THƯỚC ĐO CHUNG
  // ==========================================================================
  // Bốn chỉ số có đơn vị khác nhau nên được đặt lên một thước chung: mọi ngưỡng CẢNH BÁO nằm ở cùng một vị trí
  // (WARN_POS) và mọi ngưỡng NGUY HẠI ở cùng một vị trí (DANGER_POS). Giữa các mốc là nội suy tuyến tính.
  var WARN_POS = 0.5, DANGER_POS = 0.78;
  function scalePos(v, min, warn, danger, max) {
    if (!isNum(v)) return null;
    var p;
    if (v <= warn) p = (v - min) / (warn - min) * WARN_POS;
    else if (v <= danger) p = WARN_POS + (v - warn) / (danger - warn) * (DANGER_POS - WARN_POS);
    else p = DANGER_POS + (v - danger) / (max - danger) * (1 - DANGER_POS);
    return p < 0 ? 0 : p > 1 ? 1 : p;
  }

  // ==========================================================================
  // 8. ĐỊNH DẠNG (kiểu Việt Nam: dấu phẩy thập phân, ngày dd/mm/yyyy, giờ 24h)
  // ==========================================================================
  function pad2(n) {
    return (n < 10 ? '0' : '') + n;
  }
  function fmtNum(v, decimals) {
    if (!isNum(v)) return '--';
    var neg = v < 0, s = Math.abs(v).toFixed(decimals || 0);
    if (Number(s) === 0) neg = false;
    var parts = s.split('.'), int = parts[0];
    if (int.length > 4) int = int.replace(/\B(?=(\d{3})+(?!\d))/g, '.');  // 30.000; số dưới 10.000 viết liền
    return (neg ? '-' : '') + int + (parts[1] ? ',' + parts[1] : '');
  }
  function fmtTime(ms, withSeconds) {
    var d = vnDate(ms);
    return pad2(d.getUTCHours()) + ':' + pad2(d.getUTCMinutes()) + (withSeconds ? ':' + pad2(d.getUTCSeconds()) : '');
  }
  function fmtDate(ms) {
    var d = vnDate(ms);
    return pad2(d.getUTCDate()) + '/' + pad2(d.getUTCMonth() + 1) + '/' + d.getUTCFullYear();
  }
  function fmtDateTime(ms, withSeconds) {
    return fmtDate(ms) + ' ' + fmtTime(ms, withSeconds);
  }
  function fmtDuration(ms) {
    if (!isNum(ms) || ms < 0) return '--';
    var s = Math.round(ms / SECOND);
    if (s < 60) return s + ' giây';
    var m = Math.round(s / 60);
    if (m < 60) return m + ' phút';
    var h = Math.floor(m / 60), mm = m % 60;
    if (h < 24) return h + ' giờ' + (mm ? ' ' + pad2(mm) + ' phút' : '');
    var d = Math.floor(h / 24), hh = h % 24;
    return d + ' ngày' + (hh ? ' ' + hh + ' giờ' : '');
  }
  function fmtAgo(ms) {
    if (!isNum(ms)) return '--';
    if (ms < 5 * SECOND) return 'vừa xong';
    return fmtDuration(ms) + ' trước';
  }
  // Thời điểm theo giờ UTC, dạng ThingSpeak nhận ở tham số start / end: "YYYY-MM-DD HH:NN:SS".
  function fmtUtcParam(ms) {
    var d = new Date(ms);
    return d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate()) + ' ' +
      pad2(d.getUTCHours()) + ':' + pad2(d.getUTCMinutes()) + ':' + pad2(d.getUTCSeconds());
  }
  function joinNames(names) {
    if (names.length <= 1) return names.join('');
    return names.slice(0, -1).join(', ') + ' và ' + names[names.length - 1];
  }

  // ==========================================================================
  // 9. TRẠNG THÁI CHUNG VÀ LỜI KHUYÊN
  // ==========================================================================
  var ADVICE = {
    dust: [
      '',
      'Người nhạy cảm nên đeo khẩu trang lọc bụi mịn và bớt vận động mạnh ngoài trời.',
      'Đóng cửa sổ, bật máy lọc không khí nếu có. Ra ngoài nên đeo khẩu trang lọc bụi mịn.'
    ],
    co: [
      '',
      'Mở cửa cho thoáng và tìm nguồn phát khí CO: bếp than, bếp gas, xe đang nổ máy.',
      'Rời khỏi khu vực, mở hết cửa và tắt nguồn đốt. Đau đầu, chóng mặt, buồn nôn là dấu hiệu ngộ độc khí CO.'
    ],
    co2: [
      '',
      'Phòng đang bí: mở cửa hoặc bật quạt thông gió.',
      'Không khí tù đọng: thông gió ngay và giảm số người trong phòng.'
    ],
    noise: [
      '',
      'Ồn hơn mức cho phép ban ngày. Không nên ở lâu.',
      'Trên 85 dBA: ở lâu sẽ hại thính giác. Nên rời đi hoặc dùng nút bịt tai.'
    ]
  };

  // Bụi nguy hại mà CO hoặc CO₂ cũng đang cao (khói, cháy) thì không được khuyên đóng cửa sổ: thay bằng câu này.
  var DUST_ADVICE_WITH_GAS = 'Đeo khẩu trang lọc bụi mịn.';

  // Còn nhận được bản ghi trong khoảng max(90 s, 4,5 chu kỳ gửi) thì coi là đang trực tuyến.
  function connectionState(lastT, nowMs, intervalMs) {
    if (!isNum(lastT)) return { online: false, ageMs: null };
    var age = Math.max(0, nowMs - lastT);
    return { online: age <= Math.max(90 * SECOND, 4.5 * intervalMs), ageMs: age };
  }

  // Câu trạng thái ở đầu trang. latest: bản ghi mới nhất (đã qua fillLevels), hoặc null.
  // absent: các chỉ số trạm chưa có cảm biến, ví dụ ['noise'] khi chưa gắn micro. Thiếu số của chúng không bị coi là hỏng.
  function buildStatus(latest, conn, nowMs, absent) {
    if (!latest) {
      return { state: 'empty', level: null, headline: 'Chưa có dữ liệu', causes: [],
        detail: 'Kênh chưa có bản ghi nào. Cấp nguồn cho trạm đo rồi chờ khoảng 20 giây.' };
    }
    if (!conn.online) {
      return { state: 'offline', level: null, headline: 'Mất kết nối với trạm đo', causes: [],
        detail: 'Bản ghi cuối lúc ' + fmtTime(latest.t, true) + ' ngày ' + fmtDate(latest.t) + ' (' + fmtAgo(conn.ageMs) +
          '). Trạm đang tắt hoặc mất mạng, các số bên dưới là số cũ.' };
    }
    var flags = parseFlags(latest.flags), causes = [], worst = 0, i, key;
    for (i = 0; i < METRIC_KEYS.length; i++) {
      key = METRIC_KEYS[i];
      var lv = latest.levels ? latest.levels[key] : 0;
      if (lv > worst) worst = lv;
      if (lv > 0) causes.push({ metric: key, level: lv, value: latest[key] });
    }
    if (isNum(latest.level) && latest.level > worst) worst = latest.level;
    if (worst === 0) {
      // Thiếu số vì cảm biến hỏng (không tính CO, CO2 lúc đang làm nóng): không bật đèn xanh.
      var used = METRIC_KEYS.filter(function (k) {
        return isNum(latest[k]) || !absent || absent.indexOf(k) < 0;
      });
      var missing = used.filter(function (k) {
        return !isNum(latest[k]);
      });
      var broken = missing.filter(function (k) {
        return !(flags.warmup && (k === 'co' || k === 'co2'));
      });
      if (broken.length) {
        return { state: 'partial', level: 0, causes: [],
          headline: missing.length === used.length ? 'Trạm chưa có số đo nào' : 'Trạm đang thiếu số đo',
          detail: 'Chưa có số của ' + joinNames(missing.map(function (k) {
            return METRICS[k].lower;
          })) + '.' + (missing.length < used.length ? ' Các chỉ số còn lại dưới ngưỡng cảnh báo.' : '') };
      }
      var noise = used.indexOf('noise') >= 0;
      if (missing.length) {
        // Vừa cấp nguồn: chưa biết CO và CO2 nên chưa được nói là không khí tốt (đèn trên trạm lúc này cũng chưa xanh lá).
        return { state: 'warming', level: 0, causes: [], headline: 'Trạm vừa bật, cảm biến khí đang làm nóng',
          detail: 'Khoảng 3 phút sau khi cấp nguồn mới có số CO và CO₂. ' + (noise ? 'Bụi mịn và tiếng ồn' : 'Bụi mịn') +
            ' đang dưới ngưỡng cảnh báo.' };
      }
      return { state: 'good', level: 0, causes: [],
        headline: noise ? 'Không khí và tiếng ồn đang ở mức tốt' : 'Không khí đang ở mức tốt',
        detail: noise ? 'Cả bốn chỉ số đều dưới ngưỡng cảnh báo.' : 'Bụi mịn, CO và CO₂ đều dưới ngưỡng cảnh báo.' };
    }
    var top = causes.filter(function (c) {
      return c.level === worst;
    });
    var names = joinNames(top.map(function (c) {
      return METRICS[c.metric].lower;
    }));
    var headline = worst === 2 ? 'Nguy hại: ' + names + ' ở mức nguy hại' : 'Cảnh báo: ' + names + ' vượt ngưỡng';
    // CO nguy hiểm nhất nên luôn nói trước, kể cả khi chỉ số khác đang ở mức cao hơn. Chưa biết CO thì cũng không bảo đóng cửa.
    var lvCo = latest.levels ? latest.levels.co : 0, gas = lvCo > 0 || !isNum(latest.co) || (latest.levels && latest.levels.co2 > 0);
    var advice = lvCo > 0 ? [ADVICE.co[lvCo]] : [];
    top.forEach(function (c) {
      if (c.metric === 'co') return;
      advice.push(c.metric === 'dust' && worst === 2 && gas ? DUST_ADVICE_WITH_GAS : ADVICE[c.metric][worst]);
    });
    return { state: worst === 2 ? 'danger' : 'warn', level: worst, headline: headline, detail: advice.join(' '), causes: causes };
  }

  return {
    SECOND: SECOND, MINUTE: MINUTE, HOUR: HOUR, DAY: DAY, dayStart: dayStart,
    METRIC_KEYS: METRIC_KEYS, METRICS: METRICS, DEFAULT_THRESHOLDS: DEFAULT_THRESHOLDS, LEVELS: LEVELS, FLAG: FLAG,
    isNum: isNum, instantLevel: instantLevel, levelWithHysteresis: levelWithHysteresis, LevelTracker: LevelTracker, CyclePeak: CyclePeak,
    packLevels: packLevels, unpackLevels: unpackLevels, parseFlags: parseFlags,
    parseFeed: parseFeed, parseFeeds: parseFeeds, mergeRecords: mergeRecords, fillLevels: fillLevels,
    typicalIntervalMs: typicalIntervalMs, lowerBound: lowerBound, sliceByTime: sliceByTime,
    dbToEnergy: dbToEnergy, energyToDb: energyToDb, windowStats: windowStats, hourlyMeans: hourlyMeans, bucketize: bucketize,
    AQI_BP: AQI_BP, AQI_BANDS: AQI_BANDS, aqiFromConcentration: aqiFromConcentration, nowcast: nowcast, aqiBand: aqiBand,
    MOLAR: MOLAR, ppmToUgM3: ppmToUgM3, ugM3ToPpm: ugM3ToPpm, computeAqi: computeAqi, aqiAdvice: aqiAdvice,
    NOISE_GROUPS: NOISE_GROUPS, NOISE_PERIODS: NOISE_PERIODS, noisePeriodIndex: noisePeriodIndex, standardRows: standardRows,
    detectEvents: detectEvents, WARN_POS: WARN_POS, DANGER_POS: DANGER_POS, scalePos: scalePos,
    fmtNum: fmtNum, fmtTime: fmtTime, fmtDate: fmtDate, fmtDateTime: fmtDateTime, fmtDuration: fmtDuration, fmtAgo: fmtAgo,
    fmtUtcParam: fmtUtcParam, joinNames: joinNames, ADVICE: ADVICE, DUST_ADVICE_WITH_GAS: DUST_ADVICE_WITH_GAS, connectionState: connectionState, buildStatus: buildStatus
  };
});
