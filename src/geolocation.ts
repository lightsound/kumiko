// navigator.geolocation for WKWebView pages: a document-start shim whose
// requests cross the same window.nsh.postMessage bridge as the navigation
// messages. Native CoreLocation answers through window.__kumikoGeoDispatch.
// The installer body must stay self-contained because the injected source is
// its compiled .toString().
import { serializedInstallerSource } from "./injectedscript";

export function installGeolocationBridge(win: any): void {
  if (win.__kumikoGeo) return;
  win.__kumikoGeo = true;
  var install = function() {
    if (!win.navigator || win.navigator.geolocation) return;
    var callbacks: any = Object.create(null);
    var nextId = 1;
    var finiteNumber = function(value: any) {
      return typeof value === "number" && isFinite(value);
    };
    var objectValue = function(value: any) {
      if (!value) return null;
      if (typeof value !== "object") return null;
      return value;
    };
    var post = function(m: any) {
      try { win.nsh.postMessage(JSON.stringify(m)); } catch (e) {}
    };
    var infiniteMilliseconds = function(maximumAge: boolean) {
      if (maximumAge) return 3600000;
      return undefined;
    };
    var milliseconds = function(value: any, maximumAge: boolean) {
      var n = Number(value);
      if (n === Infinity) return infiniteMilliseconds(maximumAge);
      if (!isFinite(n)) return undefined;
      return Math.max(0, n);
    };
    var copyMilliseconds = function(out: any, options: any, key: string, maximumAge: boolean) {
      if (options[key] === undefined) return;
      var value = milliseconds(options[key], maximumAge);
      if (value !== undefined) out[key] = value;
    };
    var cleanOptions = function(options: any) {
      var out: any = {};
      var source = objectValue(options);
      if (!source) return out;
      if (source.enableHighAccuracy !== undefined) out.enableHighAccuracy = !!source.enableHighAccuracy;
      copyMilliseconds(out, source, "timeout", false);
      copyMilliseconds(out, source, "maximumAge", true);
      return out;
    };
    var positionError = function(code: number, message: string) {
      return { code: code, message: message };
    };
    var call = function(fn: any, value: any) {
      if (typeof fn !== "function") return;
      try { fn(value); } catch (e) {}
    };
    var validNumberOrNull = function(value: any) {
      if (value === null) return true;
      return finiteNumber(value);
    };
    var allValues = function(object: any, keys: string[], valid: any) {
      for (var index = 0; index < keys.length; index += 1) {
        if (!valid(object[keys[index]])) return false;
      }
      return true;
    };
    var allFinite = function(object: any, keys: string[]) {
      return allValues(object, keys, finiteNumber);
    };
    var allNullable = function(object: any, keys: string[]) {
      return allValues(object, keys, validNumberOrNull);
    };
    var validCoords = function(coords: any) {
      return allFinite(coords, ["latitude", "longitude", "accuracy"]) &&
        allNullable(coords, ["altitude", "altitudeAccuracy", "heading", "speed"]);
    };
    var validPositionFields = function(position: any, coords: any) {
      return validCoords(coords) && finiteNumber(position.timestamp);
    };
    var validPosition = function(position: any) {
      if (!objectValue(position)) return false;
      var coords = objectValue(position.coords);
      if (!coords) return false;
      return validPositionFields(position, coords);
    };
    var positionOf = function(payload: any) {
      if (!payload) return null;
      if (!validPosition(payload.position)) return null;
      return payload.position;
    };
    var validErrorCode = function(code: any) {
      return code === 1 || code === 2 || code === 3;
    };
    var errorCode = function(error: any) {
      if (error && validErrorCode(error.code)) return error.code;
      return 2;
    };
    var stringValue = function(value: any) {
      if (typeof value !== "string") return "";
      return value;
    };
    var errorMessageText = function(error: any) {
      if (!error) return "";
      return stringValue(error.message);
    };
    var errorMessage = function(error: any) {
      var message = errorMessageText(error);
      if (!message) return "The location could not be determined";
      return message;
    };
    var normalizedError = function(error: any) {
      return positionError(errorCode(error), errorMessage(error));
    };
    var forget = function(id: number, entry: any, fatal: boolean) {
      if (!entry.watch || fatal) delete callbacks[id];
    };
    var deliverPosition = function(id: number, entry: any, position: any) {
      if (!entry.watch) delete callbacks[id];
      call(entry.success, position);
    };
    var deliverError = function(id: number, entry: any, payload: any) {
      var fatal = !payload || payload.fatal !== false;
      forget(id, entry, fatal);
      call(entry.error, normalizedError(payload && payload.error));
    };
    var entryFor = function(id: any) {
      if (!finiteNumber(id)) return null;
      return callbacks[id] || null;
    };
    var dispatchPosition = function(id: number, entry: any, payload: any) {
      var position = positionOf(payload);
      if (!position) return false;
      deliverPosition(id, entry, position);
      return true;
    };
    var dispatch = function(id: any, payload: any) {
      var entry = entryFor(id);
      if (!entry) return;
      if (dispatchPosition(id, entry, payload)) return;
      deliverError(id, entry, payload);
    };
    var defineValue = function(object: any, name: string, value: any, enumerable: boolean) {
      try {
        Object.defineProperty(object, name, {
          value: value,
          writable: false,
          enumerable: enumerable,
          configurable: name !== "__kumikoGeoDispatch",
        });
      } catch (e) {
        object[name] = value;
      }
    };
    var request = function(type: string, success: any, error: any, options: any) {
      if (typeof success !== "function") throw new TypeError("success callback is required");
      var id = nextId++;
      callbacks[id] = { success: success, error: error, watch: type === "kumiko:geolocation:watch" };
      post({ type: type, id: id, options: cleanOptions(options) });
      return id;
    };
    var api = {
      getCurrentPosition: function(success: any, error: any, options: any) {
        request("kumiko:geolocation:get", success, error, options);
      },
      watchPosition: function(success: any, error: any, options: any) {
        return request("kumiko:geolocation:watch", success, error, options);
      },
      clearWatch: function(id: any) {
        var entry = callbacks[id];
        if (!entry || !entry.watch) return;
        delete callbacks[id];
        post({ type: "kumiko:geolocation:clear", id: id });
      },
    };
    defineValue(win, "__kumikoGeoDispatch", dispatch, false);
    defineValue(win.navigator, "geolocation", api, true);
  };
  var tries = 0;
  var bridgeReady = function() {
    return !!(win.nsh && win.nsh.postMessage);
  };
  var retry = function() {
    tries += 1;
    if (tries >= 100) return;
    if (win.setTimeout) win.setTimeout(boot, 50);
  };
  var boot = function() {
    if (bridgeReady()) {
      install();
      return;
    }
    retry();
  };
  boot();
}

export const GEOLOCATION_SCRIPT = `(${serializedInstallerSource(installGeolocationBridge)})(window);`;
