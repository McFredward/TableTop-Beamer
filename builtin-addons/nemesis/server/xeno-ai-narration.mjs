// Explanatory tabletop narration generator for the Nemesis AI Xeno Player.

const INTRUDER_LABELS_DE = Object.freeze({
  queen: "Die Königin",
  breeder: "Der Brüter",
  adult: "Der Adult",
  creeper: "Der Kriecher",
  larva: "Die Larve",
  "night stalker": "Der Nachtjäger",
  intruder: "Der Eindringling",
});

const INTRUDER_LABELS_EN = Object.freeze({
  queen: "The Queen",
  breeder: "The Breeder",
  adult: "The Adult",
  creeper: "The Creeper",
  larva: "The Larva",
  "night stalker": "The Night Stalker",
  intruder: "The Intruder",
});

const EFFECT_LABELS_DE = Object.freeze({
  pursuit: "Verfolgung",
  coordinated_hunt: "Koordinierte Jagd",
  planning: "Planung",
  metamorphosis: "Metamorphose",
  self_healing: "Selbstheilung",
});

const EFFECT_LABELS_EN = Object.freeze({
  pursuit: "Pursuit",
  coordinated_hunt: "Coordinated Hunt",
  planning: "Planning",
  metamorphosis: "Metamorphosis",
  self_healing: "Self-Healing",
});

const RING_COLOR_DE = Object.freeze({
  blue: "blauer Ring",
  red: "roter Ring",
  green: "grüner Ring",
  orange: "oranger Ring",
  purple: "lila Ring",
  violet: "lila Ring",
  grey: "grauer Ring",
  gray: "grauer Ring",
  white: "grauer Ring",
  pink: "pinker Ring",
  rose: "pinker Ring",
});

function normalizeLanguage(lang) {
  return String(lang || "de").toLowerCase().startsWith("en") ? "en" : "de";
}

function cleanRoomNumber(roomId) {
  if (roomId == null) return "";
  const str = String(roomId).trim();
  if (!str) return "";
  if (/^\d+$/.test(str)) {
    const n = parseInt(str, 10);
    return Number.isFinite(n) ? String(n) : str;
  }
  return str;
}

function formatIntruderName(intruderType, lang) {
  const key = String(intruderType || "intruder").trim().toLowerCase();
  const table = lang === "de" ? INTRUDER_LABELS_DE : INTRUDER_LABELS_EN;
  if (table[key]) return table[key];
  const raw = String(intruderType || "").trim();
  if (!raw) return lang === "de" ? "Der Eindringling" : "The Intruder";
  return lang === "de" ? `Der ${raw}` : `The ${raw}`;
}

function cleanSpokenText(text) {
  return String(text || "")
    .replace(/\s+/g, " ")
    .replace(/[•·|]+/g, ". ")
    .replace(/→|->/g, " ")
    .replace(/\.\s*\./g, ".")
    .trim()
    .slice(0, 520);
}

function shortenEffectText(text, maxLen = 190) {
  const cleaned = cleanSpokenText(text);
  if (!cleaned) return "";
  if (cleaned.length <= maxLen) return cleaned;
  const cut = cleaned.slice(0, maxLen);
  const lastPeriod = Math.max(cut.lastIndexOf("."), cut.lastIndexOf("!"), cut.lastIndexOf(";"));
  if (lastPeriod > 50) return cut.slice(0, lastPeriod + 1);
  return cut.replace(/\s+\S*$/, "") + ".";
}

function localizeTargetCharacter(rawTarget, lang) {
  const raw = String(rawTarget || "").trim();
  if (!raw) return "";
  if (lang !== "de") return raw;
  const m = raw.match(/^(blue|red|green|orange|purple|violet|grey|gray|white|pink|rose)\s+(?:base\s+)?ring\s*(?:—|–|-|:)\s*(.+)$/i);
  if (m) {
    const colorDe = RING_COLOR_DE[m[1].toLowerCase()] || `${m[1]} Ring`;
    const name = m[2].trim();
    return `${name} (${colorDe})`;
  }
  const mSolo = raw.match(/^(blue|red|green|orange|purple|violet|grey|gray|white|pink|rose)\s+(?:base\s+)?ring$/i);
  if (mSolo) {
    return RING_COLOR_DE[mSolo[1].toLowerCase()] || raw;
  }
  return raw;
}

