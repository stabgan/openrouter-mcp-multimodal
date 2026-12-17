# Metrics time series

Machine-written by `.github/workflows/metrics.yml` on `main`. Do not edit data by hand.
Each daily run appends:

- `metrics/snapshots/YYYY-MM-DD.json` — full snapshot (daily series included)
- `metrics/history.csv` — one rolling row per UTC day
- `metrics/badges/*.json` — shields.io endpoint badges (npm, PyPI, Docker, total)

Sources: npm registry + downloads API, PyPI + pypistats, Docker Hub, GitHub repo,
traffic/referrers/popular paths (when `METRICS_TOKEN` has `administration:read`) and GitHub Releases.
`total_downloads` is npm all-time + PyPI all-time + Docker pulls + GitHub release assets; `gh_referrer_views_14d` sums GitHub referrer views; `metrics/badges/*.json` feeds the README all-time badges.
