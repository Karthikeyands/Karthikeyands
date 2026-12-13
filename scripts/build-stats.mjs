// Builds the GitHub stats cards on the profile README, in dark and light themes, into dist/.
//
// The workflow runs this with GITHUB_TOKEN. That token can read the contribution calendar,
// which includes private contributions because the profile shows them, but it cannot see
// private commits, pull requests or repositories. Those totals come from stats.json, which
// a run with your own access refreshes:
//
//   GH_TOKEN=$(gh auth token) node scripts/build-stats.mjs

import { mkdir, readFile, writeFile } from 'node:fs/promises';

const LOGIN = process.env.GITHUB_REPOSITORY_OWNER || 'Karthikeyands';
const TOKEN = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
const BASELINE_FILE = new URL('../stats.json', import.meta.url);
const OUTPUT_DIR = new URL('../dist/', import.meta.url);
const TODAY = new Date().toISOString().slice(0, 10);
const FONT = "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'Noto Sans', Helvetica, Arial, sans-serif";

const THEMES = {
  dark: {
    card: '#161b22',
    border: '#30363d',
    title: '#58a6ff',
    text: '#e6edf3',
    subtle: '#9198a1',
    muted: '#6e7681',
    accentStart: '#58a6ff',
    accentEnd: '#bc8cff',
    fire: '#ff9a5c',
  },
  light: {
    card: '#ffffff',
    border: '#d1d9e0',
    title: '#0969da',
    text: '#1f2328',
    subtle: '#59636e',
    muted: '#818b98',
    accentStart: '#0969da',
    accentEnd: '#8250df',
    fire: '#d1581a',
  },
};

// GitHub API

const request = async (url, options = {}) => {
  const response = await fetch(url, {
    ...options,
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${TOKEN}`,
      'user-agent': 'profile-stats',
      ...options.headers,
    },
  });
  if (!response.ok) throw new Error(`GitHub API returned ${response.status} for ${url}`);
  return response.json();
};

const graphql = async (query, variables = {}) => {
  const { data, errors } = await request('https://api.github.com/graphql', {
    method: 'POST',
    body: JSON.stringify({ query, variables }),
  });
  if (errors) throw new Error(errors.map(({ message }) => message).join('; '));
  return data;
};

const hasFullAccess = async () => {
  try {
    const { viewer } = await graphql('{ viewer { login } }');
    return viewer.login.toLowerCase() === LOGIN.toLowerCase();
  } catch {
    return false;
  }
};

const CALENDAR_QUERY = `query($login: String!, $from: DateTime!, $to: DateTime!) {
  user(login: $login) {
    contributionsCollection(from: $from, to: $to) {
      contributionCalendar { weeks { contributionDays { date contributionCount } } }
    }
  }
}`;

const fetchContributionCounts = async () => {
  const { user } = await graphql(
    'query($login: String!) { user(login: $login) { contributionsCollection { contributionYears } } }',
    { login: LOGIN },
  );
  const now = new Date();
  const counts = new Map();
  for (const year of user.contributionsCollection.contributionYears) {
    const yearEnd = new Date(Date.UTC(year, 11, 31, 23, 59, 59));
    const { user: yearly } = await graphql(CALENDAR_QUERY, {
      login: LOGIN,
      from: new Date(Date.UTC(year, 0, 1)).toISOString(),
      to: (yearEnd < now ? yearEnd : now).toISOString(),
    });
    for (const week of yearly.contributionsCollection.contributionCalendar.weeks) {
      for (const { date, contributionCount } of week.contributionDays) counts.set(date, contributionCount);
    }
  }
  return counts;
};

const TOTALS_QUERY = `query($login: String!) {
  user(login: $login) {
    pullRequests { totalCount }
    mergedPullRequests: pullRequests(states: MERGED) { totalCount }
    repositories(ownerAffiliations: OWNER, isFork: false) { totalCount }
  }
}`;

const fetchTotals = async () => {
  const [{ user }, commitSearch] = await Promise.all([
    graphql(TOTALS_QUERY, { login: LOGIN }),
    request(`https://api.github.com/search/commits?q=${encodeURIComponent(`author:${LOGIN}`)}&per_page=1`),
  ]);
  return {
    commits: commitSearch.total_count,
    pullRequests: user.pullRequests.totalCount,
    mergedPullRequests: user.mergedPullRequests.totalCount,
    repositories: user.repositories.totalCount,
  };
};

