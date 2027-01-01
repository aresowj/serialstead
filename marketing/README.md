# Serialstead Marketing Site

This directory contains the standalone static marketing site for Serialstead. It is independent of `src/ui/`, the generated `public/` bundle, and the Cloudflare Worker library deployment.

## Local development

No build step or package installation is required. Serve this directory with any static HTTP server from the repository root:

```bash
python3 -m http.server 4173 --directory marketing
```

Open `http://localhost:4173` in a browser.

## Files

- `index.html` — Semantic page markup, metadata, Open Graph tags, and content.
- `privacy/index.html` — Static Privacy Policy page (`/privacy`).
- `support/index.html` — Static Support and FAQ page (`/support`).
- `terms/index.html` — Static Terms of Service page (`/terms`).
- `og-image.png` — `1200×630` Open Graph / Twitter Card social preview image.
- `styles.css` — Warm paper editorial styling sharing tokens with `src/ui/app.css`.
- `script.js` — Minimal progressive enhancement (mobile nav, preview tabs, interactive version history switcher, reading surface/script specimen, copy button).
- `favicon.svg` — Self-contained copy of `src/ui/favicon.svg`.

## Vercel deployment settings

Deploy the existing `serialstead` project (team `sikfan`) directly from this directory:

- **Root Directory:** `marketing`
- **Framework Preset:** `Other`
- **Build Command:** *(empty / none)*
- **Output Directory:** `.` (or default static root)
- **Production Branch:** `main`

Changes under `marketing/` do not trigger `.github/workflows/deploy.yml`, so the Cloudflare library deployment remains unaffected.
