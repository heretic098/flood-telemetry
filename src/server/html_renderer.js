/**
 * Server-Side HTML Partial Renderer, Import Map & Canonical Redirects (Issue #118)
 *
 * Extracted from `server.js` to keep static HTML assembly, page metadata,
 * version-stamped import maps, and canonical host/extensionless redirects
 * in a focused module.
 */

import fs from 'node:fs';
import path from 'node:path';

export const CANONICAL_ORIGIN = 'https://floodtelemetry.uk';
export const CANONICAL_APEX_HOST = 'floodtelemetry.uk';
export const WWW_REDIRECT_HOST = 'www.floodtelemetry.uk';

export const EXTENSIONLESS_PAGE_REDIRECTS = Object.freeze({
  '/index': '/',
  '/index/': '/',
  '/roads': '/roads.html',
  '/roads/': '/roads.html',
  '/topology': '/topology.html',
  '/topology/': '/topology.html',
  '/rainfall': '/rainfall.html',
  '/rainfall/': '/rainfall.html',
  '/methodology': '/methodology.html',
  '/methodology/': '/methodology.html'
});

export const PAGE_META_MAP = Object.freeze({
  'index.html': {
    title: 'Somerset Levels Flood &amp; Infrastructure Status',
    description: 'Real-time river levels, emergency highway passability, spillways, pumping stations &amp; lowland moors telemetry for the Somerset Levels.',
    ogTitle: 'Somerset Levels Flood &amp; Infrastructure Status',
    ogDescription: 'Real-time river levels, highway passability, spillways, pumping stations &amp; lowland moors telemetry for the Somerset Levels.',
    canonicalUrl: `${CANONICAL_ORIGIN}/`
  },
  'roads.html': {
    title: 'Somerset Levels Road Network &amp; Access Status | Flood Telemetry',
    description: 'Real-time highway passability, flood gate statuses, and road clearance estimates for monitored Somerset Levels road corridors.',
    ogTitle: 'Somerset Levels Road Network &amp; Access Status | Flood Telemetry',
    ogDescription: 'Real-time highway passability, flood gate statuses, and road clearance estimates for monitored Somerset Levels road corridors.',
    canonicalUrl: `${CANONICAL_ORIGIN}/roads.html`
  },
  'topology.html': {
    title: 'River Network Topology Map | Somerset Levels Flood Status',
    description: 'Interactive topological schematic of the River Tone, River Parrett, and connected lowland moor basins across Somerset.',
    ogTitle: 'River Network Topology Map | Somerset Levels Flood Status',
    ogDescription: 'Interactive topological schematic of the River Tone, River Parrett, and connected lowland moor basins across Somerset.',
    canonicalUrl: `${CANONICAL_ORIGIN}/topology.html`
  },
  'rainfall.html': {
    title: 'Somerset Levels Catchment Rainfall &amp; Raingauges | Flood Telemetry',
    description: 'Live 15-minute tipping-bucket raingauge telemetry across 14 UK Environment Agency stations covering Somerset Levels upland headwaters and lowland moors.',
    ogTitle: 'Somerset Levels Catchment Rainfall &amp; Raingauges | Flood Telemetry',
    ogDescription: 'Live 15-minute tipping-bucket raingauge telemetry across 14 UK Environment Agency stations covering Somerset Levels upland headwaters and lowland moors.',
    canonicalUrl: `${CANONICAL_ORIGIN}/rainfall.html`
  },
  'methodology.html': {
    title: 'Methodology & Telemetry Provenance | Somerset Levels Flood Status',
    description: 'Hydrological methodology, hydraulic calculations, physical benchmarks and open data provenance for the Somerset Levels flood telemetry dashboard.',
    ogTitle: 'Methodology &amp; Telemetry Provenance | Somerset Levels Flood Status',
    ogDescription: 'Hydrological methodology, hydraulic calculations, physical benchmarks and open data provenance for the Somerset Levels flood telemetry dashboard.',
    canonicalUrl: `${CANONICAL_ORIGIN}/methodology.html`
  }
});

