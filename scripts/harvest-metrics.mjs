#!/usr/bin/env node
/**
 * Harvest npm, PyPI, Docker Hub, GitHub traffic and GitHub Releases, then write:
 *   metrics/snapshots/<YYYY-MM-DD>.json — full dated snapshot
 *   metrics/history.csv               — rolling CSV (one row per UTC day)
 *
 * Env:
 *   REPO      "<owner>/<repo>" (default stabgan/openrouter-mcp-multimodal)
 *   GH_TOKEN  GitHub token; set METRICS_TOKEN for traffic endpoints
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';

const REPO = process.env.REPO || 'stabgan/openrouter-mcp-multimodal';
const GH_TOKEN = process.env.GH_TOKEN;
const NPM_PKG = '@stabgan/openrouter-mcp-multimodal';
const PYPI_PKG = 'mcp-server-openrouter-multimodal';
const DOCKER_REPO = 'stabgan/openrouter-mcp-multimodal';
const NPM_RANGE_FLOOR = '2025-07-01';
const TODAY = new Date().toISOString().slice(0, 10);
const ROOT = process.cwd();
const SNAPSHOT_DIR = path.join(ROOT, 'metrics', 'snapshots');
const HISTORY_PATH = path.join(ROOT, 'metrics', 'history.csv');
const BADGES_DIR = path.join(ROOT, 'metrics', 'badges');

const CSV_COLUMNS = [
  'date',
  'npm_day',
  'npm_week',
  'npm_month',
  'npm_alltime',
  'npm_latest',
  'docker_pulls',
  'docker_tags',
  'gh_stars',
  'gh_forks',
  'gh_views_14d',
  'gh_views_unique_14d',
  'gh_clones_14d',
  'gh_clones_unique_14d',
  'pypi_day',
  'pypi_week',
  'pypi_month',
  'pypi_alltime',
  'gh_release_downloads',
  'total_downloads',
  'gh_referrer_views_14d',
];

async function getJSON(url, headers = {}, attempt = 1) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(30_000) });
  if (res.ok) return res.json();
  if ((res.status === 429 || res.status === 503) && attempt <= 3) {
    const retryAfter = Number(res.headers.get('retry-after'));
    const wait = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : attempt * 5000;
    console.warn(`retry ${attempt}/3 after HTTP ${res.status} on ${url} (waiting ${wait}ms)`);
    await new Promise((resolve) => setTimeout(resolve, wait));
    return getJSON(url, headers, attempt + 1);
  }
  const body = await res.text().catch(() => '');
  const snippet = body.length > 300 ? `${body.slice(0, 300)}…` : body;
  throw new Error(`${url} -> HTTP ${res.status}: ${snippet}`);
}

async function harvestNpm() {
  const encoded = encodeURIComponent(NPM_PKG);
  const registry = await getJSON(`https://registry.npmjs.org/${encoded}`);
  const versionTimes = registry.time ?? {};
  const created = versionTimes.created?.slice(0, 10) ?? NPM_RANGE_FLOOR;
  const rangeStart = created < NPM_RANGE_FLOOR ? created : NPM_RANGE_FLOOR;
  const [day, week, month, range] = await Promise.all([
    getJSON(`https://api.npmjs.org/downloads/point/last-day/${encoded}`),
    getJSON(`https://api.npmjs.org/downloads/point/last-week/${encoded}`),
    getJSON(`https://api.npmjs.org/downloads/point/last-month/${encoded}`),
    getJSON(`https://api.npmjs.org/downloads/range/${rangeStart}:${TODAY}/${encoded}`),
  ]);
  const versions = Object.keys(versionTimes)
    .filter((version) => version !== 'created' && version !== 'modified')
    .sort((a, b) => new Date(versionTimes[a]) - new Date(versionTimes[b]));
  const latest = registry['dist-tags']?.latest ?? null;
  const daily = range.downloads ?? [];
  return {
    pkg: NPM_PKG,
    last_day: day.downloads ?? 0,
    last_week: week.downloads ?? 0,
    last_month: month.downloads ?? 0,
    alltime_since: rangeStart,
    alltime_downloads: daily.reduce((sum, point) => sum + (point.downloads ?? 0), 0),
    version_count: versions.length,
    latest_version: latest,
    latest_published_at: latest ? (versionTimes[latest] ?? null) : null,
    daily_series: daily,
  };
}

async function harvestPypi() {
  const [recent, overall, metadata] = await Promise.all([
    getJSON(`https://pypistats.org/api/packages/${PYPI_PKG}/recent`),
    getJSON(`https://pypistats.org/api/packages/${PYPI_PKG}/overall`),
    getJSON(`https://pypi.org/pypi/${PYPI_PKG}/json`),
  ]);
  const all = Array.isArray(overall.data) ? overall.data : [];
  // `with_mirrors` is the complete count; without_mirrors is a subset.
  const rows = all
    .filter((row) => row.category === 'with_mirrors')
    .map((row) => ({ day: row.date, downloads: row.downloads }))
    .sort((a, b) => a.day.localeCompare(b.day));
  const alltime = rows.reduce((sum, row) => sum + row.downloads, 0);
  return {
    pkg: PYPI_PKG,
    last_day: recent.data?.last_day ?? 0,
    last_week: recent.data?.last_week ?? 0,
    last_month: recent.data?.last_month ?? 0,
    alltime_since: rows[0]?.day ?? null,
    alltime_downloads: alltime,
    latest_version: metadata.info?.version ?? null,
    daily_series: rows,
  };
}

async function harvestDocker() {
  const base = `https://hub.docker.com/v2/repositories/${DOCKER_REPO}`;
  const [repo, tags] = await Promise.all([
    getJSON(`${base}/`),
    getJSON(`${base}/tags/?page_size=100`),
  ]);
  return {
    repo: DOCKER_REPO,
    pull_count: repo.pull_count ?? 0,
    star_count: repo.star_count ?? 0,
    last_updated: repo.last_updated ?? null,
    date_registered: repo.date_registered ?? null,
    tag_count: tags.count ?? 0,
    recent_tags: (tags.results ?? []).slice(0, 10).map((tag) => ({
      name: tag.name,
      pushed: tag.tag_last_pushed,
      size_bytes: tag.full_size,
    })),
  };
}

async function harvestGitHub() {
  if (!GH_TOKEN) throw new Error('GH_TOKEN env var required for GitHub metrics');
  const headers = {
    Authorization: `Bearer ${GH_TOKEN}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  const base = `https://api.github.com/repos/${REPO}`;
  const meta = await getJSON(base, headers);

  async function tryTraffic(endpoint) {
    try {
      return await getJSON(`${base}${endpoint}`, headers);
    } catch (err) {
      if (/HTTP (401|403|404)/.test(err.message)) {
        console.warn(`traffic ${endpoint}: ${err.message.slice(0, 80)}`);
        return null;
      }
      throw err;
    }
  }

  const [clones, views, referrers, paths, releases, stars] = await Promise.all([
    tryTraffic('/traffic/clones'),
    tryTraffic('/traffic/views'),
    tryTraffic('/traffic/popular/referrers'),
    tryTraffic('/traffic/popular/paths'),
    getJSON(`${base}/releases?per_page=100`, headers),
    getJSON(`${base}/stargazers?per_page=100`, {
      ...headers,
      Accept: 'application/vnd.github.star+json',
    }),
  ]);
  const releaseRows = releases.map((release) => {
    const assets = (release.assets ?? []).map((asset) => ({
      name: asset.name,
      downloads: asset.download_count ?? 0,
      size_bytes: asset.size ?? 0,
    }));
    return {
      tag: release.tag_name,
      published_at: release.published_at ?? null,
      downloads: assets.reduce((sum, asset) => sum + asset.downloads, 0),
      assets,
    };
  });
  return {
    repo: REPO,
    stars: meta.stargazers_count,
    forks: meta.forks_count,
    watchers: meta.subscribers_count,
    open_issues: meta.open_issues_count,
    size_kb: meta.size,
    created_at: meta.created_at,
    pushed_at: meta.pushed_at,
    clones_14d: clones ? { total: clones.count, unique: clones.uniques, daily: clones.clones } : null,
    views_14d: views ? { total: views.count, unique: views.uniques, daily: views.views } : null,
    referrers: referrers ?? [],
    popular_paths: paths ?? [],
    release_count: releaseRows.length,
    release_downloads: releaseRows.reduce((sum, release) => sum + release.downloads, 0),
    releases: releaseRows,
    stargazers: stars.map((star) => ({
      login: star.user?.login ?? null,
      starred_at: star.starred_at ?? null,
    })),
  };
}

function csvEscape(value) {
  const text = value === null || value === undefined ? '' : String(value);
  return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

async function updateHistory(snapshot) {
  const row = {
    date: TODAY,
    npm_day: snapshot.npm.last_day,
    npm_week: snapshot.npm.last_week,
    npm_month: snapshot.npm.last_month,
    npm_alltime: snapshot.npm.alltime_downloads,
    npm_latest: snapshot.npm.latest_version ?? '',
    docker_pulls: snapshot.docker.pull_count,
    docker_tags: snapshot.docker.tag_count,
    gh_stars: snapshot.github.stars,
    gh_forks: snapshot.github.forks,
    gh_views_14d: snapshot.github.views_14d?.total ?? '',
    gh_views_unique_14d: snapshot.github.views_14d?.unique ?? '',
    gh_clones_14d: snapshot.github.clones_14d?.total ?? '',
    gh_clones_unique_14d: snapshot.github.clones_14d?.unique ?? '',
    pypi_day: snapshot.pypi.last_day,
    pypi_week: snapshot.pypi.last_week,
    pypi_month: snapshot.pypi.last_month,
    pypi_alltime: snapshot.pypi.alltime_downloads,
    gh_release_downloads: snapshot.github.release_downloads,
    total_downloads: snapshot.totals.downloads_alltime,
    gh_referrer_views_14d: snapshot.github.referrers.reduce((sum, row) => sum + row.count, 0),
  };

  let existing = '';
  try {
    existing = await fs.readFile(HISTORY_PATH, 'utf8');
  } catch {
    /* first run */
  }
  const lines = existing.split('\n').filter(Boolean);
  let oldHeader = CSV_COLUMNS;
  const kept = [];
  if (lines.length) {
    const header = lines[0].replace(/^\uFEFF/, '').split(',');
    oldHeader = header;
    const missing = CSV_COLUMNS.filter((column) => !header.includes(column));
    if (missing.length) {
      kept.push([...header, ...missing].map(csvEscape).join(','));
      for (const line of lines.slice(1)) {
        const cells = line.split(',');
        while (cells.length < header.length + missing.length) cells.push('');
        kept.push(cells.join(','));
      }
    } else {
      kept.push(lines[0]);
      for (const line of lines.slice(1)) kept.push(line);
    }
  } else {
    kept.push(CSV_COLUMNS.join(','));
  }
  const header = kept[0].split(',');
  const filtered = kept.filter((line, index) => index === 0 || !line.startsWith(`${TODAY},`));
  const ordered = CSV_COLUMNS.map((column) => {
    const index = header.indexOf(column);
    return index >= 0 ? row[column] : '';
  });
  filtered.push(ordered.map(csvEscape).join(','));
  await fs.writeFile(HISTORY_PATH, `${filtered.join('\n')}\n`);
}

