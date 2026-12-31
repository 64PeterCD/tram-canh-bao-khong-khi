/*
 * sim.js : TRẠM ĐO GIẢ LẬP. Mọi con số sinh ra ở đây là GIẢ.
 *
 * Dùng cho:
 *   (1) chế độ "dữ liệu mẫu" của dashboard khi chưa điền kênh ThingSpeak trong config.js;
 *   (2) tools/virtual-device.js, để thử đường truyền thiết bị -> máy chủ -> dashboard khi chưa có mạch.
 * Số đo đi theo một "ngày mẫu" lặp lại (giờ cao điểm sáng và chiều, nấu ăn buổi trưa, phòng học đóng kín),
 * rồi được xét mức bằng đúng luật của firmware (trễ + xác nhận), gom theo chu kỳ gửi như firmware làm.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./logic.js'));
  else root.Sim = factory(root.Logic);
})(typeof self !== 'undefined' ? self : this, function (Logic) {
  'use strict';

  // Số giả ngẫu nhiên nhưng CỐ ĐỊNH theo thời gian: cùng một thời điểm luôn cho cùng một giá trị,
  // nên lịch sử sinh lại lần nào cũng giống nhau.
  function hash(n) {
    var x = Math.imul(n ^ 0x9e3779b9, 0x85ebca6b);
    x ^= x >>> 13;
    x = Math.imul(x, 0xc2b2ae35);
    x ^= x >>> 16;
    return (x >>> 0) / 4294967296;
  }
  // Nhiễu mượt trong [-1, 1], đổi giá trị sau mỗi periodMs.
  function valueNoise(t, periodMs, seed) {
    var x = t / periodMs, i = Math.floor(x), f = x - i, u = f * f * (3 - 2 * f);
    var a = hash(i * 7919 + seed * 104729), b = hash((i + 1) * 7919 + seed * 104729);
    return (a + (b - a) * u) * 2 - 1;
  }
  function bump(h, center, width) {
    var d = (h - center) / width;
    return Math.exp(-d * d);
  }
  function smoothstep(x) {
    x = x < 0 ? 0 : x > 1 ? 1 : x;
    return x * x * (3 - 2 * x);
  }
  function localHours(t) {
    return (t - Logic.dayStart(t)) / 3600000;   // giờ Việt Nam
  }
  // CO2 trong phòng đóng kín có người từ giờ s đến giờ e: tăng dần tới gần amp, hết giờ thì tụt nhanh.
  function room(h, s, e, amp, tauUp, tauDown) {
    if (h < s) return 0;
    if (h <= e) return amp * (1 - Math.exp(-(h - s) / tauUp));
    return amp * (1 - Math.exp(-(e - s) / tauUp)) * Math.exp(-(h - e) / tauDown);
  }

  // Ngày mẫu. Các mốc chính (giờ địa phương):
  //   07:00-08:00  cao điểm sáng: bụi lên mức cảnh báo
  //   08:25-11:30  phòng học buổi sáng: CO2 mức cảnh báo
  //   11:35-12:15  nấu ăn: bụi lên mức nguy hại, CO mức cảnh báo
  //   15:55-16:45  phòng học buổi chiều: CO2 lên mức nguy hại
  //   17:05-18:30  cao điểm chiều: bụi và tiếng ồn mức cảnh báo, khoảng 17:57 có máy khoan (ồn nguy hại vài phút)
  function baseValues(t) {
    var h = localHours(t);
    var day = smoothstep((h - 5.5) / 1.5) * (1 - smoothstep((h - 21) / 2));
    var dust = 14 + 6 * day + 34 * bump(h, 7.6, 0.9) + 82 * bump(h, 11.9, 0.33) + 44 * bump(h, 17.8, 1.0) +
      5 * valueNoise(t, 15 * 60000, 1) + 2.5 * valueNoise(t, 100000, 2);
    var co = 0.9 + 0.5 * day + 4.6 * bump(h, 7.6, 0.9) + 11.5 * bump(h, 11.9, 0.3) + 5.2 * bump(h, 17.8, 1.0) +
      0.35 * valueNoise(t, 11 * 60000, 3) + 0.15 * valueNoise(t, 80000, 4);
    var co2 = 470 + 60 * day + room(h, 7.5, 11.25, 900, 1.2, 0.4) + room(h, 13.25, 16.75, 1650, 1.2, 0.45) +
      35 * valueNoise(t, 9 * 60000, 5) + 12 * valueNoise(t, 70000, 6);
    var noise = 38 + 15 * day + 12 * bump(h, 7.6, 1.0) + 9 * bump(h, 9.5, 0.18) + 21 * bump(h, 17.7, 0.9) +
      19 * bump(h, 17.95, 0.05) + 2.2 * valueNoise(t, 5 * 60000, 7) + 1.6 * valueNoise(t, 20000, 8);
    return { dust: Math.max(2, dust), co: Math.max(0.2, co), co2: Math.max(410, co2), noise: Math.max(32, noise) };
  }

  // Kịch bản bấm tay để trình diễn: đẩy một chỉ số lên mức nguy hại trong khoảng 45 giây.
  var SCENARIOS = {
    dust: { label: 'Bụi tăng cao', target: 140 },
    co: { label: 'Rò khí CO', target: 38 },
    co2: { label: 'Phòng bí', target: 2600 },
    noise: { label: 'Ồn lớn', target: 92 }
  };
  var RAMP_MS = 45000;

  function createSimulator() {
    var overrides = [];  // { metric, since, until }
    return {
      // name: 'dust' | 'co' | 'co2' | 'noise' | null (trở về ngày mẫu)
      setScenario: function (name, t) {
        for (var i = 0; i < overrides.length; i++) if (overrides[i].until === null) overrides[i].until = t;
        overrides = overrides.filter(function (o) {
          return o.until === null || t - o.until < RAMP_MS;
        });
        if (name && SCENARIOS[name]) overrides.push({ metric: name, since: t, until: null });
      },
      scenario: function () {
        for (var i = 0; i < overrides.length; i++) if (overrides[i].until === null) return overrides[i].metric;
        return null;
      },
      // Số đo "thật" tại thời điểm t (đã mượt như số firmware đưa ra sau khi lọc).
      values: function (t) {
        var v = baseValues(t);
        for (var i = 0; i < overrides.length; i++) {
          var o = overrides[i];
          if (t < o.since) continue;
          var k = smoothstep((t - o.since) / RAMP_MS);
          if (o.until !== null && t > o.until) k *= 1 - smoothstep((t - o.until) / RAMP_MS);
          v[o.metric] += (SCENARIOS[o.metric].target - v[o.metric]) * k;
        }
        v.noiseMax = v.noise + 5 + 7 * Math.abs(valueNoise(t, 7000, 9));
        return v;
      }
    };
  }

  function round(v, d) {
    var p = Math.pow(10, d);
    return Math.round(v * p) / p;
  }

  // Giả lập phần "mỗi giây" và "mỗi chu kỳ gửi" của firmware.
  // advanceTo(t) chạy tới thời điểm t và trả về các bản ghi mới (cùng dạng với Logic.parseFeed).
  function createDevice(sim, startMs, opts) {
    opts = opts || {};
    var th = opts.thresholds || Logic.DEFAULT_THRESHOLDS;
    var uploadMs = (opts.uploadS || 20) * 1000;
    var confirmUp = opts.confirmUp || 3, confirmDown = opts.confirmDown || 10, noiseWindow = opts.noiseWindowS || 10;
    var warmupS = opts.warmupS || 0;
    var baseFlags = opts.flags === undefined ? Logic.FLAG.SIMULATION : opts.flags;
    var tr = { dust: new Logic.LevelTracker(), co: new Logic.LevelTracker(), co2: new Logic.LevelTracker(), noise: new Logic.LevelTracker() };
    var peak = { dust: new Logic.CyclePeak(), co: new Logic.CyclePeak(), co2: new Logic.CyclePeak(), noise: new Logic.CyclePeak() };
    var win = [], acc = null, seconds = 0, nextId = opts.firstId || 1;
    var t = Math.floor(startMs / uploadMs) * uploadMs;  // bám lưới chu kỳ gửi để lịch sử lặp lại được

    function resetAcc() {
      acc = { dust: 0, co: 0, co2: 0, nGas: 0, n: 0, noiseE: 0, noiseMax: null };
    }
    resetAcc();

    function stepOneSecond() {
      t += 1000;
      seconds++;
      var v = sim.values(t);
      var warming = seconds <= warmupS;
      win.push(Logic.dbToEnergy(v.noise));
      if (win.length > noiseWindow) win.shift();
      var e = 0;
      for (var i = 0; i < win.length; i++) e += win[i];
      var curNoise = Logic.energyToDb(e / win.length);
      var cur = { dust: v.dust, co: warming ? NaN : v.co, co2: warming ? NaN : v.co2, noise: curNoise };
      Logic.METRIC_KEYS.forEach(function (k) {
        tr[k].update(cur[k], th[k], confirmUp, confirmDown);
        peak[k].add(cur[k], th[k], tr[k].level);
      });
      acc.dust += v.dust;
      acc.n++;
      if (!warming) {
        acc.co += v.co;
        acc.co2 += v.co2;
        acc.nGas++;
      }
      acc.noiseE += Logic.dbToEnergy(v.noise);
      if (acc.noiseMax === null || v.noiseMax > acc.noiseMax) acc.noiseMax = v.noiseMax;
      if (t % uploadMs !== 0) return null;
      var levels = { dust: peak.dust.take(), co: peak.co.take(), co2: peak.co2.take(), noise: peak.noise.take() };
      var rec = {
        id: nextId++,
        t: t,
        dust: round(acc.dust / acc.n, 1),
        co: acc.nGas ? round(acc.co / acc.nGas, 2) : null,
        co2: acc.nGas ? round(acc.co2 / acc.nGas, 0) : null,
        noise: round(Logic.energyToDb(acc.noiseE / acc.n), 1),
        noiseMax: round(acc.noiseMax, 1),
        level: Math.max(levels.dust, levels.co, levels.co2, levels.noise),
        levels: levels,
        flags: baseFlags | (warming ? Logic.FLAG.WARMUP : 0),
        levelFromDevice: true
      };
      resetAcc();
      return rec;
    }

    return {
      time: function () {
        return t;
      },
      advanceTo: function (toMs) {
        var out = [];
        while (t + 1000 <= toMs) {
          var r = stepOneSecond();
          if (r) out.push(r);
        }
        return out;
      }
    };
  }

  // Bản ghi -> các tham số field1..field8 như firmware gửi lên ThingSpeak (ô trống thì bỏ qua).
  function toFields(rec) {
    var f = {};
    if (rec.dust !== null) f.field1 = rec.dust.toFixed(1);
    if (rec.co !== null) f.field2 = rec.co.toFixed(2);
    if (rec.co2 !== null) f.field3 = rec.co2.toFixed(0);
    if (rec.noise !== null) f.field4 = rec.noise.toFixed(1);
    if (rec.noiseMax !== null) f.field5 = rec.noiseMax.toFixed(1);
    f.field6 = String(rec.level);
    f.field7 = String(Logic.packLevels(rec.levels));
    f.field8 = String(rec.flags);
    return f;
  }

  return { SCENARIOS: SCENARIOS, RAMP_MS: RAMP_MS, baseValues: baseValues, createSimulator: createSimulator,
    createDevice: createDevice, toFields: toFields };
});
