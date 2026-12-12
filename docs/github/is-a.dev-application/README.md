# is-a.dev application — prepared draft (do not submit from here)

Everything in this folder is a **prepared draft only**. Nothing has been
submitted to is-a.dev, and no deployment exists yet.

When deployment time comes (see the
[free-domain plan](../free-domain-plan.md) for the full sequence):

1. Deploy the frontend to Cloudflare Pages first
   (`<project>.pages.dev`) — is-a.dev requires a live, substantive site.
2. Fork `is-a-dev/register` with your own GitHub account.
3. Copy `domains/unilorin-map.json` into your fork's `domains/` folder.
   If your Pages project name isn't `unilorin-map`, update the `CNAME`
   value to match (`<your-project>.pages.dev`).
4. Open the pull request using `pull-request-draft.md` as a skeleton —
   rewritten in your own words, with the live URL and a screenshot
   filled in. is-a.dev does not accept AI-generated applications.
5. After the PR merges, add `unilorin-map.is-a.dev` as a custom domain
   in the Cloudflare Pages project dashboard.

If `unilorin-map` is taken, the fallback names in ranked order are
listed in the [free-domain plan](../free-domain-plan.md#chosen-path-and-why) —
just rename the JSON file and CNAME target accordingly.