/**
 * Recursively collects relative `.js` file paths under `dir`.
 *
 * @param {string} dir
 * @param {string} [prefix='']
 * @returns {string[]}
 */
export function collectRelativeJsFiles(dir, prefix = '') {
  if (!fs.existsSync(dir)) return [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const results = [];
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      results.push(...collectRelativeJsFiles(path.join(dir, entry.name), rel));
    } else if (entry.isFile() && (entry.name.endsWith('.js') || (prefix.startsWith('config') && entry.name.endsWith('.json')))) {
      results.push(rel);
    }
  }
  return results;
}

/**
 * Resolves 301 canonical host (`www.` -> apex) and extensionless page redirects.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {URL} urlObj
 * @returns {string|null}
 */
export function resolveCanonicalRedirect(req, urlObj) {
  const rawHost = String(req.headers.host || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  const requestHostname = rawHost.replace(/:\d+$/, '').replace(/\.+$/, '');
  const isWwwHost = requestHostname === WWW_REDIRECT_HOST;

  // Normalize leading slashes/backslashes so authority-relative paths (e.g. //evil.com) never leave origin
  const safePath = '/' + String(urlObj.pathname || '/').replace(/^[/\\]+/, '');
  const mappedPath = Object.hasOwn(EXTENSIONLESS_PAGE_REDIRECTS, safePath.toLowerCase())
    ? EXTENSIONLESS_PAGE_REDIRECTS[safePath.toLowerCase()]
    : null;

  if (!isWwwHost && !mappedPath) {
    return null;
  }

  const targetPath = mappedPath || safePath;
  const search = urlObj.search || '';
  if (isWwwHost || requestHostname === CANONICAL_APEX_HOST) {
    return `${CANONICAL_ORIGIN}${targetPath}${search}`;
  }
  return `${targetPath}${search}`;
}

/**
 * Creates the server-side HTML partial renderer bound to `publicDir`, `partialsDir`, and `assetVersion`.
 *
 * @param {object} config
 * @param {string} config.publicDir
 * @param {string} config.partialsDir
 * @param {string} config.assetVersion
 */
export function createHtmlRenderer({ publicDir, partialsDir, assetVersion }) {
  const clientJsFiles = collectRelativeJsFiles(path.join(publicDir, 'js')).sort();
  const importMapTag = `<script type="importmap">${JSON.stringify({
    imports: Object.fromEntries(
      clientJsFiles.flatMap(rel => [
        [`/js/${rel}`, `/js/${rel}?v=${assetVersion}`],
        [`/somerset/js/${rel}`, `/somerset/js/${rel}?v=${assetVersion}`]
      ])
    )
  })}</script>`;

  const partialsCache = new Map();

  function loadPartials() {
    partialsCache.clear();
    if (fs.existsSync(partialsDir)) {
      const files = fs.readdirSync(partialsDir);
      for (const file of files) {
        if (file.endsWith('.html')) {
          const key = path.basename(file, '.html');
          partialsCache.set(key, fs.readFileSync(path.join(partialsDir, file), 'utf8'));
        }
      }
    }
  }

  function renderNav(targetPage = 'index.html') {
    let navTemplate = partialsCache.get('nav');
    if (!navTemplate) {
      const navPath = path.join(partialsDir, 'nav.html');
      if (fs.existsSync(navPath)) {
        navTemplate = fs.readFileSync(navPath, 'utf8');
        partialsCache.set('nav', navTemplate);
      } else {
        return '';
      }
    }

    const baseName = path.basename(targetPage);
    const isIndex = baseName === 'index.html' || baseName === '' || baseName === '/';
    const isRoads = baseName === 'roads.html';
    const isTopology = baseName === 'topology.html';
    const isRainfall = baseName === 'rainfall.html';
    const isMethodology = baseName === 'methodology.html';

    return navTemplate
      .replace('{{NAV_INDEX_ACTIVE}}', isIndex ? ' active' : '')
      .replace('{{NAV_INDEX_CURRENT}}', isIndex ? ' aria-current="page"' : '')
      .replace('{{NAV_ROADS_ACTIVE}}', isRoads ? ' active' : '')
      .replace('{{NAV_ROADS_CURRENT}}', isRoads ? ' aria-current="page"' : '')
      .replace('{{NAV_TOPOLOGY_ACTIVE}}', isTopology ? ' active' : '')
      .replace('{{NAV_TOPOLOGY_CURRENT}}', isTopology ? ' aria-current="page"' : '')
      .replace('{{NAV_RAINFALL_ACTIVE}}', isRainfall ? ' active' : '')
      .replace('{{NAV_RAINFALL_CURRENT}}', isRainfall ? ' aria-current="page"' : '')
      .replace('{{NAV_METHODOLOGY_ACTIVE}}', isMethodology ? ' active' : '')
      .replace('{{NAV_METHODOLOGY_CURRENT}}', isMethodology ? ' aria-current="page"' : '');
  }

  function getFooterPartial() {
    let footer = partialsCache.get('footer');
    if (!footer) {
      const footerPath = path.join(partialsDir, 'footer.html');
      if (fs.existsSync(footerPath)) {
        footer = fs.readFileSync(footerPath, 'utf8');
        partialsCache.set('footer', footer);
      } else {
        return '';
      }
    }
    return footer;
  }

  function renderHead(targetPage = 'index.html') {
    let headTemplate = partialsCache.get('head');
    if (!headTemplate) {
      const headPath = path.join(partialsDir, 'head.html');
      if (fs.existsSync(headPath)) {
        headTemplate = fs.readFileSync(headPath, 'utf8');
        partialsCache.set('head', headTemplate);
      } else {
        return '';
      }
    }
    const baseName = path.basename(targetPage);
    const key = (baseName === '' || baseName === '/') ? 'index.html' : baseName;
    const meta = PAGE_META_MAP[key] || PAGE_META_MAP['index.html'];
    return headTemplate
      .replaceAll('{{PAGE_TITLE}}', meta.title)
      .replaceAll('{{PAGE_DESCRIPTION}}', meta.description)
      .replaceAll('{{OG_TITLE}}', meta.ogTitle)
      .replaceAll('{{OG_DESCRIPTION}}', meta.ogDescription)
      .replaceAll('{{CANONICAL_URL}}', meta.canonicalUrl);
  }

  function renderHtmlWithPartials(htmlContent, targetPage = 'index.html') {
    let rendered = htmlContent;
    if (/<!--\s*INCLUDE:\s*head\s*-->/.test(rendered)) {
      rendered = rendered.replace(/<!--\s*INCLUDE:\s*head\s*-->/g, `${renderHead(targetPage)}\n  ${importMapTag}`);
    }
    if (/<!--\s*INCLUDE:\s*nav\s*-->/.test(rendered)) {
      rendered = rendered.replace(/<!--\s*INCLUDE:\s*nav\s*-->/g, renderNav(targetPage));
    }
    if (/<!--\s*INCLUDE:\s*footer\s*-->/.test(rendered)) {
      rendered = rendered.replace(/<!--\s*INCLUDE:\s*footer\s*-->/g, getFooterPartial());
    }
    // Stamp local JS/CSS script and stylesheet tags with APP_VERSION to prevent CDN module skew across deploys.
    rendered = rendered.replace(
      /(<(?:script|link)\b[^>]*?\b(?:src|href)=["'])((?:\/)?(?:js|css)\/[^"?]+\.(?:js|css))(?:\?v=[^"']*)?(["'])/g,
      `$1$2?v=${assetVersion}$3`
    );
    return rendered;
  }

  loadPartials();

  return {
    importMapTag,
    loadPartials,
    renderNav,
    getFooterPartial,
    renderHead,
    renderHtmlWithPartials
  };
}
