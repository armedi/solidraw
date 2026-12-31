(function () {
  "use strict";

  var DOM_FREE_MESSAGE =
    "SoliDraw scenes are DOM-free; browser DOM globals (window/document) are unavailable";
  var host = globalThis.__solidraw_host;

  function defineDomFreeGlobal(name) {
    Object.defineProperty(globalThis, name, {
      configurable: false,
      enumerable: false,
      get: function () {
        throw new Error(DOM_FREE_MESSAGE);
      },
      set: function () {
        throw new Error(DOM_FREE_MESSAGE);
      },
    });
  }
  defineDomFreeGlobal("window");
  defineDomFreeGlobal("document");

  // Published packages commonly read `process.env.NODE_ENV` at module level.
  // Scenes are not Node programs, so nothing else of `process` is provided.
  globalThis.process = { env: { NODE_ENV: "production" } };

  function describe(value) {
    if (typeof value === "string") return value;
    if (value === null) return "null";
    if (value === undefined) return "undefined";
    if (typeof value === "function") return "[Function]";
    if (typeof value === "object") {
      try {
        var json = JSON.stringify(value);
        if (json !== undefined) return json;
      } catch (_) {
        // Fall through to String().
      }
    }
    try {
      return String(value);
    } catch (_) {
      return "[object]";
    }
  }

  var consoleMethods = {};
  var consoleLevels = [
    "log",
    "info",
    "debug",
    "warn",
    "error",
    "trace",
    "dir",
    "table",
  ];
  for (var ci = 0; ci < consoleLevels.length; ci++) {
    (function (level) {
      consoleMethods[level] = function () {
        var parts = [];
        for (var i = 0; i < arguments.length; i++) {
          parts.push(describe(arguments[i]));
        }
        if (host && typeof host.consoleLog === "function") {
          host.consoleLog(level, parts.join(" "));
        }
      };
    })(consoleLevels[ci]);
  }
  consoleMethods.assert = function (condition) {
    if (!condition) {
      var rest = Array.prototype.slice.call(arguments, 1);
      consoleMethods.error.apply(null, ["Assertion failed:"].concat(rest));
    }
  };
  consoleMethods.group = consoleMethods.log;
  consoleMethods.groupEnd = function () {};
  var timeLabels = {};
  consoleMethods.time = function (label) {
    timeLabels[String(label || "default")] = Date.now();
  };
  consoleMethods.timeEnd = function (label) {
    timeLabels[String(label || "default")] = Date.now();
  };
  globalThis.console = consoleMethods;

  globalThis.reportError = function (error) {
    var message = error && error.message ? String(error.message) : describe(error);
    if (host && typeof host.reportError === "function") {
      host.reportError(message);
    } else {
      consoleMethods.error(message);
    }
  };

  // ---------------------------------------------------------------------------
  // Microtasks and deterministic timers
  // ---------------------------------------------------------------------------
  if (typeof globalThis.queueMicrotask !== "function") {
    globalThis.queueMicrotask = function (callback) {
      if (typeof callback !== "function") {
        throw new TypeError("queueMicrotask requires a callback function");
      }
      Promise.resolve().then(function () {
        callback();
      });
    };
  }

  var timerNow = 0;
  var nextTimerId = 1;
  var timers = new Map();

  function scheduleTimer(callback, delay, args, repeat) {
    if (typeof callback !== "function") {
      throw new TypeError("timer callback must be a function");
    }
    var numericDelay = Number(delay);
    if (!isFinite(numericDelay) || numericDelay < 0) numericDelay = 0;
    var id = nextTimerId++;
    timers.set(id, {
      id: id,
      callback: callback,
      args: args,
      due: timerNow + numericDelay,
      interval: numericDelay,
      repeat: repeat,
    });
    return id;
  }

  globalThis.setTimeout = function (callback, delay) {
    var args = Array.prototype.slice.call(arguments, 2);
    return scheduleTimer(callback, delay, args, false);
  };
  globalThis.clearTimeout = function (id) {
    timers.delete(Number(id));
  };
  globalThis.setInterval = function (callback, delay) {
    var args = Array.prototype.slice.call(arguments, 2);
    return scheduleTimer(callback, delay, args, true);
  };
  globalThis.clearInterval = globalThis.clearTimeout;
  globalThis.setImmediate = function (callback) {
    var args = Array.prototype.slice.call(arguments, 1);
    return scheduleTimer(callback, 0, args, false);
  };
  globalThis.clearImmediate = globalThis.clearTimeout;

  function nextDueTimer(target) {
    var next = null;
    timers.forEach(function (timer) {
      if (timer.due <= target && (next === null || timer.due < next.due || (timer.due === next.due && timer.id < next.id))) {
        next = timer;
      }
    });
    return next;
  }

  globalThis.__solidraw_now = function () {
    return timerNow;
  };
  // Milliseconds until the next timer is due, or -1 when none is pending.
  globalThis.__solidraw_next_timer_delay = function () {
    var next = nextDueTimer(Infinity);
    return next === null ? -1 : Math.max(next.due - timerNow, 0);
  };
  globalThis.__solidraw_run_one_timer = function () {
    var timer = nextDueTimer(timerNow);
    if (!timer) return false;
    if (timer.due > timerNow) timerNow = timer.due;
    if (timer.repeat) {
      timer.due = timerNow + Math.max(timer.interval, 1);
    } else {
      timers.delete(timer.id);
    }
    timer.callback.apply(globalThis, timer.args);
    return true;
  };
  globalThis.__solidraw_advance_clock = function (milliseconds) {
    var delta = Number(milliseconds);
    if (!isFinite(delta) || delta < 0) delta = 0;
    timerNow += delta;
    return timerNow;
  };
  globalThis.__solidraw_advance_time = function (milliseconds) {
    globalThis.__solidraw_advance_clock(milliseconds);
    return timerNow;
  };

  // ---------------------------------------------------------------------------
  // URL and URLSearchParams (minimal, DOM-free)
  // ---------------------------------------------------------------------------
  function percentEncode(value) {
    return encodeURIComponent(String(value))
      .replace(/[!'()*]/g, function (char) {
        return "%" + char.charCodeAt(0).toString(16).toUpperCase();
      });
  }

  function percentDecode(value) {
    var text = String(value).replace(/\+/g, " ");
    try {
      return decodeURIComponent(text);
    } catch (_) {
      return text;
    }
  }

  function parseQuery(search, target) {
    var text = String(search || "").replace(/^\?/, "");
    target.entries = [];
    if (!text) return target;
    var pieces = text.split("&");
    for (var i = 0; i < pieces.length; i++) {
      if (!pieces[i]) continue;
      var eq = pieces[i].indexOf("=");
      var key = eq >= 0 ? pieces[i].slice(0, eq) : pieces[i];
      var value = eq >= 0 ? pieces[i].slice(eq + 1) : "";
      target.entries.push([percentDecode(key), percentDecode(value)]);
    }
    return target;
  }

  function URLSearchParams(init) {
    if (!(this instanceof URLSearchParams)) {
      throw new TypeError("URLSearchParams must be called with new");
    }
    this.entries = [];
    this.onupdate = null;
    if (init === undefined || init === null) return;
    if (typeof init === "string") {
      parseQuery(init.replace(/^\?/, ""), this);
    } else if (init instanceof URLSearchParams) {
      this.entries = init.entries.map(function (entry) {
        return [entry[0], entry[1]];
      });
    } else if (Array.isArray(init)) {
      for (var i = 0; i < init.length; i++) {
        this.entries.push([String(init[i][0]), String(init[i][1])]);
      }
    } else if (typeof init === "object") {
      var keys = Object.keys(init);
      for (var k = 0; k < keys.length; k++) {
        this.entries.push([String(keys[k]), String(init[keys[k]])]);
      }
    }
  }
  function notifySearchParams(params) {
    if (typeof params.onupdate === "function") params.onupdate();
  }
  URLSearchParams.prototype.append = function (name, value) {
    this.entries.push([String(name), String(value)]);
    notifySearchParams(this);
  };
  URLSearchParams.prototype.delete = function (name) {
    var key = String(name);
    this.entries = this.entries.filter(function (entry) {
      return entry[0] !== key;
    });
    notifySearchParams(this);
  };
  URLSearchParams.prototype.get = function (name) {
    var key = String(name);
    for (var i = 0; i < this.entries.length; i++) {
      if (this.entries[i][0] === key) return this.entries[i][1];
    }
    return null;
  };
  URLSearchParams.prototype.getAll = function (name) {
    var key = String(name);
    var out = [];
    for (var i = 0; i < this.entries.length; i++) {
      if (this.entries[i][0] === key) out.push(this.entries[i][1]);
    }
    return out;
  };
  URLSearchParams.prototype.has = function (name) {
    return this.get(name) !== null;
  };
  URLSearchParams.prototype.set = function (name, value) {
    var key = String(name);
    var val = String(value);
    var kept = [];
    var replaced = false;
    for (var i = 0; i < this.entries.length; i++) {
      if (this.entries[i][0] === key) {
        if (!replaced) {
          kept.push([key, val]);
          replaced = true;
        }
      } else {
        kept.push(this.entries[i]);
      }
    }
    if (!replaced) kept.push([key, val]);
    this.entries = kept;
    notifySearchParams(this);
  };
  URLSearchParams.prototype.toString = function () {
    var parts = [];
    for (var i = 0; i < this.entries.length; i++) {
      parts.push(
        percentEncode(this.entries[i][0]) + "=" + percentEncode(this.entries[i][1])
      );
    }
    return parts.join("&");
  };
  URLSearchParams.prototype.forEach = function (callback, thisArg) {
    for (var i = 0; i < this.entries.length; i++) {
      callback.call(thisArg, this.entries[i][1], this.entries[i][0], this);
    }
  };
  globalThis.URLSearchParams = URLSearchParams;

  function normalizePath(path) {
    var segments = String(path || "/").split("/");
    var out = [];
    for (var i = 0; i < segments.length; i++) {
      var segment = segments[i];
      if (segment === ".") continue;
      if (segment === "..") {
        if (out.length > 1) out.pop();
      } else {
        out.push(segment);
      }
    }
    var normalized = out.join("/");
    if (normalized.charAt(0) !== "/") normalized = "/" + normalized;
    if (!normalized) normalized = "/";
    return normalized;
  }

  function parseUrlParts(input) {
    var text = String(input).trim();
    var match = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#]*)([^?#]*)(\?[^#]*)?(#.*)?$/.exec(text);
    if (!match) {
      var opaque = /^([A-Za-z][A-Za-z0-9+.-]*):(.*)$/.exec(text);
      if (!opaque) {
        throw new TypeError("Invalid URL: " + text);
      }
      return {
        protocol: opaque[1].toLowerCase() + ":",
        username: "",
        password: "",
        hostname: "",
        port: "",
        pathname: opaque[2] || "",
        search: "",
        hash: "",
      };
    }
    var authority = match[2];
    var pathname = match[3] || "/";
    var username = "";
    var password = "";
    var at = authority.lastIndexOf("@");
    var hostPort = authority;
    if (at >= 0) {
      var userInfo = authority.slice(0, at);
      hostPort = authority.slice(at + 1);
      var colonUser = userInfo.indexOf(":");
      if (colonUser >= 0) {
        username = userInfo.slice(0, colonUser);
        password = userInfo.slice(colonUser + 1);
      } else {
        username = userInfo;
      }
    }
    var hostname = hostPort;
    var port = "";
    if (hostPort.charAt(0) === "[") {
      var close = hostPort.indexOf("]");
      if (close >= 0) {
        hostname = hostPort.slice(0, close + 1);
        if (hostPort.charAt(close + 1) === ":") {
          port = hostPort.slice(close + 2);
        }
      }
    } else {
      var colon = hostPort.lastIndexOf(":");
      if (colon >= 0 && hostPort.indexOf(":") === colon) {
        hostname = hostPort.slice(0, colon);
        port = hostPort.slice(colon + 1);
      }
    }
    return {
      protocol: match[1].toLowerCase() + ":",
      username: username,
      password: password,
      hostname: hostname.toLowerCase(),
      port: port,
      pathname: normalizePath(pathname),
      search: match[4] || "",
      hash: match[5] || "",
    };
  }

  function resolveParts(input, base) {
    var text = String(input).trim();
    if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(text)) {
      return parseUrlParts(text);
    }
    var baseParts = parseUrlParts(base);
    var hashIndex = text.indexOf("#");
    var hash = "";
    if (hashIndex >= 0) {
      hash = text.slice(hashIndex);
      text = text.slice(0, hashIndex);
    }
    var queryIndex = text.indexOf("?");
    var search = "";
    if (queryIndex >= 0) {
      search = text.slice(queryIndex);
      text = text.slice(0, queryIndex);
    }
    if (text === "") {
      return {
        protocol: baseParts.protocol,
        username: baseParts.username,
        password: baseParts.password,
        hostname: baseParts.hostname,
        port: baseParts.port,
        pathname: baseParts.pathname,
        search: search || baseParts.search,
        hash: hash,
      };
    }
    if (text.charAt(0) === "/" && text.charAt(1) === "/") {
      return parseUrlParts(baseParts.protocol + text + search + hash);
    }
    var pathname;
    if (text.charAt(0) === "/") {
      pathname = normalizePath(text);
    } else {
      var basePath = baseParts.pathname || "/";
      var baseDir = basePath.slice(0, basePath.lastIndexOf("/") + 1);
      pathname = normalizePath(baseDir + text);
    }
    return {
      protocol: baseParts.protocol,
      username: baseParts.username,
      password: baseParts.password,
      hostname: baseParts.hostname,
      port: baseParts.port,
      pathname: pathname,
      search: search,
      hash: hash,
    };
  }

  function bindSearchParams(url) {
    url.searchParams.onupdate = function () {
      var query = url.searchParams.toString();
      url._search = query ? "?" + query : "";
    };
  }

  function URL(input, base) {
    if (!(this instanceof URL)) {
      throw new TypeError("URL must be called with new");
    }
    if (arguments.length < 1) {
      throw new TypeError("URL requires at least 1 argument");
    }
    var parts = base === undefined ? parseUrlParts(input) : resolveParts(input, base);
    this.protocol = parts.protocol;
    this.username = parts.username;
    this.password = parts.password;
    this.hostname = parts.hostname;
    this.port = parts.port;
    this.pathname = parts.pathname;
    this._search = parts.search;
    this.hash = parts.hash;
    this.searchParams = parseQuery(parts.search, new URLSearchParams());
    bindSearchParams(this);
  }
  Object.defineProperty(URL.prototype, "search", {
    configurable: true,
    enumerable: true,
    get: function () {
      return this._search || "";
    },
    set: function (value) {
      var text = String(value === undefined || value === null ? "" : value);
      if (text === "?" || text === "") text = "";
      else if (text.charAt(0) !== "?") text = "?" + text;
      this._search = text;
      this.searchParams = parseQuery(text, new URLSearchParams());
      bindSearchParams(this);
    },
  });
  Object.defineProperty(URL.prototype, "host", {
    configurable: true,
    enumerable: true,
    get: function () {
      return this.port ? this.hostname + ":" + this.port : this.hostname;
    },
  });
  Object.defineProperty(URL.prototype, "origin", {
    configurable: true,
    enumerable: true,
    get: function () {
      if (this.protocol === "http:" || this.protocol === "https:") {
        return this.protocol + "//" + this.host;
      }
      return "null";
    },
  });
  Object.defineProperty(URL.prototype, "href", {
    configurable: true,
    enumerable: true,
    get: function () {
      return this.toString();
    },
    set: function (value) {
      var parsed = parseUrlParts(value);
      this.protocol = parsed.protocol;
      this.username = parsed.username;
      this.password = parsed.password;
      this.hostname = parsed.hostname;
      this.port = parsed.port;
      this.pathname = parsed.pathname;
      this.search = parsed.search;
      this.hash = parsed.hash;
    },
  });
  URL.prototype.toString = function () {
    var auth = "";
    if (this.username || this.password) {
      auth = this.username;
      if (this.password) auth += ":" + this.password;
      auth += "@";
    }
    var suffix = this.search + this.hash;
    if (this.hostname) {
      return this.protocol + "//" + auth + this.host + this.pathname + suffix;
    }
    return this.protocol + this.pathname + suffix;
  };
  URL.prototype.toJSON = function () {
    return this.toString();
  };
  globalThis.URL = URL;

  // ---------------------------------------------------------------------------
  // UTF-8 TextEncoder / TextDecoder
  // ---------------------------------------------------------------------------
  function TextEncoder() {
    if (!(this instanceof TextEncoder)) {
      throw new TypeError("TextEncoder must be called with new");
    }
    this.encoding = "utf-8";
  }
  TextEncoder.prototype.encode = function (input) {
    var text = input === undefined ? "" : String(input);
    var bytes = [];
    for (var i = 0; i < text.length; i++) {
      var code = text.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        if (i + 1 < text.length) {
          var next = text.charCodeAt(i + 1);
          if (next >= 0xdc00 && next <= 0xdfff) {
            code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
            i += 1;
          } else {
            code = 0xfffd;
          }
        } else {
          code = 0xfffd;
        }
      } else if (code >= 0xdc00 && code <= 0xdfff) {
        code = 0xfffd;
      }
      if (code <= 0x7f) {
        bytes.push(code);
      } else if (code <= 0x7ff) {
        bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
      } else if (code <= 0xffff) {
        bytes.push(
          0xe0 | (code >> 12),
          0x80 | ((code >> 6) & 0x3f),
          0x80 | (code & 0x3f)
        );
      } else {
        bytes.push(
          0xf0 | (code >> 18),
          0x80 | ((code >> 12) & 0x3f),
          0x80 | ((code >> 6) & 0x3f),
          0x80 | (code & 0x3f)
        );
      }
    }
    return new Uint8Array(bytes);
  };
  TextEncoder.prototype.encodeInto = function (input, destination) {
    var text = input === undefined ? "" : String(input);
    var read = 0;
    var written = 0;
    var i = 0;
    while (i < text.length) {
      var code = text.charCodeAt(i);
      var width = 1;
      if (code >= 0xd800 && code <= 0xdbff) {
        if (i + 1 < text.length) {
          var next = text.charCodeAt(i + 1);
          if (next >= 0xdc00 && next <= 0xdfff) {
            code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
            width = 2;
          } else {
            code = 0xfffd;
          }
        } else {
          code = 0xfffd;
        }
      } else if (code >= 0xdc00 && code <= 0xdfff) {
        code = 0xfffd;
      }
      var bytes;
      if (code <= 0x7f) {
        bytes = [code];
      } else if (code <= 0x7ff) {
        bytes = [0xc0 | (code >> 6), 0x80 | (code & 0x3f)];
      } else if (code <= 0xffff) {
        bytes = [
          0xe0 | (code >> 12),
          0x80 | ((code >> 6) & 0x3f),
          0x80 | (code & 0x3f),
        ];
      } else {
        bytes = [
          0xf0 | (code >> 18),
          0x80 | ((code >> 12) & 0x3f),
          0x80 | ((code >> 6) & 0x3f),
          0x80 | (code & 0x3f),
        ];
      }
      if (written + bytes.length > destination.length) break;
      for (var b = 0; b < bytes.length; b++) {
        destination[written++] = bytes[b];
      }
      read += width;
      i += width;
    }
    return { read: read, written: written };
  };
  globalThis.TextEncoder = TextEncoder;

  function asBytes(input) {
    if (input === undefined || input === null) return new Uint8Array(0);
    if (input instanceof Uint8Array) return input;
    if (typeof ArrayBuffer !== "undefined") {
      if (input instanceof ArrayBuffer) return new Uint8Array(input);
      if (input.buffer instanceof ArrayBuffer) {
        var offset = input.byteOffset || 0;
        var length = input.byteLength !== undefined ? input.byteLength : input.length;
        return new Uint8Array(input.buffer, offset, length);
      }
    }
    if (Array.isArray(input)) return new Uint8Array(input);
    throw new TypeError("TextDecoder.decode requires a byte buffer");
  }

  function TextDecoder(label, options) {
    if (!(this instanceof TextDecoder)) {
      throw new TypeError("TextDecoder must be called with new");
    }
    var normalized = String(label || "utf-8").toLowerCase();
    if (normalized.replace(/_/g, "-") !== "utf-8" && normalized !== "utf8") {
      throw new RangeError("solidraw TextDecoder only supports utf-8, got " + normalized);
    }
    this.encoding = "utf-8";
    this.fatal = !!(options && options.fatal);
    this.ignoreBOM = !!(options && options.ignoreBOM);
  }
  TextDecoder.prototype.decode = function (input) {
    var bytes = asBytes(input);
    var out = "";
    var i = 0;
    while (i < bytes.length) {
      var b0 = bytes[i];
      var code = 0;
      var extra = 0;
      if (b0 < 0x80) {
        code = b0;
        extra = 0;
      } else if ((b0 & 0xe0) === 0xc0) {
        code = b0 & 0x1f;
        extra = 1;
      } else if ((b0 & 0xf0) === 0xe0) {
        code = b0 & 0x0f;
        extra = 2;
      } else if ((b0 & 0xf8) === 0xf0) {
        code = b0 & 0x07;
        extra = 3;
      } else {
        if (this.fatal) throw new TypeError("invalid utf-8 sequence");
        out += "\ufffd";
        i += 1;
        continue;
      }
      if (i + extra >= bytes.length) {
        if (this.fatal) throw new TypeError("truncated utf-8 sequence");
        out += "\ufffd";
        break;
      }
      var valid = true;
      for (var j = 1; j <= extra; j++) {
        var b = bytes[i + j];
        if ((b & 0xc0) !== 0x80) {
          valid = false;
          break;
        }
        code = (code << 6) | (b & 0x3f);
      }
      if (!valid || (extra === 1 && code < 0x80) || (extra === 2 && code < 0x800) || (extra === 3 && code < 0x10000) || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
        if (this.fatal) throw new TypeError("invalid utf-8 sequence");
        out += "\ufffd";
        i += 1;
        continue;
      }
      if (code <= 0xffff) {
        out += String.fromCharCode(code);
      } else {
        code -= 0x10000;
        out += String.fromCharCode(0xd800 + (code >> 10), 0xdc00 + (code & 0x3ff));
      }
      i += extra + 1;
    }
    return out;
  };
  globalThis.TextDecoder = TextDecoder;
})();
