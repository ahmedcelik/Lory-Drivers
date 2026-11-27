# AULA F99 Pro — Driver Status & Compatibility

Driver file: [`drivers/aula-f99.js`](../drivers/aula-f99.js)

> **Testing Scope:** All verified features below were tested **over the 2.4 GHz wireless dongle** (`VID 0x3554 / PID 0xFA09`, Usage Page `0xFF02 / Usage 0x02`). **Wired USB** (`VID 0x258A / PID 0x010C`) is implemented in the driver but has not been tested yet; **Bluetooth** mode has also not been tested.

---

## What Works (Verified on 2.4 GHz Wireless)

### Onboard Lighting & Controls
- **14 Onboard Lighting Modes:** Static (`Fixed_on`), Breathing (`Respire`), Rainbow (`Rainbow`), Rainbow Wave with directional mapping (`Neon_stream`, `Colorful_waterfall`, `Rotating_windmill`, `Blossoming`), Flash Away, Raindrops, Rainbow Wheel, Ripples Shining, Stars Twinkle, Retro Snake, Reaction, Sine Wave, Per-Key Paint (`Self-define`), and Lighting Off.
- **Color Control:** Custom solid RGB color (`SetLedRgbTab`) and native Rainbow toggle (`colorSlot = 7`).
- **Brightness & Speed:** Hardware-stepped 5-level brightness (`0–100%`) and 5-level animation speed (`0.2–3.0`).
- **Per-Key Paint (`Self-define`):** Full per-key RGB coloring via `SetGame` (`0x02`), including dedicated 10-step hardware brightness (`0–9`).

### Real-Time RAM Streaming (Dynamic Tab)
- **Live Solid Color & Live Pulse:** Instant whole-keyboard RAM color updates (`hw = 19` + `cmd 0x88, sub = 2`, 1 RF packet/frame, zero Flash wear).
- **Multi-Color Sparse Streaming:** Per-key multi-color live frames (`cmd 0x88, sub = 1`, up to 200 bytes) used for **Live Wave** and **13-band Mic / Tab Audio EQ**.
- **Clean Onboard Restore:** Exiting Dynamic mode restores the previous onboard hardware lighting mode.

### Device Telemetry & Settings
- **Auto-Detection & Read-Back:** Reads online status (`0x07`), device model password (`0x05`, identifies F99 Pro), and current 128-byte LED configuration (`0x44`) on connect.
- **Hardware Commands (API):** Debounce, sleep timer presets, Win-key lock, knob/wheel mode, and factory reset.

---

## Known Limitations & Not Yet Implemented

- **Battery Percentage over 2.4 GHz:** Not exposed by the F99 Pro 2.4 GHz dongle firmware (`ShowPower=0` in OEM config; telemetry displays `N/A`).
- **Full-Matrix Real-Time Mode (`cmd 0x88, sub = 0`):** Ignored by the F99 Pro firmware over 2.4 GHz wireless; multi-color live effects use `sub = 1` grouped blocks instead (capped at 200 bytes/frame).
- **2.4 GHz RF Bandwidth & Keystroke Airtime:** The 2.4 GHz dongle shares one RF channel for both LED updates and keystroke reports. High-frequency multi-packet streaming (`sub = 1`) must remain conservatively paced (`>= 15 ms` between packets) to avoid temporarily starving keystrokes.
- **Tab Audio EQ Browser Quirks:** Depends on Chromium's `getDisplayMedia` tab/system audio capture and can still behave inconsistently across OS audio setups or paused tabs compared to a native desktop audio loopback.
- **Masked / Unsupported Hardware Effect IDs:** Hardware IDs `9` (*Shadow Disappear*), `14` (*Retinue Scanning*), and `18` (*Rotating Storm*) are disabled in F99 Pro firmware (`LedMask=0x22100`) and intentionally omitted from the UI.
- **Key Remapping & Macros:** Not yet exposed in the UI (only lighting, per-key paint, and device telemetry/settings are active).