async function writeBadges(snapshot) {
  const fmt = new Intl.NumberFormat('en-US');
  const badges = {
    npm: {
      label: 'npm all-time downloads',
      message: fmt.format(snapshot.npm.alltime_downloads),
      color: 'cb3837',
    },
    pypi: {
      label: 'PyPI all-time downloads',
      message: fmt.format(snapshot.pypi.alltime_downloads),
      color: '3775A9',
    },
    docker: {
      label: 'Docker Hub pulls',
      message: fmt.format(snapshot.docker.pull_count),
      color: '2496ed',
    },
    total: {
      label: 'total downloads',
      message: fmt.format(snapshot.totals.downloads_alltime),
      color: 'brightgreen',
    },
  };
  await fs.mkdir(BADGES_DIR, { recursive: true });
  for (const [name, badge] of Object.entries(badges)) {
    await fs.writeFile(
      path.join(BADGES_DIR, `${name}.json`),
      `${JSON.stringify({ schemaVersion: 1, ...badge })}\n`,
    );
  }
}

async function main() {
  const [npm, pypi, docker, github] = await Promise.all([
    harvestNpm(),
    harvestPypi(),
    harvestDocker(),
    harvestGitHub(),
  ]);
  const downloadsAlltime =
    npm.alltime_downloads + pypi.alltime_downloads + docker.pull_count + github.release_downloads;
  const snapshot = {
    captured_at: new Date().toISOString(),
    date: TODAY,
    npm,
    pypi,
    docker,
    github,
    totals: {
      downloads_alltime: downloadsAlltime,
      npm_pypi_month: npm.last_month + pypi.last_month,
      npm_pypi_day: npm.last_day + pypi.last_day,
    },
  };
  await fs.mkdir(SNAPSHOT_DIR, { recursive: true });
  const snapshotPath = path.join(SNAPSHOT_DIR, `${TODAY}.json`);
  await fs.writeFile(snapshotPath, `${JSON.stringify(snapshot, null, 2)}\n`);
  await updateHistory(snapshot);
  await writeBadges(snapshot);
  console.log(
    JSON.stringify({
      date: TODAY,
      npm_month: npm.last_month,
      pypi_month: pypi.last_month,
      docker_pulls: docker.pull_count,
      alltime_downloads: downloadsAlltime,
      stars: github.stars,
      forks: github.forks,
      release_downloads: github.release_downloads,
    }),
  );
}

main().catch((err) => {
  console.error('metrics harvest failed:', err);
  process.exit(1);
});
