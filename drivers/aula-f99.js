/**
 * AULA F99 / F99 Wired / F99 Pro — Lory WebHID Driver
 *
 * Supported transports:
 *  - Wired USB (`aula-f99`, untested on live hardware):
 *      VID=0x258A, PID=0x010C, UsagePage=0xFF00, Usage=0x01
 *      HID Feature Report ID 0x06, 520 bytes on wire (reportId + 519-byte payload:
 *      7-byte header + up to 512 bytes data).
 *  - 2.4GHz Wireless Dongle (`aula-f99-wireless`, verified on F99 Pro):
 *      VID=0x3554, PID=0xFA09, UsagePage=0xFF02, Usage=0x02
 *      HID Output/Input Report ID 0x13, 20 bytes on wire (reportId + 19-byte payload:
 *      4-byte header + up to 14 bytes chunk + 1-byte 8-bit sum checksum).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    const api = factory();
    root.AulaF99Driver = api;
    if (root.Lory) {
      api.register(root.Lory);
    } else if (typeof root.addEventListener === 'function') {
      root.addEventListener('lory:ready', function () {
        if (root.Lory) api.register(root.Lory);
      }, { once: true });
    }
  }
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // ---------------------------------------------------------------------------
  // 1. Hardware Protocol Constants (from OemDrv.exe CDevG5KB / CDev3632 & KB.ini)
  // ---------------------------------------------------------------------------

  const USB_WIRED = {
    vendorId: 0x258a,
    productId: 0x010c,
    usagePage: 0xff00,
    usage: 0x01,
    reportId: 0x06,
    packetSize: 519,     // 520-byte feature report minus 1-byte reportId
    maxChunkSize: 512,   // 0x200 bytes payload per feature report
  };

  const USB_WIRELESS = {
    vendorId: 0x3554,
    productId: 0xfa09,
    usagePage: 0xff02,
    usage: 0x02,
    reportId: 0x13,
    packetSize: 19,      // 20-byte output report minus 1-byte reportId
    maxChunkSize: 14,    // 0x0E bytes payload per 20-byte RF frame (OemDrv.exe @ 0x4871B5)
  };

  const MATRIX_LEN = 128;            // MatrixLen=128 (SetGame buffer = 128*3 = 384 bytes)
  const GAME_PLANE_STRIDE = 126;     // 0x7E bytes per R/G/B plane (verified in OemDrv.exe @ 0x48F4E0)
  const LED_CFG_SIZE = 128;          // 0x80 bytes for SetLED (cmd 0x04)
  const RGB_TAB_SIZE = 512;          // 0x200 bytes for SetLedRgbTab (cmd 0x0A, CRC=1)
  const RGB_TAB_MODE_STRIDE = 21;    // 7 RGB slots * 3 bytes per mode
  const GAOSHOU_INDEX = 18;          // 0-based index of LedOpt19 (Self-define / per-key)

  const CMD_WIRED = {
    SET_LED: 0x04,
    SET_GAME_RGB: 0x06,
    SET_LED_RGB_TAB: 0x0a,
    SET_SCREEN_PARAM: 0x0b,
    RESET_DEVICE: 0x11,
    GET_PASSWORD: 0x82,
    GET_MATRIX: 0x83,
    GET_MACRO: 0x85,
    SET_REAL_DATA: 0x88,
  };

  // Wireless (CDev3632) uses different command IDs than Wired (CDevG5KB)!
  // Verified from OemDrv.exe CDev3632 vtable @ 0x0060F10C, Recv @ 0x487480, SendShortCmd @ 0x487E30:
  //   Write: SetLED=0x04, SetGame=0x02, SetLedRgbTab=0x09, SetOnBoard=0x0A, Reset=0x06, SetRealData=0x88
  //   Read:  GetPassword=0x05, GetOnline=0x07, GetMatrix=0x41, GetGame=0x42, GetMacro=0x43, GetLED=0x44, GetLedRgbTab=0x49
  const CMD_WIRELESS = {
    SET_LED: 0x04,
    SET_GAME_RGB: 0x02,
    SET_LED_RGB_TAB: 0x09,
    SET_ON_BOARD: 0x0a,
    SET_SCREEN_PARAM: 0x0b,
    RESET_DEVICE: 0x06,
    GET_PASSWORD: 0x05,
    GET_ONLINE: 0x07,
    GET_MATRIX: 0x41,
    GET_GAME_RGB: 0x42,
    GET_MACRO: 0x43,
    GET_LED: 0x44,
    GET_LED_RGB_TAB: 0x49,
    SET_REAL_DATA: 0x88,
  };

  const CMD = CMD_WIRED;

  const KNOWN_PASSWORDS = {
    '0300000000a4': 'AULA F99 (Tri-Mode)',
    '03000000009a': 'AULA F99 Wired',
    '030000000158': 'AULA F99 Pro',
  };

  // 20 hardware LED modes from KB.ini LedOpt1..LedOpt20 & Text/en/text.xml
  const LED_MODES = [
    { idx: 0,  hw: 1,  name: 'Fixed_on',          kfMode: 'static',     supportsColor: true,  supportsSpeed: false },
    { idx: 1,  hw: 2,  name: 'Respire',           kfMode: 'breathing',  supportsColor: true,  supportsSpeed: true  },
    { idx: 2,  hw: 3,  name: 'Rainbow',           kfMode: 'rainbow',    supportsColor: false, supportsSpeed: true  },
    { idx: 3,  hw: 4,  name: 'Flash_away',        kfMode: 'reactive',   supportsColor: true,  supportsSpeed: true  },
    { idx: 4,  hw: 5,  name: 'Raindrops',         kfMode: 'raindrops',  supportsColor: true,  supportsSpeed: true  },
    { idx: 5,  hw: 6,  name: 'Rainbow_wheel',     kfMode: 'cycle',      supportsColor: true,  supportsSpeed: true  },
    { idx: 6,  hw: 7,  name: 'Ripples_shining',   kfMode: 'ripple',     supportsColor: true,  supportsSpeed: true  },
    { idx: 7,  hw: 8,  name: 'Stars_twinkle',     kfMode: 'twinkle',    supportsColor: true,  supportsSpeed: true  },
    { idx: 8,  hw: 9,  name: 'Shadow_disappear',  kfMode: 'fade',       supportsColor: true,  supportsSpeed: true  },
    { idx: 9,  hw: 10, name: 'Retro_snake',       kfMode: 'snake',      supportsColor: true,  supportsSpeed: true  },
    { idx: 10, hw: 11, name: 'Neon_stream',       kfMode: 'wave',       supportsColor: true,  supportsSpeed: true  },
    { idx: 11, hw: 12, name: 'Reaction',          kfMode: 'reaction',   supportsColor: true,  supportsSpeed: true  },
    { idx: 12, hw: 13, name: 'Sine_wave',         kfMode: 'sine',       supportsColor: true,  supportsSpeed: true  },
    { idx: 13, hw: 14, name: 'Retinue_scanning',  kfMode: 'scan',       supportsColor: true,  supportsSpeed: true  },
    { idx: 14, hw: 15, name: 'Rotating_windmill', kfMode: 'windmill',   supportsColor: false, supportsSpeed: true  },
    { idx: 15, hw: 16, name: 'Colorful_waterfall',kfMode: 'waterfall',  supportsColor: false, supportsSpeed: true  },
    { idx: 16, hw: 17, name: 'Blossoming',        kfMode: 'blossom',    supportsColor: false, supportsSpeed: true  },
    { idx: 17, hw: 18, name: 'Rotating_storm',    kfMode: 'storm',      supportsColor: true,  supportsSpeed: true  },
    { idx: 18, hw: 21, name: 'Self-define',       kfMode: 'custom',     supportsColor: false, supportsSpeed: false },
    { idx: 19, hw: 0,  name: 'OFF',               kfMode: 'off',        supportsColor: false, supportsSpeed: false },
  ];

  // Mode lookup map (Lory canonical names + aliases + native AULA names)
  const MODE_ALIASES = {
    static: 0, solid: 0, fixed: 0, fixed_on: 0,
    breathing: 1, breath: 1, respire: 1, pulse: 1,
    rainbow: 2, spectrum: 2,
    reactive: 3, flash_away: 3, flash: 3,
    raindrops: 4, rain: 4, matrix: 4,
    cycle: 5, rainbow_wheel: 5, wheel: 5,
    ripple: 6, ripples_shining: 6, ripples: 6,
    twinkle: 7, stars_twinkle: 7, stars: 7,
    fade: 8, shadow_disappear: 8, shadow: 8,
    snake: 9, retro_snake: 9,
    wave: 10, neon: 10, neon_stream: 10, stream: 10,
    reaction: 11,
    sine: 12, sine_wave: 12,
    scan: 13, retinue_scanning: 13,
    windmill: 14, rotating_windmill: 14,
    waterfall: 15, colorful_waterfall: 15,
    blossom: 16, blossoming: 16, fire: 16,
    storm: 17, rotating_storm: 17,
    custom: 18, perkey: 18, 'per-key': 18, 'self-define': 18, selfdefine: 18,
    off: 19, none: 19,
  };

  // LedMask=0x22100 on AULA F99 Pro disables indices 8 (Shadow_disappear),
  // 13 (Retinue_scanning), and 17 (Rotating_storm).
  const F99_PRO_LED_MASK = 0x22100;

  // Unified AULA F99 Pro lighting modes (generic names where possible;
  // Rainbow Wave + Direction buttons cover Neon Stream / Colorful Waterfall / Rotating Windmill / Blossoming)
  const AULA_UI_MODES = [
    { id: 'wave',       name: 'Rainbow Wave',    hwIdx: null, previewMode: 'wave',      desc: 'Directional wave (use Direction: → Stream, ↓ Waterfall, ↻ Windmill, ◎ Blossoming)' },
    { id: 'static',     name: 'Static Color',    hwIdx: 0,    previewMode: 'static',    desc: 'Solid uniform backlight (Fixed On)' },
    { id: 'breathing',  name: 'Breathing',       hwIdx: 1,    previewMode: 'breathing', desc: 'Smooth pulsing glow (Respire)' },
    { id: 'rainbow',    name: 'Color Cycle',     hwIdx: 2,    previewMode: 'breathing', desc: 'All keys cycle through rainbow colors together' },
    { id: 'wheel',      name: 'Rainbow Wheel',   hwIdx: 5,    previewMode: 'wave',      desc: 'Circular rainbow color wheel' },
    { id: 'reactive',   name: 'Reactive Trail',  hwIdx: 3,    previewMode: 'reactive',  desc: 'Pressed keys burst & fade (Flash Away)' },
    { id: 'reaction',   name: 'Reactive Key',    hwIdx: 11,   previewMode: 'reactive',  desc: 'Only pressed key lights up then fades (Reaction)' },
    { id: 'ripple',     name: 'Reactive Ripple', hwIdx: 6,    previewMode: 'ripple',    desc: 'Shockwave from pressed key (Ripples Shining)' },
    { id: 'matrix',     name: 'Matrix Rain',     hwIdx: 4,    previewMode: 'matrix',    desc: 'Cascading light drops (Raindrops)' },
    { id: 'twinkle',    name: 'Stars Twinkle',   hwIdx: 7,    previewMode: 'matrix',    desc: 'Slow twinkling starfield' },
    { id: 'snake',      name: 'Retro Snake',     hwIdx: 9,    previewMode: 'wave',      desc: 'Key-by-key snake trail across rows' },
    { id: 'sine',       name: 'Sine Wave',       hwIdx: 12,   previewMode: 'wave',      desc: 'Traveling center sine wave' },
    { id: 'custom',     name: 'Per-Key Paint',   hwIdx: 18,   previewMode: 'custom',    desc: 'Click/drag keys to paint (Self-Define)' },
    { id: 'off',        name: 'Lighting Off',    hwIdx: 19,   previewMode: 'off',       desc: 'Disable all LEDs' },
  ];

  // Shared UI-driven overrides & live device telemetry (synced across wired/wireless instances)
  const driverUiState = {
    colorfulMode: false,      // true => colorSlot 7 (Rainbow), false => colorSlot 0 (Primary color)
    hardwareModeIdx: null,    // non-null when user picks a specific AULA hardware mode
    activeUiModeId: null,     // matches AULA_UI_MODES[i].id
    modeTab: 'static',        // 'static' (onboard HW modes) | 'dynamic' (real-time 0x88 experiments)
    activeDynamicId: null,    // active dynamic experiment id | null
    telemetry: {
      model: null,
      passwordHex: null,
      online: null,           // true | false | null
      battery: null,          // 0..100 | null (F99Pro/KB.ini has ShowPower=0; populated if firmware reports it)
      charging: null,         // true | false | null
      sleepSec: null,
      winLock: null,
      debounce: null,
      hwMode: null,
      hwLight: null,
      hwSpeed: null,
    },
    onTelemetryUpdate: null,
  };

  function notifyTelemetry() {
    if (typeof driverUiState.onTelemetryUpdate === 'function') {
      try { driverUiState.onTelemetryUpdate(driverUiState.telemetry); } catch (_) {}
    }
  }

  function hwToBrightness(lightHw) {
    return clamp(Math.round((clamp(lightHw, 0, 4) / 4) * 100), 0, 100);
  }

  function hwToSpeed(speedHw) {
    return Number((0.2 + (clamp(speedHw, 0, 4) / 4) * (3.0 - 0.2)).toFixed(1));
  }

  /**
   * Parse a 128-byte GetLED (cmd 0x44) payload returned by the keyboard.
   */
  function parseLedCfgPayload(cfg) {
    if (!cfg || cfg.length < 128) return null;
    const valid = cfg[0x7e] === 0x5a && cfg[0x7f] === 0xa5;
    const isCustom = cfg[0x09] === 1;
    const hw = cfg[0x0a];
    const mode = LED_MODES.find((m) => m.hw === hw) || LED_MODES[0];
    const slotIdx = hw === 21 ? 20 : mode.idx;
    const lightHw = hw === 21 ? clamp(Math.round((cfg[0x75] / 9) * 4), 0, 4) : (cfg[0x3a + slotIdx * 2] & 0x0f);
    const brightness = hw === 21 ? clamp(Math.round((cfg[0x75] / 9) * 100), 0, 100) : hwToBrightness(lightHw);
    const speedColor = cfg[0x3b + slotIdx * 2];
    const speedHw = (speedColor >> 4) & 0x0f;
    const colorSlot = speedColor & 0x0f;
    return {
      valid,
      isCustom,
      hw,
      mode,
      lightHw,
      perKeyLightHw: clamp(cfg[0x75], 0, 9),
      brightness,
      speedHw,
      speed: hwToSpeed(speedHw),
      colorSlot,
      colorful: colorSlot === 7,
      debounce: cfg[0x03],          // 0..4 => 1..5 Stage (verified via live GetLED diff)
      tapSensitivity: cfg[0x16],    // 0 = Tap OFF, >0 = Tap ON + sensitivity (verified via live GetLED diff)
      winLock: cfg[0x17] === 1,
      sleepSec: cfg[0x18] * 30,
      wheelMode: cfg[0x1a],
    };
  }

  // Valid SleepHW values (seconds -> value in 30s units, 0 = disabled)
  const SLEEP_PRESETS_SEC = [0, 60, 90, 120, 180, 240, 300, 600, 900, 1200];

  // ---------------------------------------------------------------------------
  // 2. Physical Layouts & Hardware LED/Matrix Maps (from KB.ini)
  // ---------------------------------------------------------------------------

  const AULA_F99_KEYS = [
    { code: "Escape", label: "Esc", x: 0.0, y: 0.0, matrix: [0, 0], ledIndex: 0 },
    { code: "F1", label: "F1", x: 1.25, y: 0.0, matrix: [0, 1], ledIndex: 6 },
    { code: "F2", label: "F2", x: 2.25, y: 0.0, matrix: [0, 2], ledIndex: 12 },
    { code: "F3", label: "F3", x: 3.25, y: 0.0, matrix: [0, 3], ledIndex: 18 },
    { code: "F4", label: "F4", x: 4.25, y: 0.0, matrix: [0, 4], ledIndex: 24 },
    { code: "F5", label: "F5", x: 5.5, y: 0.0, matrix: [0, 5], ledIndex: 30 },
    { code: "F6", label: "F6", x: 6.5, y: 0.0, matrix: [0, 6], ledIndex: 36 },
    { code: "F7", label: "F7", x: 7.5, y: 0.0, matrix: [0, 7], ledIndex: 42 },
    { code: "F8", label: "F8", x: 8.5, y: 0.0, matrix: [0, 8], ledIndex: 48 },
    { code: "F9", label: "F9", x: 9.75, y: 0.0, matrix: [0, 9], ledIndex: 54 },
    { code: "F10", label: "F10", x: 10.75, y: 0.0, matrix: [0, 10], ledIndex: 60 },
    { code: "F11", label: "F11", x: 11.75, y: 0.0, matrix: [0, 11], ledIndex: 66 },
    { code: "F12", label: "F12", x: 12.75, y: 0.0, matrix: [0, 12], ledIndex: 72 },
    { code: "Backquote", label: "`", x: 0.0, y: 1.25, matrix: [1, 0], ledIndex: 1 },
    { code: "Digit1", label: "1", x: 1.0, y: 1.25, matrix: [1, 1], ledIndex: 7 },
    { code: "Digit2", label: "2", x: 2.0, y: 1.25, matrix: [1, 2], ledIndex: 13 },
    { code: "Digit3", label: "3", x: 3.0, y: 1.25, matrix: [1, 3], ledIndex: 19 },
    { code: "Digit4", label: "4", x: 4.0, y: 1.25, matrix: [1, 4], ledIndex: 25 },
    { code: "Digit5", label: "5", x: 5.0, y: 1.25, matrix: [1, 5], ledIndex: 31 },
    { code: "Digit6", label: "6", x: 6.0, y: 1.25, matrix: [1, 6], ledIndex: 37 },
    { code: "Digit7", label: "7", x: 7.0, y: 1.25, matrix: [1, 7], ledIndex: 43 },
    { code: "Digit8", label: "8", x: 8.0, y: 1.25, matrix: [1, 8], ledIndex: 49 },
    { code: "Digit9", label: "9", x: 9.0, y: 1.25, matrix: [1, 9], ledIndex: 55 },
    { code: "Digit0", label: "0", x: 10.0, y: 1.25, matrix: [1, 10], ledIndex: 61 },
    { code: "Minus", label: "-", x: 11.0, y: 1.25, matrix: [1, 11], ledIndex: 67 },
    { code: "Equal", label: "=", x: 12.0, y: 1.25, matrix: [1, 12], ledIndex: 73 },
    { code: "Backspace", label: "Bksp", x: 13.0, y: 1.25, w: 2.0, matrix: [1, 13], ledIndex: 79 },
    { code: "Delete", label: "Del", x: 14.0, y: 0.0, matrix: [0, 13], ledIndex: 78 },
    { code: "Home", label: "Home", x: 15.5, y: 0.0, matrix: [0, 15], ledIndex: 90 },
    { code: "NumLock", label: "Num", x: 15.5, y: 1.25, matrix: [1, 15], ledIndex: 91 },
    { code: "NumpadDivide", label: "Num/", x: 16.5, y: 1.25, matrix: [1, 16], ledIndex: 97 },
    { code: "NumpadMultiply", label: "Num*", x: 17.5, y: 1.25, matrix: [1, 17], ledIndex: 103 },
    { code: "NumpadSubtract", label: "Num-", x: 18.5, y: 1.25, matrix: [1, 18], ledIndex: 109 },
    { code: "Tab", label: "Tab", x: 0.0, y: 2.25, w: 1.5, matrix: [2, 0], ledIndex: 2 },
    { code: "KeyQ", label: "Q", x: 1.5, y: 2.25, matrix: [2, 1], ledIndex: 8 },
    { code: "KeyW", label: "W", x: 2.5, y: 2.25, matrix: [2, 2], ledIndex: 14 },
    { code: "KeyE", label: "E", x: 3.5, y: 2.25, matrix: [2, 3], ledIndex: 20 },
    { code: "KeyR", label: "R", x: 4.5, y: 2.25, matrix: [2, 4], ledIndex: 26 },
    { code: "KeyT", label: "T", x: 5.5, y: 2.25, matrix: [2, 5], ledIndex: 32 },
    { code: "KeyY", label: "Y", x: 6.5, y: 2.25, matrix: [2, 6], ledIndex: 38 },
    { code: "KeyU", label: "U", x: 7.5, y: 2.25, matrix: [2, 7], ledIndex: 44 },
    { code: "KeyI", label: "I", x: 8.5, y: 2.25, matrix: [2, 8], ledIndex: 50 },
    { code: "KeyO", label: "O", x: 9.5, y: 2.25, matrix: [2, 9], ledIndex: 56 },
    { code: "KeyP", label: "P", x: 10.5, y: 2.25, matrix: [2, 10], ledIndex: 62 },
    { code: "BracketLeft", label: "[", x: 11.5, y: 2.25, matrix: [2, 11], ledIndex: 68 },
    { code: "BracketRight", label: "]", x: 12.5, y: 2.25, matrix: [2, 12], ledIndex: 74 },
    { code: "Backslash", label: "\\", x: 13.5, y: 2.25, w: 1.5, matrix: [2, 13], ledIndex: 80 },
    { code: "End", label: "End", x: 16.5, y: 0.0, matrix: [0, 16], ledIndex: 96 },
    { code: "PageUp", label: "PgUp", x: 17.5, y: 0.0, matrix: [0, 17], ledIndex: 102 },
    { code: "Numpad7", label: "Num7", x: 15.5, y: 2.25, matrix: [2, 15], ledIndex: 92 },
    { code: "Numpad8", label: "Num8", x: 16.5, y: 2.25, matrix: [2, 16], ledIndex: 98 },
    { code: "Numpad9", label: "Num9", x: 17.5, y: 2.25, matrix: [2, 17], ledIndex: 104 },
    { code: "NumpadAdd", label: "Num+", x: 18.5, y: 2.5, h: 2.0, matrix: [2, 18], ledIndex: 110 },
    { code: "CapsLock", label: "Caps", x: 0.0, y: 3.25, w: 1.75, matrix: [3, 0], ledIndex: 3 },
    { code: "KeyA", label: "A", x: 1.75, y: 3.25, matrix: [3, 1], ledIndex: 9 },
    { code: "KeyS", label: "S", x: 2.75, y: 3.25, matrix: [3, 2], ledIndex: 15 },
    { code: "KeyD", label: "D", x: 3.75, y: 3.25, matrix: [3, 3], ledIndex: 21 },
    { code: "KeyF", label: "F", x: 4.75, y: 3.25, matrix: [3, 4], ledIndex: 27 },
    { code: "KeyG", label: "G", x: 5.75, y: 3.25, matrix: [3, 5], ledIndex: 33 },
    { code: "KeyH", label: "H", x: 6.75, y: 3.25, matrix: [3, 6], ledIndex: 39 },
    { code: "KeyJ", label: "J", x: 7.75, y: 3.25, matrix: [3, 7], ledIndex: 45 },
    { code: "KeyK", label: "K", x: 8.75, y: 3.25, matrix: [3, 8], ledIndex: 51 },
    { code: "KeyL", label: "L", x: 9.75, y: 3.25, matrix: [3, 9], ledIndex: 57 },
    { code: "Semicolon", label: ";", x: 10.75, y: 3.25, matrix: [3, 10], ledIndex: 63 },
    { code: "Quote", label: "'", x: 11.75, y: 3.25, matrix: [3, 11], ledIndex: 69 },
    { code: "Enter", label: "Enter", x: 12.75, y: 3.25, w: 2.25, matrix: [3, 13], ledIndex: 81 },
    { code: "Numpad4", label: "Num4", x: 15.5, y: 3.25, matrix: [3, 15], ledIndex: 93 },
    { code: "Numpad5", label: "Num5", x: 16.5, y: 3.25, matrix: [3, 16], ledIndex: 99 },
    { code: "Numpad6", label: "Num6", x: 17.5, y: 3.25, matrix: [3, 17], ledIndex: 105 },
    { code: "ShiftLeft", label: "Shift", x: 0.0, y: 4.25, w: 2.25, matrix: [4, 0], ledIndex: 4 },
    { code: "KeyZ", label: "Z", x: 2.25, y: 4.25, matrix: [4, 1], ledIndex: 10 },
    { code: "KeyX", label: "X", x: 3.25, y: 4.25, matrix: [4, 2], ledIndex: 16 },
    { code: "KeyC", label: "C", x: 4.25, y: 4.25, matrix: [4, 3], ledIndex: 22 },
    { code: "KeyV", label: "V", x: 5.25, y: 4.25, matrix: [4, 4], ledIndex: 28 },
    { code: "KeyB", label: "B", x: 6.25, y: 4.25, matrix: [4, 5], ledIndex: 34 },
    { code: "KeyN", label: "N", x: 7.25, y: 4.25, matrix: [4, 6], ledIndex: 40 },
    { code: "KeyM", label: "M", x: 8.25, y: 4.25, matrix: [4, 7], ledIndex: 46 },
    { code: "Comma", label: ",", x: 9.25, y: 4.25, matrix: [4, 8], ledIndex: 52 },
    { code: "Period", label: ".", x: 10.25, y: 4.25, matrix: [4, 9], ledIndex: 58 },
    { code: "Slash", label: "/", x: 11.25, y: 4.25, matrix: [4, 10], ledIndex: 64 },
    { code: "ShiftRight", label: "Shift", x: 12.25, y: 4.25, w: 1.75, matrix: [4, 13], ledIndex: 82 },
    { code: "ArrowUp", label: "\u2191", x: 14.25, y: 4.5, matrix: [4, 14], ledIndex: 88 },
    { code: "Numpad1", label: "Num1", x: 15.5, y: 4.25, matrix: [4, 15], ledIndex: 94 },
    { code: "Numpad2", label: "Num2", x: 16.5, y: 4.25, matrix: [4, 16], ledIndex: 100 },
    { code: "Numpad3", label: "Num3", x: 17.5, y: 4.25, matrix: [4, 17], ledIndex: 106 },
    { code: "ControlLeft", label: "Ctrl", x: 0.0, y: 5.25, w: 1.25, matrix: [5, 0], ledIndex: 5 },
    { code: "MetaLeft", label: "Win", x: 1.25, y: 5.25, w: 1.25, matrix: [5, 1], ledIndex: 11 },
    { code: "AltLeft", label: "Alt", x: 2.5, y: 5.25, w: 1.25, matrix: [5, 2], ledIndex: 17 },
    { code: "Space", label: "Space", x: 3.75, y: 5.25, w: 6.25, matrix: [5, 5], ledIndex: 35 },
    { code: "AltRight", label: "Alt", x: 10.0, y: 5.25, matrix: [5, 8], ledIndex: 53 },
    { code: "Fn", label: "Fn", x: 11.0, y: 5.25, matrix: [5, 9], ledIndex: 59 },
    { code: "ControlRight", label: "Ctrl", x: 12.0, y: 5.25, matrix: [5, 10], ledIndex: 65 },
    { code: "ArrowLeft", label: "\u2190", x: 13.25, y: 5.5, matrix: [5, 13], ledIndex: 83 },
    { code: "ArrowDown", label: "\u2193", x: 14.25, y: 5.5, matrix: [5, 14], ledIndex: 89 },
    { code: "ArrowRight", label: "\u2192", x: 15.25, y: 5.5, matrix: [5, 15], ledIndex: 95 },
    { code: "Numpad0", label: "Num0", x: 16.5, y: 5.25, matrix: [5, 16], ledIndex: 101 },
    { code: "NumpadDecimal", label: "Num.", x: 17.5, y: 5.25, matrix: [5, 17], ledIndex: 107 },
    { code: "NumpadEnter", label: "NumEnt", x: 18.5, y: 4.25, h: 2.0, matrix: [4, 18], ledIndex: 112 },
    { code: "PageDown", label: "PgDn", x: 18.5, y: 0.0, matrix: [0, 18], ledIndex: 108 },
  ];

  const AULA_F99_PRO_KEYS = [
    { code: "Escape", label: "Esc", x: 0.0, y: 0.0, matrix: [0, 0], ledIndex: 0 },
    { code: "F1", label: "F1", x: 2.0, y: 0.0, matrix: [0, 2], ledIndex: 12 },
    { code: "F2", label: "F2", x: 3.0, y: 0.0, matrix: [0, 3], ledIndex: 18 },
    { code: "F3", label: "F3", x: 4.0, y: 0.0, matrix: [0, 4], ledIndex: 24 },
    { code: "F4", label: "F4", x: 5.0, y: 0.0, matrix: [0, 5], ledIndex: 30 },
    { code: "F5", label: "F5", x: 6.5, y: 0.0, matrix: [0, 6], ledIndex: 36 },
    { code: "F6", label: "F6", x: 7.5, y: 0.0, matrix: [0, 7], ledIndex: 42 },
    { code: "F7", label: "F7", x: 8.5, y: 0.0, matrix: [0, 8], ledIndex: 48 },
    { code: "F8", label: "F8", x: 9.5, y: 0.0, matrix: [0, 9], ledIndex: 54 },
    { code: "F9", label: "F9", x: 11.0, y: 0.0, matrix: [0, 10], ledIndex: 60 },
    { code: "F10", label: "F10", x: 12.0, y: 0.0, matrix: [0, 11], ledIndex: 66 },
    { code: "F11", label: "F11", x: 13.0, y: 0.0, matrix: [0, 12], ledIndex: 72 },
    { code: "F12", label: "F12", x: 14.0, y: 0.0, matrix: [0, 13], ledIndex: 78 },
    { code: "Backquote", label: "`", x: 0.0, y: 1.25, matrix: [1, 0], ledIndex: 1 },
    { code: "Digit1", label: "1", x: 1.0, y: 1.25, matrix: [1, 1], ledIndex: 7 },
    { code: "Digit2", label: "2", x: 2.0, y: 1.25, matrix: [1, 2], ledIndex: 13 },
    { code: "Digit3", label: "3", x: 3.0, y: 1.25, matrix: [1, 3], ledIndex: 19 },
    { code: "Digit4", label: "4", x: 4.0, y: 1.25, matrix: [1, 4], ledIndex: 25 },
    { code: "Digit5", label: "5", x: 5.0, y: 1.25, matrix: [1, 5], ledIndex: 31 },
    { code: "Digit6", label: "6", x: 6.0, y: 1.25, matrix: [1, 6], ledIndex: 37 },
    { code: "Digit7", label: "7", x: 7.0, y: 1.25, matrix: [1, 7], ledIndex: 43 },
    { code: "Digit8", label: "8", x: 8.0, y: 1.25, matrix: [1, 8], ledIndex: 49 },
    { code: "Digit9", label: "9", x: 9.0, y: 1.25, matrix: [1, 9], ledIndex: 55 },
    { code: "Digit0", label: "0", x: 10.0, y: 1.25, matrix: [1, 10], ledIndex: 61 },
    { code: "Minus", label: "-", x: 11.0, y: 1.25, matrix: [1, 11], ledIndex: 67 },
    { code: "Equal", label: "=", x: 12.0, y: 1.25, matrix: [1, 12], ledIndex: 73 },
    { code: "Backspace", label: "Bksp", x: 13.0, y: 1.25, w: 2.0, matrix: [1, 13], ledIndex: 79 },
    { code: "Delete", label: "Del", x: 15.25, y: 0.0, matrix: [0, 14], ledIndex: 84 },
    { code: "ScrollLock", label: "ScrLk", x: 16.5, y: 0.0, matrix: [0, 15], ledIndex: 90 },
    { code: "NumLock", label: "Num", x: 16.5, y: 1.25, matrix: [1, 15], ledIndex: 91 },
    { code: "NumpadDivide", label: "Num/", x: 17.5, y: 1.25, matrix: [1, 16], ledIndex: 97 },
    { code: "NumpadMultiply", label: "Num*", x: 18.5, y: 1.25, matrix: [1, 17], ledIndex: 103 },
    { code: "NumpadSubtract", label: "Num-", x: 19.5, y: 1.25, matrix: [1, 18], ledIndex: 109 },
    { code: "Tab", label: "Tab", x: 0.0, y: 2.25, w: 1.5, matrix: [2, 0], ledIndex: 2 },
    { code: "KeyQ", label: "Q", x: 1.5, y: 2.25, matrix: [2, 1], ledIndex: 8 },
    { code: "KeyW", label: "W", x: 2.5, y: 2.25, matrix: [2, 2], ledIndex: 14 },
    { code: "KeyE", label: "E", x: 3.5, y: 2.25, matrix: [2, 3], ledIndex: 20 },
    { code: "KeyR", label: "R", x: 4.5, y: 2.25, matrix: [2, 4], ledIndex: 26 },
    { code: "KeyT", label: "T", x: 5.5, y: 2.25, matrix: [2, 5], ledIndex: 32 },
    { code: "KeyY", label: "Y", x: 6.5, y: 2.25, matrix: [2, 6], ledIndex: 38 },
    { code: "KeyU", label: "U", x: 7.5, y: 2.25, matrix: [2, 7], ledIndex: 44 },
    { code: "KeyI", label: "I", x: 8.5, y: 2.25, matrix: [2, 8], ledIndex: 50 },
    { code: "KeyO", label: "O", x: 9.5, y: 2.25, matrix: [2, 9], ledIndex: 56 },
    { code: "KeyP", label: "P", x: 10.5, y: 2.25, matrix: [2, 10], ledIndex: 62 },
    { code: "BracketLeft", label: "[", x: 11.5, y: 2.25, matrix: [2, 11], ledIndex: 68 },
    { code: "BracketRight", label: "]", x: 12.5, y: 2.25, matrix: [2, 12], ledIndex: 74 },
    { code: "Backslash", label: "\\", x: 13.5, y: 2.25, w: 1.5, matrix: [2, 13], ledIndex: 80 },
    { code: "LaunchApp2", label: "Calc", x: 17.5, y: 0.0, matrix: [0, 16], ledIndex: 96 },
    { code: "Home", label: "Home", x: 15.25, y: 1.25, matrix: [1, 14], ledIndex: 85 },
    { code: "Numpad7", label: "Num7", x: 16.5, y: 2.25, matrix: [2, 15], ledIndex: 92 },
    { code: "Numpad8", label: "Num8", x: 17.5, y: 2.25, matrix: [2, 16], ledIndex: 98 },
    { code: "Numpad9", label: "Num9", x: 18.5, y: 2.25, matrix: [2, 17], ledIndex: 104 },
    { code: "NumpadAdd", label: "Num+", x: 19.5, y: 2.25, h: 2.0, matrix: [2, 18], ledIndex: 110 },
    { code: "CapsLock", label: "Caps", x: 0.0, y: 3.25, w: 1.75, matrix: [3, 0], ledIndex: 3 },
    { code: "KeyA", label: "A", x: 1.75, y: 3.25, matrix: [3, 1], ledIndex: 9 },
    { code: "KeyS", label: "S", x: 2.75, y: 3.25, matrix: [3, 2], ledIndex: 15 },
    { code: "KeyD", label: "D", x: 3.75, y: 3.25, matrix: [3, 3], ledIndex: 21 },
    { code: "KeyF", label: "F", x: 4.75, y: 3.25, matrix: [3, 4], ledIndex: 27 },
    { code: "KeyG", label: "G", x: 5.75, y: 3.25, matrix: [3, 5], ledIndex: 33 },
    { code: "KeyH", label: "H", x: 6.75, y: 3.25, matrix: [3, 6], ledIndex: 39 },
    { code: "KeyJ", label: "J", x: 7.75, y: 3.25, matrix: [3, 7], ledIndex: 45 },
    { code: "KeyK", label: "K", x: 8.75, y: 3.25, matrix: [3, 8], ledIndex: 51 },
    { code: "KeyL", label: "L", x: 9.75, y: 3.25, matrix: [3, 9], ledIndex: 57 },
    { code: "Semicolon", label: ";", x: 10.75, y: 3.25, matrix: [3, 10], ledIndex: 63 },
    { code: "Quote", label: "'", x: 11.75, y: 3.25, matrix: [3, 11], ledIndex: 69 },
    { code: "Enter", label: "Enter", x: 12.75, y: 3.25, w: 2.25, matrix: [3, 13], ledIndex: 81 },
    { code: "Numpad4", label: "Num4", x: 16.5, y: 3.25, matrix: [3, 15], ledIndex: 93 },
    { code: "Numpad5", label: "Num5", x: 17.5, y: 3.25, matrix: [3, 16], ledIndex: 99 },
    { code: "Numpad6", label: "Num6", x: 18.5, y: 3.25, matrix: [3, 17], ledIndex: 105 },
    { code: "ShiftLeft", label: "Shift", x: 0.0, y: 4.25, w: 2.25, matrix: [4, 0], ledIndex: 4 },
    { code: "KeyZ", label: "Z", x: 2.25, y: 4.25, matrix: [4, 1], ledIndex: 10 },
    { code: "KeyX", label: "X", x: 3.25, y: 4.25, matrix: [4, 2], ledIndex: 16 },
    { code: "KeyC", label: "C", x: 4.25, y: 4.25, matrix: [4, 3], ledIndex: 22 },
    { code: "KeyV", label: "V", x: 5.25, y: 4.25, matrix: [4, 4], ledIndex: 28 },
    { code: "KeyB", label: "B", x: 6.25, y: 4.25, matrix: [4, 5], ledIndex: 34 },
    { code: "KeyN", label: "N", x: 7.25, y: 4.25, matrix: [4, 6], ledIndex: 40 },
    { code: "KeyM", label: "M", x: 8.25, y: 4.25, matrix: [4, 7], ledIndex: 46 },
    { code: "Comma", label: ",", x: 9.25, y: 4.25, matrix: [4, 8], ledIndex: 52 },
    { code: "Period", label: ".", x: 10.25, y: 4.25, matrix: [4, 9], ledIndex: 58 },
    { code: "Slash", label: "/", x: 11.25, y: 4.25, matrix: [4, 10], ledIndex: 64 },
    { code: "ShiftRight", label: "Shift", x: 12.25, y: 4.25, w: 1.5, matrix: [4, 13], ledIndex: 82 },
    { code: "ArrowUp", label: "\u2191", x: 14.0, y: 4.25, matrix: [4, 14], ledIndex: 88 },
    { code: "Numpad1", label: "Num1", x: 16.5, y: 4.25, matrix: [4, 15], ledIndex: 94 },
    { code: "Numpad2", label: "Num2", x: 17.5, y: 4.25, matrix: [4, 16], ledIndex: 100 },
    { code: "Numpad3", label: "Num3", x: 18.5, y: 4.25, matrix: [4, 17], ledIndex: 106 },
    { code: "ControlLeft", label: "Ctrl", x: 0.0, y: 5.25, w: 1.25, matrix: [5, 0], ledIndex: 5 },
    { code: "MetaLeft", label: "Win", x: 1.25, y: 5.25, w: 1.25, matrix: [5, 1], ledIndex: 11 },
    { code: "AltLeft", label: "Alt", x: 2.5, y: 5.25, w: 1.25, matrix: [5, 2], ledIndex: 17 },
    { code: "Space", label: "Space", x: 3.75, y: 5.25, w: 6.25, matrix: [5, 5], ledIndex: 35 },
    { code: "AltRight", label: "Alt", x: 10.0, y: 5.25, w: 1.25, matrix: [5, 8], ledIndex: 53 },
    { code: "Fn", label: "Fn", x: 11.25, y: 5.25, w: 1.25, matrix: [5, 9], ledIndex: 59 },
    { code: "PageDown", label: "PgDn", x: 15.25, y: 3.25, matrix: [3, 14], ledIndex: 87 },
    { code: "ArrowLeft", label: "\u2190", x: 13.0, y: 5.25, matrix: [5, 13], ledIndex: 83 },
    { code: "ArrowDown", label: "\u2193", x: 14.0, y: 5.25, matrix: [5, 14], ledIndex: 89 },
    { code: "ArrowRight", label: "\u2192", x: 15.0, y: 5.25, matrix: [5, 15], ledIndex: 95 },
    { code: "Numpad0", label: "Num0", x: 16.5, y: 5.25, w: 2.0, matrix: [5, 16], ledIndex: 101 },
    { code: "NumpadDecimal", label: "Num.", x: 18.5, y: 5.25, matrix: [5, 17], ledIndex: 107 },
    { code: "NumpadEnter", label: "NumEnt", x: 19.5, y: 4.25, h: 2.0, matrix: [4, 18], ledIndex: 112 },
    { code: "PageUp", label: "PgUp", x: 15.25, y: 2.25, matrix: [2, 14], ledIndex: 86 },
    { code: "AudioVolumeMute", label: "Knob", type: "knob", x: 19.25, y: -0.05, w: 1.25, h: 1.25, matrix: [0, 18], ledIndex: 108 },
  ];

  const AULA_F99_LAYOUT = {
    id: 'aula-f99',
    name: 'AULA F99 (99-Key 96%)',
    shortName: 'F99',
    keys: AULA_F99_KEYS,
  };

  const AULA_F99_PRO_LAYOUT = {
    id: 'aula-f99-pro',
    name: 'AULA F99 Pro (100-Key 96% + Knob)',
    shortName: 'F99 Pro',
    keys: AULA_F99_PRO_KEYS,
  };

  // Build lookup tables from KeyboardEvent.code / lowercase label -> hardware LED index
  function buildLedLookup(keys) {
    const map = Object.create(null);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      map[k.code] = k.ledIndex;
      map[k.code.toLowerCase()] = k.ledIndex;
      if (k.label && map[k.label.toLowerCase()] === undefined) {
        map[k.label.toLowerCase()] = k.ledIndex;
      }
    }
    return map;
  }

  const F99_LED_LOOKUP = buildLedLookup(AULA_F99_KEYS);
  const F99_PRO_LED_LOOKUP = buildLedLookup(AULA_F99_PRO_KEYS);

  // Track hardware model detected via GetPassword (null = unknown, true = F99 Pro, false = F99)
  let detectedIsPro = null;

  function getActiveLedLookup(ctx) {
    const layoutId =
      (ctx && ctx.layout && (typeof ctx.layout === 'string' ? ctx.layout : ctx.layout.id)) ||
      (typeof globalThis !== 'undefined' &&
        globalThis.Lory &&
        globalThis.Lory.layout &&
        typeof globalThis.Lory.layout.get === 'function' &&
        (globalThis.Lory.layout.get() || {}).id);
    if (layoutId === 'aula-f99') return F99_LED_LOOKUP;
    if (layoutId === 'aula-f99-pro') return F99_PRO_LED_LOOKUP;
    // On generic layouts (e.g. 100% Full, TKL, 75%), use detected model or default to F99 Pro
    return detectedIsPro === false ? F99_LED_LOOKUP : F99_PRO_LED_LOOKUP;
  }

  // ---------------------------------------------------------------------------
  // 3. Protocol Payload & Packet Encoders
  // ---------------------------------------------------------------------------

  function clamp(val, min, max) {
    return Math.max(min, Math.min(max, val));
  }

  function parseColor(color, ctx) {
    if (ctx && typeof ctx.hexToRgb === 'function' && typeof color === 'string') {
      const rgb = ctx.hexToRgb(color);
      if (Array.isArray(rgb) && rgb.length >= 3) {
        return [rgb[0] & 0xff, rgb[1] & 0xff, rgb[2] & 0xff];
      }
    }
    if (Array.isArray(color) && color.length >= 3) {
      return [color[0] & 0xff, color[1] & 0xff, color[2] & 0xff];
    }
    if (color && typeof color === 'object' && 'r' in color) {
      return [color.r & 0xff, color.g & 0xff, color.b & 0xff];
    }
    if (typeof color === 'string') {
      let hex = color.trim().replace(/^#/, '');
      if (hex.length === 3) {
        hex = hex[0] + hex[0] + hex[1] + hex[1] + hex[2] + hex[2];
      }
      if (/^[0-9a-fA-F]{6}$/.test(hex)) {
        return [
          parseInt(hex.slice(0, 2), 16),
          parseInt(hex.slice(2, 4), 16),
          parseInt(hex.slice(4, 6), 16),
        ];
      }
    }
    return [255, 0, 0];
  }

  function resolveMode(modeInput) {
    if (typeof modeInput === 'number') {
      const byHw = LED_MODES.find((m) => m.hw === modeInput);
      if (byHw) return byHw;
      if (modeInput >= 0 && modeInput < LED_MODES.length) return LED_MODES[modeInput];
    }
    if (typeof modeInput === 'string') {
      const key = modeInput.trim().toLowerCase();
      if (key in MODE_ALIASES) return LED_MODES[MODE_ALIASES[key]];
    }
    return LED_MODES[0]; // Default to Fixed_on (static)
  }

  function brightnessToHw(brightness) {
    // Lory 0..100 -> LightHW 0..4
    const b = typeof brightness === 'number' && !Number.isNaN(brightness) ? brightness : 100;
    return clamp(Math.round((clamp(b, 0, 100) / 100) * 4), 0, 4);
  }

  function speedToHw(speed) {
    // Lory 0.2..3.0 -> SpeedHW 0..4
    const s = typeof speed === 'number' && !Number.isNaN(speed) ? speed : 1.0;
    const norm = (clamp(s, 0.2, 3.0) - 0.2) / (3.0 - 0.2);
    return clamp(Math.round(norm * 4), 0, 4);
  }

  /**
   * Build the 128-byte SetLED (cmd 0x04) configuration payload.
   * Mirrors OemDrv.exe @ 0x48E780.
   */
  function buildLedCfgPayload(opts) {
    // Preserve any firmware-internal bytes read via GetLED (0x44), mirroring OemDrv.exe @ 0x48F043
    const cfg =
      opts._rxLedBuf && opts._rxLedBuf.length === LED_CFG_SIZE
        ? new Uint8Array(opts._rxLedBuf)
        : new Uint8Array(LED_CFG_SIZE);
    const mode = opts.mode || LED_MODES[0];
    const lightHw = clamp(opts.lightHw !== undefined ? opts.lightHw : 4, 0, 4);
    const speedHw = clamp(opts.speedHw !== undefined ? opts.speedHw : 2, 0, 4);
    const isCustom = mode.idx === GAOSHOU_INDEX;
    const useColorful = opts.colorful !== undefined ? Boolean(opts.colorful) : !mode.supportsColor;
    const colorSlot = useColorful ? 7 : clamp(opts.colorSlot || 0, 0, 6);

    cfg[0x03] = clamp(opts.debounce !== undefined ? opts.debounce : 1, 0, 4) & 0xff; // 0..4 => 1..5 Stage
    cfg[0x09] = isCustom ? 1 : 0;          // Custom / Gaoshou mode flag
    cfg[0x0a] = mode.hw & 0xff;            // Hardware effect ID (0..18, 21)
    cfg[0x0b] = (0x20 + (opts.gameGroup || 0)) & 0xff; // StartGp default = 0x20 (OemDrv.exe @ 0x411C81)
    cfg[0x16] = (opts.tapSensitivity || 0) & 0xff;     // 0 = Tap OFF, >0 = Tap ON + sensitivity
    cfg[0x17] = opts.winLock ? 1 : 0;
    cfg[0x18] = (opts.sleepHw !== undefined ? opts.sleepHw : 10) & 0xff; // Default 300s -> 10
    cfg[0x1a] = (opts.wheelMode || 0) & 0xff;
    cfg[0x1b] = 0x00;                      // CfgVal=0x001b (offset 0x1B = 0x00)
    cfg[0x38] = 0xff;
    cfg[0x39] = 0xff;

    // Populate per-mode [lightHw, (speedHw << 4) | colorSlot] pairs at 0x3A..0x65.
    // Note: Self-define has hw=21, so the firmware reads its brightness at slot 20 (0x3A + 20*2 = 0x62)!
    for (let i = 0; i < 22; i++) {
      const m = LED_MODES[i];
      const slot = i === mode.idx ? colorSlot : (m && m.supportsColor ? 0 : 7);
      cfg[0x3a + i * 2] = lightHw;
      cfg[0x3b + i * 2] = ((speedHw & 0x0f) << 4) | (slot & 0x0f);
    }

    // Self-define (hw=21, StartGp=0x20) hardware brightness register (0x00..0x09, verified via GetLED diff after Fn+Up)
    const perKeyLightHw =
      opts.perKeyLightHw !== undefined
        ? clamp(opts.perKeyLightHw, 0, 9)
        : clamp(Math.round((lightHw / 4) * 9), 0, 9);
    cfg[0x75] = perKeyLightHw;

    // Valid-config magic signature required by firmware (verified in OemDrv.exe @ 0x48F08D..0x48F09F)
    cfg[0x7e] = 0x5a;
    cfg[0x7f] = 0xa5;

    return cfg;
  }

  /**
   * Build the 512-byte SetLedRgbTab (cmd 0x0A) color palette payload.
   * Mirrors OemDrv.exe @ 0x48F189..0x48F411 (CRC=1 adds 0x5A 0xA5 trailer at 510..511).
   */
  function buildRgbTabPayload(primaryRgb, secondaryRgb, activeModeIdx) {
    const tab = new Uint8Array(RGB_TAB_SIZE);
    const defaultPalette = [
      primaryRgb,
      secondaryRgb || [0, 229, 255],
      [255, 0, 0],
      [0, 255, 0],
      [0, 0, 255],
      [255, 255, 0],
      [255, 255, 255],
    ];

    // Mode i occupies 21 bytes starting at (i + 1) * 21 (slots 0..6, R/G/B order)
    for (let m = 0; m < 18; m++) {
      const base = (m + 1) * RGB_TAB_MODE_STRIDE;
      for (let s = 0; s < 7; s++) {
        const c = (m === activeModeIdx && s === 0) ? primaryRgb : defaultPalette[s];
        tab[base + s * 3 + 0] = c[0] & 0xff;
        tab[base + s * 3 + 1] = c[1] & 0xff;
        tab[base + s * 3 + 2] = c[2] & 0xff;
      }
    }

    // CRC=1 magic signature at 0x1FE..0x1FF
    tab[510] = 0x5a;
    tab[511] = 0xa5;
    return tab;
  }

  /**
   * Build the 384-byte planar RGB buffer for SetGame (cmd 0x02 wireless / 0x06 wired).
   * Mirrors OemDrv.exe @ 0x48F4E0..0x48F580 (stride = 0x7E = 126 bytes per plane):
   *   [0..125]   = R channel by hardware matrix/LED index
   *   [126..251] = G channel by hardware matrix/LED index
   *   [252..377] = B channel by hardware matrix/LED index
   */
  const DEFAULT_GAOSHOU_KEYS = {
    Escape: '#ff0000',
    KeyW: '#ff0000',
    KeyA: '#ff0000',
    KeyS: '#ff0000',
    KeyD: '#ff0000',
    ArrowUp: '#ff0000',
    ArrowDown: '#ff0000',
    ArrowLeft: '#ff0000',
    ArrowRight: '#ff0000',
  };

  function buildPerKeyPayload(customMap, ctx, ledLookup, brightnessPct) {
    // Verified from OemDrv.exe @ 0x48F647 (0x17A = 378) & live GetGame (0x42):
    // exact payload is 126 * 3 = 378 bytes (27 RF packets on wireless), NOT 384 bytes!
    const buf = new Uint8Array(GAME_PLANE_STRIDE * 3);
    const lookup = ledLookup || F99_LED_LOOKUP;
    const norm =
      typeof brightnessPct === 'number' && !Number.isNaN(brightnessPct)
        ? clamp(brightnessPct, 0, 100) / 100
        : 1;
    // Perceptual gamma curve (2.2) so 0/25/50/75/100% look like real hardware brightness steps
    const scale = norm <= 0 ? 0 : Math.pow(norm, 2.2);
    const sourceMap =
      customMap && typeof customMap === 'object' && Object.keys(customMap).length > 0
        ? customMap
        : DEFAULT_GAOSHOU_KEYS;

    const entries = Object.entries(sourceMap);
    for (let i = 0; i < entries.length; i++) {
      const key = entries[i][0];
      const colorVal = entries[i][1];
      let ledIdx = lookup[key];
      if (ledIdx === undefined && typeof key === 'string') {
        ledIdx = lookup[key.toLowerCase()];
      }
      if (ledIdx === undefined && /^\d+$/.test(String(key))) {
        ledIdx = parseInt(String(key), 10);
      }
      if (ledIdx !== undefined && ledIdx >= 0 && ledIdx < GAME_PLANE_STRIDE) {
        const rgb = parseColor(colorVal, ctx);
        // Hardware output boundary: convert sRGB (app state) -> linear PWM (physical SMD LEDs) via gamma 2.2
        const toLed = (v) => {
          const n = clamp(v, 0, 255) / 255;
          return n <= 0 ? 0 : Math.round(Math.pow(n, 2.2) * 255 * scale);
        };
        buf[ledIdx] = toLed(rgb[0]);
        buf[GAME_PLANE_STRIDE + ledIdx] = toLed(rgb[1]);
        buf[GAME_PLANE_STRIDE * 2 + ledIdx] = toLed(rgb[2]);
      }
    }
    return buf;
  }

  /**
   * Pack multi-color sparse LED groups for cmd=0x88, sub=1 (OemDrv.exe @ 0x4821B0..0x482410).
   * Format: concatenated [R, G, B, count, ledIdx0, ledIdx1, ...] blocks, <= 64 groups, <= 200 bytes total.
   * Accepts:
   *   - { groups: [{ color, keys: [...] }, ...] }
   *   - { colors: { KeyW: '#00ffff', ... } }
   *   - { color, keys: [...] }
   * Returns { buf, groupCount, keyCount } or null if empty (caller sends sub=2 [0,0,0] blackout).
   */
  const REAL_DATA_MAX_BYTES = 200; // 0xC8 enforced in OemDrv.exe @ 0x4820A5
  const REAL_DATA_MAX_GROUPS = 64;

  function resolveLedIdx(key, lookup) {
    if (typeof key === 'number') return key >= 0 && key < GAME_PLANE_STRIDE ? key : -1;
    let idx = lookup[key];
    if (idx === undefined && typeof key === 'string') idx = lookup[key.toLowerCase()];
    if (idx === undefined && /^\d+$/.test(String(key))) idx = parseInt(String(key), 10);
    return idx !== undefined && idx >= 0 && idx < GAME_PLANE_STRIDE ? idx : -1;
  }

  function packMultiColorSub1(input, ctx, ledLookup) {
    const lookup = ledLookup || F99_PRO_LED_LOOKUP;
    const p = input || {};
    const groupMap = new Map(); // "r,g,b" -> { rgb: [r,g,b], keys: Set<number> }
    const usedKeys = new Set();

    function addKey(colorVal, keyRef) {
      const idx = resolveLedIdx(keyRef, lookup);
      if (idx < 0 || usedKeys.has(idx)) return;
      const rgb = parseColor(colorVal, ctx);
      if (rgb[0] === 0 && rgb[1] === 0 && rgb[2] === 0) return; // unlisted keys are already off
      usedKeys.add(idx);
      const ck = `${rgb[0]},${rgb[1]},${rgb[2]}`;
      let grp = groupMap.get(ck);
      if (!grp) {
        grp = { rgb, keys: [] };
        groupMap.set(ck, grp);
      }
      grp.keys.push(idx & 0xff);
    }

    if (Array.isArray(p.groups)) {
      for (let g = 0; g < p.groups.length; g++) {
        const item = p.groups[g];
        if (!item || !Array.isArray(item.keys)) continue;
        const c = item.color !== undefined ? item.color : item.rgb;
        for (let k = 0; k < item.keys.length; k++) addKey(c, item.keys[k]);
      }
    } else if (p.colors && typeof p.colors === 'object') {
      const entries = Object.entries(p.colors);
      for (let i = 0; i < entries.length; i++) addKey(entries[i][1], entries[i][0]);
    } else if (Array.isArray(p.keys)) {
      const c = p.color !== undefined ? p.color : (p.rgb !== undefined ? p.rgb : '#ffff00');
      for (let k = 0; k < p.keys.length; k++) addKey(c, p.keys[k]);
    }

    const out = [];
    let groupCount = 0;
    let keyCount = 0;
    for (const grp of groupMap.values()) {
      if (groupCount >= REAL_DATA_MAX_GROUPS) break;
      if (grp.keys.length === 0) continue;
      const room = REAL_DATA_MAX_BYTES - out.length - 4;
      if (room <= 0) break;
      const take = Math.min(grp.keys.length, room, 255);
      out.push(grp.rgb[0] & 0xff, grp.rgb[1] & 0xff, grp.rgb[2] & 0xff, take & 0xff);
      for (let i = 0; i < take; i++) out.push(grp.keys[i]);
      groupCount++;
      keyCount += take;
    }

    if (out.length === 0) return null;
    return { buf: new Uint8Array(out), groupCount, keyCount };
  }

  /**
   * Frame a payload into one or more 519-byte CDevG5KB Feature Report packets
   * (WebHID sends reportId 0x06 separately -> 520 bytes total on wire).
   * Mirrors OemDrv.exe @ 0x48C500.
   */
  function frameWiredPackets(cmd, sub, payload) {
    const data = payload instanceof Uint8Array ? payload : new Uint8Array(payload || 0);
    const totalLen = data.length;
    const totalPackets = Math.max(1, Math.ceil(totalLen / USB_WIRED.maxChunkSize));
    const packets = [];

    for (let pktIdx = 0; pktIdx < totalPackets; pktIdx++) {
      const offset = pktIdx * USB_WIRED.maxChunkSize;
      const chunkLen = Math.min(USB_WIRED.maxChunkSize, totalLen - offset);
      const pkt = new Uint8Array(USB_WIRED.packetSize); // 519 bytes
      pkt[0] = cmd & 0xff;
      pkt[1] = sub & 0xff;
      pkt[2] = 0x00;
      pkt[3] = totalPackets & 0xff;
      pkt[4] = pktIdx & 0xff;
      pkt[5] = chunkLen & 0xff;
      pkt[6] = (chunkLen >> 8) & 0xff;
      if (chunkLen > 0) {
        pkt.set(data.subarray(offset, offset + chunkLen), 7);
      }
      packets.push(pkt);
    }
    return packets;
  }

  /**
   * Frame a payload into one or more 19-byte CDev3632 Output Report packets
   * (WebHID sends reportId 0x13 separately -> 20 bytes total on wire).
   * Exact layout from OemDrv.exe @ 0x4871B5..0x4872D1:
   *   Wire[0]     = 0x13 (Report ID)
   *   pkt[0]      = cmd
   *   pkt[1]      = totalPackets (ceil(len / 14))
   *   pkt[2]      = pktIdx (0-based)
   *   pkt[3]      = ((sub & 0x0F) << 4) | (chunkLen & 0x0F)
   *   pkt[4..17]  = up to 14 bytes payload
   *   pkt[18]     = 8-bit sum of [0x13, pkt[0..17]]
   */
  function frameWirelessPackets(cmd, sub, payload) {
    const data = payload instanceof Uint8Array ? payload : new Uint8Array(payload || 0);
    const totalLen = data.length;
    const totalPackets = Math.max(1, Math.ceil(totalLen / USB_WIRELESS.maxChunkSize));
    const packets = [];

    for (let pktIdx = 0; pktIdx < totalPackets; pktIdx++) {
      const offset = pktIdx * USB_WIRELESS.maxChunkSize;
      const chunkLen = Math.min(USB_WIRELESS.maxChunkSize, totalLen - offset);
      const pkt = new Uint8Array(USB_WIRELESS.packetSize); // 19 bytes (after reportId 0x13)
      pkt[0] = cmd & 0xff;
      pkt[1] = totalPackets & 0xff;
      pkt[2] = pktIdx & 0xff;
      pkt[3] = (((sub & 0x0f) << 4) | (chunkLen & 0x0f)) & 0xff;
      if (chunkLen > 0) {
        pkt.set(data.subarray(offset, offset + chunkLen), 4);
      }
      // 8-bit sum checksum of [reportId 0x13, pkt[0..17]] stored in pkt[18]
      let sum = USB_WIRELESS.reportId;
      for (let i = 0; i < 18; i++) {
        sum = (sum + pkt[i]) & 0xff;
      }
      pkt[18] = sum;
      packets.push(pkt);
    }
    return packets;
  }

  // ---------------------------------------------------------------------------
  // 4. Shared Driver Logic Factory (Wired & Wireless)
  // ---------------------------------------------------------------------------

  // Background-safe sleep using an inline Web Worker so 8-12ms RF packet pacing
  // is never clamped to 1000ms in background tabs and never floods the 2.4GHz dongle at 0ms.
  let rfSleepWorker = null;
  let rfSleepSeq = 0;
  const rfSleepPending = new Map();

  function rfSleep(ms) {
    if (!ms || ms <= 0) return Promise.resolve();
    try {
      if (!rfSleepWorker && typeof Worker !== 'undefined' && typeof Blob !== 'undefined' && typeof URL !== 'undefined') {
        const blob = new Blob(
          ['self.onmessage = (e) => setTimeout(() => self.postMessage(e.data.id), e.data.ms);'],
          { type: 'application/javascript' }
        );
        rfSleepWorker = new Worker(URL.createObjectURL(blob));
        rfSleepWorker.onmessage = function (ev) {
          const resolve = rfSleepPending.get(ev.data);
          if (resolve) {
            rfSleepPending.delete(ev.data);
            resolve();
          }
        };
      }
      if (rfSleepWorker) {
        return new Promise((resolve) => {
          const id = ++rfSleepSeq;
          rfSleepPending.set(id, resolve);
          rfSleepWorker.postMessage({ id, ms });
        });
      }
    } catch (_) {}
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function createDriverSpec(isWireless) {
    const cfg = isWireless ? USB_WIRELESS : USB_WIRED;
    const cmdMap = isWireless ? CMD_WIRELESS : CMD_WIRED;
    const frame = isWireless ? frameWirelessPackets : frameWiredPackets;

    // Maintain last applied device parameters so custom commands preserve RGB state
    const lastState = {
      mode: LED_MODES[9], // DefLedIndex=10 (0-based 9 = Retro_snake)
      lightHw: 4,
      perKeyLightHw: 9,   // 0..9 hardware brightness register at cfg[0x75] for Self-define
      speedHw: 2,
      colorful: false,
      colorSlot: 0,
      gameGroup: 0,
      debounce: 0,
      winLock: false,
      sleepHw: 10, // 300s default
      wheelMode: 0,
      lastRgbTabKey: null,
      inPerKeyMode: false,
      perKeyFollowupTimer: null,
      rgbTabFollowupTimer: null,
    };

    return {
      id: isWireless ? 'aula-f99-wireless' : 'aula-f99',
      name: isWireless ? 'AULA F99 (2.4GHz Wireless)' : 'AULA F99 (Wired USB)',
      filters: [
        {
          vendorId: cfg.vendorId,
          productId: cfg.productId,
          usagePage: cfg.usagePage,
          usage: cfg.usage,
        },
      ],
      reportId: cfg.reportId,
      packetSize: cfg.packetSize,
      transport: isWireless ? 'output' : 'feature',
      waitAck: isWireless,
      ackTimeoutMs: isWireless ? 500 : 0,
      packetDelayMs: 15,

      capabilities: {
        rgbModes: [
          'static', 'breathing', 'rainbow', 'wave', 'reactive', 'ripple',
          'raindrops', 'twinkle', 'snake', 'cycle', 'fade', 'reaction',
          'sine', 'scan', 'windmill', 'waterfall', 'blossom', 'storm',
          'custom', 'off',
        ],
        perKeyRgb: true,
        underglow: false,
        brightness: [0, 100],
        speed: [0.2, 3.0],
      },

      match(device) {
        if (!device) return false;
        if (device.vendorId !== cfg.vendorId || device.productId !== cfg.productId) {
          return false;
        }
        if (Array.isArray(device.collections) && device.collections.length > 0) {
          return device.collections.some(
            (c) => c.usagePage === cfg.usagePage && (c.usage === undefined || c.usage === cfg.usage)
          );
        }
        return true;
      },

      async init(ctx) {
        lastState.lastRgbTabKey = null;
        lastState.inPerKeyMode = false;
        clearTimeout(lastState.perKeyFollowupTimer);
        clearTimeout(lastState.rgbTabFollowupTimer);

        if (isWireless) {
          // 1. Check online status (cmd 0x07, OemDrv.exe @ 0x487B0B)
          const onlinePkts = frame(cmdMap.GET_ONLINE, 0x00, new Uint8Array(0));
          await ctx.sendRaw(onlinePkts[0], { label: 'AULA F99 GetOnline (0x07)', waitAck: true, ackTimeoutMs: 400 });
          // 2. Read 6-byte device password / model ID (cmd 0x05, OemDrv.exe @ 0x40BDB1)
          const psdPkts = frame(cmdMap.GET_PASSWORD, 0x00, new Uint8Array(0));
          await ctx.sendRaw(psdPkts[0], { label: 'AULA F99 GetPassword (0x05)', waitAck: true, ackTimeoutMs: 400 });
          // 3. Read current 128-byte LED config from keyboard (cmd 0x44, OemDrv.exe @ 0x4878D1)
          const ledPkts = frame(cmdMap.GET_LED, 0x00, new Uint8Array(0));
          await ctx.sendRaw(ledPkts[0], { label: 'AULA F99 GetLED (0x44)', waitAck: false, packetDelayMs: 350 });
        } else {
          // Wired handshake: GetPassword (cmd 0x82, sub 0x01, len 6)
          const pkts = frame(cmdMap.GET_PASSWORD, 0x01, new Uint8Array(6));
          for (let i = 0; i < pkts.length; i++) {
            await ctx.sendRaw(pkts[i], { label: 'AULA F99 Handshake (GetPassword)' });
          }
        }
      },

      encodeRgb(state, ctx) {
        const s = state || {};
        // Keep keyboard in hw=19 Live RAM mode when a Dynamic mode is active!
        if (driverUiState.activeDynamicId) {
          if (driverUiState.activeDynamicId === 'dyn-flash') {
            const rgb = parseColor(s.primaryColor || s.color || '#00e5ff', ctx);
            const scale = clamp((s.brightness !== undefined ? s.brightness : 100) / 100, 0, 1);
            return frame(
              cmdMap.SET_REAL_DATA,
              0x02,
              new Uint8Array([
                Math.round(rgb[0] * scale),
                Math.round(rgb[1] * scale),
                Math.round(rgb[2] * scale),
              ])
            );
          }
          // Animated dynamic modes (Pulse / Wave / Audio EQ) read live state on every tick
          return [];
        }
        // Map Lory wave direction to native directional AULA F99 Pro hardware effects:
        // ltr -> Neon_stream (10), rtl -> Colorful_waterfall (15), diagonal -> Rotating_windmill (14), radial -> Blossoming (16)
        const WAVE_DIR_TO_IDX = { ltr: 10, rtl: 15, diagonal: 14, radial: 16 };
        let mode;
        if (driverUiState.hardwareModeIdx !== null && s.mode !== 'custom' && s.mode !== 'off') {
          mode = LED_MODES[driverUiState.hardwareModeIdx] || resolveMode(s.mode);
        } else if (s.mode === 'wave' && s.direction && s.direction in WAVE_DIR_TO_IDX) {
          mode = LED_MODES[WAVE_DIR_TO_IDX[s.direction]];
        } else {
          mode = resolveMode(s.mode);
        }
        const primaryRgb = parseColor(s.primaryColor || s.color || '#00e5ff', ctx);
        const secondaryRgb = s.secondaryColor ? parseColor(s.secondaryColor, ctx) : null;
        const lightHw = brightnessToHw(s.brightness);
        const speedHw = speedToHw(s.speed);
        const colorful =
          s.colorful !== undefined
            ? Boolean(s.colorful)
            : !mode.supportsColor || driverUiState.colorfulMode;

        const prevModeIdx = lastState.mode ? lastState.mode.idx : -1;
        const prevLight = lastState.lightHw;
        const prevSpeed = lastState.speedHw;
        const prevSlot = lastState.colorSlot;
        const nextSlot = colorful ? 7 : 0;

        lastState.mode = mode;
        lastState.lightHw = lightHw;
        lastState.speedHw = speedHw;
        lastState.colorful = colorful;
        lastState.colorSlot = nextSlot;
        lastState.inPerKeyMode = mode.idx === GAOSHOU_INDEX;
        clearTimeout(lastState.perKeyFollowupTimer);

        const tabKey = `${primaryRgb.join(',')}|${secondaryRgb ? secondaryRgb.join(',') : ''}`;
        const needTab = mode.supportsColor && !colorful && tabKey !== lastState.lastRgbTabKey;
        const needCfg =
          prevModeIdx !== mode.idx ||
          prevLight !== lightHw ||
          prevSpeed !== speedHw ||
          prevSlot !== nextSlot;

        // If only the color changed (same mode/brightness/speed/slot), send ONLY SetLedRgbTab
        if (needTab && !needCfg) {
          lastState.lastRgbTabKey = tabKey;
          return frame(cmdMap.SET_LED_RGB_TAB, 0x00, buildRgbTabPayload(primaryRgb, secondaryRgb, mode.idx));
        }

        // Otherwise send SetLED first; if color table also needs updating, schedule it after MCU flash commit
        clearTimeout(lastState.rgbTabFollowupTimer);
        if (needTab) {
          const delayMs = isWireless ? 650 : 120;
          lastState.rgbTabFollowupTimer = setTimeout(function () {
            if (typeof globalThis !== 'undefined' && globalThis.Lory && globalThis.Lory.hid) {
              globalThis.Lory.hid.syncRgb();
            }
          }, delayMs);
        }

        return frame(cmdMap.SET_LED, 0x00, buildLedCfgPayload(lastState));
      },

      encodePerKey(customMap, ctx) {
        if (driverUiState.activeDynamicId) {
          driverUiState.activeDynamicId = null;
        }
        const liveState =
          typeof globalThis !== 'undefined' &&
          globalThis.Lory &&
          globalThis.Lory.rgb &&
          typeof globalThis.Lory.rgb.get === 'function'
            ? globalThis.Lory.rgb.get()
            : null;
        const brightnessPct = liveState && typeof liveState.brightness === 'number' ? liveState.brightness : 100;
        const nextPerKeyLightHw = clamp(Math.round((clamp(brightnessPct, 0, 100) / 100) * 9), 0, 9);
        const perKeyBuf = buildPerKeyPayload(customMap, ctx, getActiveLedLookup(ctx), 100);
        const enteringPerKey = !lastState.inPerKeyMode;
        const brightnessChanged = nextPerKeyLightHw !== lastState.perKeyLightHw;

        lastState.mode = LED_MODES[GAOSHOU_INDEX]; // Self-define (hw=21)
        lastState.lightHw = brightnessToHw(brightnessPct);
        lastState.perKeyLightHw = nextPerKeyLightHw;
        lastState.inPerKeyMode = true;

        // Match OemDrv.exe @ 0x48F5E5: SetLED (0x04) must commit to Flash (~100ms+) BEFORE SetGame (0x02).
        if (enteringPerKey) {
          clearTimeout(lastState.perKeyFollowupTimer);
          const delayMs = isWireless ? 700 : 150;
          lastState.perKeyFollowupTimer = setTimeout(function () {
            if (typeof globalThis !== 'undefined' && globalThis.Lory && globalThis.Lory.hid) {
              globalThis.Lory.hid.syncPerKey();
            }
          }, delayMs);
          return frame(cmdMap.SET_LED, 0x00, buildLedCfgPayload(lastState));
        }

        // Brightness slider changed in Per-Key Paint -> send SetLED (0x04) updating cfg[0x75] (0x00..0x09)
        if (brightnessChanged) {
          return frame(cmdMap.SET_LED, 0x00, buildLedCfgPayload(lastState));
        }

        // Key painted / cleared -> send full-color 384B planar RGB via SetGame (cmd 0x02 wireless / 0x06 wired)
        return frame(cmdMap.SET_GAME_RGB, lastState.gameGroup, perKeyBuf);
      },

      decodeInput(reportId, dataView) {
        if (!dataView || dataView.byteLength < 4) {
          return { reportId, rawLength: dataView ? dataView.byteLength : 0 };
        }
        const bytes = new Uint8Array(dataView.buffer, dataView.byteOffset, dataView.byteLength);
        const cmd = bytes[0];

        if (reportId === USB_WIRELESS.reportId && bytes.length >= 19) {
          let sum = reportId;
          for (let i = 0; i < 18; i++) sum = (sum + bytes[i]) & 0xff;
          const checksumOk = sum === bytes[18];
          const totalPackets = bytes[1] & 0x7f;
          const packetIndex = bytes[2];
          const sub = (bytes[3] >> 4) & 0x0f;
          const len = bytes[3] & 0x0f;
          const payload = bytes.slice(4, 4 + Math.min(len, 14));
          const res = { reportId, cmd, sub, totalPackets, packetIndex, length: len, checksumOk, payload };

          // GetOnline (cmd 0x07): payload[0] = 1 (online/awake) | 0 (asleep)
          if (cmd === CMD_WIRELESS.GET_ONLINE && payload.length >= 1) {
            const online = payload[0] !== 0;
            res.online = online;
            driverUiState.telemetry.online = online;
            // Some 3632 firmware revisions include battery % in payload[1] and charging flag in payload[2]
            if (payload.length >= 2 && payload[1] > 0 && payload[1] <= 100) {
              driverUiState.telemetry.battery = payload[1];
              res.battery = payload[1];
            }
            if (payload.length >= 3) {
              driverUiState.telemetry.charging = payload[2] !== 0;
              res.charging = payload[2] !== 0;
            }
            notifyTelemetry();
          }

          // GetPassword (cmd 0x05 wireless or 0x82): 6-byte device model ID
          if ((cmd === CMD_WIRELESS.GET_PASSWORD || cmd === CMD_WIRED.GET_PASSWORD) && payload.length >= 6) {
            const hex = Array.from(payload.slice(0, 6))
              .map((b) => b.toString(16).padStart(2, '0'))
              .join('');
            res.passwordHex = hex;
            res.model = KNOWN_PASSWORDS[hex] || 'Unknown AULA G5KB';
            if (hex === '030000000158') detectedIsPro = true;
            else if (hex === '0300000000a4' || hex === '03000000009a') detectedIsPro = false;
            driverUiState.telemetry.passwordHex = hex;
            driverUiState.telemetry.model = res.model;
            notifyTelemetry();
          }

          // Unsolicited wake notification (cmd 0x0A, payload[0] = 1 from Watcher_Thread_3632 @ 0x40BD4E)
          if (cmd === CMD_WIRELESS.SET_ON_BOARD && payload.length >= 1 && payload[0] === 1) {
            res.event = 'wake';
            driverUiState.telemetry.online = true;
            notifyTelemetry();
          }

          // Multi-packet GetLED (cmd 0x44) reassembly -> 128-byte live device config
          if (cmd === CMD_WIRELESS.GET_LED && totalPackets > 0) {
            if (!lastState._rxLedBuf || packetIndex === 0) {
              lastState._rxLedBuf = new Uint8Array(LED_CFG_SIZE);
              lastState._rxLedCount = 0;
            }
            const dstOff = packetIndex * USB_WIRELESS.maxChunkSize;
            const copyLen = Math.min(payload.length, LED_CFG_SIZE - dstOff);
            if (copyLen > 0) {
              lastState._rxLedBuf.set(payload.subarray(0, copyLen), dstOff);
              lastState._rxLedCount++;
            }
            if (packetIndex + 1 >= totalPackets) {
              const parsed = parseLedCfgPayload(lastState._rxLedBuf);
              if (parsed && parsed.valid) {
                res.ledConfig = {
                  mode: parsed.mode.name,
                  hw: parsed.hw,
                  brightness: parsed.brightness,
                  speed: parsed.speed,
                  colorful: parsed.colorful,
                  sleepSec: parsed.sleepSec,
                  winLock: parsed.winLock,
                  debounce: parsed.debounce,
                };
                lastState.mode = parsed.mode;
                lastState.lightHw = parsed.lightHw;
                lastState.perKeyLightHw = parsed.perKeyLightHw;
                lastState.speedHw = parsed.speedHw;
                lastState.colorful = parsed.colorful;
                lastState.colorSlot = parsed.colorSlot;
                lastState.debounce = parsed.debounce;
                lastState.winLock = parsed.winLock;
                lastState.sleepHw = Math.round(parsed.sleepSec / 30);
                lastState.wheelMode = parsed.wheelMode;
                driverUiState.colorfulMode = parsed.colorful;
                driverUiState.telemetry.online = true;
                driverUiState.telemetry.hwMode = parsed.mode.name.replace(/_/g, ' ');
                driverUiState.telemetry.hwLight = parsed.brightness;
                driverUiState.telemetry.hwSpeed = parsed.speed;
                driverUiState.telemetry.sleepSec = parsed.sleepSec;
                driverUiState.telemetry.winLock = parsed.winLock;
                driverUiState.telemetry.debounce = parsed.debounce;
                driverUiState.telemetry.wheelMode = parsed.wheelMode;
                notifyTelemetry();
              }
            }
          }

          return res;
        }

        const sub = bytes[1];
        const totalPackets = bytes[3];
        const packetIndex = bytes[4];
        const len = bytes[5] | ((bytes[6] || 0) << 8);
        const payload = bytes.slice(7, 7 + Math.min(len, bytes.length - 7));
        const result = { reportId, cmd, sub, totalPackets, packetIndex, length: len, payload };

        if (cmd === CMD_WIRED.GET_PASSWORD && payload.length >= 6) {
          const hex = Array.from(payload.slice(0, 6))
            .map((b) => b.toString(16).padStart(2, '0'))
            .join('');
          result.passwordHex = hex;
          result.model = KNOWN_PASSWORDS[hex] || 'Unknown AULA G5KB';
          if (hex === '030000000158') detectedIsPro = true;
          else if (hex === '0300000000a4' || hex === '03000000009a') detectedIsPro = false;
          driverUiState.telemetry.passwordHex = hex;
          driverUiState.telemetry.model = result.model;
          driverUiState.telemetry.online = true;
          notifyTelemetry();
        }
        return result;
      },

      async sendCustom(command, payload, ctx) {
        const p = payload || {};
        const sendPackets = async (pkts, label) => {
          let lastRes;
          for (let i = 0; i < pkts.length; i++) {
            lastRes = await ctx.sendRaw(pkts[i], { label });
          }
          return lastRes;
        };

        switch (command) {
          case 'getPassword': {
            const pkts = isWireless
              ? frame(cmdMap.GET_PASSWORD, 0x00, new Uint8Array(0))
              : frame(cmdMap.GET_PASSWORD, 0x01, new Uint8Array(6));
            return sendPackets(pkts, 'Get Device Password');
          }
          case 'getOnline': {
            if (!isWireless) return true;
            return sendPackets(frame(cmdMap.GET_ONLINE, 0x00, new Uint8Array(0)), 'Get Online Status');
          }
          case 'readLedConfig': {
            if (!isWireless) return true;
            return ctx.sendRaw(frame(cmdMap.GET_LED, 0x00, new Uint8Array(0))[0], {
              label: 'Read LED Config (0x44)',
              waitAck: false,
              packetDelayMs: 350,
            });
          }
          case 'readStatus': {
            if (isWireless) {
              await ctx.sendRaw(frame(cmdMap.GET_ONLINE, 0x00, new Uint8Array(0))[0], {
                label: 'Get Online Status (0x07)',
                waitAck: true,
                ackTimeoutMs: 400,
              });
              await ctx.sendRaw(frame(cmdMap.GET_PASSWORD, 0x00, new Uint8Array(0))[0], {
                label: 'Get Password (0x05)',
                waitAck: true,
                ackTimeoutMs: 400,
              });
              await ctx.sendRaw(frame(cmdMap.GET_LED, 0x00, new Uint8Array(0))[0], {
                label: 'Read LED Config (0x44)',
                waitAck: false,
                packetDelayMs: 350,
              });
              return driverUiState.telemetry;
            }
            await sendPackets(frame(cmdMap.GET_PASSWORD, 0x01, new Uint8Array(6)), 'Get Device Password');
            return driverUiState.telemetry;
          }
          case 'setHardwareMode': {
            const mode = resolveMode(p.hw !== undefined ? p.hw : p.mode);
            lastState.mode = mode;
            if (p.brightness !== undefined) lastState.lightHw = clamp(p.brightness, 0, 4);
            if (p.speed !== undefined) lastState.speedHw = clamp(p.speed, 0, 4);
            if (p.colorful !== undefined) lastState.colorful = Boolean(p.colorful);
            lastState.colorSlot = lastState.colorful || !mode.supportsColor ? 7 : 0;
            const pkts = [...frame(cmdMap.SET_LED, 0x00, buildLedCfgPayload(lastState))];
            if (p.color && mode.supportsColor && !lastState.colorful) {
              const rgb = parseColor(p.color, ctx);
              pkts.push(...frame(cmdMap.SET_LED_RGB_TAB, 0x00, buildRgbTabPayload(rgb, null, mode.idx)));
            }
            return sendPackets(pkts, `Set Hardware Mode (${mode.name})`);
          }
          case 'setDebounce': {
            // Accepts 1..5 (Stage) or 0..4 (raw): cfg[0x03] = 0..4 (verified via live GetLED diff)
            const raw = p.stage !== undefined ? Number(p.stage) - 1 : Number(p.raw !== undefined ? p.raw : p.ms || 1);
            lastState.debounce = clamp(raw, 0, 4);
            return sendPackets(frame(cmdMap.SET_LED, 0x00, buildLedCfgPayload(lastState)), `Set Debounce (Stage ${lastState.debounce + 1})`);
          }
          case 'setTapSensitivity': {
            // cfg[0x16]: 0 = Tap OFF, 1..255 = Tap ON + sensitivity (verified via live GetLED diff)
            lastState.tapSensitivity = p.enabled === false ? 0 : clamp(Number(p.sensitivity !== undefined ? p.sensitivity : 100), 0, 255);
            return sendPackets(frame(cmdMap.SET_LED, 0x00, buildLedCfgPayload(lastState)), `Set Tap (${lastState.tapSensitivity || 'OFF'})`);
          }
          case 'setSleepTime': {
            const sec = Number(p.seconds !== undefined ? p.seconds : 300);
            const nearest = SLEEP_PRESETS_SEC.reduce((a, b) =>
              Math.abs(b - sec) < Math.abs(a - sec) ? b : a
            );
            lastState.sleepHw = nearest === 0 ? 0 : Math.round(nearest / 30);
            return sendPackets(frame(cmdMap.SET_LED, 0x00, buildLedCfgPayload(lastState)), `Set Sleep (${nearest}s)`);
          }
          case 'setWinLock': {
            lastState.winLock = Boolean(p.enabled);
            return sendPackets(frame(cmdMap.SET_LED, 0x00, buildLedCfgPayload(lastState)), 'Set WinLock');
          }
          case 'setWheelMode': {
            lastState.wheelMode = clamp(Number(p.mode || 0), 0, 255);
            return sendPackets(frame(cmdMap.SET_LED, 0x00, buildLedCfgPayload(lastState)), 'Set F99 Pro Wheel Mode');
          }
          case 'enterLiveMode': {
            // Verified on live AULA F99 Pro: hw=19 pauses onboard animation so cmd 0x88 sub=2 drives LEDs directly.
            // Reset lastState.mode & lastRgbTabKey so any exit/color/mode change is guaranteed to send SetLED and leave hw=19!
            const liveCfg = buildLedCfgPayload(lastState);
            liveCfg[0x09] = 0;  // not Self-define
            liveCfg[0x0a] = 19; // hw=19 = Real-Time / External LED mode
            lastState.mode = null;
            lastState.lastRgbTabKey = null;
            lastState.inPerKeyMode = false;
            await sendPackets(frame(cmdMap.SET_LED, 0x00, liveCfg), 'Enter Live Stream Mode (hw=19)');
            await new Promise((r) => setTimeout(r, isWireless ? 200 : 80));
            return true;
          }
          case 'streamRgbColor': {
            // Real-time whole-keyboard RGB (OemDrv.exe @ 0x482076: cmd=0x88, sub=2, len=3, no ACK)
            const rgb = parseColor(p.color || p.rgb || '#00e5ff', ctx);
            const pkts = frame(cmdMap.SET_REAL_DATA, 0x02, new Uint8Array([rgb[0], rgb[1], rgb[2]]));
            let lastRes;
            for (let i = 0; i < pkts.length; i++) {
              lastRes = await ctx.sendRaw(pkts[i], {
                label: 'RealTime RGB Color (0x88 sub=2)',
                waitAck: false,
                packetDelayMs: 0,
              });
            }
            return lastRes;
          }
          case 'streamSparseKeys': {
            // Verified multi-color sparse RAM stream (OemDrv.exe @ 0x4821B0..0x48248A: cmd=0x88, sub=1, <= 200 bytes)
            // Accepts either:
            //   { color, keys: [...] }
            //   { groups: [{ color, keys: [...] }, ...] }
            //   { colors: { KeyW: '#00ffff', ... } }
            const lookup = getActiveLedLookup(ctx);
            const packed = packMultiColorSub1(p, ctx, lookup);
            if (!packed) {
              const blackPkts = frame(cmdMap.SET_REAL_DATA, 0x02, new Uint8Array([0, 0, 0]));
              return ctx.sendRaw(blackPkts[0], {
                label: 'RealTime Clear (0x88 sub=2)',
                waitAck: false,
                packetDelayMs: 0,
              });
            }
            const pkts = frame(cmdMap.SET_REAL_DATA, 0x01, packed.buf);
            let lastRes;
            for (let i = 0; i < pkts.length; i++) {
              lastRes = await ctx.sendRaw(pkts[i], {
                label: `RealTime Multi-Color (${packed.groupCount} grp, ${packed.keyCount} keys)`,
                waitAck: false,
                packetDelayMs: 0,
              });
              if (isWireless && i + 1 < pkts.length) await rfSleep(4);
            }
            return lastRes;
          }
          case 'streamRgbFrame': {
            const lookup = getActiveLedLookup(ctx);
            const map = p.colors || p.customMap || p;
            // On 2.4GHz wireless, sub=0 is ignored by firmware; pack into multi-color sub=1 (<= 200 bytes)!
            if (isWireless) {
              const packed = packMultiColorSub1({ colors: map }, ctx, lookup);
              if (!packed) {
                const blackPkts = frame(cmdMap.SET_REAL_DATA, 0x02, new Uint8Array([0, 0, 0]));
                return ctx.sendRaw(blackPkts[0], {
                  label: 'RealTime Clear (0x88 sub=2)',
                  waitAck: false,
                  packetDelayMs: 0,
                });
              }
              const pkts = frame(cmdMap.SET_REAL_DATA, 0x01, packed.buf);
              let lastRes;
              for (let i = 0; i < pkts.length; i++) {
                lastRes = await ctx.sendRaw(pkts[i], {
                  label: `RealTime Frame sub=1 (${packed.groupCount} grp, ${packed.keyCount} keys)`,
                  waitAck: false,
                  packetDelayMs: 0,
                });
                if (i + 1 < pkts.length) await rfSleep(4);
              }
              return lastRes;
            }
            // Wired full interleaved matrix (OemDrv.exe SetRealData @ 0x482765: cmd=0x88, sub=0)
            const buf = new Uint8Array(MATRIX_LEN * 3);
            if (map && typeof map === 'object') {
              const entries = Object.entries(map);
              for (let i = 0; i < entries.length; i++) {
                const key = entries[i][0];
                let ledIdx = lookup[key];
                if (ledIdx === undefined && typeof key === 'string') ledIdx = lookup[key.toLowerCase()];
                if (ledIdx === undefined && /^\d+$/.test(String(key))) ledIdx = parseInt(String(key), 10);
                if (ledIdx !== undefined && ledIdx >= 0 && ledIdx < MATRIX_LEN) {
                  const rgb = parseColor(entries[i][1], ctx);
                  buf[ledIdx * 3 + 0] = rgb[0];
                  buf[ledIdx * 3 + 1] = rgb[1];
                  buf[ledIdx * 3 + 2] = rgb[2];
                }
              }
            }
            const pkts = frame(cmdMap.SET_REAL_DATA, 0x00, buf);
            let lastRes;
            for (let i = 0; i < pkts.length; i++) {
              lastRes = await ctx.sendRaw(pkts[i], {
                label: 'RealTime Per-Key Frame (0x88)',
                waitAck: false,
                packetDelayMs: 10,
              });
            }
            return lastRes;
          }
          case 'factoryReset': {
            return sendPackets(frame(cmdMap.RESET_DEVICE, 0x00, new Uint8Array([0x00])), 'Factory Reset');
          }
          default:
            throw new Error(`Unsupported AULA F99 custom command: ${command}`);
        }
      },
    };
  }

  const WIRED_DRIVER = createDriverSpec(false);
  const WIRELESS_DRIVER = createDriverSpec(true);

  // ---------------------------------------------------------------------------
  // 5. Driver-Scoped UI Adaptation (zero DOM/state impact until an AULA driver is active)
  // ---------------------------------------------------------------------------

  const AULA_DRIVER_IDS = new Set(['aula-f99', 'aula-f99-wireless']);
  let uiBound = false;

  function isAulaDriverActive(Lory) {
    const active = Lory && Lory.drivers && Lory.drivers.getActive && Lory.drivers.getActive();
    return Boolean(active && AULA_DRIVER_IDS.has(active.id));
  }

  function installDriverUi(Lory) {
    if (uiBound || typeof document === 'undefined') return;
    uiBound = true;

    let rainbowWrap = null;
    let rainbowCheckbox = null;
    let aulaModeHeader = null;
    let aulaModeStrip = null;
    let aulaDynamicStrip = null;
    let aulaAudioPatternBar = null;
    let aulaKnobStyle = null;
    let telemetryBar = null;
    let dynamicTimer = null;
    let dynamicWorker = null;
    let dynamicWorkerUrl = null;
    let dynamicAudioCtx = null;
    let dynamicAudioStream = null;
    let listenersAttached = false;
    let activeAudioPattern = 'eq'; // 'eq' (audiobar.txt) | 'bloom' (flower.txt) | 'synth' (happy.txt) | 'stream' (stream_h.txt)
    let audioIntensity = 1.0;      // 0.3..2.0 sensitivity multiplier over 10-second rolling peak window

    function startDynamicTicker(intervalMs, fn) {
      // Inline Web Worker timer avoids Chromium's 1000ms background-tab throttling when user switches to a music tab
      try {
        if (typeof Worker !== 'undefined' && typeof Blob !== 'undefined' && typeof URL !== 'undefined') {
          const blob = new Blob([`setInterval(() => postMessage(0), ${Math.max(20, intervalMs)});`], {
            type: 'application/javascript',
          });
          dynamicWorkerUrl = URL.createObjectURL(blob);
          dynamicWorker = new Worker(dynamicWorkerUrl);
          dynamicWorker.onmessage = fn;
          return;
        }
      } catch (_) {}
      dynamicTimer = setInterval(fn, intervalMs);
    }

    // 13-column x 3..6-row audio EQ layout from AULA/F99/Dev/kb/F99Pro/ET/audiobar.txt (bottom -> top)
    const AUDIOBAR_COLUMNS = [
      [['ControlLeft', 'MetaLeft'], ['ShiftLeft'], ['CapsLock'], ['Tab'], ['Backquote', 'Digit1'], ['Escape']],
      [['AltLeft'], ['KeyZ', 'KeyX'], ['KeyA', 'KeyS'], ['KeyQ', 'KeyW'], ['Digit2', 'Digit3'], ['F1', 'F2']],
      [['KeyC', 'KeyV'], ['KeyD', 'KeyF'], ['KeyE', 'KeyR'], ['Digit4', 'Digit5'], ['F3', 'F4']],
      [['Space'], ['KeyB'], ['KeyG', 'KeyH'], ['KeyT', 'KeyY'], ['Digit6', 'Digit7'], ['F5', 'F6']],
      [['KeyN', 'KeyM'], ['KeyJ', 'KeyK'], ['KeyU', 'KeyI'], ['Digit8', 'Digit9'], ['F7']],
      [['AltRight'], ['Comma', 'Period'], ['KeyL'], ['KeyO'], ['Digit0'], ['F8']],
      [['Fn'], ['Slash'], ['Semicolon', 'Quote'], ['KeyP', 'BracketLeft'], ['Minus', 'Equal'], ['F9', 'F10']],
      [['ArrowLeft', 'ControlRight'], ['ShiftRight'], ['Enter'], ['BracketRight', 'Backslash'], ['Backspace'], ['F11', 'F12']],
      [['ArrowDown'], ['ArrowUp'], ['PageDown'], ['PageUp'], ['Home'], ['Delete']],
      [['ArrowRight'], ['Numpad1'], ['Numpad4'], ['Numpad7'], ['NumLock'], ['ScrollLock']],
      [['Numpad0'], ['Numpad2'], ['Numpad5'], ['Numpad8'], ['NumpadDivide'], ['LaunchApp2']],
      [['NumpadDecimal'], ['Numpad3'], ['Numpad6'], ['Numpad9'], ['NumpadMultiply']],
      [['NumpadEnter'], ['NumpadAdd'], ['NumpadSubtract']],
    ];

    // 10 concentric center-outward rings from F99Pro/ET/flower.txt (Mid-centered Bloom)
    const FLOWER_RINGS = [
      ['KeyO'],
      ['Digit9', 'Digit0', 'KeyI', 'KeyK', 'KeyL', 'KeyP'],
      ['F8', 'Digit8', 'KeyU', 'KeyJ', 'KeyM', 'Comma', 'Period', 'Semicolon', 'BracketLeft', 'Minus'],
      ['F7', 'Digit7', 'KeyY', 'KeyH', 'KeyN', 'Slash', 'Quote', 'BracketRight', 'Equal', 'F9'],
      ['F6', 'Digit6', 'KeyT', 'KeyG', 'KeyB', 'AltRight'],
      ['F5', 'Digit5', 'KeyR', 'KeyF', 'KeyV', 'Space', 'Fn', 'ShiftRight', 'Enter', 'Backslash', 'Backspace', 'F10', 'F11'],
      ['F4', 'Digit4', 'KeyE', 'KeyD', 'KeyC', 'ArrowLeft', 'ArrowUp', 'PageDown', 'PageUp', 'Home', 'F12'],
      ['F3', 'Digit3', 'KeyW', 'KeyS', 'KeyX', 'ArrowDown', 'ArrowRight', 'Numpad1', 'Numpad4', 'Numpad7', 'NumLock', 'Delete', 'Numpad5', 'Numpad8'],
      ['F2', 'Digit2', 'KeyQ', 'KeyA', 'KeyZ', 'AltLeft', 'Numpad0', 'Numpad2', 'Numpad6', 'Numpad9', 'NumpadDivide', 'ScrollLock', 'Numpad3', 'NumpadMultiply'],
      ['F1', 'Digit1', 'Escape', 'Backquote', 'Tab', 'CapsLock', 'ShiftLeft', 'ControlLeft', 'MetaLeft', 'NumpadDecimal', 'NumpadEnter', 'NumpadAdd', 'NumpadSubtract', 'LaunchApp2'],
    ];

    // 3 angled synthesizer zones from F99Pro/ET/happy.txt (Left diagonal, Center upward, Right diagonal)
    const HAPPY_ZONES = [
      [
        ['ControlLeft', 'MetaLeft', 'AltLeft'],
        ['ShiftLeft', 'AltLeft'],
        ['CapsLock', 'KeyZ'],
        ['Tab', 'KeyA', 'KeyX'],
        ['Backquote', 'Digit1', 'KeyQ', 'KeyS', 'KeyC'],
        ['Escape', 'Digit2', 'KeyW', 'KeyD', 'KeyV'],
        ['F1', 'Digit3', 'KeyE', 'KeyF', 'KeyB'],
      ],
      [
        ['Space', 'AltRight', 'Fn'],
        ['KeyV', 'KeyB', 'KeyN', 'KeyM', 'Comma', 'Period', 'Slash'],
        ['KeyG', 'KeyH', 'KeyJ', 'KeyK', 'KeyL', 'Semicolon'],
        ['KeyY', 'KeyU', 'KeyI', 'KeyO'],
        ['Digit7', 'Digit8', 'Digit9'],
        ['F6', 'F7'],
      ],
      [
        ['Numpad0', 'NumpadDecimal', 'NumpadEnter'],
        ['Numpad2', 'Numpad3', 'Numpad6', 'NumpadAdd'],
        ['NumpadSubtract', 'Numpad9', 'Numpad5', 'Numpad1', 'ArrowRight'],
        ['NumpadMultiply', 'Numpad8', 'Numpad4', 'ArrowDown'],
        ['NumpadDivide', 'Numpad7', 'PageDown', 'ArrowUp', 'ArrowLeft'],
      ],
    ];

    // 18 horizontal slices left -> right from F99Pro/ET/stream_h.txt
    const STREAM_H_COLS = [
      ['Escape', 'Backquote', 'Tab', 'CapsLock', 'ShiftLeft', 'ControlLeft', 'MetaLeft'],
      ['Digit1', 'KeyQ', 'KeyA', 'KeyZ', 'AltLeft'],
      ['F1', 'Digit2', 'KeyW', 'KeyS', 'KeyX'],
      ['F2', 'Digit3', 'KeyE', 'KeyD', 'KeyC'],
      ['F3', 'Digit4', 'KeyR', 'KeyF', 'KeyV'],
      ['F4', 'Digit5', 'KeyT', 'KeyG', 'KeyB', 'Space'],
      ['Digit6', 'KeyY', 'KeyH', 'KeyN'],
      ['F5', 'Digit7', 'KeyU', 'KeyJ', 'KeyM'],
      ['F6', 'Digit8', 'KeyI', 'KeyK', 'Comma'],
      ['F7', 'Digit9', 'KeyO', 'KeyL', 'Period', 'AltRight'],
      ['F8', 'Digit0', 'KeyP', 'Semicolon', 'Slash', 'Fn'],
      ['F9', 'Minus', 'BracketLeft', 'Quote', 'F10', 'Equal', 'BracketRight'],
      ['F11', 'F12', 'Backspace', 'Backslash', 'Enter', 'ShiftRight', 'ArrowLeft'],
      ['Delete', 'Home', 'PageUp', 'PageDown', 'ArrowUp', 'ArrowDown'],
      ['ScrollLock', 'NumLock', 'Numpad7', 'Numpad4', 'Numpad1', 'ArrowRight'],
      ['LaunchApp2', 'NumpadDivide', 'Numpad8', 'Numpad5', 'Numpad2', 'Numpad0'],
      ['NumpadMultiply', 'Numpad9', 'Numpad6', 'Numpad3', 'NumpadDecimal'],
      ['NumpadSubtract', 'NumpadAdd', 'NumpadEnter'],
    ];

    const AUDIO_PATTERNS = [
      { id: 'eq',     name: 'EQ Bars',      desc: '13-band vertical synthesizer bars (audiobar.txt)' },
      { id: 'bloom',  name: 'Center Bloom', desc: 'Mid-centered concentric audio rings (flower.txt)' },
      { id: 'moon',   name: 'Moon Ripples', desc: 'Traveling concentric beat waves radiating from center (Clouds follow the moon style)' },
      { id: 'synth',  name: 'Tri-Synth',    desc: '3-zone angled synthesizer waves (happy.txt)' },
      { id: 'stream', name: 'Audio Stream', desc: '18-column horizontal audio pulse stream (stream_h.txt)' },
    ];

    const AULA_DYNAMIC_MODES = [
      { id: 'dyn-pulse',     name: 'Live Pulse',   desc: 'Streams smooth real-time RGB via hw=19 + cmd 0x88 sub=2 (1 packet/frame)' },
      { id: 'dyn-wave',      name: 'Live Wave',    desc: 'Streams 7-band multi-color rainbow wave via hw=19 + cmd 0x88 sub=1' },
      { id: 'dyn-flash',     name: 'Live Color',   desc: 'Streams Backlight Color instantly via hw=19 + cmd 0x88 sub=2 (no flash write)' },
      { id: 'dyn-audio',     name: 'Mic Audio',    desc: 'Live microphone audio visualizer (switch pattern below: EQ / Bloom / Tri-Synth / Stream)' },
      { id: 'dyn-tab-audio', name: 'Tab Audio',    desc: 'Live tab/system audio visualizer (switch pattern below: EQ / Bloom / Tri-Synth / Stream)' },
      { id: 'dyn-stop',      name: 'Stop Dynamic', desc: 'Stop real-time streaming & restore onboard lighting' },
    ];

    function stopDynamicStream(restoreOnboard) {
      if (dynamicWorker) {
        try { dynamicWorker.terminate(); } catch (_) {}
        dynamicWorker = null;
      }
      if (dynamicWorkerUrl) {
        try { URL.revokeObjectURL(dynamicWorkerUrl); } catch (_) {}
        dynamicWorkerUrl = null;
      }
      if (dynamicTimer) {
        clearInterval(dynamicTimer);
        clearTimeout(dynamicTimer);
        dynamicTimer = null;
      }
      if (dynamicAudioStream) {
        try { dynamicAudioStream.getTracks().forEach((t) => t.stop()); } catch (_) {}
        dynamicAudioStream = null;
      }
      if (dynamicAudioCtx) {
        try { dynamicAudioCtx.close(); } catch (_) {}
        dynamicAudioCtx = null;
      }
      const wasActive = driverUiState.activeDynamicId !== null;
      driverUiState.activeDynamicId = null;
      syncDynamicCards();
      if (restoreOnboard && wasActive && Lory.hid && typeof Lory.hid.syncRgb === 'function') {
        Lory.hid.syncRgb();
      }
    }

    function hslToHex(h, s, l) {
      h = ((h % 360) + 360) % 360;
      const c = (1 - Math.abs(2 * l - 1)) * s;
      const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
      const m = l - c / 2;
      let r = 0, g = 0, b = 0;
      if (h < 60) { r = c; g = x; }
      else if (h < 120) { r = x; g = c; }
      else if (h < 180) { g = c; b = x; }
      else if (h < 240) { g = x; b = c; }
      else if (h < 300) { r = x; b = c; }
      else { r = c; b = x; }
      const toHex = (v) => clamp(Math.round((v + m) * 255), 0, 255).toString(16).padStart(2, '0');
      return '#' + toHex(r) + toHex(g) + toHex(b);
    }

    async function startDynamicMode(id) {
      if (id === 'dyn-stop') {
        stopDynamicStream(true);
        return;
      }
      stopDynamicStream(false);
      driverUiState.activeDynamicId = id;
      syncDynamicCards();
      const badge = document.getElementById('active-mode-badge');
      const meta = AULA_DYNAMIC_MODES.find((m) => m.id === id);
      if (badge && meta) badge.textContent = meta.name;

      if (id === 'dyn-flash') {
        await Lory.drivers.sendCustom('enterLiveMode', {});
        const snap = Lory.rgb && Lory.rgb.get ? Lory.rgb.get() : {};
        await Lory.drivers.sendCustom('streamRgbColor', { color: snap.primaryColor || '#00e5ff' });
        return;
      }

      if (id === 'dyn-pulse') {
        await Lory.drivers.sendCustom('enterLiveMode', {});
        let hue = 0;
        let busy = false;
        dynamicTimer = setInterval(async function () {
          if (busy || !isAulaDriverActive(Lory)) return;
          busy = true;
          try {
            const snap = Lory.rgb && Lory.rgb.get ? Lory.rgb.get() : {};
            const speed = snap.speed || 1.0;
            const light = clamp((snap.brightness !== undefined ? snap.brightness : 100) / 100, 0.05, 1) * 0.5;
            hue = (hue + 6 * speed) % 360;
            await Lory.drivers.sendCustom('streamRgbColor', { color: hslToHex(hue, 1, light) });
          } finally {
            busy = false;
          }
        }, 70);
        return;
      }

      if (id === 'dyn-wave') {
        await Lory.drivers.sendCustom('enterLiveMode', {});
        let phase = 0;
        let busy = false;
        const keys = AULA_F99_PRO_KEYS;
        const NUM_BANDS = 7; // 7 color groups * 4B + ~99 keys = ~127B (well under 200B sub=1 cap)
        startDynamicTicker(75, async function () {
          if (busy || driverUiState.activeDynamicId !== id || !isAulaDriverActive(Lory)) return;
          busy = true;
          try {
            const snap = Lory.rgb && Lory.rgb.get ? Lory.rgb.get() : {};
            const speed = snap.speed || 1.0;
            const light = clamp((snap.brightness !== undefined ? snap.brightness : 100) / 100, 0.05, 1) * 0.5;
            phase = (phase + 14 * speed) % 360;
            const groups = [];
            for (let b = 0; b < NUM_BANDS; b++) {
              groups.push({ color: hslToHex(phase + (b * 360) / NUM_BANDS, 1, light), keys: [] });
            }
            for (let i = 0; i < keys.length; i++) {
              const k = keys[i];
              const band = clamp(Math.floor((k.x / 19.5) * NUM_BANDS), 0, NUM_BANDS - 1);
              groups[band].keys.push(k.code);
            }
            await Lory.drivers.sendCustom('streamSparseKeys', { groups });
          } finally {
            busy = false;
          }
        });
        return;
      }

      if (id === 'dyn-audio' || id === 'dyn-tab-audio') {
        try {
          let stream;
          if (id === 'dyn-tab-audio') {
            stream = await navigator.mediaDevices.getDisplayMedia({
              video: true,
              audio: {
                echoCancellation: false,
                noiseSuppression: false,
                autoGainControl: false,
              },
              systemAudio: 'include',
            });
            const audioTracks = stream.getAudioTracks();
            if (!audioTracks.length) {
              stream.getTracks().forEach((t) => { try { t.stop(); } catch (_) {} });
              stopDynamicStream(false);
              if (badge) badge.textContent = 'No Audio Shared';
              return;
            }
            audioTracks[0].addEventListener('ended', function () {
              stopDynamicStream(true);
            });
          } else {
            // Keep autoGainControl enabled for microphones so normal voice/room levels aren't crushed to near-zero
            stream = await navigator.mediaDevices.getUserMedia({
              audio: {
                echoCancellation: false,
                noiseSuppression: false,
                autoGainControl: true,
              },
            });
          }
          await Lory.drivers.sendCustom('enterLiveMode', {});
          dynamicAudioStream = stream;
          const AudioCtx = window.AudioContext || window.webkitAudioContext;
          const actx = new AudioCtx();
          if (actx.state === 'suspended') await actx.resume();
          dynamicAudioCtx = actx;
          // Wrap audio tracks in an audio-only MediaStream & connect a 0-gain sink to actx.destination:
          // Chromium won't pull getDisplayMedia tab/system audio into AnalyserNode without a destination path!
          const audioOnlyStream = new MediaStream(stream.getAudioTracks());
          const src = actx.createMediaStreamSource(audioOnlyStream);
          const analyser = actx.createAnalyser();
          analyser.fftSize = 128;
          analyser.smoothingTimeConstant = 0.35; // Snappy release when music pauses
          const silentSink = actx.createGain();
          silentSink.gain.value = 0;
          src.connect(analyser);
          analyser.connect(silentSink);
          silentSink.connect(actx.destination);
          const freqData = new Uint8Array(analyser.frequencyBinCount);
          const timeData = new Uint8Array(analyser.fftSize);
          const prevTimeData = new Uint8Array(analyser.fftSize);
          const isMic = id === 'dyn-audio';
          const silenceDevThresh = isMic ? 1 : 2;
          const gateThresh = isMic ? 5 : 12;
          const minPeakFloor = isMic ? 18 : 40;
          // 10-second rolling peak history (~180 ticks x 55ms = 10s)
          const ROLLING_LEN = 180;
          const totalHistory = new Float32Array(ROLLING_LEN);
          const bandHistory = Array.from({ length: AUDIOBAR_COLUMNS.length }, () => new Float32Array(ROLLING_LEN));
          const moonWaves = []; // Active traveling concentric waves { ring: float, hue: number, energy: float }
          let prevBeatLevel = 0;
          let histPtr = 0;
          function pushAndScale(histBuf, val, minPeak) {
            histBuf[histPtr] = val;
            let max10s = minPeak;
            let min10s = val;
            for (let i = 0; i < ROLLING_LEN; i++) {
              const v = histBuf[i];
              if (v > max10s) max10s = v;
              if (v > 0 && v < min10s) min10s = v;
            }
            // Adaptive floor removes constant background loudness so beats actually bounce
            const floor = isMic ? Math.min(min10s * 0.5, max10s * 0.25) : Math.min(min10s * 0.75, max10s * 0.45);
            const span = Math.max(isMic ? 8 : 16, max10s - floor);
            const raw = clamp((val - floor) / span, 0, 1);
            // Punchy gamma scaled by user Intensity slider (default 1.0)
            const curved = Math.pow(raw, isMic ? 1.35 : 1.75) * audioIntensity;
            return clamp(curved, 0, 1);
          }
          // 6 vertical EQ row hues (bottom -> top): cyan, green, lime, yellow, orange, red
          const ROW_HUES = [185, 130, 85, 52, 25, 0];
          let hueShift = 0;
          let silentTicks = 0;
          let frozenTicks = 0;
          let clearedCount = 0;
          let busy = false;

          // Web Worker ticker (~18 FPS / 55ms cadence with 4ms inter-packet spacing — smooth & RF-safe)
          startDynamicTicker(55, async function () {
            if (busy || driverUiState.activeDynamicId !== id || !isAulaDriverActive(Lory)) return;
            busy = true;
            try {
              analyser.getByteTimeDomainData(timeData);
              let maxDev = 0;
              let identical = true;
              for (let i = 0; i < timeData.length; i++) {
                const dev = Math.abs(timeData[i] - 128);
                if (dev > maxDev) maxDev = dev;
                if (timeData[i] !== prevTimeData[i]) identical = false;
                prevTimeData[i] = timeData[i];
              }

              // Detect paused/silent audio: flat silence OR Chromium frozen capture buffer (tab audio only)
              if (maxDev < silenceDevThresh) {
                silentTicks++;
              } else {
                silentTicks = 0;
              }
              if (!isMic && identical) {
                frozenTicks++;
              } else {
                frozenTicks = 0;
              }

              const isSilent = silentTicks >= 2 || frozenTicks >= 3;
              if (isSilent) {
                // Send 2 blackout frames (1 packet each) to guarantee RF delivery, then stay idle until audio resumes
                if (clearedCount < 2) {
                  clearedCount++;
                  await Lory.drivers.sendCustom('streamRgbColor', { color: [0, 0, 0] });
                }
              } else {
                clearedCount = 0;
                analyser.getByteFrequencyData(freqData);
                const snap = Lory.rgb && Lory.rgb.get ? Lory.rgb.get() : {};
                const brightScale = clamp((snap.brightness !== undefined ? snap.brightness : 100) / 100, 0.1, 1);
                const baseRgb = parseColor(snap.primaryColor || '#00e5ff');
                hueShift = (hueShift + 2.5) % 360;

                const makeBandColor = (bandIdx, totalBands) => {
                  if (driverUiState.colorfulMode) {
                    const hue = (ROW_HUES[bandIdx % ROW_HUES.length] + hueShift * 0.4) % 360;
                    return hslToHex(hue, 1, 0.5 * brightScale);
                  }
                  const intensity = (0.28 + 0.72 * (bandIdx / Math.max(1, totalBands - 1))) * brightScale;
                  return [
                    Math.round(baseRgb[0] * intensity),
                    Math.round(baseRgb[1] * intensity),
                    Math.round(baseRgb[2] * intensity),
                  ];
                };

                const groups = [];
                histPtr = (histPtr + 1) % ROLLING_LEN;

                if (activeAudioPattern === 'moon') {
                  // Traveling concentric beat waves ("Clouds follow the moon" style on flower.txt rings)
                  let totalSum = 0;
                  for (let b = 0; b < 24 && b < freqData.length; b++) totalSum += freqData[b];
                  const avg = totalSum / 24;
                  const level = avg < gateThresh ? 0 : pushAndScale(totalHistory, avg, minPeakFloor);
                  // Spawn a new wave on beat rise (or steady pulse if no waves active)
                  if ((level > 0.25 && level - prevBeatLevel > 0.08) || (level > 0.15 && moonWaves.length === 0)) {
                    moonWaves.push({ ring: 0, hue: (hueShift + level * 140) % 360, energy: clamp(level, 0.35, 1) });
                    if (moonWaves.length > 4) moonWaves.shift();
                  }
                  prevBeatLevel = level;
                  // Advance existing waves outward and render up to 4 active wave rings (compact 3-5 RF packets!)
                  for (let w = moonWaves.length - 1; w >= 0; w--) {
                    const wave = moonWaves[w];
                    const rIdx = Math.floor(wave.ring);
                    if (rIdx >= FLOWER_RINGS.length) {
                      moonWaves.splice(w, 1);
                      continue;
                    }
                    const fade = Math.max(0.25, 1 - rIdx / (FLOWER_RINGS.length + 1)) * wave.energy * brightScale;
                    const waveColor = driverUiState.colorfulMode
                      ? hslToHex((wave.hue + rIdx * 18) % 360, 1, 0.5 * fade)
                      : [
                          Math.round(baseRgb[0] * fade),
                          Math.round(baseRgb[1] * fade),
                          Math.round(baseRgb[2] * fade),
                        ];
                    groups.push({ color: waveColor, keys: FLOWER_RINGS[rIdx] });
                    wave.ring += 0.65;
                  }
                } else if (activeAudioPattern === 'bloom') {
                  // Mid-centered concentric audio rings (F99Pro/ET/flower.txt — 10 rings packed into 5 color bands)
                  let totalSum = 0;
                  for (let b = 0; b < 32 && b < freqData.length; b++) totalSum += freqData[b];
                  const avg = totalSum / 32;
                  const level = avg < gateThresh ? 0 : pushAndScale(totalHistory, avg, minPeakFloor);
                  const litRings = level <= 0.04 ? 0 : Math.min(FLOWER_RINGS.length, Math.round(level * FLOWER_RINGS.length));
                  const bandBuckets = [[], [], [], [], []];
                  for (let r = 0; r < litRings; r++) {
                    const bIdx = Math.min(4, Math.floor(r / 2));
                    const rKeys = FLOWER_RINGS[r];
                    for (let k = 0; k < rKeys.length; k++) bandBuckets[bIdx].push(rKeys[k]);
                  }
                  for (let b = 0; b < 5; b++) {
                    if (bandBuckets[b].length) groups.push({ color: makeBandColor(b, 5), keys: bandBuckets[b] });
                  }
                } else if (activeAudioPattern === 'synth') {
                  // 3-zone angled synthesizer waves (F99Pro/ET/happy.txt — Bass left, Mids center, Treble right)
                  const zoneBins = [[0, 6], [6, 18], [18, 40]];
                  const rowBuckets = [[], [], [], [], [], [], []];
                  for (let z = 0; z < 3; z++) {
                    let sum = 0;
                    const sBin = zoneBins[z][0], eBin = zoneBins[z][1];
                    for (let b = sBin; b < eBin && b < freqData.length; b++) sum += freqData[b];
                    const avg = sum / Math.max(1, eBin - sBin);
                    const zoneLayers = HAPPY_ZONES[z];
                    const level = avg < gateThresh ? 0 : pushAndScale(bandHistory[z], avg, minPeakFloor);
                    const lit = level <= 0.04 ? 0 : Math.min(zoneLayers.length, Math.round(level * zoneLayers.length));
                    for (let l = 0; l < lit; l++) {
                      const lKeys = zoneLayers[l];
                      for (let k = 0; k < lKeys.length; k++) rowBuckets[Math.min(5, l)].push(lKeys[k]);
                    }
                  }
                  for (let r = 0; r < 6; r++) {
                    if (rowBuckets[r].length) groups.push({ color: makeBandColor(r, 6), keys: rowBuckets[r] });
                  }
                } else if (activeAudioPattern === 'stream') {
                  // 18-column horizontal audio pulse stream (F99Pro/ET/stream_h.txt — 6 horizontal color bands)
                  const numSlices = STREAM_H_COLS.length;
                  let totalSum = 0;
                  for (let b = 0; b < 32 && b < freqData.length; b++) totalSum += freqData[b];
                  const avg = totalSum / 32;
                  const level = avg < gateThresh ? 0 : pushAndScale(totalHistory, avg, minPeakFloor);
                  const litSlices = level <= 0.04 ? 0 : Math.min(numSlices, Math.round(level * numSlices));
                  const bandBuckets = [[], [], [], [], [], []];
                  for (let sIdx = 0; sIdx < litSlices; sIdx++) {
                    const bIdx = Math.min(5, Math.floor((sIdx / numSlices) * 6));
                    const sKeys = STREAM_H_COLS[sIdx];
                    for (let k = 0; k < sKeys.length; k++) bandBuckets[bIdx].push(sKeys[k]);
                  }
                  for (let b = 0; b < 6; b++) {
                    if (bandBuckets[b].length) groups.push({ color: makeBandColor(b, 6), keys: bandBuckets[b] });
                  }
                } else {
                  // Default: 13-band vertical EQ bars (F99Pro/ET/audiobar.txt — max 6 row color groups)
                  const rowBuckets = [[], [], [], [], [], []];
                  const numCols = AUDIOBAR_COLUMNS.length;
                  for (let c = 0; c < numCols; c++) {
                    const binStart = Math.floor(Math.pow(c / numCols, 1.35) * 40);
                    const binEnd = Math.max(binStart + 1, Math.floor(Math.pow((c + 1) / numCols, 1.35) * 40));
                    let sum = 0;
                    for (let b = binStart; b < binEnd && b < freqData.length; b++) sum += freqData[b];
                    const avg = sum / Math.max(1, binEnd - binStart);
                    const colRows = AUDIOBAR_COLUMNS[c];
                    const level = avg < gateThresh ? 0 : pushAndScale(bandHistory[c], avg, minPeakFloor);
                    const litRows = level <= 0.04 ? 0 : Math.min(colRows.length, Math.round(level * colRows.length));
                    for (let r = 0; r < litRows; r++) {
                      const rowKeys = colRows[r];
                      for (let k = 0; k < rowKeys.length; k++) rowBuckets[r].push(rowKeys[k]);
                    }
                  }
                  for (let r = 0; r < 6; r++) {
                    if (rowBuckets[r].length) groups.push({ color: makeBandColor(r, 6), keys: rowBuckets[r] });
                  }
                }

                if (groups.length === 0) {
                  await Lory.drivers.sendCustom('streamRgbColor', { color: [0, 0, 0] });
                } else {
                  await Lory.drivers.sendCustom('streamSparseKeys', { groups });
                }
              }
            } finally {
              busy = false;
            }
          });
        } catch (err) {
          stopDynamicStream(false);
          if (badge) badge.textContent = 'Audio Denied';
        }
      }
    }

    function syncDynamicCards() {
      if (!aulaDynamicStrip) return;
      const cards = aulaDynamicStrip.querySelectorAll('.mode-card');
      for (let i = 0; i < cards.length; i++) {
        cards[i].classList.toggle('active', cards[i].dataset.aulaDynamic === driverUiState.activeDynamicId);
      }
    }

    function syncModeTabUi() {
      const isDynamic = driverUiState.modeTab === 'dynamic';
      if (aulaModeHeader) {
        const btns = aulaModeHeader.querySelectorAll('.seg-btn[data-aula-tab]');
        for (let i = 0; i < btns.length; i++) {
          btns[i].classList.toggle('active', btns[i].dataset.aulaTab === driverUiState.modeTab);
        }
      }
      setVisible(aulaModeStrip, !isDynamic);
      setVisible(aulaDynamicStrip, isDynamic);
      if (aulaAudioPatternBar) setVisible(aulaAudioPatternBar, isDynamic);
      syncDirectionVisibility();
    }

    function getCoreEls() {
      const secondaryInput = document.getElementById('rgb-secondary');
      const primaryInput = document.getElementById('rgb-primary');
      const primaryWell = primaryInput ? primaryInput.closest('.ceramic-well') : null;
      return {
        directionMod: document.querySelector('#tab-rgb .direction-module'),
        secondaryWell: secondaryInput ? secondaryInput.closest('.ceramic-well') : null,
        primaryInput,
        primaryTag: primaryWell ? primaryWell.querySelector('.well-tag') : null,
        rockerStack: document.querySelector('#tab-rgb .zone-chroma .rocker-stack:not([data-aula-f99-ui])'),
        zoneModes: document.querySelector('#tab-rgb .zone-modes'),
        zoneChroma: document.querySelector('#tab-rgb .zone-chroma'),
        modeGrid: document.getElementById('rgb-mode-grid'),
        modeBadge: document.getElementById('active-mode-badge'),
        rgbRailActions: document.querySelector('#tab-rgb .console-rail .rail-actions'),
      };
    }

    function renderTelemetryBar() {
      if (!telemetryBar) return;
      const t = driverUiState.telemetry;
      const parts = [];
      if (t.model) parts.push(t.model.replace(/^AULA\s+/i, ''));
      if (t.online === true) parts.push('Online');
      else if (t.online === false) parts.push('Asleep');
      if (t.battery !== null) {
        parts.push(`${t.charging ? '⚡ ' : '🔋 '}${t.battery}%`);
      } else if (t.online !== null) {
        parts.push('🔋 N/A');
      }
      if (t.sleepSec !== null) {
        parts.push(`Sleep ${t.sleepSec === 0 ? 'Off' : Math.round(t.sleepSec / 60) + 'm'}`);
      }
      const textEl = telemetryBar.querySelector('.aula-tel-text');
      if (textEl) {
        textEl.textContent = parts.length ? parts.join(' · ') : 'Device Ready';
        textEl.title =
          t.battery === null
            ? 'AULA F99 / F99 Pro 2.4GHz dongle firmware does not report battery % (KB.ini ShowPower=0)'
            : `Battery: ${t.battery}%${t.charging ? ' (Charging)' : ''}`;
      }
      if (rainbowCheckbox && t.hwMode !== null) {
        rainbowCheckbox.checked = driverUiState.colorfulMode;
      }
    }

    function setVisible(el, visible) {
      if (!el) return;
      el.hidden = !visible;
      el.style.display = visible ? '' : 'none';
    }

    function resolveActiveUiModeId() {
      if (driverUiState.activeUiModeId) return driverUiState.activeUiModeId;
      const kfMode = Lory.rgb && Lory.rgb.get ? (Lory.rgb.get() || {}).mode : 'wave';
      const found = AULA_UI_MODES.find((m) => m.id === kfMode);
      return found ? found.id : 'wave';
    }

    function syncAulaCompass() {
      if (!isAulaDriverActive(Lory)) return;
      const dirEl = document.getElementById('rgb-direction');
      const needle = document.getElementById('compass-needle');
      const dial = document.getElementById('compass-dial');
      if (!dirEl || !needle || !dial) return;
      const activeBtn = dirEl.querySelector('.seg-btn.active');
      const dir = activeBtn ? activeBtn.dataset.dir : 'diagonal';
      dial.classList.toggle('is-radial', dir === 'radial');
      if (dir === 'ltr') {
        needle.style.transform = 'rotate(90deg)';   // → Right
      } else if (dir === 'rtl') {
        needle.style.transform = 'rotate(180deg)';  // ↓ Down (Colorful Waterfall)
      } else if (dir === 'diagonal') {
        needle.style.transform = 'rotate(135deg)';  // ↻ Clockwise Windmill
      }
    }

    function syncDirectionVisibility() {
      const els = getCoreEls();
      if (!isAulaDriverActive(Lory)) {
        setVisible(els.directionMod, true);
        return;
      }
      const activeId = resolveActiveUiModeId();
      const showDir = driverUiState.modeTab === 'static' && activeId === 'wave';
      setVisible(els.directionMod, showDir);
      if (showDir) setTimeout(syncAulaCompass, 0);
    }

    function syncAulaModeCards() {
      if (!aulaModeStrip) return;
      const activeId = resolveActiveUiModeId();
      const cards = aulaModeStrip.querySelectorAll('.mode-card');
      for (let i = 0; i < cards.length; i++) {
        cards[i].classList.toggle('active', cards[i].dataset.aulaMode === activeId);
      }
      const meta = AULA_UI_MODES.find((m) => m.id === activeId);
      const badge = document.getElementById('active-mode-badge');
      if (meta && badge) badge.textContent = meta.name;
      syncDirectionVisibility();
    }

    function mountAulaUi(els) {
      if (!telemetryBar && els.rgbRailActions) {
        telemetryBar = document.createElement('span');
        telemetryBar.dataset.aulaF99Ui = '1';
        telemetryBar.style.cssText = 'display:inline-flex;align-items:center;gap:6px;margin-right:6px;';
        telemetryBar.innerHTML =
          '<span class="mode-readout mono aula-tel-text" style="opacity:0.85;">Device Ready</span>' +
          '<button type="button" class="micro-link aula-knob-btn" title="Toggle F99 Pro Rotary Knob mode (Volume/Office vs RGB/Gaming, cfg[0x1A])">Knob: Vol</button>' +
          '<button type="button" class="micro-link aula-read-btn" title="Read live config & status from keyboard">↻ Read</button>' +
          '<button type="button" class="micro-link aula-reset-btn" title="Restore F99 Pro to factory default settings (cmd 0x06)">Reset</button>';
        const knobBtn = telemetryBar.querySelector('.aula-knob-btn');
        knobBtn.addEventListener('click', function () {
          const nextMode = driverUiState.telemetry.wheelMode ? 0 : 1;
          driverUiState.telemetry.wheelMode = nextMode;
          knobBtn.textContent = nextMode ? 'Knob: RGB' : 'Knob: Vol';
          if (Lory.drivers && typeof Lory.drivers.sendCustom === 'function') {
            Lory.drivers.sendCustom('setWheelMode', { mode: nextMode });
          }
        });
        const readBtn = telemetryBar.querySelector('.aula-read-btn');
        readBtn.addEventListener('click', function () {
          if (Lory.drivers && typeof Lory.drivers.sendCustom === 'function') {
            Lory.drivers.sendCustom('readStatus', {});
          }
        });
        const resetBtn = telemetryBar.querySelector('.aula-reset-btn');
        resetBtn.addEventListener('click', async function () {
          if (!window.confirm('Restore AULA F99 Pro to factory settings? (Resets lighting mode, palette, debounce, tap, and sleep timer)')) return;
          stopDynamicStream(false);
          if (Lory.drivers && typeof Lory.drivers.sendCustom === 'function') {
            await Lory.drivers.sendCustom('factoryReset', {});
            setTimeout(function () {
              Lory.drivers.sendCustom('readStatus', {});
            }, 900);
          }
        });
        els.rgbRailActions.insertBefore(telemetryBar, els.rgbRailActions.firstChild);
        driverUiState.onTelemetryUpdate = renderTelemetryBar;
        renderTelemetryBar();
      }

      if (!rainbowWrap && els.zoneChroma) {
        rainbowWrap = document.createElement('div');
        rainbowWrap.className = 'rocker-stack';
        rainbowWrap.dataset.aulaF99Ui = '1';
        rainbowWrap.innerHTML =
          '<label class="rocker-row" title="Use hardware Rainbow / Colorful palette on supported modes">' +
            '<span class="rocker-label">Rainbow</span>' +
            '<input type="checkbox" class="rocker-input" id="aula-f99-rainbow" />' +
            '<span class="rocker-track"><span class="rocker-thumb"></span></span>' +
          '</label>';
        els.zoneChroma.appendChild(rainbowWrap);
        rainbowCheckbox = rainbowWrap.querySelector('#aula-f99-rainbow');
        rainbowCheckbox.checked = driverUiState.colorfulMode;
        rainbowCheckbox.addEventListener('change', function () {
          driverUiState.colorfulMode = Boolean(rainbowCheckbox.checked);
          if (Lory.hid && typeof Lory.hid.syncRgb === 'function') {
            Lory.hid.syncRgb();
          }
        });
      }

      if (!aulaModeHeader && els.zoneModes) {
        const origLabel = els.zoneModes.querySelector(':scope > .micro-label');
        if (origLabel) setVisible(origLabel, false);

        aulaModeHeader = document.createElement('div');
        aulaModeHeader.dataset.aulaF99Ui = '1';
        aulaModeHeader.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:2px;';
        aulaModeHeader.innerHTML =
          '<span class="micro-label" style="margin:0;">LIGHTING MODE</span>' +
          '<div class="micro-seg" role="tablist" aria-label="Lighting Mode Category">' +
            '<button type="button" class="seg-btn active" data-aula-tab="static">Static</button>' +
            '<button type="button" class="seg-btn" data-aula-tab="dynamic">Dynamic</button>' +
          '</div>';
        aulaModeHeader.addEventListener('click', function (e) {
          const btn = e.target.closest('.seg-btn[data-aula-tab]');
          if (!btn) return;
          const nextTab = btn.dataset.aulaTab;
          if (nextTab === driverUiState.modeTab) return;
          if (nextTab === 'static') stopDynamicStream(true);
          driverUiState.modeTab = nextTab;
          syncModeTabUi();
        });
        els.zoneModes.insertBefore(aulaModeHeader, els.zoneModes.firstChild);
      }

      if (!aulaModeStrip && els.zoneModes) {
        aulaModeStrip = document.createElement('div');
        aulaModeStrip.className = 'mode-strip';
        aulaModeStrip.dataset.aulaF99Ui = '1';

        for (let i = 0; i < AULA_UI_MODES.length; i++) {
          const m = AULA_UI_MODES[i];
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'mode-card';
          btn.dataset.aulaMode = m.id;
          btn.textContent = m.name;
          btn.title = m.desc;
          btn.addEventListener('click', function () {
            stopDynamicStream(false);
            driverUiState.activeUiModeId = m.id;
            driverUiState.hardwareModeIdx = m.hwIdx;
            if (Lory.rgb && typeof Lory.rgb.set === 'function') {
              Lory.rgb.set({ mode: m.previewMode });
            } else if (Lory.hid && typeof Lory.hid.syncRgb === 'function') {
              Lory.hid.syncRgb();
            }
            syncAulaModeCards();
          });
          aulaModeStrip.appendChild(btn);
        }

        els.zoneModes.appendChild(aulaModeStrip);
        syncAulaModeCards();
      }

      if (!aulaDynamicStrip && els.zoneModes) {
        aulaDynamicStrip = document.createElement('div');
        aulaDynamicStrip.className = 'mode-strip';
        aulaDynamicStrip.dataset.aulaF99Ui = '1';

        for (let i = 0; i < AULA_DYNAMIC_MODES.length; i++) {
          const dm = AULA_DYNAMIC_MODES[i];
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'mode-card';
          btn.dataset.aulaDynamic = dm.id;
          btn.textContent = dm.name;
          btn.title = dm.desc;
          btn.addEventListener('click', function () {
            startDynamicMode(dm.id);
          });
          aulaDynamicStrip.appendChild(btn);
        }

        els.zoneModes.appendChild(aulaDynamicStrip);
        syncDynamicCards();

        aulaAudioPatternBar = document.createElement('div');
        aulaAudioPatternBar.dataset.aulaF99Ui = '1';
        aulaAudioPatternBar.style.cssText = 'display:flex;align-items:center;gap:6px;margin-top:6px;flex-wrap:wrap;';
        aulaAudioPatternBar.innerHTML = '<span class="micro-label" style="margin-right:2px;">AUDIO PATTERN</span>';
        const patSeg = document.createElement('div');
        patSeg.className = 'micro-seg';
        for (let i = 0; i < AUDIO_PATTERNS.length; i++) {
          const ap = AUDIO_PATTERNS[i];
          const pBtn = document.createElement('button');
          pBtn.type = 'button';
          pBtn.className = 'seg-btn' + (ap.id === activeAudioPattern ? ' active' : '');
          pBtn.dataset.audioPattern = ap.id;
          pBtn.textContent = ap.name;
          pBtn.title = ap.desc;
          pBtn.addEventListener('click', function () {
            activeAudioPattern = ap.id;
            const all = patSeg.querySelectorAll('.seg-btn');
            for (let j = 0; j < all.length; j++) {
              all[j].classList.toggle('active', all[j].dataset.audioPattern === activeAudioPattern);
            }
          });
          patSeg.appendChild(pBtn);
        }
        aulaAudioPatternBar.appendChild(patSeg);

        const intWrap = document.createElement('label');
        intWrap.style.cssText = 'display:inline-flex;align-items:center;gap:6px;margin-left:6px;';
        intWrap.innerHTML =
          '<span class="micro-label">INTENSITY</span>' +
          '<input type="range" min="0.3" max="2.0" step="0.1" value="' + audioIntensity.toFixed(1) + '" style="width:76px;accent-color:var(--accent-actuate);" />' +
          '<span class="mono" style="font-size:10.5px;min-width:28px;opacity:0.85;">' + Math.round(audioIntensity * 100) + '%</span>';
        const intInput = intWrap.querySelector('input');
        const intVal = intWrap.querySelector('.mono');
        intInput.addEventListener('input', function () {
          audioIntensity = clamp(parseFloat(intInput.value) || 1.0, 0.3, 2.0);
          intVal.textContent = Math.round(audioIntensity * 100) + '%';
        });
        aulaAudioPatternBar.appendChild(intWrap);

        els.zoneModes.appendChild(aulaAudioPatternBar);
      }

      syncModeTabUi();

      if (!listenersAttached) {
        listenersAttached = true;
        const dirEl = document.getElementById('rgb-direction');
        const dialEl = document.getElementById('compass-dial');
        if (dirEl) {
          dirEl.addEventListener('click', function () {
            if (isAulaDriverActive(Lory)) setTimeout(syncAulaCompass, 0);
          });
        }
        if (dialEl) {
          dialEl.addEventListener('click', function () {
            if (isAulaDriverActive(Lory)) setTimeout(syncAulaCompass, 0);
          });
        }
        if (els.primaryInput) {
          els.primaryInput.addEventListener('input', function () {
            if (!isAulaDriverActive(Lory)) return;
            if (driverUiState.colorfulMode) {
              driverUiState.colorfulMode = false;
              if (rainbowCheckbox) rainbowCheckbox.checked = false;
            }
          });
        }
        if (typeof Lory.on === 'function') {
          Lory.on('rgb:change', function (snap) {
            if (!isAulaDriverActive(Lory) || !snap) return;
            const currentMeta = AULA_UI_MODES.find((m) => m.id === driverUiState.activeUiModeId);
            if (!currentMeta || currentMeta.previewMode !== snap.mode) {
              const matched = AULA_UI_MODES.find((m) => m.id === snap.mode);
              driverUiState.activeUiModeId = matched ? matched.id : 'wave';
              driverUiState.hardwareModeIdx = matched ? matched.hwIdx : null;
            }
            syncAulaModeCards();
          });
        }
      }
    }

    function unmountAulaUi() {
      stopDynamicStream(false);
      driverUiState.onTelemetryUpdate = null;
      if (telemetryBar) {
        telemetryBar.remove();
        telemetryBar = null;
      }
      if (rainbowWrap) {
        rainbowWrap.remove();
        rainbowWrap = null;
        rainbowCheckbox = null;
      }
      if (aulaModeHeader) {
        aulaModeHeader.remove();
        aulaModeHeader = null;
      }
      if (aulaModeStrip) {
        aulaModeStrip.remove();
        aulaModeStrip = null;
      }
      if (aulaDynamicStrip) {
        aulaDynamicStrip.remove();
        aulaDynamicStrip = null;
      }
      if (aulaAudioPatternBar) {
        aulaAudioPatternBar.remove();
        aulaAudioPatternBar = null;
      }
      if (aulaKnobStyle) {
        aulaKnobStyle.remove();
        aulaKnobStyle = null;
      }
      const zoneModes = document.querySelector('#tab-rgb .zone-modes');
      const origLabel = zoneModes ? zoneModes.querySelector(':scope > .micro-label') : null;
      if (origLabel) setVisible(origLabel, true);
    }

    const DIR_ORIGINALS = {
      ltr: { text: '→', title: 'Left to Right' },
      rtl: { text: '←', title: 'Right to Left' },
      diagonal: { text: '↗', title: 'Diagonal' },
      radial: { text: '◎', title: 'Radial' },
    };

    const DIR_AULA = {
      ltr: { text: '→', title: 'Left to Right (Neon Stream)' },
      rtl: { text: '↓', title: 'Top to Bottom (Colorful Waterfall)' },
      diagonal: { text: '↻', title: 'Clockwise Arc (Rotating Windmill)' },
      radial: { text: '◎', title: 'Center Radial (Blossoming)' },
    };

    function syncDirectionGlyphs(isAula) {
      const map = isAula ? DIR_AULA : DIR_ORIGINALS;
      const btns = document.querySelectorAll('#rgb-direction .seg-btn[data-dir]');
      for (let i = 0; i < btns.length; i++) {
        const b = btns[i];
        const cfg = map[b.dataset.dir];
        if (cfg) {
          b.textContent = cfg.text;
          b.title = cfg.title;
        }
      }
    }

    function syncHardwareSliderSteps(isAula) {
      const brightEl = document.getElementById('rgb-brightness');
      const speedEl = document.getElementById('rgb-speed');
      if (brightEl) {
        brightEl.step = isAula ? '25' : '1';
      }
      if (speedEl) {
        speedEl.step = isAula ? '0.7' : '0.1';
      }
    }

    let aulaLayoutsRegistered = false;

    function syncAulaLayouts(active) {
      if (active && !aulaLayoutsRegistered && Lory.layout && typeof Lory.layout.register === 'function') {
        Lory.layout.register(AULA_F99_LAYOUT);
        Lory.layout.register(AULA_F99_PRO_LAYOUT);
        aulaLayoutsRegistered = true;
      }
      const rail = document.getElementById('layout-switcher');
      if (rail) {
        const btns = rail.querySelectorAll('[data-layout="aula-f99"], [data-layout="aula-f99-pro"]');
        for (let i = 0; i < btns.length; i++) {
          setVisible(btns[i], active);
        }
      }
      if (!active && Lory.layout && typeof Lory.layout.get === 'function' && typeof Lory.layout.set === 'function') {
        const cur = Lory.layout.get();
        if (cur === 'aula-f99' || cur === 'aula-f99-pro') {
          Lory.layout.set('full');
        }
      }
    }

    function applyVisibility() {
      const active = isAulaDriverActive(Lory);
      const els = getCoreEls();
      syncAulaLayouts(active);
      syncDirectionGlyphs(active);
      syncHardwareSliderSteps(active);
      if (els.primaryTag) {
        els.primaryTag.textContent = active ? 'Backlight Color' : 'PRI';
      }
      if (active) {
        setVisible(els.modeGrid, false);
        mountAulaUi(els);
        syncDirectionVisibility();
        setVisible(els.secondaryWell, false);
        setVisible(els.rockerStack, false);
      } else {
        unmountAulaUi();
        setVisible(els.modeGrid, true);
        setVisible(els.directionMod, true);
        setVisible(els.secondaryWell, true);
        setVisible(els.rockerStack, true);
      }
    }

    if (isAulaDriverActive(Lory)) {
      applyVisibility();
    } else {
      syncAulaLayouts(false);
    }
    if (typeof Lory.on === 'function') {
      Lory.on('driver:change', applyVisibility);
    }
  }

  /**
   * Register AULA F99 / F99 Pro Wired + Wireless drivers into Lory.
   * Passive by default: does NOT expose F99 / F99 Pro layouts or custom UI until
   * an AULA device is connected/matched or explicitly selected by the user.
   */
  function register(Lory, options) {
    const opts = options || {};
    if (!Lory) throw new Error('Lory instance is required');

    if (Lory.drivers && typeof Lory.drivers.register === 'function') {
      Lory.drivers.register(WIRED_DRIVER);
      Lory.drivers.register(WIRELESS_DRIVER);
      if (opts.activate === true && typeof Lory.drivers.use === 'function') {
        Lory.drivers.use(opts.wireless ? 'aula-f99-wireless' : 'aula-f99');
      }
    }

    installDriverUi(Lory);

    if (opts.setLayout === true && Lory.layout && typeof Lory.layout.register === 'function') {
      Lory.layout.register(AULA_F99_LAYOUT);
      Lory.layout.register(AULA_F99_PRO_LAYOUT);
      if (typeof Lory.layout.set === 'function') {
        Lory.layout.set(opts.pro ? 'aula-f99-pro' : 'aula-f99');
      }
    }

    return {
      wired: WIRED_DRIVER,
      wireless: WIRELESS_DRIVER,
      layouts: [AULA_F99_LAYOUT, AULA_F99_PRO_LAYOUT],
    };
  }

  return {
    register,
    WIRED_DRIVER,
    WIRELESS_DRIVER,
    AULA_F99_LAYOUT,
    AULA_F99_PRO_LAYOUT,
    LED_MODES,
    CMD,
    USB_WIRED,
    USB_WIRELESS,
    buildLedCfgPayload,
    buildRgbTabPayload,
    buildPerKeyPayload,
    frameWiredPackets,
    frameWirelessPackets,
  };
}));
