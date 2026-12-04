'use strict';

/**
 * better-dofus.js — Plugin optionnel d'intégration BetterDofus (vDAKK/better-dofus).
 *
 * Aucun code ni binaire BetterDofus n'est embarqué dans STAKK : ce plugin
 * détecte une installation locale existante (ou télécharge la release officielle
 * depuis GitHub avec vérification SHA-256 de release.ini), puis pilote la CLI
 * `BetterDofusLoader.exe` sur le PID exact de chaque Dofus 3 lancé par STAKK.
 *
 * Désactivé par défaut (opt-in via l'UI ou config.json). Windows uniquement.
 */

module.exports = function createBetterDofus(deps) {
  const {
    fs, path, os, crypto, https, spawn,
    on, registerRoute, log,
    loadConfig, saveConfig, runningPids, runKey,
    APP_ROOT,
  } = deps;

  const IS_WIN = (deps.platform || process.platform) === 'win32';
  const GITHUB_REPO = 'vDAKK/better-dofus';
  const INITIAL_DELAY_MS = typeof deps.initialDelayMs === 'number' ? deps.initialDelayMs : 1500;
  const RETRY_INTERVAL_MS = typeof deps.retryIntervalMs === 'number' ? deps.retryIntervalMs : 800;
  const RETRY_TIMEOUT_MS = 35000;
  const LOADER_TIMEOUT_MS = 190000;

  // Etat live par accountId : { status, version, message, at }
  const liveStatus = {};

  // ─── Parseurs INI purs (testables) ─────────────────────────────────────────

  function parseKeyValueIni(text) {
    const out = {};
    if (!text) return out;
    for (const rawLine of String(text).split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#') || line.startsWith(';')) continue;
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      const k = line.slice(0, eq).trim();
      const v = line.slice(eq + 1).trim();
      if (k) out[k] = v;
    }
    return out;
  }

  function parseReleaseIni(text) {
    const kv = parseKeyValueIni(text);
    const files = {};
    for (const [k, v] of Object.entries(kv)) {
      if (/\.(dll|exe|ps1)$/i.test(k) && /^[a-f0-9]{64}$/i.test(v)) {
        files[k] = v.toLowerCase();
      }
    }
    return {
      format: kv.format || null,
      clientVersion: kv.clientVersion || null,
      revision: kv.revision ? parseInt(kv.revision, 10) : 0,
      gameHash: kv.gameHash ? kv.gameHash.toLowerCase() : null,
      metadataHash: kv.metadataHash ? kv.metadataHash.toLowerCase() : null,
      files,
    };
  }

  function parseSettingsIni(text) {
    const kv = parseKeyValueIni(text);
    return {
      treasureButton: kv.treasureButton === '1',
      resourceMapEnabled: kv.resourceMapEnabled === '1',
      resourceMiniMapEnabled: kv.resourceMiniMapEnabled === '1',
      autoLoad: kv.autoLoad === '1',
    };
  }

  function parseVersionFromFolder(name) {
    const m = /^BetterDofus-(\d+)\.(\d+)\.(\d+)$/i.exec(String(name || ''));
    if (!m) return null;
    return [parseInt(m[1], 10), parseInt(m[2], 10), parseInt(m[3], 10)];
  }

  function compareVersionsDesc(a, b) {
    const va = parseVersionFromFolder(a) || [0, 0, 0];
    const vb = parseVersionFromFolder(b) || [0, 0, 0];
    return (vb[0] - va[0]) || (vb[1] - va[1]) || (vb[2] - va[2]);
  }

  // ─── Config ────────────────────────────────────────────────────────────────

  function loadState() {
    const cfg = loadConfig() || {};
    const bd = cfg.betterDofus || {};
    const scope = bd.scope === 'account' ? 'account' : 'all';
    const accounts = Array.isArray(bd.accounts)
      ? bd.accounts.map(Number).filter(Number.isFinite)
      : [];
    return {
      enabled: bd.enabled === true,
      scope,
      accounts,
      dir: typeof bd.dir === 'string' ? bd.dir.trim() : '',
      autoUpdate: bd.autoUpdate !== false,
    };
  }

  function saveState(next) {
    const cfg = loadConfig() || {};
    cfg.betterDofus = next;
    saveConfig(cfg);
  }

  function shouldInjectForAccount(state, accountId) {
    if (!state || !state.enabled) return false;
    if (state.scope === 'account') {
      return state.accounts.includes(Number(accountId));
    }
    return true;
  }

  // ─── Résolution chemins & hashes ───────────────────────────────────────────

  function resolveDofusExe() {
    if (typeof deps.resolveDofusExe === 'function') return deps.resolveDofusExe();
    const localApp = process.env.LOCALAPPDATA || '';
    const fallback = path.join(localApp, 'Ankama', 'Dofus-dofus3', 'Dofus.exe');
    try {
      const reposPath = path.join(process.env.APPDATA || '', 'zaap', 'repositories', 'repositories.json');
      if (fs.existsSync(reposPath)) {
        const parsed = JSON.parse(fs.readFileSync(reposPath, 'utf8'));
        let byName = {};
        if (parsed.repositories && !Array.isArray(parsed.repositories) && typeof parsed.repositories === 'object') {
          byName = parsed.repositories;
        } else if (Array.isArray(parsed.repositories)) {
          for (const r of parsed.repositories) if (r && r.name) byName[r.name] = r;
        } else if (typeof parsed === 'object') {
          byName = parsed;
        }
        for (const name of ['dofus3', 'dofus-dofus3', 'dofus']) {
          const entry = byName[name];
          const loc = entry && (entry.location || entry.path || entry.dir);
          if (typeof loc === 'string' && loc) {
            const candidate = path.join(loc, 'Dofus.exe');
            if (fs.existsSync(candidate)) return candidate;
          }
        }
      }
    } catch {}
    return fs.existsSync(fallback) ? fallback : null;
  }

  function sha256File(filePath) {
    const hash = crypto.createHash('sha256');
    const buf = fs.readFileSync(filePath);
    hash.update(buf);
    return hash.digest('hex').toLowerCase();
  }

  function candidateBaseDirs(customDir) {
    const list = [];
    if (customDir) list.push(customDir);
    list.push('C:\\BetterDofus');
    if (process.env.LOCALAPPDATA) list.push(path.join(process.env.LOCALAPPDATA, 'BetterDofus'));
    if (APP_ROOT) list.push(path.join(APP_ROOT, 'cache', 'better-dofus'));
    return [...new Set(list.filter(Boolean))];
  }

  function inspectReleaseDir(releaseDir) {
    const loaderExe = path.join(releaseDir, 'BetterDofusLoader.exe');
    const dllPath = path.join(releaseDir, 'BetterDofus.dll');
    const iniPath = path.join(releaseDir, 'release.ini');
    if (!fs.existsSync(loaderExe) || !fs.existsSync(dllPath) || !fs.existsSync(iniPath)) {
      return null;
    }
    let manifest;
    try {
      manifest = parseReleaseIni(fs.readFileSync(iniPath, 'utf8'));
    } catch {
      return null;
    }
    const baseName = path.basename(releaseDir);
    const verTuple = parseVersionFromFolder(baseName);
    const version = verTuple ? verTuple.join('.') : (manifest.clientVersion || 'local');
    return { releaseDir, version, loaderExe, dllPath, manifest };
  }

  function listReleasesInDir(dir) {
    if (!dir || !fs.existsSync(dir)) return [];
    // Cas 1 : l'utilisateur a pointé directement vers BetterDofus-X.Y.Z/
    const direct = inspectReleaseDir(dir);
    if (direct) {
      return [{ ...direct, baseDir: path.dirname(dir) }];
    }
    // Cas 2 : dossier parent contenant des sous-dossiers BetterDofus-X.Y.Z/
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
    catch { return []; }
    const folders = entries
      .filter(e => e.isDirectory() && /^BetterDofus-\d+\.\d+\.\d+$/i.test(e.name))
      .map(e => e.name)
      .sort(compareVersionsDesc);
    const out = [];
    for (const name of folders) {
      const info = inspectReleaseDir(path.join(dir, name));
      if (info) out.push({ ...info, baseDir: dir });
    }
    return out;
  }

  function verifyReleaseFiles(info) {
    const required = ['BetterDofus.dll', 'BetterDofusLoader.exe'];
    for (const file of required) {
      const expected = info.manifest.files[file];
      if (!expected) return false;
      const full = path.join(info.releaseDir, file);
      if (!fs.existsSync(full)) return false;
      if (sha256File(full) !== expected) return false;
    }
    return true;
  }

  // Cache léger des hashes de Dofus.exe (GameAssembly.dll fait ~90 Mo, on évite
  // de le rehasher à chaque GET /api/better-dofus tant que mtime/size ne bougent pas).
  let _dofusHashCache = null;
  function getDofusClientHashes(dofusExe) {
    if (!dofusExe || !fs.existsSync(dofusExe)) return null;
    const gameDir = path.dirname(dofusExe);
    const gameAsm = path.join(gameDir, 'GameAssembly.dll');
    const metaDat = path.join(gameDir, 'Dofus_Data', 'il2cpp_data', 'Metadata', 'global-metadata.dat');
    if (!fs.existsSync(gameAsm) || !fs.existsSync(metaDat)) return null;
    const s1 = fs.statSync(gameAsm);
    const s2 = fs.statSync(metaDat);
    const sig = `${gameAsm}:${s1.size}:${s1.mtimeMs}|${metaDat}:${s2.size}:${s2.mtimeMs}`;
    if (_dofusHashCache && _dofusHashCache.sig === sig) return _dofusHashCache.hashes;
    const hashes = {
      gameHash: sha256File(gameAsm),
      metadataHash: sha256File(metaDat),
    };
    _dofusHashCache = { sig, hashes };
    return hashes;
  }

  function detectInstallation(customDir) {
    const dofusExe = resolveDofusExe();
    const clientHashes = getDofusClientHashes(dofusExe);
    const dirs = candidateBaseDirs(customDir);
    let bestFallback = null;

    for (const dir of dirs) {
      const releases = listReleasesInDir(dir);
      if (!releases.length) continue;
      for (const rel of releases) {
        const integrityOk = verifyReleaseFiles(rel);
        const compatible = !!(
          integrityOk &&
          clientHashes &&
          rel.manifest.gameHash === clientHashes.gameHash &&
          rel.manifest.metadataHash === clientHashes.metadataHash
        );
        const enriched = {
          found: true,
          baseDir: rel.baseDir,
          releaseDir: rel.releaseDir,
          version: rel.version,
          clientVersion: rel.manifest.clientVersion,
          loaderExe: rel.loaderExe,
          dllPath: rel.dllPath,
          integrityOk,
          compatible,
          dofusExe,
        };
        if (compatible) return enriched;
        if (!bestFallback) bestFallback = enriched;
      }
    }

    return bestFallback || {
      found: false,
      baseDir: customDir || (APP_ROOT ? path.join(APP_ROOT, 'cache', 'better-dofus') : 'C:\\BetterDofus'),
      releaseDir: null,
      version: null,
      clientVersion: null,
      loaderExe: null,
      dllPath: null,
      integrityOk: false,
      compatible: false,
      dofusExe,
    };
  }

  function readDuplicateSettings(baseDir) {
    const empty = { resources: false, treasure: false, autoLoadSetting: false, settingsFile: null };
    if (!baseDir) return empty;
    const settingsFile = path.join(baseDir, 'BetterDofus-settings.ini');
    if (!fs.existsSync(settingsFile)) return empty;
    try {
      const s = parseSettingsIni(fs.readFileSync(settingsFile, 'utf8'));
      return {
        resources: !!(s.resourceMapEnabled || s.resourceMiniMapEnabled),
        treasure: !!s.treasureButton,
        autoLoadSetting: !!s.autoLoad,
        settingsFile,
      };
    } catch {
      return empty;
    }
  }

  // ─── Exécution processus helpers ───────────────────────────────────────────

  function runProcess(exe, args, opts = {}) {
    return new Promise((resolve) => {
      let stdout = '';
      let stderr = '';
      let done = false;
      const finish = (res) => { if (!done) { done = true; resolve(res); } };
      let proc;
      try {
        proc = spawn(exe, args, { windowsHide: true, shell: false, cwd: opts.cwd });
      } catch (e) {
        return finish({ code: -1, stdout: '', stderr: e.message });
      }
      const timer = setTimeout(() => {
        try { proc.kill(); } catch {}
        finish({ code: -2, stdout, stderr: stderr + '\ntimeout' });
      }, opts.timeoutMs || LOADER_TIMEOUT_MS);
      if (proc.stdout) proc.stdout.on('data', d => {
        const s = d.toString('utf8');
        stdout += s;
        if (typeof opts.onStdout === 'function') { try { opts.onStdout(s); } catch {} }
      });
      if (proc.stderr) proc.stderr.on('data', d => { stderr += d.toString('utf8'); });
      proc.on('error', e => { clearTimeout(timer); finish({ code: -1, stdout, stderr: e.message }); });
      proc.on('close', code => { clearTimeout(timer); finish({ code: code == null ? -1 : code, stdout, stderr }); });
    });
  }

  async function isAutoLoaderRunning() {
    if (!IS_WIN) return false;
    const r = await runProcess('tasklist', ['/FI', 'IMAGENAME eq BetterDofusAutoLoader.exe', '/FO', 'CSV', '/NH'], { timeoutMs: 4000 });
    return r.code === 0 && /BetterDofusAutoLoader\.exe/i.test(r.stdout);
  }

  // ─── Téléchargement officiel GitHub (vDAKK/better-dofus) ───────────────────

  function httpsGetBuffer(url, headers = {}, depth = 0) {
    return new Promise((resolve, reject) => {
      if (depth > 5) return reject(new Error('trop de redirections'));
      const req = https.get(url, {
        headers: { 'User-Agent': 'STAKK-BetterDofus-Plugin', ...headers },
      }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          const next = new URL(res.headers.location, url).toString();
          return httpsGetBuffer(next, headers, depth + 1).then(resolve, reject);
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`HTTP ${res.statusCode} sur ${url}`));
        }
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => resolve(Buffer.concat(chunks)));
        res.on('error', reject);
      });
      req.setTimeout(20000, () => req.destroy(new Error('timeout GitHub')));
      req.on('error', reject);
    });
  }

  async function installOrUpdateFromGithub(state) {
    const det = detectInstallation(state.dir);
    const dofusExe = det.dofusExe || resolveDofusExe();

    // Si BetterDofus est déjà installé localement et Dofus.exe est connu, on
    // délègue d'abord à la commande officielle `--check-updates`.
    if (det.found && det.loaderExe && dofusExe) {
      log(`[better-dofus] vérification MAJ via BetterDofusLoader --check-updates…`);
      const r = await runProcess(det.loaderExe, ['--check-updates', dofusExe], {
        cwd: det.releaseDir,
        timeoutMs: 45000,
      });
      const out = (r.stdout + '\n' + r.stderr).trim();
      log(`[better-dofus] check-updates (exit=${r.code}): ${out.split(/\r?\n/).slice(-2).join(' | ')}`);
      const refreshed = detectInstallation(state.dir);
      return { ok: r.code === 0 || refreshed.compatible, output: out, detected: refreshed };
    }

    // Installation fraîche depuis https://api.github.com/repos/vDAKK/better-dofus/releases
    const targetBase = state.dir || path.join(APP_ROOT, 'cache', 'better-dofus');
    fs.mkdirSync(targetBase, { recursive: true });
    log(`[better-dofus] interrogation GitHub (${GITHUB_REPO})…`);
    const raw = await httpsGetBuffer(`https://api.github.com/repos/${GITHUB_REPO}/releases?per_page=10`, {
      Accept: 'application/vnd.github+json',
    });
    const releases = JSON.parse(raw.toString('utf8'));
    const clientHashes = getDofusClientHashes(dofusExe);

    let chosen = null;
    for (const rel of releases) {
      if (rel.draft || rel.prerelease) continue;
      const asset = (rel.assets || []).find(a => /^BetterDofus-\d+\.\d+\.\d+\.zip$/i.test(a.name));
      if (!asset) continue;
      if (clientHashes && rel.body && rel.body.toLowerCase().includes(clientHashes.gameHash)) {
        chosen = { rel, asset };
        break;
      }
      if (!chosen) chosen = { rel, asset };
    }
    if (!chosen) throw new Error(`Aucune release BetterDofus exploitable sur ${GITHUB_REPO}`);

    const zipName = chosen.asset.name;
    const zipPath = path.join(targetBase, zipName);
    log(`[better-dofus] téléchargement ${zipName}…`);
    const zipBuf = await httpsGetBuffer(chosen.asset.browser_download_url);
    fs.writeFileSync(zipPath, zipBuf);

    const folderName = zipName.replace(/\.zip$/i, '');
    const extractDir = path.join(targetBase, folderName);
    fs.mkdirSync(extractDir, { recursive: true });
    const bsdtar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    const ex = await runProcess(bsdtar, ['-xf', zipPath, '-C', extractDir], { timeoutMs: 30000 });
    try { fs.unlinkSync(zipPath); } catch {}
    if (ex.code !== 0) throw new Error(`Extraction échouée: ${ex.stderr}`);

    // Certains zips contiennent un sous-dossier BetterDofus-X.Y.Z/ imbriqué :
    // on vérifie les deux niveaux.
    const nested = path.join(extractDir, folderName);
    if (fs.existsSync(path.join(nested, 'BetterDofusLoader.exe'))) {
      for (const f of fs.readdirSync(nested)) {
        fs.renameSync(path.join(nested, f), path.join(extractDir, f));
      }
      try { fs.rmdirSync(nested); } catch {}
    }

    const info = inspectReleaseDir(extractDir);
    if (!info || !verifyReleaseFiles(info)) {
      try { fs.rmSync(extractDir, { recursive: true, force: true }); } catch {}
      throw new Error('Vérification SHA-256 de release.ini échouée — dossier supprimé');
    }

    log(`[better-dofus] ${folderName} installé et vérifié (SHA-256 OK) dans ${targetBase}`);
    if (!state.dir) {
      saveState({ ...state, dir: targetBase });
    }
    return { ok: true, output: `Installé: ${folderName}`, detected: detectInstallation(state.dir || targetBase) };
  }

  // ─── Injection contrôlée par PID ───────────────────────────────────────────

  function isPidAlive(pid) {
    try { process.kill(pid, 0); return true; }
    catch { return false; }
  }

  async function injectPid(pid, accountId) {
    if (!IS_WIN || !pid) return { ok: false, error: 'Windows + PID requis' };
    const state = loadState();
    let det = detectInstallation(state.dir);

    if (!det.found) {
      liveStatus[accountId] = { status: 'missing', version: null, message: 'BetterDofus non installé', at: Date.now() };
      log(`[better-dofus] compte ${accountId} : BetterDofus introuvable`);
      return { ok: false, error: 'BetterDofus introuvable' };
    }

    if (!det.compatible && state.autoUpdate && det.dofusExe) {
      liveStatus[accountId] = { status: 'updating', version: det.version, message: 'Vérification MAJ…', at: Date.now() };
      try {
        await installOrUpdateFromGithub(state);
        det = detectInstallation(state.dir);
      } catch (e) {
        log(`[better-dofus] MAJ auto échouée: ${e.message}`);
      }
    }

    if (!det.compatible) {
      const msg = det.integrityOk
        ? `Version ${det.version} incompatible avec le Dofus installé (MAJ Dofus)`
        : `Intégrité SHA-256 invalide pour ${det.version}`;
      liveStatus[accountId] = { status: 'incompatible', version: det.version, message: msg, at: Date.now() };
      log(`[better-dofus] compte ${accountId} : ${msg} — lancement laissé intact`);
      return { ok: false, error: msg };
    }

    liveStatus[accountId] = { status: 'waiting', version: det.version, message: 'Attente démarrage Unity…', at: Date.now() };
    log(`[better-dofus] compte ${accountId} PID=${pid} : préparation injection (${det.releaseDir})`);
    if (INITIAL_DELAY_MS > 0) {
      await new Promise(res => setTimeout(res, INITIAL_DELAY_MS));
    }
    const deadline = Date.now() + RETRY_TIMEOUT_MS;

    while (Date.now() < deadline) {
      if (!isPidAlive(pid)) {
        liveStatus[accountId] = { status: 'closed', version: det.version, message: 'Dofus fermé avant injection', at: Date.now() };
        return { ok: false, error: 'process fermé' };
      }
      const r = await runProcess(det.loaderExe, [String(pid), det.dllPath], {
        cwd: det.releaseDir,
        timeoutMs: LOADER_TIMEOUT_MS,
        onStdout: (chunk) => {
          if (/WAITING_ACCOUNT_OPTIONS/i.test(chunk)) {
            liveStatus[accountId] = { status: 'waiting', version: det.version, message: 'DLL chargée — attente connexion perso…', at: Date.now() };
          } else if (/DLL chargee par Windows/i.test(chunk)) {
            liveStatus[accountId] = { status: 'waiting', version: det.version, message: 'DLL chargée — initialisation…', at: Date.now() };
          }
        },
      });
      const combined = (r.stdout + '\n' + r.stderr).trim();

      if (r.code === 0) {
        liveStatus[accountId] = { status: 'loaded', version: det.version, message: `Chargé (v${det.version})`, at: Date.now() };
        log(`[better-dofus] compte ${accountId} PID=${pid} : BetterDofus v${det.version} chargé (${det.releaseDir})`);
        return { ok: true, version: det.version };
      }
      if (/Module already loaded/i.test(combined)) {
        liveStatus[accountId] = { status: 'loaded', version: det.version, message: `Déjà chargé (v${det.version})`, at: Date.now() };
        log(`[better-dofus] compte ${accountId} PID=${pid} : déjà chargé`);
        return { ok: true, already: true, version: det.version };
      }
      // Erreurs purement pré-injection (PEB ou GameAssembly.dll pas encore prêts au boot)
      if (/Game runtime is not loaded|Cannot enumerate target modules/i.test(combined)) {
        await new Promise(res => setTimeout(res, RETRY_INTERVAL_MS));
        continue;
      }
      // Autre erreur dure : ne pas retenter (évite tout risque de double load)
      const shortErr = combined.split(/\r?\n/).filter(Boolean).pop() || `exit ${r.code}`;
      liveStatus[accountId] = { status: 'error', version: det.version, message: shortErr, at: Date.now() };
      log(`[better-dofus] compte ${accountId} PID=${pid} échec: ${shortErr}`);
      return { ok: false, error: shortErr };
    }

    liveStatus[accountId] = { status: 'error', version: det.version, message: 'Timeout attente GameAssembly.dll', at: Date.now() };
    log(`[better-dofus] compte ${accountId} PID=${pid} : timeout attente Unity`);
    return { ok: false, error: 'timeout' };
  }

  // ─── Hook lifecycle STAKK ──────────────────────────────────────────────────

  if (IS_WIN) {
    on('launch', ({ accountId, gameKey, pid }) => {
      if (gameKey !== 'dofus3' || !pid) return;
      const state = loadState();
      if (!shouldInjectForAccount(state, accountId)) return;
      // Non bloquant : le jeu tourne déjà, l'injection suit dès qu'IL2CPP est prêt.
      injectPid(pid, accountId).catch(e => log(`[better-dofus] err: ${e.message}`));
    });

    on('detach', ({ accountId, gameKey }) => {
      if (gameKey === 'dofus3') delete liveStatus[accountId];
    });
  }

  // ─── Routes HTTP ───────────────────────────────────────────────────────────

  async function buildStatusPayload() {
    const config = loadState();
    if (!IS_WIN) {
      return { supported: false, config };
    }
    const detected = detectInstallation(config.dir);
    const autoLoaderRunning = await isAutoLoaderRunning();
    const duplicates = readDuplicateSettings(detected.baseDir);
    return {
      supported: true,
      config,
      detected: {
        found: detected.found,
        baseDir: detected.baseDir,
        releaseDir: detected.releaseDir,
        version: detected.version,
        clientVersion: detected.clientVersion,
        integrityOk: detected.integrityOk,
        compatible: detected.compatible,
      },
      autoLoaderRunning,
      duplicates,
      liveStatus,
    };
  }

  registerRoute('GET', '/api/better-dofus', () => buildStatusPayload());

  registerRoute('POST', '/api/better-dofus', async (body) => {
    body = body || {};
    const cur = loadState();
    const next = {
      enabled: body.enabled == null ? cur.enabled : !!body.enabled,
      scope: body.scope === 'account' || body.scope === 'all' ? body.scope : cur.scope,
      accounts: Array.isArray(body.accounts)
        ? body.accounts.map(Number).filter(Number.isFinite)
        : cur.accounts,
      dir: typeof body.dir === 'string' ? body.dir.trim() : cur.dir,
      autoUpdate: body.autoUpdate == null ? cur.autoUpdate : !!body.autoUpdate,
    };
    saveState(next);
    return await buildStatusPayload();
  });

  registerRoute('POST', '/api/better-dofus/install', async () => {
    if (!IS_WIN) return { ok: false, error: 'Windows uniquement' };
    const state = loadState();
    const res = await installOrUpdateFromGithub(state);
    return { ...res, status: await buildStatusPayload() };
  });

  registerRoute('POST', '/api/better-dofus/disable-auto', async () => {
    if (!IS_WIN) return { ok: false, error: 'Windows uniquement' };
    const state = loadState();
    const det = detectInstallation(state.dir);
    if (!det.found || !det.loaderExe) return { ok: false, error: 'BetterDofus introuvable' };
    const r = await runProcess(det.loaderExe, ['--disable-auto'], { cwd: det.releaseDir, timeoutMs: 8000 });
    const out = (r.stdout + '\n' + r.stderr).trim();
    log(`[better-dofus] --disable-auto (exit=${r.code}): ${out.replace(/\r?\n/g, ' ')}`);
    return { ok: r.code === 0, output: out, status: await buildStatusPayload() };
  });

  registerRoute('POST', '/api/better-dofus/inject', async (body) => {
    if (!IS_WIN) return { ok: false, error: 'Windows uniquement' };
    const accountId = body && Number(body.accountId);
    if (!Number.isFinite(accountId)) return { ok: false, error: 'accountId requis' };
    const rk = runKey ? runKey(accountId, 'dofus3') : `${accountId}:dofus3`;
    const pid = runningPids && runningPids[rk];
    if (!pid) return { ok: false, error: 'Compte non lancé sur Dofus 3 via STAKK' };
    const res = await injectPid(pid, accountId);
    return { ...res, status: await buildStatusPayload() };
  });

  log(`[better-dofus] plugin chargé${IS_WIN ? '' : ' (inactif hors Windows)'}`);

  return {
    _parseReleaseIni: parseReleaseIni,
    _parseSettingsIni: parseSettingsIni,
    _compareVersionsDesc: compareVersionsDesc,
    _shouldInjectForAccount: shouldInjectForAccount,
    _listReleasesInDir: listReleasesInDir,
    _verifyReleaseFiles: verifyReleaseFiles,
  };
};