function personalizeCardEffectText(text, targetChar, lang) {
  const cleaned = String(text || "").trim();
  if (!cleaned || !targetChar) return cleaned;
  if (lang === "de") {
    return cleaned
      .replace(/\b(?:The\s+|the\s+)Character\b/g, targetChar)
      .replace(/\b(?:Der|der|Dem|dem|Den|den)\s+Charakter\b/g, targetChar)
      .replace(/\b(?:the\s+|The\s+)?character\b/gi, targetChar);
  }
  return cleaned.replace(/\b(?:The|the)\s+[Cc]haracter\b/g, targetChar);
}

/**
 * Build clear, explanatory, atmospheric tabletop narration for a Xeno AI cue so players
 * immediately know what happened and exactly what to execute on the board.
 */
export function buildXenoSpokenNarration(event, { language = "de", markerPadEnabled = true, padOccupied = true } = {}) {
  const lang = normalizeLanguage(language);
  const adaptForPadMode = text => {
    if (!markerPadEnabled) {
      if (lang === "de") {
        return text
          .replace(/Lege sie offen in das dunkle Scanfeld und entferne danach den roten Würfel zum Scannen\./g, "Lege sie offen in das dunkle Scanfeld und starte dann den Scan im Dashboard.")
          .replace(/Lege sie offen in das dunkle Scanfeld und entferne danach den roten Würfel, damit der Xeno-Spieler eine Karte auswählt\./g, "Lege sie offen in das dunkle Scanfeld und starte dann den Scan im Dashboard.")
          .replace(/Nimm den roten Würfel herunter, lege sie offen in das dunkle Scanfeld und lege den Würfel zum Scannen wieder auf das Feld\./g, "Lege sie offen in das dunkle Scanfeld und starte dann den Scan im Dashboard.")
          .replace(/Nimm den roten Würfel herunter, lege sie offen in das dunkle Scanfeld und lege den Würfel wieder auf das Feld, damit der Xeno-Spieler eine Karte auswählt\./g, "Lege sie offen in das dunkle Scanfeld und starte dann den Scan im Dashboard.")
          .replace(/und schiebe den roten Würfel nach links zum Scannen\./g, "und starte dann den Scan im Dashboard.")
          .replace(/und schiebe den roten Würfel nach links, damit der Xeno-Spieler eine Karte auswählt\./g, "und starte dann den Scan im Dashboard.")
          .replace(/und entferne danach den roten Würfel\./g, "und bestätige danach im Dashboard.")
          .replace(/und nimm danach den roten Würfel herunter\./g, "und bestätige danach im Dashboard.")
          .replace(/Entferne den roten Würfel, sobald du bereit bist\./g, "Bestätige im Dashboard, sobald du bereit bist.")
          .replace(/Lege den roten Würfel erst zu Beginn der nächsten Runde wieder auf das Feld\./g, "Starte die nächste Runde im Dashboard, sobald ihr bereit seid.");
      }
      return text
        .replace(/Place them face up in the dark scanner area, then remove the red cube to scan\./g, "Place them face up in the dark scanner area, then click Scan Cards in the Dashboard.")
        .replace(/Place them face up in the dark scanner zone, then remove the red cube so the Intruder Player can choose one\./g, "Place them face up in the dark scanner zone, then click Scan Cards in the Dashboard.")
        .replace(/Lift the red cube, place them face up in the dark scanner area, then drop the red cube back on the pad to scan\./g, "Place them face up in the dark scanner area, then click Scan Cards in the Dashboard.")
        .replace(/Lift the red cube, place them face up in the dark scanner zone, then drop the red cube back on the pad so the Intruder Player can choose one\./g, "Place them face up in the dark scanner zone, then click Scan Cards in the Dashboard.")
        .replace(/and slide the red cube left to scan\./g, "then click Scan Cards in the Dashboard.")
        .replace(/and slide the red cube left so the Intruder Player can choose one\./g, "then click Scan Cards in the Dashboard.")
        .replace(/, then remove the red cube\./g, ", then confirm in the Dashboard.")
        .replace(/, and remove the red cube\./g, ", then confirm in the Dashboard.")
        .replace(/, then clear the red cube\./g, ", then confirm in the Dashboard.")
        .replace(/Remove the red cube when ready\./g, "Confirm in the Dashboard when ready.")
        .replace(/Drop the red cube back on the pad when the next round begins\./g, "Start the next round in the Dashboard when ready.");
    }
    if (!padOccupied) {
      if (lang === "de") {
        return text
          .replace(/und entferne danach den roten Würfel\./g, ". Lege den roten Würfel wieder auf das Feld, sobald der Xeno-Spieler erneut am Zug ist.")
          .replace(/und nimm danach den roten Würfel herunter\./g, ". Lege den roten Würfel wieder auf das Feld, sobald der Xeno-Spieler erneut am Zug ist.")
          .replace(/Entferne den roten Würfel, sobald du bereit bist\./g, "Lege den roten Würfel wieder auf das Feld, sobald der Xeno-Spieler erneut am Zug ist.");
      }
      return text
        .replace(/, then remove the red cube\./g, ". Drop the red cube back on the pad when it is the Intruder Player's turn again.")
        .replace(/, and remove the red cube\./g, ". Drop the red cube back on the pad when it is the Intruder Player's turn again.")
        .replace(/, then clear the red cube\./g, ". Drop the red cube back on the pad when it is the Intruder Player's turn again.")
        .replace(/Remove the red cube when ready\./g, "Drop the red cube back on the pad when it is the Intruder Player's turn again.");
    }
    return text;
  };
  const baseLine = buildXenoSpokenNarrationCore(event, lang);
  return adaptForPadMode(baseLine);
}

