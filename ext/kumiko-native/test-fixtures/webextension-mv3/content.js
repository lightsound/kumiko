(() => {
  const root = document.documentElement;
  root.dataset.extRan = "yes";
  if (!document.title.startsWith("EXT:")) {
    document.title = `EXT:${document.title || "PAGE"}`;
  }

  browser.runtime.sendMessage({ type: "kumiko-ping", url: location.href }).then((response) => {
    root.dataset.extResponse = JSON.stringify(response || null);
  }).catch((error) => {
    root.dataset.extError = String(error && error.message ? error.message : error);
  });
})();