// Languages are counted from source files, not GitHub's per-repository totals, which also
// count copied tooling, generated code and content files.
const LANGUAGE_BY_EXTENSION = {
  ts: 'TypeScript', tsx: 'TypeScript', mts: 'TypeScript', cts: 'TypeScript',
  js: 'JavaScript', jsx: 'JavaScript', mjs: 'JavaScript', cjs: 'JavaScript',
  py: 'Python', c: 'C', h: 'C', cpp: 'C++', cc: 'C++', hpp: 'C++', ino: 'C++',
  swift: 'Swift', kt: 'Kotlin', java: 'Java', go: 'Go', dart: 'Dart', rs: 'Rust',
  css: 'CSS', scss: 'SCSS', html: 'HTML', sh: 'Shell', sql: 'SQL',
};
const LANGUAGE_COLORS = {
  TypeScript: '#3178c6', JavaScript: '#f1e05a', Python: '#3572A5', C: '#555555', 'C++': '#f34b7d',
  Swift: '#F05138', Kotlin: '#A97BFF', Java: '#b07219', Go: '#00ADD8', Dart: '#00B4AB', Rust: '#dea584',
  CSS: '#663399', SCSS: '#c6538c', HTML: '#e34c26', Shell: '#89e051', SQL: '#e38c00',
};
// Dependencies, build output, generated native projects, data, docs and hidden tool folders.
const IGNORED_PATH =
  /(^|\/)(\.[^/]+|node_modules|vendor|dist|build|out|coverage|web-build|android|ios|Pods|data|mocks|__mocks__|[Dd]ocs?|[Dd]ocumentation)(\/|$)|\.(min\.js|min\.css|bundle\.js)$/;
const MAX_SOURCE_FILE_BYTES = 150 * 1024;

const REPOSITORIES_QUERY = `query($login: String!, $cursor: String) {
  user(login: $login) {
    repositories(ownerAffiliations: OWNER, isFork: false, first: 100, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      nodes { name defaultBranchRef { name } }
    }
  }
}`;

const fetchOwnRepositories = async () => {
  const repositories = [];
  let cursor = null;
  do {
    const { user } = await graphql(REPOSITORIES_QUERY, { login: LOGIN, cursor });
    repositories.push(...user.repositories.nodes.filter(({ defaultBranchRef }) => defaultBranchRef));
    const { hasNextPage, endCursor } = user.repositories.pageInfo;
    cursor = hasNextPage ? endCursor : null;
  } while (cursor);
  return repositories;
};

const fetchLanguages = async () => {
  const totals = new Map();
  for (const { name, defaultBranchRef } of await fetchOwnRepositories()) {
    const { tree } = await request(
      `https://api.github.com/repos/${LOGIN}/${name}/git/trees/${encodeURIComponent(defaultBranchRef.name)}?recursive=1`,
    );
    for (const { type, path, size } of tree) {
      const language = LANGUAGE_BY_EXTENSION[path.split('.').pop().toLowerCase()];
      if (type !== 'blob' || !language || size > MAX_SOURCE_FILE_BYTES || IGNORED_PATH.test(path)) continue;
      totals.set(language, (totals.get(language) ?? 0) + size);
    }
  }
  return [...totals]
    .map(([name, size]) => ({ name, color: LANGUAGE_COLORS[name], size }))
    .sort((a, b) => b.size - a.size);
};

// Contribution streaks

const addDays = (date, amount) => {
  const next = new Date(`${date}T00:00:00Z`);
  next.setUTCDate(next.getUTCDate() + amount);
  return next.toISOString().slice(0, 10);
};

const toDailySeries = (counts) => {
  const dates = [...counts.keys()].sort();
  const days = [];
  for (let date = dates[0]; dates.length > 0 && date <= dates.at(-1); date = addDays(date, 1)) {
    days.push({ date, count: counts.get(date) ?? 0 });
  }
  return days;
};

