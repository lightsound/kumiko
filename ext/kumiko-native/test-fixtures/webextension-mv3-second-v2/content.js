(() => {
  const root = document.documentElement;
  root.dataset.ext2Ran = "v2";
  const runtimeId = browser.runtime?.id || "";
  const hexId = runtimeId.replace(/[^0-9a-z]/g, "");
  // Document identity: the first injected copy stamps the document; if this
  // token ever changes without the harness navigating, the document (or its
  // content process) was replaced underneath the measurement channel.
  if (!root.dataset.ext2DocToken) {
    root.dataset.ext2DocToken = `${performance.timeOrigin}/${Math.random()}`;
  }
  // Multi-copy diagnostics: every injected copy appends the runtime id it
  // captured (or the empty marker) so the harness can see exactly which of
  // several simultaneous copies injected into this page and what identity
  // each one believes it has.
  root.dataset.ext2Injected = `${root.dataset.ext2Injected || ""}${runtimeId || "empty-runtime-id"};`;

  // Command responses use per-copy lowercase keys (the runtime id stripped to
  // alphanumeric): with several copies injected into one page a shared scalar
  // response field races hopelessly, while one field per runtime id cannot be
  // clobbered by another copy. The shared load-response field below remains a
  // last-writer-wins convenience for single-copy harness phases only.
  const responseKey = (kind) => `x2${kind}r${hexId}`;
  const writeResponse = (kind, response) => {
    root.dataset[responseKey(kind)] = JSON.stringify(response || null);
  };
  const writeError = (kind, error) => {
    root.dataset[responseKey(kind)] = "";
    root.dataset.ext2Error = `${runtimeId}:${String(error && error.message ? error.message : error)}`;
  };
  const matchesRuntimeTarget = (event) => {
    const target = event && event.detail && typeof event.detail.runtimeId === "string" ? event.detail.runtimeId : "";
    return !target || target === runtimeId;
  };

  browser.runtime.sendMessage({ type: "kumiko-second-probe", url: location.href, cause: "load", contentRuntimeId: runtimeId }).then((response) => {
    root.dataset.ext2Response = JSON.stringify(response || null);
    root.dataset[responseKey("l")] = root.dataset.ext2Response;
  }).catch((error) => {
    root.dataset.ext2Error = `${runtimeId}:${String(error && error.message ? error.message : error)}`;
  });

  let probeSeq = 0;
  const command = (type, kind, extra) => {
    probeSeq += 1;
    root.dataset[responseKey(kind)] = "";
    browser.runtime.sendMessage({ type, url: location.href, seq: probeSeq, contentRuntimeId: runtimeId, ...(extra || {}) }).then((response) => {
      writeResponse(kind, response);
    }).catch((error) => {
      writeError(kind, error);
    });
  };
  try {
    window.addEventListener("kumiko-second-probe-event", (event) => {
      const seen = event && event.detail && typeof event.detail.runtimeId === "string" ? event.detail.runtimeId : "no-target";
      root.dataset.ext2ProbeEvents = `${root.dataset.ext2ProbeEvents || ""}${runtimeId || "empty-runtime-id"}<-${seen};`;
      if (!matchesRuntimeTarget(event)) return;
      command("kumiko-second-probe", "p");
    });
    window.addEventListener("kumiko-second-write-event", (event) => {
      if (!matchesRuntimeTarget(event)) return;
      const value = event && event.detail && typeof event.detail.value === "string" ? event.detail.value : "harness-written";
      command("kumiko-second-write", "w", { value });
    });
    window.addEventListener("kumiko-second-mutation-event", (event) => {
      if (!matchesRuntimeTarget(event)) return;
      command("kumiko-second-mutation", "m");
    });
    root.dataset.ext2ListenersReady = `${root.dataset.ext2ListenersReady || ""}${runtimeId || "empty-runtime-id"};`;
  } catch (error) {
    root.dataset.ext2ListenerError = `${root.dataset.ext2ListenerError || ""}${runtimeId || "empty-runtime-id"}:${String(error && error.message ? error.message : error)};`;
  }
})();
