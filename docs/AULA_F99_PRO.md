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
- **Multi-Color Sparse Streaming (`cmd 0x88, sub = 1`, `<= 200` bytes, ~18 FPS with 4 ms RF pacing):**
  - **Live Wave:** 7-band rainbow wave across the board.
  - **5 Audio Visualizer Patterns** (with **10-second rolling peak** auto-gain + live **Intensity** slider, usable with both **Mic Audio** and **Tab Audio**):
    - **EQ Bars** (`audiobar.txt` — 13-band vertical synthesizer columns)
    - **Center Bloom** (`flower.txt` — 10 mid-centered concentric rings radiating outward)
    - **Moon Ripples** (*Clouds follow the moon* style traveling concentric beat waves across `flower.txt` rings)
    - **Tri-Synth** (`happy.txt` — 3 angled bass/mid/treble synthesizer wave zones)
    - **Audio Stream** (`stream_h.txt` — 18-column horizontal audio pulse stream)
- **Clean Onboard Restore:** Exiting Dynamic mode restores the previous onboard hardware lighting mode.

### F99 Pro Rotary Knob & Device Settings
- **Top-Right Rotary Knob (`K100`, `ledIndex = 108`):** Rendered using Lory's generic 3D circular rotary wheel (`type: "knob"`) with a **Knob: Vol / RGB** toggle in the driver bar (`cfg[0x1A]`).
- **Auto-Detection & Read-Back:** Reads online status (`0x07`), device model password (`0x05`, identifies F99 Pro), and current 128-byte LED configuration (`0x44`) on connect.
- **Per-Key Paint (`SetGame 0x02`):** Exact `378`-byte (`27`-packet) 24-bit planar RGB buffer (works with both manual Per-Key Paint and Lory's **Use Wallpaper Colors**).
- **Factory Reset UI (`Reset` button, `cmd 0x06`):** Confirmation-protected reset restoring factory defaults (`hw = 11` Neon Stream, Rainbow slot 7, Debounce Stage 2, Tap OFF, Sleep 5 min, default RGB palette; preserves saved `SetGame` per-key map in Flash) and automatically reading back status.
- **Hardware Commands (API):** Debounce Stage (`cfg[0x03]`, stages `1–5`), Tap-Hold threshold (`cfg[0x16]`, `0` = OFF or ms threshold), sleep timer presets (`cfg[0x18]`), Win-key lock (`cfg[0x17]`), knob/wheel mode (`cfg[0x1A]`), and factory reset (`factoryReset`).

---

## Known Limitations & Not Yet Implemented

- **Battery Percentage over 2.4 GHz:** Not exposed by the F99 Pro 2.4 GHz dongle firmware (`ShowPower=0` in OEM config; telemetry displays `N/A`).
- **Full-Matrix Real-Time Mode (`cmd 0x88, sub = 0`):** Ignored by the F99 Pro firmware over 2.4 GHz wireless; multi-color live effects use `sub = 1` grouped blocks instead (capped at 200 bytes/frame).
- **2.4 GHz RF Bandwidth & Keystroke Airtime:** The 2.4 GHz dongle shares one RF channel for both LED updates and keystroke reports. High-frequency multi-packet streaming (`sub = 1`) must remain conservatively paced (`>= 15 ms` between packets) to avoid temporarily starving keystrokes.
- **Tab Audio EQ Browser Quirks:** Depends on Chromium's `getDisplayMedia` tab/system audio capture and can still behave inconsistently across OS audio setups or paused tabs compared to a native desktop audio loopback.
- **Masked / Unsupported Hardware Effect IDs:** Hardware IDs `9` (*Shadow Disappear*), `14` (*Retinue Scanning*), and `18` (*Rotating Storm*) are disabled in F99 Pro firmware (`LedMask=0x22100`) and intentionally omitted from the UI.
- **Key Remapping & Macros:** Not yet exposed in the UI (only lighting, per-key paint, and device telemetry/settings are active).
