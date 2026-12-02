const tools = document.querySelector(".dashboard-tools");

if (tools) {
  const disclosures = [...tools.querySelectorAll("button[aria-expanded][aria-controls]")].map(button => ({
    button,
    panel: document.getElementById(button.getAttribute("aria-controls")),
  }));

  function showPanel(current) {
    for (const { button, panel } of disclosures) {
      const open = button === current;
      button.setAttribute("aria-expanded", String(open));
      panel.hidden = !open;
    }
  }

  for (const { button, panel } of disclosures) {
    button.addEventListener("click", () => showPanel(panel.hidden ? button : null));
  }
}