const findCurrentStreak = (days) => {
  let end = days.length - 1;
  // An empty square for today does not end the streak until the day is over.
  while (end >= 0 && days[end].count === 0 && days[end].date >= TODAY) end -= 1;
  let start = end;
  while (start >= 0 && days[start].count > 0) start -= 1;
  const length = end - start;
  return length > 0 ? { start: days[start + 1].date, end: days[end].date, length } : { length: 0 };
};

const summarizeContributions = (days) => {
  let longest = { length: 0 };
  let run = { length: 0 };
  for (const { date, count } of days) {
    run = count > 0 ? { start: run.start ?? date, end: date, length: run.length + 1 } : { length: 0 };
    if (run.length > longest.length) longest = run;
  }
  const activeDays = days.filter(({ count }) => count > 0);
  return {
    total: days.reduce((sum, { count }) => sum + count, 0),
    activeDays: activeDays.length,
    firstDay: activeDays[0]?.date,
    current: findCurrentStreak(days),
    longest,
  };
};

const collectStats = async () => {
  const fullAccess = await hasFullAccess();
  const summary = summarizeContributions(toDailySeries(await fetchContributionCounts()));
  if (fullAccess) {
    const [totals, languages] = await Promise.all([fetchTotals(), fetchLanguages()]);
    await writeFile(BASELINE_FILE, `${JSON.stringify({ updated: TODAY, totals, languages }, null, 2)}\n`);
    return { fullAccess, summary, totals, languages };
  }
  // GITHUB_TOKEN only sees public work, so never show less than the last full run found.
  const baseline = JSON.parse(await readFile(BASELINE_FILE, 'utf8'));
  const publicTotals = await fetchTotals().catch(() => ({}));
  const totals = Object.fromEntries(
    Object.entries(baseline.totals).map(([key, value]) => [key, Math.max(value, publicTotals[key] ?? 0)]),
  );
  return { fullAccess, summary, totals, languages: baseline.languages };
};

// Rendering

const escapeXml = (value) =>
  String(value).replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);

const formatNumber = (value) => new Intl.NumberFormat('en-US').format(value);

const formatDate = (date, withYear) =>
  new Date(`${date}T00:00:00Z`).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: withYear ? 'numeric' : undefined,
    timeZone: 'UTC',
  });

const formatRange = ({ start, end }) => {
  if (!start) return 'No streak yet';
  const thisYear = TODAY.slice(0, 4);
  const withYear = !start.startsWith(thisYear) || !end.startsWith(thisYear);
  const from = formatDate(start, withYear);
  return start === end ? from : `${from} – ${formatDate(end, withYear)}`;
};

const text = (x, y, content, { size = 14, weight = 400, fill, anchor = 'start' }) =>
  `<text x="${x}" y="${y}" font-size="${size}" font-weight="${weight}" fill="${fill}" text-anchor="${anchor}">${escapeXml(content)}</text>`;

const panel = (x, width, height, theme) =>
  `<rect x="${x + 0.5}" y="0.5" width="${width - 1}" height="${height - 1}" rx="10" fill="${theme.card}" stroke="${theme.border}"/>`;

const svgDocument = ({ width, height, title, defs = '', body }) => `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-labelledby="title">
<title id="title">${escapeXml(title)}</title>
<style>text { font-family: ${FONT}; }</style>
<defs>${defs}</defs>
${body.join('\n')}
</svg>
`;

const ICONS = {
  pullRequest:
    '<circle cx="4" cy="3.5" r="1.75"/><circle cx="4" cy="12.5" r="1.75"/><circle cx="12" cy="12.5" r="1.75"/><path d="M4 5.25v5.5M12 10.75V6a2.5 2.5 0 0 0-2.5-2.5H7.75M9.5 1.75 7.75 3.5 9.5 5.25"/>',
  merged: '<circle cx="8" cy="8" r="6.25"/><path d="m5.25 8.25 1.9 1.9 3.6-3.9"/>',
  calendar: '<rect x="2" y="3" width="12" height="11" rx="1.75"/><path d="M2 6.75h12M5.25 1.5v3M10.75 1.5v3"/>',
  repository: '<path d="M3 13V3a1.5 1.5 0 0 1 1.5-1.5H13v10H4.5A1.5 1.5 0 0 0 3 13a1.5 1.5 0 0 0 1.5 1.5H13"/>',
};
const FLAME =
  'M8 15c-3 0-5-2.1-5-4.9 0-2.4 1.6-3.9 2.7-5.3.2 1.2.8 2 1.6 2.4C7.1 4.6 7.9 2.6 9.6 1c.2 2.3 1.4 3.4 2.4 4.7.8 1.1 1.3 2.2 1.3 3.9C13.3 12.8 11 15 8 15Z';