function buildXenoSpokenNarrationCore(event, lang) {
  const kind = String(event?.kind || "").toLowerCase();
  const intruder = formatIntruderName(event?.intruderType, lang);
  const fromRoom = cleanRoomNumber(event?.sourceRoomId);
  const toRoom = cleanRoomNumber(event?.targetRoomId);
  const corridor = event?.corridorNumber != null ? String(event.corridorNumber).trim() : "";
  const targetChar = localizeTargetCharacter(event?.targetCharacter, lang);
  const cardName = String(event?.chosenCardName || "").trim();
  const rawCardText = shortenEffectText(event?.chosenCardText || "");
  const cardText = kind === "attack" && targetChar
    ? personalizeCardEffectText(rawCardText, targetChar, lang)
    : rawCardText;

  if (kind === "test") {
    return lang === "de"
      ? "Angriff in Raum 16. Die Königin schlägt zu. Ziehe zwei Angriffskarten und lege den roten Würfel zum Scannen auf das Feld."
      : "Attack in Room 16. The Queen stalks from the dark and strikes. Draw two Attack cards and drop the red cube on the pad to scan.";
  }

  if (kind === "pass") {
    const kept = Number.isInteger(event?.keptCount) ? event.keptCount : null;
    if (lang === "de") {
      const keptPhrase = kept === 1
        ? "und behält eine Karte auf der Hand"
        : kept === 0
          ? "und legt alle restlichen Handkarten ab"
          : "und zieht sich in die Schatten zurück";
      return cleanSpokenText(`Der Xeno-Spieler passt für den Rest dieser Runde ${keptPhrase}. Lege den roten Würfel erst zu Beginn der nächsten Runde wieder auf das Feld.`);
    }
    const keptPhrase = kept === 1
      ? "and keeps one card in hand"
      : kept === 0
        ? "and discards the rest of its hand"
        : "and withdraws into the shadows";
    return cleanSpokenText(`The Intruder Player passes for the rest of this round ${keptPhrase}. Drop the red cube back on the pad when the next round begins.`);
  }

  if (kind === "move") {
    if (lang === "de") {
      let line = fromRoom && toRoom
        ? `Bewegungsaktion. ${intruder} bewegt sich von Raum ${fromRoom}${corridor ? ` über Korridor ${corridor}` : ""} in Raum ${toRoom}`
        : toRoom
          ? `Bewegungsaktion. ${intruder} bewegt sich in Raum ${toRoom}`
          : `Bewegungsaktion. ${intruder} bewegt sich durch die Korridore des Schiffs`;
      if (event?.breakDoor) {
        line += " und bricht dabei die geschlossene Tür auf";
      }
      line += ". Bewege die Figur auf dem Brett und entferne danach den roten Würfel.";
      return cleanSpokenText(line);
    }
    let line = fromRoom && toRoom
      ? `Movement action. ${intruder} moves from Room ${fromRoom}${corridor ? ` through Corridor ${corridor}` : ""} into Room ${toRoom}`
      : toRoom
        ? `Movement action. ${intruder} moves into Room ${toRoom}`
        : `Movement action. ${intruder} stalks through the corridors`;
    if (event?.breakDoor) {
      line += ", breaking the closed door along the way";
    }
    line += ". Move the miniature on the board, then remove the red cube.";
    return cleanSpokenText(line);
  }

  if (kind === "attack_scan") {
    const count = Math.max(1, Number(event?.requiredCount) || 2);
    const roomDe = toRoom || fromRoom ? ` in Raum ${toRoom || fromRoom}` : "";
    const roomEn = toRoom || fromRoom ? ` in Room ${toRoom || fromRoom}` : "";
    const targetDe = targetChar ? ` gegen ${targetChar}` : "";
    const targetEn = targetChar ? ` against ${targetChar}` : "";
    if (lang === "de") {
      const cardsWord = count === 1 ? "eine Angriffskarte" : `${count} Angriffskarten`;
      return cleanSpokenText(`Angriff${roomDe}. ${intruder} greift${targetDe} an. Ziehe jetzt ${cardsWord}. Lege sie offen in das dunkle Scanfeld und entferne danach den roten Würfel zum Scannen.`);
    }
    const cardsWord = count === 1 ? "one Intruder Attack card" : `${count} Intruder Attack cards`;
    return cleanSpokenText(`Attack${roomEn}. ${intruder} strikes${targetEn}. Draw ${cardsWord}. Place them face up in the dark scanner area, then remove the red cube to scan.`);
  }

  if (kind === "attack") {
    const roomDe = toRoom || fromRoom ? ` in Raum ${toRoom || fromRoom}` : "";
    const roomEn = toRoom || fromRoom ? ` in Room ${toRoom || fromRoom}` : "";
    const targetDe = targetChar ? ` gegen ${targetChar}` : "";
    const targetEn = targetChar ? ` against ${targetChar}` : "";
    if (cardName) {
      if (lang === "de") {
        const eff = cardText ? ` Effekt: ${cardText}` : "";
        return cleanSpokenText(`${intruder} führt den Angriff${roomDe}${targetDe} aus. Gewählte Angriffskarte: ${cardName}.${eff} Führe den Angriff aus und entferne danach den roten Würfel.`);
      }
      const eff = cardText ? ` Effect: ${cardText}` : "";
      return cleanSpokenText(`${intruder} resolves the attack${roomEn}${targetEn}. Chosen Attack card: ${cardName}.${eff} Resolve the attack, then remove the red cube.`);
    }
    if (/^\s*larv(a|e)\b/i.test(String(event?.intruderType || ""))) {
      if (lang === "de") {
        const recipient = targetChar || "dem Spieler";
        return cleanSpokenText(`Infektion${roomDe}. Die Larve greift${targetDe} an. Keine Angriffskarten ziehen: Entferne die Larve vom Brett, lege sie auf das Charakter-Tableau und gib ${recipient} eine Kontaminationskarte. Entferne danach den roten Würfel.`);
      }
      const recipient = targetChar || "the player";
      return cleanSpokenText(`Infestation${roomEn}. The Larva strikes${targetEn}. Do not draw Intruder Attack cards: remove the Larva from the board, place it on the Character board, and give ${recipient} one Contamination card. Then remove the red cube.`);
    }
    const count = Number(event?.attackDrawCount) || 1;
    if (lang === "de") {
      const cardsWord = count === 1 ? "eine Angriffskarte" : `${count} Angriffskarten`;
      return cleanSpokenText(`Angriff${roomDe}. ${intruder} greift${targetDe} an. Ziehe ${cardsWord}, führe den Angriff aus und entferne danach den roten Würfel.`);
    }
    const cardsWord = count === 1 ? "one Intruder Attack card" : `${count} Intruder Attack cards`;
    return cleanSpokenText(`Attack${roomEn}. ${intruder} strikes${targetEn}. Draw ${cardsWord}, resolve the attack, and remove the red cube.`);
  }

  if (kind === "event_scan") {
    const count = Math.max(1, Number(event?.requiredCount) || 2);
    return lang === "de"
      ? cleanSpokenText(`Ereignisphase. Ziehe ${count} Ereigniskarten. Lege sie offen in das dunkle Scanfeld und entferne danach den roten Würfel, damit der Xeno-Spieler eine Karte auswählt.`)
      : cleanSpokenText(`Event phase. Draw ${count} Event cards. Place them face up in the dark scanner zone, then remove the red cube so the Intruder Player can choose one.`);
  }

  if (kind === "event_chosen") {
    if (cardName) {
      if (lang === "de") {
        const eff = cardText ? ` Effekt: ${cardText}` : "";
        return cleanSpokenText(`Ereigniskarte gewählt: ${cardName}.${eff} Führe das Ereignis auf dem Brett aus und entferne danach den roten Würfel.`);
      }
      const eff = cardText ? ` Effect: ${cardText}` : "";
      return cleanSpokenText(`Event card chosen: ${cardName}.${eff} Resolve the event on the board, then remove the red cube.`);
    }
    return lang === "de"
      ? "Das gewählte Ereignis tritt ein. Führe es aus und entferne danach den roten Würfel."
      : "The chosen event takes effect. Resolve it on the board, then remove the red cube.";
  }

  if (kind === "effect") {
    const effId = String(event?.specialEffectId || "").toLowerCase();
    const effLabel = (lang === "de" ? EFFECT_LABELS_DE : EFFECT_LABELS_EN)[effId]
      || String(event?.specialEffectName || "").trim();
    const room = toRoom || fromRoom;
    if (effId === "self_healing") {
      return lang === "de"
        ? cleanSpokenText(`Spezialeffekt Selbstheilung${room ? ` in Raum ${room}` : ""}. ${intruder} regeneriert und heilt bis zu zwei Verletzungen. Entferne zwei Schadensmarker von der Figur und nimm danach den roten Würfel herunter.`)
        : cleanSpokenText(`Special effect: Self-Healing${room ? ` in Room ${room}` : ""}. ${intruder} regenerates and heals up to two injuries. Remove two injury markers from the miniature, then clear the red cube.`);
    }
    if (effId === "metamorphosis") {
      return lang === "de"
        ? cleanSpokenText("Spezialeffekt Metamorphose. Jeder Charakter mit einer Larve stirbt sofort und platziert einen Kriecher in seinem Raum. Alle aktiven Charaktere ziehen 4 Karten und scannen ihre Kontaminationskarten. Entferne danach den roten Würfel.")
        : cleanSpokenText("Special effect: Metamorphosis. Every Character with a Larva dies immediately and places a Creeper in their room. All active Characters draw 4 cards and scan their Contamination cards. Then remove the red cube.");
    }
    if (effId === "pursuit") {
      if (targetChar) {
        return lang === "de"
          ? cleanSpokenText(`Spezialeffekt Verfolgung${room ? ` in Raum ${room}` : ""}. ${targetChar} muss sofort einen Geräuschwurf durchführen. Führe den Wurf aus und entferne danach den roten Würfel.`)
          : cleanSpokenText(`Special effect: Pursuit${room ? ` in Room ${room}` : ""}. ${targetChar} must immediately perform a Noise roll. Resolve the roll, then remove the red cube.`);
      }
      return lang === "de"
        ? cleanSpokenText(`Spezialeffekt Verfolgung. ${intruder} folgt der Beute direkt${room ? ` in Raum ${room}` : ""}. Bewege den Eindringling nach und entferne danach den roten Würfel.`)
        : cleanSpokenText(`Special effect: Pursuit. ${intruder} closes in on its prey${room ? ` in Room ${room}` : ""}. Move the intruder accordingly, then remove the red cube.`);
    }
    if (effId === "coordinated_hunt") {
      return lang === "de"
        ? cleanSpokenText(`Spezialeffekt Koordinierte Jagd${room ? ` auf Raum ${room}` : ""}. Der Schwarm rückt zusammen. Bewege die betroffenen Eindringlinge Richtung Zielraum und entferne danach den roten Würfel.`)
        : cleanSpokenText(`Special effect: Coordinated Hunt${room ? ` toward Room ${room}` : ""}. The hive converges. Move the targeted intruders toward the room, then remove the red cube.`);
    }
    if (effId === "planning") {
      return lang === "de"
        ? "Spezialeffekt Planung. Der Xeno-Spieler verstärkt seine Hand und bereitet den nächsten Angriff vor. Entferne den roten Würfel, sobald du bereit bist."
        : "Special effect: Planning. The Intruder Player reinforces its hand for the next strike. Remove the red cube when ready.";
    }
    if (effLabel) {
      return lang === "de"
        ? cleanSpokenText(`Spezialeffekt ${effLabel}${room ? ` in Raum ${room}` : ""}. Führe den Effekt auf dem Brett aus und entferne danach den roten Würfel.`)
        : cleanSpokenText(`Special effect: ${effLabel}${room ? ` in Room ${room}` : ""}. Resolve the effect on the board, then remove the red cube.`);
    }
  }

  if (event?.fallbackSummary) {
    return cleanSpokenText(event.fallbackSummary);
  }
  return "";
}
