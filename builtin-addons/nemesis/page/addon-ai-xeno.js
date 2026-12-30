// Nemesis AI Intruder Player (`xeno`) Settings -> AI module.
// Mounts the Xeno AI setup banner, shared AI Model Access slot, and Nemesis & Lockdown Rules card.

export function mount(sdk) {
  const host = sdk.aiPanelHost;
  if (!host) return () => {};
  host.replaceChildren();

  const intro = document.createElement("p");
  intro.className = "ai-page-intro";
  intro.innerHTML = "Optional AI module for <strong>Nemesis</strong> and <strong>Nemesis: Lockdown</strong> (Boards A &amp; B) when playing with normal Intruders. Pick an existing AI subscription or enter an API key — TT-Beamer handles installation, sign-in, and verification automatically.";

  const banner = document.createElement("div");
  banner.id = "xeno-ai-setup-banner";
  banner.className = "xeno-ai-setup-banner";
  banner.hidden = true;

  const settingsHost = document.createElement("div");
  settingsHost.id = "xeno-ai-settings-host";
  settingsHost.className = "ai-page-grid";

  host.append(intro, banner, settingsHost);

  const cleanup = window.TT_BEAMER_XENO_AI?.mountSettingsPanel?.({
    bannerEl: banner,
    settingsHostEl: settingsHost,
    registerProviderSlot: (slotEl, opts) => {
      window.TT_BEAMER_AI_ACCESS?.mountProviderSetup?.(slotEl, opts);
    },
  });

  return () => {
    try { cleanup?.(); } catch {}
    host.replaceChildren();
  };
}