const icon = (name, x, y, color) =>
  `<g transform="translate(${x} ${y})" fill="none" stroke="${color}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">${ICONS[name]}</g>`;

const STATS_HEIGHT = 210;
const PANEL_WIDTH = 485;
const STREAK_X = 495;

const renderStatsCard = ({ totals, summary }, theme) => {
  const commits = `${formatNumber(totals.commits)}+`;
  const rows = [
    ['pullRequest', 'Pull requests', `${formatNumber(totals.pullRequests)}+`],
    ['merged', 'Pull requests merged', `${formatNumber(totals.mergedPullRequests)}+`],
    ['calendar', 'Active days', formatNumber(summary.activeDays)],
    ['repository', 'Repositories', formatNumber(totals.repositories)],
  ];
  const columns = [
    {
      x: 81,
      value: summary.total,
      label: 'Total Contributions',
      range: summary.firstDay ? `${formatDate(summary.firstDay, true)} – Present` : 'No contributions yet',
    },
    { x: 243, value: summary.current.length, label: 'Current Streak', range: formatRange(summary.current), highlight: true },
    { x: 404, value: summary.longest.length, label: 'Longest Streak', range: formatRange(summary.longest) },
  ];

  const statsPanel = [
    panel(0, PANEL_WIDTH, STATS_HEIGHT, theme),
    text(24, 38, 'GitHub Stats', { size: 18, weight: 600, fill: theme.title }),
    ...rows.flatMap(([name, label, value], index) => {
      const y = 78 + index * 30;
      return [
        icon(name, 24, y - 12.5, theme.title),
        text(50, y, label, { size: 14, weight: 500, fill: theme.text }),
        text(282, y, value, { size: 14, weight: 700, fill: theme.text, anchor: 'end' }),
      ];
    }),
    `<circle cx="392" cy="104" r="56" fill="none" stroke="url(#ring)" stroke-width="8"/>`,
    text(392, 108, commits, { size: commits.length > 7 ? 20 : 24, weight: 700, fill: theme.text, anchor: 'middle' }),
    text(392, 128, 'total commits', { size: 12, weight: 500, fill: theme.subtle, anchor: 'middle' }),
    text(24, 192, `Includes private work · Updated ${formatDate(TODAY, true)}`, { size: 11, fill: theme.muted }),
  ];

  const streakPanel = [
    panel(STREAK_X, PANEL_WIDTH, STATS_HEIGHT, theme),
    `<g transform="translate(${STREAK_X} 0)">`,
    text(24, 38, 'Contribution Streak', { size: 18, weight: 600, fill: theme.title }),
    `<path d="M162 62V190M323 62V190" stroke="${theme.border}"/>`,
    `<circle cx="243" cy="104" r="36" fill="none" stroke="${theme.fire}" stroke-width="5"/>`,
    `<circle cx="243" cy="68" r="12" fill="${theme.card}"/>`,
    `<path transform="translate(235 60)" d="${FLAME}" fill="${theme.fire}"/>`,
    ...columns.flatMap(({ x, value, label, range, highlight }) => [
      text(x, 114, formatNumber(value), { size: 28, weight: 700, fill: theme.text, anchor: 'middle' }),
      text(x, 164, label, { size: 13, weight: highlight ? 700 : 600, fill: highlight ? theme.fire : theme.subtle, anchor: 'middle' }),
      text(x, 184, range, { size: 11.5, fill: theme.muted, anchor: 'middle' }),
    ]),
    '</g>',
  ];

  return svgDocument({
    width: STREAK_X + PANEL_WIDTH,
    height: STATS_HEIGHT,
    title:
      `GitHub stats: ${commits} commits, ${rows.map(([, label, value]) => `${label.toLowerCase()} ${value}`).join(', ')}. ` +
      `${formatNumber(summary.total)} contributions, current streak ${summary.current.length} days, longest streak ${summary.longest.length} days.`,
    defs: `<linearGradient id="ring" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${theme.accentStart}"/><stop offset="1" stop-color="${theme.accentEnd}"/></linearGradient>`,
    body: [...statsPanel, ...streakPanel],
  });
};

