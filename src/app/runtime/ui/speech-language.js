import { normalizeSpeechLanguage, resolveSpeechAsset } from "../../lib/domain/speech-language.js";

const select = document.querySelector("#speech-language");
const status = document.querySelector("#speech-language-status");
let language = "de";
let revision = 0;

function apply(value) {
  if (value !== "de" && value !== "en") return;
  revision++;
  language = value;
  if (select) select.value = value;
}

window.TT_BEAMER_SPEECH_LANGUAGE = {
  apply,
  localize(path) {
    const manifest = window.TT_BEAMER_RUNTIME_ASSET_MANIFEST;
    return resolveSpeechAsset(path, language, candidate =>
      manifest && manifest.resolveAssetUrlWithHash(candidate) !== candidate);
  },
};

async function loadLanguage() {
  const started = revision;
  try {
    const response = await fetch("/api/speech-language", { cache: "no-store" });
    if (!response.ok) throw new Error();
    const result = await response.json();
    if (revision === started) apply(result.speechLanguage);
  } catch {
    if (revision === started) status.textContent = "Could not read the voice language.";
  } finally {
    select.disabled = false;
  }
}

if (select) {
  select.addEventListener("change", async () => {
    const desired = normalizeSpeechLanguage(select.value);
    const started = revision;
    select.disabled = true;
    status.textContent = "";
    try {
      const response = await fetch("/api/speech-language", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ speechLanguage: desired }),
      });
      if (!response.ok) throw new Error();
      const result = await response.json();
      if (revision === started) apply(result.speechLanguage);
      status.textContent = language === "en" ? "Voice language is English." : "Voice language is German.";
    } catch {
      select.value = language;
      status.textContent = "Could not change the voice language.";
    } finally {
      select.disabled = false;
    }
  });
  void loadLanguage();
}
