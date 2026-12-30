// Structured JSON schemas for the Nemesis AI Intruder (Xeno) Player.
// Passed explicitly to TableTop Beamer's generic AI provider service (`invokeStructured` / `invokeFastScout`).

export const XENO_TURN_DECISION_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: ["action", "publicDirective", "thoughtProcess", "tacticalMemory"],
  properties: {
    action: { type: "string", enum: ["play", "pass"] },
    cardId: { type: ["string", "null"] },
    mode: { type: ["string", "null"], enum: ["move", "attack", "effect", null] },
    keepCardId: { type: ["string", "null"] },
    move: {
      type: ["object", "null"],
      additionalProperties: false,
      properties: {
        fromRoom: { type: "string" },
        toRoom: { type: "string" },
        corridorNumber: { type: ["integer", "null"] },
        intruderType: { type: "string" },
        breakDoor: { type: "boolean" },
      },
      required: ["fromRoom", "toRoom", "corridorNumber", "intruderType", "breakDoor"],
    },
    attack: {
      type: ["object", "null"],
      additionalProperties: false,
      properties: {
        room: { type: "string" },
        intruderType: { type: "string" },
        targetCharacter: { type: "string" },
      },
      required: ["room", "intruderType", "targetCharacter"],
    },
    effect: {
      type: ["object", "null"],
      additionalProperties: false,
      properties: {
        targetRoom: { type: ["string", "null"] },
        targetCharacter: { type: ["string", "null"] },
        intruderType: { type: ["string", "null"] },
        coordinatedMoves: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            properties: {
              fromRoom: { type: "string" },
              toRoom: { type: "string" },
            },
            required: ["fromRoom", "toRoom"],
          },
        },
        affectedRooms: {
          type: "array",
          items: { type: "string" },
        },
      },
      required: ["targetRoom", "targetCharacter", "intruderType", "coordinatedMoves", "affectedRooms"],
    },
    publicDirective: { type: "string" },
    thoughtProcess: { type: "string" },
    clarificationQuestion: { type: ["string", "null"] },
    observedTableSpots: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          cx: { type: "number" },
          cy: { type: "number" },
          cw: { type: "number" },
          ch: { type: "number" },
          category: { type: ["string", "null"] },
          label: { type: ["string", "null"] },
        },
        required: ["cx", "cy", "cw", "ch"],
      },
    },
    tacticalMemory: {
      type: "object",
      additionalProperties: false,
      properties: {
        revealedRooms: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            properties: {
              room: { type: "string" },
              tileName: { type: "string" },
            },
            required: ["room", "tileName"],
          },
        },
        characterRoster: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            properties: {
              ringColor: { type: "string" },
              characterName: { type: "string" },
              boardPosition: { type: "string" },
              room: { type: ["string", "null"] },
              status: { type: "string" },
            },
            required: ["ringColor", "characterName", "boardPosition", "room", "status"],
          },
        },
        corpseRooms: {
          type: "array",
          items: { type: "string" },
        },
        suspectedPlayerPlans: {
          type: "array",
          items: { type: "string" },
        },
        intruderTracking: {
          type: "array",
          items: { type: "string" },
        },
        strategyNotes: { type: "string" },
      },
      required: ["revealedRooms", "characterRoster", "corpseRooms", "suspectedPlayerPlans", "intruderTracking", "strategyNotes"],
    },
  },
});

export const XENO_CARD_SCAN_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: ["identifiedSlots", "chosenSlotIndex", "chosenCardId", "detectedCardTitle", "detectedCardText", "reasoningPublic", "thoughtProcess"],
  properties: {
    identifiedSlots: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          slotIndex: { type: "integer" },
          cardId: { type: "string" },
          confidence: { type: "number" },
        },
        required: ["slotIndex", "cardId", "confidence"],
      },
    },
    chosenSlotIndex: { type: "integer" },
    chosenCardId: { type: "string" },
    detectedCardTitle: { type: "string" },
    detectedCardText: { type: "string" },
    reasoningPublic: { type: "string" },
    thoughtProcess: { type: "string" },
  },
});

export const XENO_SCOUT_HIGHLIGHTS_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: ["rooms", "tableSpots"],
  properties: {
    rooms: {
      type: "array",
      items: { type: "string" },
    },
    tableSpots: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          cx: { type: "number" },
          cy: { type: "number" },
          cw: { type: "number" },
          ch: { type: "number" },
          category: { type: ["string", "null"] },
          label: { type: ["string", "null"] },
        },
        required: ["cx", "cy", "cw", "ch"],
      },
    },
  },
});

export const XENO_CHAT_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: ["reply", "action", "thoughtProcess", "tacticalMemory"],
  properties: {
    reply: { type: "string" },
    action: { type: "string", enum: ["reply_only", "update_memory", "replay_last_turn"] },
    thoughtProcess: { type: "string" },
    tacticalMemory: {
      type: "object",
      additionalProperties: false,
      properties: {
        revealedRooms: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            properties: {
              room: { type: "string" },
              tileName: { type: "string" },
            },
            required: ["room", "tileName"],
          },
        },
        characterRoster: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            properties: {
              ringColor: { type: "string" },
              characterName: { type: "string" },
              boardPosition: { type: "string" },
              room: { type: ["string", "null"] },
              status: { type: "string" },
            },
            required: ["ringColor", "characterName", "boardPosition", "room", "status"],
          },
        },
        corpseRooms: {
          type: "array",
          items: { type: "string" },
        },
        suspectedPlayerPlans: {
          type: "array",
          items: { type: "string" },
        },
        intruderTracking: {
          type: "array",
          items: { type: "string" },
        },
        strategyNotes: { type: "string" },
      },
      required: ["revealedRooms", "characterRoster", "corpseRooms", "suspectedPlayerPlans", "intruderTracking", "strategyNotes"],
    },
  },
});