const LANGUAGE_SLOTS = 8;
const MIN_SHARE = 0.001;

const shareOfLanguages = (languages) => {
  const total = languages.reduce((sum, { size }) => sum + size, 0);
  const visible = languages.filter(({ size }) => size / total >= MIN_SHARE);
  const shown = visible.length > LANGUAGE_SLOTS ? visible.slice(0, LANGUAGE_SLOTS - 1) : visible;
  const rest = total - shown.reduce((sum, { size }) => sum + size, 0);
  const entries = rest / total >= MIN_SHARE ? [...shown, { name: 'Other', color: null, size: rest }] : shown;
  return entries.map((language) => ({ ...language, share: language.size / total }));
};

const renderLanguagesCard = ({ totals, languages }, theme) => {
  const width = 980;
  const height = 150;
  const barX = 24;
  const barWidth = width - 2 * barX;
  const entries = shareOfLanguages(languages);

  let offset = barX;
  const segments = entries.map(({ color, share }, index) => {
    const isLast = index === entries.length - 1;
    const segmentWidth = isLast ? barX + barWidth - offset : share * barWidth;
    const segment = `<rect x="${offset.toFixed(2)}" y="58" width="${Math.max(segmentWidth - (isLast ? 0 : 2), 1).toFixed(2)}" height="12" fill="${color ?? theme.muted}"/>`;
    offset += segmentWidth;
    return segment;
  });

  const legend = entries.map(({ name, color, share }, index) => {
    const x = barX + (index % 4) * 233;
    const y = 104 + Math.floor(index / 4) * 28;
    return (
      `<circle cx="${x + 6}" cy="${y - 4.5}" r="5.5" fill="${color ?? theme.muted}"/>` +
      `<text x="${x + 19}" y="${y}" font-size="13" font-weight="600" fill="${theme.text}">${escapeXml(name)} ` +
      `<tspan font-weight="400" fill="${theme.subtle}">${(share * 100).toFixed(1)}%</tspan></text>`
    );
  });

  return svgDocument({
    width,
    height,
    title: `Most used languages: ${entries.map(({ name, share }) => `${name} ${(share * 100).toFixed(1)}%`).join(', ')}`,
    defs: `<clipPath id="bar"><rect x="${barX}" y="58" width="${barWidth}" height="12" rx="6"/></clipPath>`,
    body: [
      panel(0, width, height, theme),
      text(24, 38, 'Most Used Languages', { size: 18, weight: 600, fill: theme.title }),
      text(width - 24, 38, `Across ${formatNumber(totals.repositories)} repositories, private ones included`, {
        size: 12,
        fill: theme.muted,
        anchor: 'end',
      }),
      `<g clip-path="url(#bar)">${segments.join('')}</g>`,
      ...legend,
    ],
  });
};

if (!TOKEN) throw new Error('Set GH_TOKEN (locally) or GITHUB_TOKEN (in Actions).');

const stats = await collectStats();
await mkdir(OUTPUT_DIR, { recursive: true });
for (const [name, theme] of Object.entries(THEMES)) {
  await writeFile(new URL(`stats-${name}.svg`, OUTPUT_DIR), renderStatsCard(stats, theme));
  await writeFile(new URL(`languages-${name}.svg`, OUTPUT_DIR), renderLanguagesCard(stats, theme));
}
console.log(
  `${stats.fullAccess ? 'Full' : 'Public-only'} access. Totals ${JSON.stringify(stats.totals)}; ` +
    `${stats.summary.total} contributions on ${stats.summary.activeDays} days; ` +
    `streak ${stats.summary.current.length} (longest ${stats.summary.longest.length}).`,
);
