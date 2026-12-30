const tools = document.querySelector(".dashboard-tools");

if (tools) {
  const disclosures = [...tools.querySelectorAll("button[aria-expanded][aria-controls]")].map(button => ({
    button,
    panel: document.getElementById(button.getAttribute("aria-controls")),
  }));
  const controlPanel = document.getElementById("control-panel");
  const audio = document.getElementById("dashboard-audio-tools");
  const audioHost = document.getElementById("settings-audio-tools-host");
  const originalAudioPosition = document.createComment("Dashboard audio controls");
  audio.before(originalAudioPosition);
  let openButton;

  function updateTools() {
    const settings = controlPanel.dataset.activeView === "settings";
    if (settings && audio.parentElement !== audioHost) audioHost.append(audio);
    if (!settings && audio.parentElement === audioHost) originalAudioPosition.after(audio);
    for (const { button, panel } of disclosures) {
      const open = settings || button === openButton;
      button.setAttribute("aria-expanded", String(open));
      panel.hidden = !open;
    }
  }

  function bindDisclosure(button, panel) {
    if (!button || !panel) return;
    if (disclosures.some(d => d.button === button)) return;
    const entry = { button, panel };
    disclosures.push(entry);
    button.addEventListener("click", () => {
      openButton = panel.hidden ? button : null;
      updateTools();
    });
    updateTools();
  }

  for (const { button, panel } of [...disclosures]) {
    button.addEventListener("click", () => {
      openButton = panel.hidden ? button : null;
      updateTools();
    });
  }
  window.TT_BEAMER_DASHBOARD_TOOLS = {
    registerDisclosure: bindDisclosure,
    refresh: updateTools,
  };
  new MutationObserver(updateTools).observe(controlPanel, { attributes: true, attributeFilter: ["data-active-view"] });
  updateTools();
}
