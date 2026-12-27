(function initPopup() {
  "use strict";

  var runtime = globalThis.browser || globalThis.chrome;
  var storage = runtime.storage.local;
  // Rounded historical estimates. Rules only used 160 videos (6,706 scored slots)
  // and the standard audio modes used 158 (6,599 slots). Shares of all hidden words, from the
  // measured precision (correct / filled) and coverage (correct / all): 89/46, 95/94, 97/95, 97/95.
  var MODES = [
    { id: "rules", title: "Rules only", correct: 46, wrong: 6, missed: 48, cpu: "Minimal",
      hint: "Uses captions only.",
      description: "Guesses each word from the captions around it. Unsure ones stay hidden." },
    { id: "rules-first", title: "Rules first", correct: 94, wrong: 5, missed: 1, cpu: "Moderate",
      hint: "Listens only when needed.",
      description: "Guesses from the captions, then listens to the audio for the rest." },
    { id: "auto", title: "Automatic",
      hint: "Picks the best mode for your device.",
      description: "Whisper first if your device is fast enough, otherwise Rules first." },
    { id: "whisper-first", title: "Whisper first", correct: 95, wrong: 3, missed: 2, cpu: "High",
      hint: "Listens to every word.",
      description: "Listens to the audio for every word. Uses captions if the audio lags." },
    { id: "whisper", title: "Whisper only", correct: 95, wrong: 3, missed: 2, cpu: "High",
      hint: "Uses audio only.",
      description: "Listens to the audio for every word and never guesses from captions." }
  ];
  var DEFAULT_MODE = "auto";

  function element(id) {
    return document.getElementById(id);
  }

  function find(id) {
    return MODES.find(function matches(mode) { return mode.id === id; });
  }

  // Older settings stored mode "off" or (before 1.6) two switches: both off means the switch is
  // off with the slider at Automatic, both on (or nothing stored) means Automatic.
  function storedMode(values) {
    if (find(values.mode)) return values.mode;
    if (values.mode === "off" || values.rulesEnabled === values.whisperEnabled) return DEFAULT_MODE;
    return values.rulesEnabled === false ? "whisper" : "rules";
  }

  function storedEnabled(values) {
    return values.enabled !== false && values.mode !== "off" &&
      Boolean(find(values.mode) || values.rulesEnabled !== false || values.whisperEnabled !== false);
  }

  function showEnabled(enabled) {
    element("enabled").checked = enabled;
    // Off keeps the chosen mode in view; only the figures for a running mode go.
    element("modeControls").disabled = !enabled;
    element("modeStats").hidden = !enabled;
    element("modeCpu").hidden = !enabled;
  }

  // Automatic uses the next-video recommendation from background.js.
  var infoOpen = false;
  var current = { autoMode: "rules-first", measured: false };

  function show(index) {
    var mode = MODES[index];
    var used = mode.id === "auto" ? find(current.autoMode) || find("rules-first") : mode;

    element("mode").value = String(index);
    element("mode").setAttribute("aria-valuetext", mode.title);
    element("modeTitle").textContent = mode.title;
    // The (i) button swaps the short hint for the full explanation.
    element("modeText").textContent = !infoOpen ? mode.hint : mode.description +
      (mode.id === "auto" ? " Next video: " + used.title + (current.measured ? "." : " (still checking speed).") : "");
    element("modeCpu").textContent = used.cpu + " CPU";
    ["correct", "wrong", "missed"].forEach(function showShare(share) {
      element(share + "Bar").style.flexGrow = used[share];
      element(share).textContent = used[share] + "% " + share;
    });
  }

  function showMode(id) {
    show(MODES.indexOf(find(id)));
  }

  element("versionLabel").textContent = "v" + runtime.runtime.getManifest().version;
  showMode(DEFAULT_MODE);
  storage.get({ enabled: true, mode: null, rulesEnabled: true, whisperEnabled: true,
    autoMode: "rules-first", whisperSpeed: [] }).then(function loaded(values) {
    current = { autoMode: values.autoMode, measured: values.whisperSpeed.length >= 5 };
    showMode(storedMode(values));
    showEnabled(storedEnabled(values));
  }, function useDefault() {
    showMode(DEFAULT_MODE);
  });
  // Saving the slider too replaces a legacy stored "off".
  element("enabled").addEventListener("change", function saveEnabled() {
    showEnabled(element("enabled").checked);
    storage.set({ enabled: element("enabled").checked, mode: MODES[Number(element("mode").value)].id });
  });
  element("mode").addEventListener("input", function preview() {
    show(Number(element("mode").value));
  });
  element("mode").addEventListener("change", function save() {
    storage.set({ mode: MODES[Number(element("mode").value)].id });
  });
  element("infoButton").addEventListener("click", function toggleInfo() {
    infoOpen = !infoOpen;
    element("infoButton").setAttribute("aria-expanded", String(infoOpen));
    show(Number(element("mode").value));
  });
  // Sound check has no switch any more; clear a stored "off" that could not be undone.
  storage.remove("acousticHead");
})();
