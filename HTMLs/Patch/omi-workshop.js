/* ============================================================================
   OpenMediaIndexer — Workshop (v3)
   ONE folder: /Patch. Every *.json in it is a patch (or a list of patches).
   Files load in natural filename order, and a later file with the same "id"
   overrides an earlier one — so when a patch grows too long to edit in one go,
   just split it:  ao3.json  →  ao2-2.json  (or ao3-part2.json). The loader
   picks the continuation up automatically, no config, no second folder.

   Sizing rule of paw: keep each .json comfortably small (a few KB is plenty);
   the sort order below guarantees "name" < "name-2" < "name-10".

   Drop this file in as  Patch/omi-workshop.js  — the loader ships inside the
   patch folder itself.

   Glue in OpenMediaIndexer's <script> (4 lines):

     // near the top of the IIFE (after addLog exists)
     const WORKSHOP = { owner: 'nyachisylvee', repo: 'OpenApps' };
     OMIWorkshop.load(WORKSHOP).then(rep =>
       addLog('INFO', 'workshop', `${rep.count} patch(es) from ${rep.files} file(s)`));

     // in fetchUrl(): replace  const target = urlEl.value.trim();
     const target = OMIWorkshop.normalize(urlEl.value.trim());

     // in fetchTextWithRetries(): replace  for (const relay of RELAYS)
     const relayList = [...OMIWorkshop.orderRelays(target, RELAYS), ...OMIWorkshop.extraRelays(target)];
     for (const relay of relayList)

   One GitHub API call per session (ETag-cached, 304s are free) plus the raw
   patch downloads from raw.githubusercontent.com. A patch is pure JSON —
   no code executes, so a workshop file can never run scripts in OMI.
   ========================================================================== */
