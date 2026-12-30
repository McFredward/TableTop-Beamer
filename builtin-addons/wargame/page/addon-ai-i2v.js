import { mountBattlemapAiModule } from "./addon-ai-battlemaps.js";

export function mount(sdk) {
  return mountBattlemapAiModule("i2v", sdk.aiPanelHost);
}
