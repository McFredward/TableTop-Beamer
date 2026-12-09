# Nemesis finale sound sources

The linked recordings are available under [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/). The MP3s also include source credits in their metadata.

| TT-Beamer asset | Recordings and edits |
|---|---|
| `nemesis-explosion-recorded.mp3` | [Single Firework by johnnyguitar01](https://freesound.org/people/johnnyguitar01/sounds/422079/), layered with the metal recordings below. |
| `nemesis-explosion-sharp.mp3` | [Sharp Explosion 5 by Rudmer_Rotteveel](https://freesound.org/people/Rudmer_Rotteveel/sounds/336010/), layered with the metal recordings below. |
| `nemesis-explosion-crack.mp3` | Sharp Explosion 5, with a shorter tail and equalization for the initial crack. |
| `nemesis-hull-breakup-recorded.mp3` | [Crash by moxobna](https://freesound.org/people/moxobna/sounds/40158/) and [Metal Creak 2 by ingudios](https://freesound.org/people/ingudios/sounds/119466/), edited into a 22-second hull-breakup track. |
| `nemesis-hyperspace-thrust.mp3` | [LAUNCH (Futuristic) by C3Sabertooth](https://freesound.org/people/C3Sabertooth/sounds/480870/), [Warp Speed by DylanTheFish](https://freesound.org/people/DylanTheFish/sounds/454683/), and original synthesis. |
| `nemesis-protocol-alarm.mp3` | [Emergency Alarm by Mozfoo](https://freesound.org/people/Mozfoo/sounds/699248/), the siren also used in the Emergency Protocol announcement. Trimmed to one cycle. |
| `nemesis-explosion-rupture.mp3` | Metal impact and creak recordings with a filtered layer from Single Firework. |
| `nemesis-explosion-electrical.mp3` | Metal impact, Sharp Explosion 5 and an original synthesized electrical crackle. |
| `nemesis-explosion-cascade.mp3` | Several staggered hits from both firework recordings, followed by metal impact and creaks. |
| `lockdown-elevator-docking.mp3` | [Industrial lift by peridactyloptrix](https://freesound.org/people/peridactyloptrix/sounds/221930/), [Industrial Hydraulic Elevator Door by DanJFilms](https://freesound.org/people/DanJFilms/sounds/845142/), and [Sci-Fi Mechanical Door by CheatinSloth](https://freesound.org/people/CheatinSloth/sounds/739197/). The motor, lock and pneumatic release are mixed to match the docking animation. |
| `lockdown-power-engage.mp3` and `lockdown-power-drop.mp3` | [Faulty Fluorescent Light Starter & Hum by EverydaySounds](https://freesound.org/people/EverydaySounds/sounds/125064/) and [Light switch fluorescent flickering by TRP](https://freesound.org/people/TRP/sounds/574100/). Short, filtered starter and ballast sounds with softened transients. |
| `lockdown-cluster-power-engage.mp3` and `lockdown-cluster-power-drop.mp3` | Distinct excerpts from the same recordings, mixed into two quiet bursts for a bank of rooms. |
| `lockdown-generator-start.mp3`, `lockdown-generator-stop.mp3` and `lockdown-generator-idle.ogg` | [Small Diesel Generator by jameswrowles](https://freesound.org/people/jameswrowles/sounds/516759/). The start and stop also use filtered layers from Faulty Fluorescent Light Starter & Hum. |
| `lockdown-self-destruct-activated-de.mp3` and `lockdown-self-destruct-activated-en.mp3` | [Klaxon by InfamousLazure](https://freesound.org/people/InfamousLazure/sounds/584001/) (CC0), mixed with Lockdown evacuation announcements (Bunker / FVS-Kapseln & CSS pods) generated with OpenBMB VoxCPM2 (`7936080b41163874f38610f46f438e2c0757f9fd`) using the German and English TT-Beamer Nemesis voice references. |
| `ambience/nemesis-alien-distant-screech.ogg` and `ambience/nemesis-alien-shaft-shriek.ogg` | [High Quality Monster Screech by NaturesTemper](https://freesound.org/people/NaturesTemper/sounds/518297/) (CC0), split into two distant xenomorph-style shriek takes with air-absorption filtering and metallic corridor/ventilation-shaft impulse reverb. |
| `ambience/nemesis-alien-corridor-shriek.ogg` | [Alien_Monster_Scream.wav by audione](https://freesound.org/people/audione/sounds/161404/) (CC0), pitched slightly lower and processed with distant steel-corridor reverb and air-absorption roll-off. |
| `ambience/nemesis-alien-far-call.ogg` | [The Roar of a 5-Headed Dragon by bevibeldesign](https://freesound.org/people/bevibeldesign/sounds/366095/) (CC0) pitched up and layered with [Alien Xenomorph Hissing and Growling by MSEpitaph](https://freesound.org/people/MSEpitaph/sounds/545484/) (CC0), processed for deep far-sector corridor acoustics. |
| `ambience/nemesis-alien-vent-shriek.ogg` | [Evil Screech by zombieallen](https://freesound.org/people/zombieallen/sounds/725210/) (CC0) layered with [Alien Xenomorph Hissing and Growling by MSEpitaph](https://freesound.org/people/MSEpitaph/sounds/545484/) (CC0), filtered and reverberated as a distant echoing hiss-shriek through facility ducts. |

`nemesis-jump-intro-voice-de.mp3`, `nemesis-jump-voice-de.mp3` and `nemesis-breakup-voice-de.mp3` use the existing TT-Beamer Nemesis voice reference with VoxCPM2. The breakup announcement has an original digital breakup edit.

`nemesis-jump-count-prefix-de.mp3` and `nemesis-breakup-voice-extended-de.mp3` use the same voice reference. The extended breakup mix adds interrupted recovery instructions and gradually degraded speech.

The English `-en.mp3` announcements use VoxCPM2 with a separate English-only reference designed as a warm, calm General American shipboard voice. The mixed tracks retain the corresponding sirens and chimes. The English numbers come from one continuous countdown take, cut at the pauses and scheduled in one-second slots. The MP3 metadata credits the recordings used in each mix.

The breakup warning leads directly into the failed attempt to restore power. The hyperspace introductions, individual countdown numbers, and jump confirmations are mastered to a common speech level in both languages.

The jump abort announcements use the corresponding German and English ship voice references. They report overheating engines, jump drive failure and critical hull integrity. The attempt to restore emergency power breaks up through original digital distortion, repeated speech fragments and static.

Lockdown’s German and English facility failure announcements use the corresponding Nemesis voice references. The failed reroute and loss of life support are delivered through clean digital dropouts, repeated syllable packets, stepped codec glitches, and power-down pitch warps without static noise bursts.

The dashboard's **Voice** selector applies to the next announcement. To provide a second language for an uploaded sound, give the two files the same basename and extension with `-de` and `-en` before the extension. Board ZIPs include both files when a sound references either version.
