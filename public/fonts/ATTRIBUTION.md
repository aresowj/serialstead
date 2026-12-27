# Hosted webfonts

Three CJK serif faces, subset to the characters this library needs and served
from this directory so reading never depends on `fonts.gstatic.com`. All three
are under the SIL Open Font License 1.1 — see `OFL.txt`, which is distributed
with them as the licence requires.

| File | CSS family | Source | Copyright |
| --- | --- | --- | --- |
| `song-sc.woff2` | `Library Song SC` | `NotoSerifSC-Regular.otf` from [notofonts/noto-cjk](https://github.com/notofonts/noto-cjk) (`Serif/SubsetOTF/SC`) | © 2017-2024 Adobe |
| `song-tc.woff2` | `Library Song TC` | `NotoSerifTC-Regular.otf`, same repository (`Serif/SubsetOTF/TC`) | © 2017-2024 Adobe |
| `old-song.woff2` | `Library Old Song` | `TW-Sung-98_1.ttf` — 全字庫正宋體, 數位發展部 (Taiwan), https://www.cns11643.gov.tw | © 2022 Ministry of Digital Affairs |

TW-Sung is dual-licensed (Open Government Data License 1.0 or OFL 1.1); the
OFL 1.1 option is the one used here, which is what permits subsetting and
redistribution inside this app.

## Modifications

Each file is a subset, not the original:

- renamed to the `Library ...` family names above (`hinting` dropped);
- limited to ASCII, Latin-1, CJK punctuation, GB 2312 (simplified) and Big5
  level 1 + 2 (traditional) — GB 2312 and Big5 coverage is complete in the
  sources, and anything outside the subset falls through to the next family in
  the CSS stack;
- converted to WOFF2.

`head.modified` is pinned so the build is byte-reproducible.

## Rebuilding

The sources are 8–35 MB each and are not committed. Put them in `fonts-src/`
(gitignored) with the file names in the table, then:

```sh
python3 -m venv .venv-fonts && .venv-fonts/bin/pip install fonttools brotli
.venv-fonts/bin/python scripts/build_fonts.py
```

`npm run build:ui` picks the files up through `public/`; nothing else needs to
change unless you widen the character set in `scripts/build_fonts.py`.

## What is not here

- **方正老宋 / 汉仪老宋 / 方正书宋** — commercial FounderType and Hanyi faces.
  They cannot be redistributed; drop in your own licensed copy and add an
  `@font-face` if you hold a licence.
- **京華老宋体** — free to embed but its licence forbids modifying or
  redistributing the font file, and the un-subset face is ~36 MB, so it cannot
  ship here.
- **Japanese** (`Noto Serif JP`) still loads from Google Fonts; iOS and macOS
  both have Hiragino Mincho, so the system stack covers it offline.