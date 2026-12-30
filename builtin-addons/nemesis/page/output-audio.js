// Nemesis & Lockdown Built-in Add-on /output Audio Hook.
// Ship ambience and Xeno voice cues are driven by the core output audio binder;
// this module provides the standard SDK `outputAudioModule` entrypoint.

export function mountOutputAudio() {
  return {
    isAudible: () => false,
    dispose() {},
  };
}
