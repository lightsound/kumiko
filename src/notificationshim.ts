// window.Notification for WKWebView pages: a document-start replacement whose
// requests cross the same window.nsh.postMessage bridge as the other shims.
// The native component answers through window.__kumikoNotifDispatch. WebKit's
// own Notification object is replaced rather than wrapped: on this runtime it
// constructs objects that immediately fire error and requestPermission always
// resolves denied because WKWebView has no notification permission delegate.
// The installer body must stay self-contained because the injected source is
// its compiled .toString().
import { serializedInstallerSource } from "./injectedscript";

export function installNotificationBridge(win: any): void {
  if (win.__kumikoNotif) return;
  win.__kumikoNotif = true;
  var install = function() {
    var permission = win.isSecureContext === false ? "denied" : "default";
    var permissionRequests: any = Object.create(null);
    var instances: any = Object.create(null);
    var nextId = 1;
    var post = function(m: any) {
      try { win.nsh.postMessage(JSON.stringify(m)); } catch (e) {}
    };
    var validPermission = function(value: any) {
      return value === "default" || value === "granted" || value === "denied";
    };
    var validId = function(id: any) {
      if (typeof id !== "number") return false;
      return isFinite(id);
    };
    var objectValue = function(value: any) {
      if (!value) return null;
      if (typeof value !== "object") return null;
      return value;
    };
    var call = function(fn: any, thisValue: any, value: any) {
      if (typeof fn !== "function") return;
      try { fn.call(thisValue, value); } catch (e) {}
    };
    var defineValue = function(object: any, name: string, value: any, enumerable: boolean) {
      try {
        Object.defineProperty(object, name, {
          value: value,
          writable: name !== "__kumikoNotifDispatch",
          enumerable: enumerable,
          configurable: name !== "__kumikoNotifDispatch",
        });
      } catch (e) {
        object[name] = value;
      }
    };
    var listenersOf = function(instance: any) {
      if (!instance.__kumikoNotifListeners) {
        try {
          Object.defineProperty(instance, "__kumikoNotifListeners", {
            value: Object.create(null),
            writable: false,
            enumerable: false,
            configurable: false,
          });
        } catch (e) {
          instance.__kumikoNotifListeners = Object.create(null);
        }
      }
      return instance.__kumikoNotifListeners;
    };
    var newEvent = function(type: string) {
      try { return new win.Event(type); } catch (e) { return null; }
    };
    var usableEvent = function(event: any, type: string) {
      if (!event) return false;
      return event.type === type;
    };
    var defineEventField = function(event: any, name: string, value: any) {
      try {
        Object.defineProperty(event, name, { value: value, configurable: true });
      } catch (e) {}
    };
    var eventFor = function(instance: any, type: string) {
      var event = newEvent(type);
      if (!usableEvent(event, type)) event = { type: type };
      defineEventField(event, "target", instance);
      return event;
    };
    var eventWithMessage = function(instance: any, type: string, message: any) {
      var event = eventFor(instance, type);
      if (typeof message === "string") defineEventField(event, "message", message);
      return event;
    };
    var notify = function(instance: any, type: string, message?: any) {
      var event = eventWithMessage(instance, type, message);
      var listeners = listenersOf(instance)[type];
      if (listeners) {
        listeners = listeners.slice();
        for (var index = 0; index < listeners.length; index += 1) call(listeners[index], instance, event);
      }
      call(instance["on" + type], instance, event);
    };
    var stateFor = function(id: any) {
      if (!validId(id)) return null;
      return instances[id] || null;
    };
    var finish = function(state: any, type: string, message?: any) {
      state.active = false;
      state.closed = true;
      delete instances[state.id];
      notify(state.instance, type, message);
    };
    var notificationKinds: any = Object.create(null);
    notificationKinds.permission = true;
    notificationKinds.show = true;
    notificationKinds.error = true;
    notificationKinds.close = true;
    var validKind = function(payload: any) {
      var object = objectValue(payload);
      if (!object) return "";
      var kind = object.kind;
      if (notificationKinds[kind] === true) return kind;
      return "";
    };
    var dispatchPermission = function(id: number, payload: any) {
      var entry = permissionRequests[id];
      if (!entry || !validPermission(payload.permission)) return;
      delete permissionRequests[id];
      permission = payload.permission;
      call(entry.callback, win, permission);
      entry.resolve(permission);
    };
    var errorMessage = function(payload: any) {
      if (payload && typeof payload.message === "string") return payload.message;
      return "The notification could not be shown";
    };
    var instanceHandlers: any = Object.create(null);
    instanceHandlers.show = function(state: any) {
      notify(state.instance, "show");
    };
    instanceHandlers.close = function(state: any) {
      finish(state, "close");
    };
    instanceHandlers.error = function(state: any, payload: any) {
      finish(state, "error", errorMessage(payload));
    };
    var dispatchInstance = function(id: number, payload: any, kind: string) {
      var state = stateFor(id);
      if (!state) return;
      var handler = instanceHandlers[kind];
      if (!handler) return;
      handler(state, payload);
    };
    var dispatchKnown = function(id: number, payload: any, kind: string) {
      if (kind === "permission") {
        dispatchPermission(id, payload);
        return;
      }
      dispatchInstance(id, payload, kind);
    };
    var dispatch = function(id: any, payload: any) {
      if (!validId(id)) return;
      var kind = validKind(payload);
      if (!kind) return;
      dispatchKnown(id, payload, kind);
    };
    var textOption = function(options: any, name: string) {
      if (!options || options[name] === undefined) return "";
      return String(options[name]);
    };
    var defineInstanceId = function(instance: any, id: number) {
      try {
        Object.defineProperty(instance, "__kumikoNotifId", {
          value: id,
          writable: false,
          enumerable: false,
          configurable: false,
        });
      } catch (e) {
        instance.__kumikoNotifId = id;
      }
    };
    var writeInstanceFields = function(instance: any, title: any, options: any, id: number) {
      instance.title = String(title);
      instance.body = textOption(options, "body");
      instance.icon = textOption(options, "icon");
      instance.tag = textOption(options, "tag");
      instance.silent = !!(options && options.silent);
      instance.onclick = null;
      instance.onshow = null;
      instance.onclose = null;
      instance.onerror = null;
      defineInstanceId(instance, id);
    };
    var postShow = function(instance: any, id: number) {
      instances[id] = { id: id, instance: instance, active: true, closed: false };
      // v1 deliberately drops icon: the host notification API has no image
      // field here, and fetching page-selected images would be a separate trust decision.
      post({
        type: "kumiko:notification:show",
        id: id,
        title: instance.title,
        body: instance.body,
        tag: instance.tag,
        silent: instance.silent,
      });
    };
    var assertConstruction: any = function(instance: any, argc: number) {
      if (!(instance instanceof KumikoNotification)) throw new TypeError("Notification constructor requires new");
      if (argc < 1) throw new TypeError("Notification requires a title");
    };
    var KumikoNotification: any = function(this: any, title: any, options?: any) {
      assertConstruction(this, arguments.length);
      var id = nextId++;
      writeInstanceFields(this, title, options, id);
      if (permission !== "granted") return;
      postShow(this, id);
    };
    var validListenerInput = function(type: any, listener: any) {
      if (typeof type !== "string") return false;
      return typeof listener === "function";
    };
    var listenerList = function(instance: any, type: string) {
      var listeners = listenersOf(instance);
      if (!listeners[type]) listeners[type] = [];
      return listeners[type];
    };
    KumikoNotification.prototype.addEventListener = function(type: any, listener: any) {
      if (!validListenerInput(type, listener)) return;
      var list = listenerList(this, type);
      if (list.indexOf(listener) < 0) list.push(listener);
    };
    var listenerIndex = function(instance: any, type: string, listener: any) {
      var list = listenersOf(instance)[type];
      if (!list) return -1;
      return list.indexOf(listener);
    };
    KumikoNotification.prototype.removeEventListener = function(type: any, listener: any) {
      if (typeof type !== "string") return;
      var index = listenerIndex(this, type, listener);
      if (index >= 0) listenersOf(this)[type].splice(index, 1);
    };
    KumikoNotification.prototype.dispatchEvent = function(event: any) {
      if (!event || typeof event.type !== "string") return false;
      notify(this, event.type);
      return true;
    };
    var closeStateFor = function(instance: any) {
      var state = stateFor(instance.__kumikoNotifId);
      if (!state) return null;
      if (state.closed) return null;
      return state;
    };
    KumikoNotification.prototype.close = function() {
      var state = closeStateFor(this);
      if (!state) return;
      state.closed = true;
      if (state.active) post({ type: "kumiko:notification:close", id: state.id });
    };
    try {
      Object.defineProperty(KumikoNotification, "permission", {
        get: function() { return permission; },
        enumerable: true,
        configurable: false,
      });
    } catch (e) {
      KumikoNotification.permission = permission;
    }
    var validCallback = function(callback: any) {
      if (callback === undefined) return true;
      return typeof callback === "function";
    };
    var immediatePermission = function(callback: any) {
      var immediate = Promise.resolve(permission);
      if (callback) immediate.then(function(value: any) { call(callback, win, value); });
      return immediate;
    };
    var pendingPermission = function(callback: any) {
      var id = nextId++;
      var resolvePromise: any = null;
      var promise = new Promise(function(resolve: any) { resolvePromise = resolve; });
      permissionRequests[id] = { callback: callback, resolve: resolvePromise };
      post({ type: "kumiko:notification:permission", id: id });
      return promise;
    };
    KumikoNotification.requestPermission = function(callback?: any) {
      if (!validCallback(callback)) throw new TypeError("callback must be a function");
      if (permission !== "default") return immediatePermission(callback);
      return pendingPermission(callback);
    };
    defineValue(win, "__kumikoNotifDispatch", dispatch, false);
    defineValue(win, "Notification", KumikoNotification, false);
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

export const NOTIFICATION_SCRIPT = `(${serializedInstallerSource(installNotificationBridge)})(window);`;
