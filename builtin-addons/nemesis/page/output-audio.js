// Nemesis & Lockdown Built-in Add-on /output Audio Module.
// Mounts the Xeno AI sound-effects and cinema voice player via the standard SDK
// `outputAudioModule` contract (zero Nemesis hardcoding in core output-audio-binder).

import { createOutputXenoAudio } from "./output-xeno-audio.js";

export function mountOutputAudio({
  subscribe,
  getAudioOutput,
  readSound,
  wakeOutput,
  getReadyAt,
  onAudibleChange,
  logger,
} = {}) {
  const xenoAudio = createOutputXenoAudio({
    getOutput: getAudioOutput,
    readSound,
    wakeOutput,
    getReadyAt,
    onAudibleChange,
    logger,
  });

  const unsub = subscribe?.onXenoAiChange?.((snap) => {
    xenoAudio.updateSnapshot(snap);
  });
  if (typeof subscribe?.getXenoAi === "function") {
    xenoAudio.updateSnapshot(subscribe.getXenoAi());
  }

  return {
    isAudible: () => xenoAudio.isAudible(),
    stop: () => xenoAudio.stop(),
    dispose() {
      try { unsub?.(); } catch {}
      xenoAudio.stop();
    },
  };
}
