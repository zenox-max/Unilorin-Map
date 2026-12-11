# GitHub repository presentation — recommendations & manual steps

These are **recommendations to apply in GitHub settings**; they are not
applied automatically. (`gh` was not available in the environment where
this document was prepared, so nothing remote was changed.)

Repository: <https://github.com/zenox-max/Unilorin-Map>

## Repository description (≤ 350 characters)

Recommended:

> Independent 2D/3D campus map for the University of Ilorin — MapLibre
> renderer, OSRM walking navigation, Map Studio editor, and moderated
> community place profiles. Open geo stack, no paid mapping APIs.

With the GitHub CLI (maintainer machine, after `gh auth login`):

```bash
gh repo edit zenox-max/Unilorin-Map \
  --description "Independent 2D/3D campus map for the University of Ilorin — MapLibre renderer, OSRM walking navigation, Map Studio editor, and moderated community place profiles. Open geo stack, no paid mapping APIs."
```

Manual equivalent: repo **Settings → General → About** (gear icon).

## Topics

Recommended topics (GitHub allows up to 20):

```text
maplibre, geospatial, campus-map, openstreetmap, osrm, routing,
geojson, typescript, vite, threejs, postgis, expressjs, navigation,
photon, overpass, open-data, web-mapping, university
```

```bash
gh repo edit zenox-max/Unilorin-Map \
  --add-topic maplibre --add-topic geospatial --add-topic campus-map \
  --add-topic openstreetmap --add-topic osrm --add-topic routing \
  --add-topic geojson --add-topic typescript --add-topic vite \
  --add-topic threejs --add-topic postgis --add-topic expressjs \
  --add-topic navigation --add-topic photon --add-topic overpass \
  --add-topic open-data --add-topic web-mapping --add-topic university
```

## Website field

Leave blank until a public deployment URL exists (the live site is not
yet published). Once deployed, set it to the production URL — do not
point it at `localhost`.

## Social preview image

Upload [`../assets/social-preview.jpg`](../assets/social-preview.jpg)
(1280 × 640) via **Settings → General → Social preview → Edit → Upload
an image**. It is composed from the README hero artwork in
[`../assets/`](../assets/) — regenerate from
`unilorin-maps-hero-static.png` if the brand changes.

## License visibility

There is currently **no `LICENSE` file**, so GitHub shows no license and
default copyright (all rights reserved) applies. To make the project
open source as intended:

1. Choose a license with the project owner (MIT and Apache-2.0 are the
   usual choices for this stack; Apache-2.0 adds an express patent grant).
2. Add the `LICENSE` file at the repo root (GitHub's *Add file →
   Create new file → LICENSE* flow offers templates).
3. The README **License** section and the
   `github/license` badge update automatically once the file exists.

Note: the University of Ilorin name and crest belong to the University;
they identify the campus in this independent project and do not imply
official affiliation or endorsement (see the README License section).

## Suggested repository hygiene

- **Issues:** bug report and feature request templates are provided in
  `.github/ISSUE_TEMPLATE/`; the PR template is in
  `.github/PULL_REQUEST_TEMPLATE.md`; contributor guidance is in the
  root [`CONTRIBUTING.md`](../../CONTRIBUTING.md) (GitHub surfaces it
  automatically).
- **Releases:** tag the first release (e.g. `v1.0.0`) only when a tested,
  deployable build exists, with release notes summarising the milestone.
  No release is tagged yet.
- **Branch protection (optional):** require a passing `npm run build`
  check and PR review on `main` once CI exists; there is no CI workflow
  in the repo at time of writing.
- **About sidebar:** after setting the description/topics above, the
  README renders from the repo root automatically — no further action.

## README preview

The README was preview-rendered locally during preparation (markdown →
HTML, relative links/images validated programmatically). Re-check after
any edit by opening the repo on GitHub: hero GIF, badges, tables,
screenshots and the architecture SVG should all render; the static hero
image is used automatically for reduced-motion visitors via `<picture>`.
