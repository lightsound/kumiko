(() => {
  const root = document.documentElement;
  root.dataset.ext2Ran = "v1";

  const writeResponse = (field, response) => {
    root.dataset[field] = JSON.stringify(response || null);
  };
  const writeError = (field, error) => {
    root.dataset[field] = "";
    root.dataset.ext2Error = String(error && error.message ? error.message : error);
  };

  browser.runtime.sendMessage({ type: "kumiko-second-probe", url: location.href, cause: "load" }).then((response) => {
    writeResponse("ext2Response", response);
  }).catch((error) => {
    writeError("ext2Response", error);
  });

  let probeSeq = 0;
  const command = (type, field, extra) => {
    probeSeq += 1;
    root.dataset[field] = "";
    browser.runtime.sendMessage({ type, url: location.href, seq: probeSeq, ...(extra || {}) }).then((response) => {
      writeResponse(field, response);
    }).catch((error) => {
      writeError(field, error);
    });
  };
  window.addEventListener("kumiko-second-probe-event", () => command("kumiko-second-probe", "ext2ProbeResponse"));
  window.addEventListener("kumiko-second-write-event", (event) => {
    const value = event && event.detail && typeof event.detail.value === "string" ? event.detail.value : "harness-written";
    command("kumiko-second-write", "ext2WriteResponse", { value });
  });
})();
