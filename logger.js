/*
 * logger.js v0.2.0 - privacy-preserving keystroke timing logger (desktop-first)
 *
 * Records, per key event: press time, release time (performance.now()) and a
 * coarse category. Never stores, logs or exposes the typed characters, the
 * textbox value, or physical key codes (codes are used only in memory to match
 * a release to its press, and are never exported).
 *
 * Categories: letter, digit, punctuation, space, backspace, enter, shift,
 *             modifier, navigation, other
 *
 * Usage:
 *   const logger = new KeystrokeLogger(textbox, { pauseMs: 2000, onUpdate: fn });
 *   logger.setMeta({ participantId: 'P001', deviceType: 'desktop' });
 *   logger.getFeatures(); logger.export(); logger.reset(); logger.destroy();
 */
(function (global) {
  'use strict';

  var VERSION = '0.2.0';
  var DEFAULT_PAUSE_MS = 2000;
  var MAX_EVENTS = 100000;                       // safety cap on memory use
  var CATEGORIES = ['letter', 'digit', 'punctuation', 'space', 'backspace',
                    'enter', 'shift', 'modifier', 'navigation', 'other'];
  var BLOCKED_INPUT_TYPES = {
    insertFromPaste: 1,
    insertFromPasteAsQuotation: 1,
    insertFromDrop: 1,
    insertFromYank: 1
  };

  function round2(x) { return Math.round(x * 100) / 100; }

  // e.key is read here and nowhere else; only the category name leaves this function.
  function categorize(e) {
    var k = e.key;
    if (typeof k !== 'string') return 'other';
    switch (k) {
      case 'Backspace': return 'backspace';
      case ' ': case 'Spacebar': return 'space';
      case 'Enter': return 'enter';
      case 'Shift': return 'shift';
      case 'Control': case 'Alt': case 'Meta': case 'AltGraph': case 'OS': return 'modifier';
      case 'ArrowUp': case 'ArrowDown': case 'ArrowLeft': case 'ArrowRight':
      case 'Home': case 'End': case 'PageUp': case 'PageDown': return 'navigation';
    }
    if (/^\p{L}$/u.test(k)) return 'letter';
    if (/^\p{Nd}$/u.test(k)) return 'digit';
    if (/^[\p{P}\p{S}]$/u.test(k)) return 'punctuation';
    return 'other';
  }

  // linear-interpolation quantile (same as NumPy default / Excel QUARTILE.INC)
  function quantile(sorted, p) {
    var pos = (sorted.length - 1) * p;
    var lo = Math.floor(pos), hi = Math.ceil(pos);
    return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
  }

  function stats(arr) {
    var n = arr.length;
    if (!n) return { n: 0, mean: null, median: null, sd: null, q1: null, q3: null, iqr: null };
    var sum = 0, i;
    for (i = 0; i < n; i++) sum += arr[i];
    var mean = sum / n;
    var s = arr.slice().sort(function (a, b) { return a - b; });
    var median = quantile(s, 0.5);
    var sd = null, q1 = null, q3 = null, iqr = null;
    if (n > 1) {
      var ss = 0;
      for (i = 0; i < n; i++) ss += (arr[i] - mean) * (arr[i] - mean);
      sd = round2(Math.sqrt(ss / (n - 1)));
      q1 = quantile(s, 0.25);
      q3 = quantile(s, 0.75);
      iqr = round2(q3 - q1);
      q1 = round2(q1);
      q3 = round2(q3);
    }
    return { n: n, mean: round2(mean), median: round2(median), sd: sd, q1: q1, q3: q3, iqr: iqr };
  }

  function sanitizeParticipantId(v) {
    if (typeof v !== 'string') return null;
    v = v.trim();
    return /^[A-Za-z0-9_-]{1,32}$/.test(v) ? v : null;
  }

  function sanitizeDeviceType(v) {
    return (v === 'desktop' || v === 'mobile') ? v : null;
  }

  function detectDeviceType(win) {
    try {
      var nav = win.navigator || {};
      var coarse = !!(win.matchMedia && win.matchMedia('(pointer: coarse)').matches);
      var mobileUA = /Android|iPhone|iPad|iPod|Mobile/i.test(nav.userAgent || '');
      var iPadOS = nav.platform === 'MacIntel' && nav.maxTouchPoints > 1;
      return (coarse || mobileUA || iPadOS) ? 'mobile' : 'desktop';
    } catch (err) {
      return 'desktop';
    }
  }

  function KeystrokeLogger(el, opts) {
    opts = opts || {};
    this.el = el;
    this.doc = el.ownerDocument;
    this.win = this.doc.defaultView;
    this.pauseMs = opts.pauseMs || DEFAULT_PAUSE_MS;
    this.onUpdate = typeof opts.onUpdate === 'function' ? opts.onUpdate : null;
    this.meta = { participantId: null, deviceType: detectDeviceType(this.win) };
    this._listeners = [];
    this.reset();
    this._attach();
  }

  KeystrokeLogger.VERSION = VERSION;
  KeystrokeLogger.detectDeviceType = detectDeviceType;
  KeystrokeLogger.sanitizeParticipantId = sanitizeParticipantId;

  KeystrokeLogger.prototype.setMeta = function (m) {
    m = m || {};
    if ('participantId' in m) this.meta.participantId = sanitizeParticipantId(m.participantId);
    if ('deviceType' in m) this.meta.deviceType = sanitizeDeviceType(m.deviceType);
    this._emit();
  };

  KeystrokeLogger.prototype.reset = function () {
    this.sessionStartPerf = performance.now();
    this.sessionStartWall = Date.now();
    this.events = [];            // completed key events (press + release)
    this.interruptions = [];     // {start, end, reasons[]}
    this.openInt = null;
    this.open = new Map();       // physical key code -> pending event (memory only, never exported)
    this.nextId = 0;
    this.counters = {
      autoRepeatIgnored: 0,
      compositionIgnored: 0,
      unidentifiedKeyIgnored: 0,
      untrustedEventIgnored: 0,
      unmatchedRelease: 0,
      openPressesDiscarded: 0,
      stalePressReplaced: 0,
      pasteBlocked: 0,
      dropBlocked: 0,
      eventCapReached: 0,
      internalErrors: 0
    };
    this._emit();
  };

  KeystrokeLogger.prototype.destroy = function () {
    this._listeners.forEach(function (l) { l[0].removeEventListener(l[1], l[2], l[3]); });
    this._listeners = [];
  };

  KeystrokeLogger.prototype._emit = function () {
    if (this.onUpdate) {
      try { this.onUpdate(); } catch (err) { this.counters.internalErrors++; }
    }
  };

  // A logger bug must never break typing: every handler is wrapped.
  KeystrokeLogger.prototype._on = function (target, type, fn, opts) {
    var self = this;
    var wrapped = function (e) {
      try { fn.call(self, e); } catch (err) { self.counters.internalErrors++; }
    };
    target.addEventListener(type, wrapped, opts);
    this._listeners.push([target, type, wrapped, opts]);
  };

  KeystrokeLogger.prototype._attach = function () {
    var el = this.el, doc = this.doc, win = this.win;

    this._on(el, 'keydown', this._onKeyDown);
    this._on(el, 'keyup', this._onKeyUp);

    // Block paste / drop (beforeinput also covers mobile keyboards)
    this._on(el, 'paste', function (e) { e.preventDefault(); this.counters.pasteBlocked++; this._emit(); });
    this._on(el, 'drop', function (e) { e.preventDefault(); this.counters.dropBlocked++; this._emit(); });
    this._on(el, 'dragstart', function (e) { e.preventDefault(); });
    this._on(el, 'beforeinput', function (e) {
      if (BLOCKED_INPUT_TYPES[e.inputType]) {
        e.preventDefault();
        if (e.inputType === 'insertFromDrop') this.counters.dropBlocked++;
        else this.counters.pasteBlocked++;
        this._emit();
      }
    });

    // Attention loss: tab switch, window blur, textbox blur
    this._on(doc, 'visibilitychange', function () {
      var self = this;
      if (doc.visibilityState === 'hidden') this._beginInterruption('tab_hidden');
      else setTimeout(function () { self._tryEndInterruption(); }, 0);
    });
    this._on(win, 'blur', function () { this._beginInterruption('window_blur'); });
    this._on(win, 'focus', function () {
      var self = this;
      setTimeout(function () { self._tryEndInterruption(); }, 0);
    });
    this._on(el, 'blur', function () { this._beginInterruption('textbox_blur'); });
    this._on(el, 'focus', function () { this._tryEndInterruption(); });
  };

  KeystrokeLogger.prototype._onKeyDown = function (e) {
    var t = performance.now();

    if (e.isTrusted === false) { this.counters.untrustedEventIgnored++; return; }   // scripted, not a real key
    if (e.isComposing || e.keyCode === 229) { this.counters.compositionIgnored++; this._emit(); return; }
    if (e.repeat) { this.counters.autoRepeatIgnored++; this._emit(); return; }
    var code = e.code;
    if (!code || code === 'Unidentified') { this.counters.unidentifiedKeyIgnored++; this._emit(); return; }

    // A key event arriving in the textbox means the user is back.
    if (this.openInt) this._endInterruption(t);

    if (this.open.get(code)) this.counters.stalePressReplaced++;   // missed keyup; drop the stale press

    this.open.set(code, {
      id: this.nextId++,
      category: categorize(e),
      press: round2(t),
      release: null
    });
  };

  KeystrokeLogger.prototype._onKeyUp = function (e) {
    var t = performance.now();
    if (e.isTrusted === false) return;
    var pending = this.open.get(e.code);
    if (!pending) { this.counters.unmatchedRelease++; return; }
    this.open.delete(e.code);
    if (this.events.length >= MAX_EVENTS) { this.counters.eventCapReached++; this._emit(); return; }
    pending.release = round2(t);
    this.events.push(pending);
    this._emit();
  };

  KeystrokeLogger.prototype._beginInterruption = function (reason) {
    if (this.openInt) {
      if (this.openInt.reasons.indexOf(reason) === -1) this.openInt.reasons.push(reason);
      return;
    }
    this.counters.openPressesDiscarded += this.open.size;
    this.open.clear();
    this.openInt = { start: round2(performance.now()), end: null, reasons: [reason] };
    this.interruptions.push(this.openInt);
    this._emit();
  };

  KeystrokeLogger.prototype._endInterruption = function (t) {
    if (!this.openInt) return;
    this.openInt.end = round2(t);
    this.openInt = null;
    this._emit();
  };

  KeystrokeLogger.prototype._tryEndInterruption = function () {
    if (!this.openInt) return;
    var d = this.doc;
    if (d.visibilityState === 'visible' && d.activeElement === this.el && d.hasFocus()) {
      this._endInterruption(performance.now());
    }
  };

  KeystrokeLogger.prototype.getEvents = function () {
    return this.events.slice().sort(function (a, b) { return a.press - b.press; });
  };

  KeystrokeLogger.prototype.getInterruptions = function () {
    return this.interruptions.map(function (i) {
      return { start: i.start, end: i.end, reasons: i.reasons.slice() };
    });
  };

  KeystrokeLogger.prototype.getSession = function () {
    var nav = this.win.navigator || {};
    return {
      appVersion: VERSION,
      participantId: this.meta.participantId,
      deviceType: this.meta.deviceType,
      startWallMs: this.sessionStartWall,
      startWallISO: new Date(this.sessionStartWall).toISOString(),
      startPerfMs: round2(this.sessionStartPerf),
      pauseThresholdMs: this.pauseMs,
      device: { userAgent: nav.userAgent || null, maxTouchPoints: nav.maxTouchPoints || 0 }
    };
  };

  KeystrokeLogger.prototype.getFeatures = function () {
    var evs = this.getEvents();
    var now = performance.now();
    var ints = this.interruptions;
    var pauseMs = this.pauseMs;

    function overlapsInterruption(a, b) {
      for (var k = 0; k < ints.length; k++) {
        var end = ints[k].end === null ? now : ints[k].end;
        if (ints[k].start < b && end > a) return true;
      }
      return false;
    }

    var total = evs.length;
    var counts = {}, i;
    for (i = 0; i < CATEGORIES.length; i++) counts[CATEGORIES[i]] = 0;
    var holds = [], flights = [], pressToPress = [];
    var excludedGaps = 0, overlapFlights = 0;

    for (i = 0; i < total; i++) {
      counts[evs[i].category]++;
      holds.push(evs[i].release - evs[i].press);
      if (i > 0) {
        var p = evs[i - 1], c = evs[i];
        if (overlapsInterruption(p.press, c.press)) { excludedGaps++; continue; }
        var flight = c.press - p.release;
        if (flight < 0) overlapFlights++;     // keys overlapped (rollover)
        flights.push(flight);
        pressToPress.push(c.press - p.press);
      }
    }

    var pauseCount = 0;
    for (i = 0; i < flights.length; i++) if (flights[i] > pauseMs) pauseCount++;

    var typingSpeed = { activeMs: null, charsPerMin: null, wpm: null, keysPerMin: null };
    if (total >= 2) {
      var first = evs[0].press, last = 0;
      for (i = 0; i < total; i++) if (evs[i].release > last) last = evs[i].release;
      var intMs = 0;
      for (i = 0; i < ints.length; i++) {
        var s = Math.max(ints[i].start, first);
        var e2 = Math.min(ints[i].end === null ? now : ints[i].end, last);
        if (e2 > s) intMs += e2 - s;
      }
      var activeMs = (last - first) - intMs;
      if (activeMs > 0) {
        var minutes = activeMs / 60000;
        var chars = counts.letter + counts.space;
        typingSpeed = {
          activeMs: round2(activeMs),
          charsPerMin: round2(chars / minutes),
          wpm: round2(chars / 5 / minutes),
          keysPerMin: round2(total / minutes)
        };
      }
    }

    return {
      totalKeyPresses: total,
      categoryCounts: counts,
      holdTimeMs: stats(holds),
      flightTimeMs: stats(flights),
      pressToPressMs: stats(pressToPress),
      overlapFlights: overlapFlights,
      typingSpeed: typingSpeed,
      backspaceCount: counts.backspace,
      backspaceRate: total ? round2(counts.backspace / total) : null,
      pauseCount: pauseCount,
      excludedGapsDueToInterruption: excludedGaps
    };
  };

  KeystrokeLogger.prototype.export = function () {
    return {
      session: this.getSession(),
      interruptions: this.getInterruptions(),
      counters: JSON.parse(JSON.stringify(this.counters)),
      features: this.getFeatures(),
      events: this.getEvents()
    };
  };

  global.KeystrokeLogger = KeystrokeLogger;
})(typeof window !== 'undefined' ? window : this);