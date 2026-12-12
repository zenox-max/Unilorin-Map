# UNILORIN Maps — documentation index

Start here. The [README](../README.md) is the project front page; the
pages below go deeper.

| Document | Contents |
|---|---|
| [Architecture audit & migration plan](ARCHITECTURE.md) | Verified current architecture, endpoint/schema inventory, integration state, and the phased (experimental) Rust backend migration plan. The Node backend described there remains the production implementation. |
| [Development setup & configuration](development/setup.md) | Prerequisites, running locally, production/static hosting, every environment variable, the Docker backend, self-hosted OSRM step-by-step, OAuth provider setup, development commands and checks. |
| [Backend API reference](development/api.md) | Endpoint inventory for the Express API: auth, Map Studio store, community places/media/reviews/moderation, elevation proxy and OAuth integrations. |
| [Guide: Map Studio, survey & community places](guides/community-and-studio.md) | How the editor, offline field survey, place profiles, contributions and moderation flows work from a user's point of view. |
| [Design system & motion](guides/design-system.md) | Colour, typography, spacing/radius/elevation tokens, panel surfaces, focus and responsive rules behind `src/style.css`. |
| [GitHub presentation recommendations](github/presentation.md) | Repository description, topics, social preview, license and hygiene steps to apply in GitHub settings (manual; nothing is changed remotely by these docs). |
| [Free domain plan](github/free-domain-plan.md) | Prepared (not deployed) plan for a free `*.is-a.dev` name on Cloudflare Pages, with the draft application files under [`github/is-a.dev-application/`](github/is-a.dev-application/). |
| [Screenshots](assets/screenshots/README.md) | Genuine app captures used in the README gallery, with refresh instructions. |

## Assets

| Asset | Use |
|---|---|
| [`assets/unilorin-logo.png`](assets/unilorin-logo.png) | University of Ilorin crest (identical to `public/logo.png`, the asset the app itself uses) |
| [`assets/unilorin-maps-hero.gif`](assets/unilorin-maps-hero.gif) | Animated README hero — roads and a walking route draw themselves across a campus grid, markers appear, and the title is revealed |
| [`assets/unilorin-maps-hero-static.png`](assets/unilorin-maps-hero-static.png) | Final frame of the hero animation; served automatically to reduced-motion visitors and as a plain-image fallback |
| [`assets/social-preview.jpg`](assets/social-preview.jpg) | 1280 × 640 GitHub social preview (see [presentation recommendations](github/presentation.md#social-preview-image)) |
| [`assets/architecture.svg`](assets/architecture.svg) | System architecture diagram (implemented components only) |
| [`assets/screenshots/`](assets/screenshots/) | Real captures of the running application |
