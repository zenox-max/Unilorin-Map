# Application screenshots

Real captures of UNILORIN Maps, taken from the production app
(`https://unilorin-map.pages.dev`, 2026-12-14, viewport 1440×900, resized
to 1280×800). These show the current UI: Photorealistic Buildings button,
voice search in the search bar, the hard-refresh tool, grouped Settings and
a computed walking route.

| File | Screen |
|---|---|
| `01-main-map.jpg` | Main map — sidebar, search, category chips, campus labels, 3D buildings |
| `02-search-places.jpg` | Places directory filtered by search text |
| `03-place-details.jpg` | Place profile — Overview / Photos / Videos / Reviews tabs, ratings, Directions action |
| `04-navigation.jpg` | Directions panel — origin, destination, Walk/Drive modes |
| `05-3d-campus.jpg` | 3D View — extruded campus buildings with tilt/rotation controls |
| `06-map-studio.jpg` | Map Studio — tools rail, feature list, background switcher |
| `07-settings.jpg` | Settings Control Centre — sections list and General preferences |

To refresh every screenshot: `node scripts/capture-readme-screenshots.mjs`
(optionally pass a local dev URL, e.g. `http://127.0.0.1:5173/`). Keep the
`NN-name.jpg` naming so the README gallery order stays stable. Never add
mockups or rendered illustrations here — this folder is for genuine app
captures only.
