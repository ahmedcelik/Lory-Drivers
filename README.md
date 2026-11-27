<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/logo-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="./assets/logo-light.svg">
    <img alt="Lory Drivers Logo" src="./assets/logo-light.svg" width="96">
  </picture>
</p>

<h1 align="center">Lory Drivers</h1>

<p align="center">
  Standalone, drop-in WebHID keyboard driver plugins for <strong>Lory</strong> — kept completely separate from the vendor-agnostic core.
</p>

---

## Available Drivers

| Keyboard | Driver File | Status & Notes |
|---|---|---|
| **AULA F99 Pro** | [`drivers/aula-f99.js`](./drivers/aula-f99.js) | See [AULA F99 Pro Support & Test Matrix](./docs/AULA_F99_PRO.md) *(tested on 2.4 GHz wireless only)* |

---

## How to Use with Lory

1. Open **Lory** in a Chromium-based browser (**Brave**, **Helium**, **Thorium**, etc.) — *Gecko-based browsers cannot be used as they do not support WebUSB / WebHID*.
2. Open the **Driver** dock at the bottom.
3. Either:
   - Click **Load .js** and select a downloaded driver file (e.g. `drivers/aula-f99.js`), **or**
   - Click **Load URL** and paste the raw `.js` file URL.
4. Click **Connect HID** to pair your keyboard. The driver's custom layouts, hardware lighting modes, and protocol controls will appear automatically.

---

## Roadmap

- [ ] Additional **AULA** keyboard models
- [ ] Common **OEM** mechanical keyboards

---

## License

MIT