(() => {
  'use strict';

  const API = 'https://api.github.com';
  const DIR_DEFAULT = 'Patch';
  const CACHE_KEY = 'omi:workshop:cache';
  const TOKEN_KEY = 'omi:workshop:token';

  /** @type {Array<object>} compiled patches, in load order */
  let patches = [];
  let loadedFiles = 0;

  /* ---------- patch shape (all fields optional) ----------------------------
    Single patch object, OR an array of them, OR { "patches": [...] } —
    all three are accepted, so a split file can continue a list seamlessly:

    {
      "id": "ao3",
      "name": "Archive of Our Own",
      "version": 2,
      "match": ["(^|\\.)archiveofourown\\.org$"],   // regex on hostname

      "normalize": {                               // URL rewrite for matched hosts
        "path": "^/works/\\d+/?$",                 // regex on pathname
        "add":  { "view_full_work": "true", "view_adult": "true" },
        "remove": ["obsoleteParam"]
      },

      "preferRelays": ["r.jina.ai reader"],        // move these relays to the front
      "relaysAdd": [ { "name": "my relay",         // extra relays; {enc} = urlencoded
                       "wrap": "https://proxy.example/?url={enc}" } ],  // {url} = raw
      "skipDirect": false,                         // true = skip direct fetch for this host
      "note": "shown in Logs when the patch fires"
    }
  ------------------------------------------------------------------------- */

  const validPatch = (p) =>
    p && typeof p === 'object' && !Array.isArray(p) &&
    typeof p.id === 'string' &&
    (Array.isArray(p.match) || typeof p.match === 'string');

  function patchList(json) {
    if (Array.isArray(json)) return json;
    if (json && Array.isArray(json.patches)) return json.patches;
    return [json];
  }

  function compilePatch(raw, src) {
    const p = Object.assign({}, raw, { _src: src });
    p._match = [].concat(p.match || []).map((s) => new RegExp(s, 'i'));
    if (p.normalize && p.normalize.path) p.normalize._path = new RegExp(p.normalize.path);
    return p;
  }

  function hostOf(u) {
    try { return new URL(u).hostname.toLowerCase(); } catch { return ''; }
  }
  function matchFor(u) {
    const h = hostOf(u);
    if (!h) return [];
    return patches.filter((p) => p._match.some((re) => re.test(h)));
  }
  const matches = (u) => matchFor(u).length > 0;

  /* ---------- natural filename sort: "ao3" < "ao3-2" < "ao3-10" ------------ */
  const naturalCmp = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });

  /* ---------- cache (ETag → revisits cost 0 requests) ---------------------- */
  function readCache() {
    try { return JSON.parse(sessionStorage.getItem(CACHE_KEY) || 'null'); } catch { return null; }
  }
  function writeCache(v) {
    try { sessionStorage.setItem(CACHE_KEY, JSON.stringify(v)); } catch { /* private mode */ }
  }
  function headersFor(token, etag) {
    const h = { Accept: 'application/vnd.github+json' };
    if (etag) h['If-None-Match'] = etag;
    if (token) h.Authorization = 'Bearer ' + token;
    return h;
  }

  /* ---------- load the one folder ------------------------------------------ */
  /**
   * @param {{owner:string, repo:string, dir?:string, token?:string}} cfg
   * @returns {Promise<{count:number, files:number, notes:string[]}>}
   */
  async function load(cfg) {
    const owner = cfg.owner, repo = cfg.repo;
    const dir = (cfg.dir || DIR_DEFAULT).replace(/^\/+|\/+$/g, '');
    let token = cfg.token;
    if (token === undefined) { try { token = localStorage.getItem(TOKEN_KEY) || ''; } catch { token = ''; } }

    patches = [];
    loadedFiles = 0;
    const notes = [];

    const key = `${owner}/${repo}/${dir}`;
    const cache = readCache();
    const hit = cache && cache[key];

    const listUrl = `${API}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodeURIComponent(dir)}`;
    let res;
    try {
      res = await fetch(listUrl, { headers: headersFor(token, hit && hit.etag), cache: 'no-store' });
    } catch {
      notes.push('network offline — workshop skipped');
      return { count: 0, files: 0, notes };
    }

    if (res.status === 404) {
      notes.push(`/Patch folder not found — push one to enable site patches`);
      return { count: 0, files: 0, notes };
    }
    if (res.status === 304 && hit) {
      await register(hit.files || [], notes);
      return { count: patches.length, files: loadedFiles, notes };
    }
    if (res.status === 403 || res.status === 429) {
      notes.push(`GitHub rate-limited the patch listing (${res.status}) — patches skipped this visit`);
      return { count: 0, files: 0, notes };
    }
    if (!res.ok) {
      notes.push(`GitHub said ${res.status} for /${dir} — patches skipped`);
      return { count: 0, files: 0, notes };
    }

    let entries;
    try { entries = await res.json(); } catch {
      notes.push('unreadable listing — patches skipped');
      return { count: 0, files: 0, notes };
    }
    if (!Array.isArray(entries)) {
      notes.push('unexpected listing payload — patches skipped');
      return { count: 0, files: 0, notes };
    }

    const files = entries
      .filter((e) => e && e.type === 'file' && /\.json$/i.test(e.name || ''))
      .map((e) => ({ name: e.name, download_url: e.download_url }))
      .sort(naturalCmp);

    const next = Object.assign({}, cache, { [key]: { etag: res.headers.get('etag') || '', files } });
    writeCache(next);

    await register(files, notes);
    return { count: patches.length, files: loadedFiles, notes };
  }

  /* ---------- register: download files in order, later same-id wins -------- */
  async function register(files, notes) {
    const byId = new Map();
    for (const f of files) {
      if (!f.download_url) continue;
      let json = null;
      try {
        const resp = await fetch(f.download_url, { cache: 'force-cache' });
        if (resp.ok) json = await resp.json();
      } catch { json = null; }
      if (!json) { notes.push(`${f.name}: unreadable, skipped`); continue; }

      let ok = 0, bad = 0;
      for (const raw of patchList(json)) {
        if (!validPatch(raw)) { bad++; continue; }
        byId.set(raw.id, compilePatch(raw, f.name));
        ok++;
      }
      loadedFiles++;
      notes.push(`${f.name}: ${ok} patch(es)${bad ? `, ${bad} invalid` : ''}`);
    }
    patches = [...byId.values()];
  }

  /* ---------- queries ------------------------------------------------------ */

  /** Rewrite a URL according to every matching patch (returns input if none). */
  function normalize(url) {
    let u;
    try { u = new URL(url); } catch { return url; }
    for (const p of matchFor(url)) {
      const n = p.normalize;
      if (!n) continue;
      if (n._path && !n._path.test(u.pathname)) continue;
      if (n.add) for (const [k, v] of Object.entries(n.add)) u.searchParams.set(k, String(v));
      if (n.remove) for (const k of n.remove) u.searchParams.delete(k);
    }
    return u.href;
  }

  /** True when a matching patch asks OMI to skip the direct-fetch channel. */
  function skipDirect(url) {
    return matchFor(url).some((p) => p.skipDirect === true);
  }

  /** Base relays reordered: patch-preferred names first (order kept inside groups). */
  function orderRelays(url, baseRelays) {
    const list = Array.isArray(baseRelays) ? baseRelays.slice() : [];
    const prefs = [];
    for (const p of matchFor(url)) for (const n of p.preferRelays || []) if (!prefs.includes(n)) prefs.push(n);
    if (!prefs.length) return list;
    return [
      ...list.filter((r) => prefs.includes(r.name)),
      ...list.filter((r) => !prefs.includes(r.name)),
    ];
  }

  /** Extra relays contributed by matching patches. wrap supports {enc} and {url}. */
  function extraRelays(url) {
    const out = [];
    const seen = new Set();
    for (const p of matchFor(url)) {
      for (const r of p.relaysAdd || []) {
        if (!r || !r.name || !r.wrap || seen.has(r.name)) continue;
        seen.add(r.name);
        out.push({
          name: r.name,
          wrap: (u) => r.wrap.replace('{enc}', encodeURIComponent(u)).replace('{url}', u),
        });
      }
    }
    return out;
  }

  /** Patch metadata for the Logs note (fires at fetch time). */
  function noteFor(url) {
    const ps = matchFor(url);
    if (!ps.length) return '';
    const parts = ps.map((p) => p.note || `${p.id}${p.version ? ' v' + p.version : ''} (${p._src})`);
    return 'Workshop: ' + parts.join(' · ');
  }

  function find(id) { return patches.find((p) => p.id === id) || null; }
  const all = () => patches.slice();

  window.OMIWorkshop = {
    load, normalize, orderRelays, extraRelays, skipDirect, noteFor, matches, find,
    get loaded() { return loadedFiles > 0; },
    get files() { return loadedFiles; },
    get patches() { return all(); },
    clearCache() { try { sessionStorage.removeItem(CACHE_KEY); } catch {} },
    setToken(t) { try { t ? localStorage.setItem(TOKEN_KEY, t) : localStorage.removeItem(TOKEN_KEY); } catch {} },
  };
})();
