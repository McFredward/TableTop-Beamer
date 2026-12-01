export function normalizeSpeechLanguage(language) {
  return language === "en" ? "en" : "de";
}

// A recording can supply another language by installing a sibling with the same basename.
export function speechAssetForLanguage(path, language) {
  if (typeof path !== "string") return path;
  return path.replace(/^(\/resources\/sounds\/.+)-(?:de|en)(\.(?:mp3|wav|ogg|m4a))$/i,
    `$1-${normalizeSpeechLanguage(language)}$2`);
}

export function resolveSpeechAsset(path, language, hasAsset) {
  const variant = speechAssetForLanguage(path, language);
  return variant !== path && hasAsset(variant) ? variant : path;
}
