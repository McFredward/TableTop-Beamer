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

  for (const { button, panel } of disclosures) {
    button.addEventListener("click", () => {
      openButton = panel.hidden ? button : null;
      updateTools();
    });
  }
  new MutationObserver(updateTools).observe(controlPanel, { attributes: true, attributeFilter: ["data-active-view"] });
  updateTools();
}
