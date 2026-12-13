(() => {
  const root = document.documentElement;
  root.dataset.extRan = "yes";
  if (!document.title.startsWith("EXT:")) {
    document.title = `EXT:${document.title || "PAGE"}`;
  }

  const writeResponse = (field, response) => {
    root.dataset[field] = JSON.stringify(response || null);
  };
  const writeError = (field, error) => {
    root.dataset[field] = "";
    root.dataset.extError = String(error && error.message ? error.message : error);
  };

  browser.runtime.sendMessage({ type: "kumiko-ping", url: location.href }).then((response) => {
    writeResponse("extResponse", response);
  }).catch((error) => {
    writeError("extResponse", error);
  });

  let probeSeq = 0;
  const command = (type, field) => {
    probeSeq += 1;
    root.dataset[field] = "";
    browser.runtime.sendMessage({ type, url: location.href, seq: probeSeq }).then((response) => {
      writeResponse(field, response);
    }).catch((error) => {
      writeError(field, error);
    });
  };
  window.addEventListener("kumiko-extension-probe", () => command("kumiko-probe", "extProbeResponse"));
  window.addEventListener("kumiko-extension-clear-events", () => command("kumiko-clear-events", "extClearResponse"));
})();
