// Pfad: Tank-App/app.js

// --- API KEYS ---
// Hinweis: In einer reinen Browser-App sind diese Keys für jeden einsehbar.
// Sobald ein eigener Server/Proxy existiert, sollten die Anfragen darüber laufen.
const TANKERKOENIG_API_KEY = 'f518c5a2-e10a-46fc-8cca-e527353cfa2f';
const ORS_API_KEY =
  'eyJvcmciOiI1YjNjZTM1OTc4NTExMTAwMDFjZjYyNDgiLCJpZCI6IjFjNzYzZjM2NTVjYjQxOWM4ZTI1NmVjNGY4NTdjODZhIiwiaCI6Im11cm11cjY0In0=';

const TANKERKOENIG_BASE = 'https://creativecommons.tankerkoenig.de/json';
// api.openrouteservice.org wurde am 24.11.2026 abgeschaltet -> api.heigit.org
const ORS_GEOCODE_URL = 'https://api.heigit.org/pelias/v1/search';
const ORS_MATRIX_URL =
  'https://api.heigit.org/openrouteservice/v2/matrix/driving-car';

// --- KONFIGURATION ---
const MAX_RADIUS_KM = 25; // Tankerkönig-Limit
const MAX_RAW_RESULTS = 20;
const MAX_CALC_RESULTS = 10;
const ROAD_FACTOR = 1.3; // Luftlinie -> grobe Schätzung der Straßenstrecke
const PRICES_IDS_PER_REQUEST = 10; // Tankerkönig prices.php erlaubt max. 10 IDs

// Route (experimentell)
const MAX_ROUTE_STOPS = 6;
const MAX_ROUTE_RADIUS_KM = 10;
const ROUTE_STATIONS_PER_PLACE = 10; // günstigste N Tankstellen je Stopp
const SAME_PLACE_KM = 0.3; // Stopps näher als das gelten als derselbe Ort
const GEOCODE_CACHE_MAX = 50;

const FAV_STORAGE_KEY = 'favStationsData';
const ROUTE_DRAFT_KEY = 'routeDraft';
const SAVED_ROUTES_KEY = 'savedRoutes';
const GEOCODE_CACHE_KEY = 'geocodeCache';
const INPUT_STORAGE_KEY = 'searchInputs';
const INPUT_IDS = [
  'street',
  'number',
  'zip',
  'city',
  'consumption',
  'tankAmount',
  'fuelType',
  'radius',
  'routeRadius',
];
const MODE_STORAGE_KEY = 'searchMode';
const SEARCH_MODES = ['single', 'route'];

// --- ZUSTAND ---
let favorites = loadFavorites();
let favoritePrices = {}; // id -> { status, e5, e10, diesel }
let favoritePricesFailed = false;
let currentRawStations = [];
let currentCalcStations = [];
let currentRouteStations = [];
let routeStops = loadRouteDraft(); // [{ label, address }]
let lastSearchCoords = null;
let isSearching = false;
let searchMode = 'single'; // 'single' | 'route'

function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  window.addEventListener('load', () => {
    navigator.serviceWorker
      .register('./sw.js')
      .catch((err) =>
        console.warn('Service Worker konnte nicht registriert werden:', err)
      );
  });
}

function toggleFilter() {
  const filter = document.getElementById('filterSection');
  const btn = document.getElementById('toggleFilterBtn');
  const isHidden = filter.classList.toggle('hidden');
  btn.textContent = isHidden
    ? '▼ Suchfilter & Fahrzeug anpassen'
    : '▲ Suchfilter einklappen';
  btn.setAttribute('aria-expanded', String(!isHidden));
}

function collapseFilter() {
  if (!document.getElementById('filterSection').classList.contains('hidden')) {
    toggleFilter();
  }
}

// --- SUCHMODUS (Einzelner Ort / Route) ---
function setMode(mode, { persist = true } = {}) {
  if (!SEARCH_MODES.includes(mode)) mode = 'single';
  searchMode = mode;

  document.querySelectorAll('[data-mode-section]').forEach((el) => {
    el.classList.toggle('hidden', el.dataset.modeSection !== mode);
  });
  document.querySelectorAll('.mode-btn').forEach((btn) => {
    const active = btn.dataset.mode === mode;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-checked', String(active));
  });
  if (!isSearching) {
    document.getElementById('calcBtn').textContent = SEARCH_BUTTON_TEXTS[mode];
  }

  // Beim Wechsel die Eingaben des neuen Modus zeigen
  if (document.getElementById('filterSection').classList.contains('hidden')) {
    toggleFilter();
  }

  if (persist) {
    try {
      localStorage.setItem(MODE_STORAGE_KEY, mode);
    } catch (err) {
      console.warn('Suchmodus konnte nicht gespeichert werden:', err);
    }
  }
}

function restoreMode() {
  let saved = null;
  try {
    saved = localStorage.getItem(MODE_STORAGE_KEY);
  } catch {
    saved = null;
  }
  setMode(saved || 'single', { persist: false });
}

// --- EINGABEN ---
function getInputValue(id) {
  return document.getElementById(id).value.trim();
}

function parseNumber(value) {
  return parseFloat(String(value).replace(',', '.'));
}

function readInputs() {
  const input = {
    ...readVehicleInputs(),
    street: getInputValue('street'),
    number: getInputValue('number'),
    zip: getInputValue('zip'),
    city: getInputValue('city'),
    radius: parseNumber(getInputValue('radius')),
  };

  if (!input.zip && !input.city) {
    throw new Error('Bitte PLZ oder Ort angeben.');
  }
  if (input.zip && !/^\d{5}$/.test(input.zip)) {
    throw new Error('Die PLZ muss aus 5 Ziffern bestehen.');
  }
  if (
    !Number.isFinite(input.radius) ||
    input.radius <= 0 ||
    input.radius > MAX_RADIUS_KM
  ) {
    throw new Error(
      `Bitte einen Radius zwischen 1 und ${MAX_RADIUS_KM} km angeben.`
    );
  }
  return input;
}

// Verbrauch, Tankmenge und Sorte – gemeinsam für normale Suche und Route
function readVehicleInputs() {
  const input = {
    consumption: parseNumber(getInputValue('consumption')),
    tankAmount: parseNumber(getInputValue('tankAmount')),
    fuelType: getInputValue('fuelType'),
  };

  if (
    !Number.isFinite(input.consumption) ||
    input.consumption <= 0 ||
    input.consumption > 50
  ) {
    throw new Error('Bitte einen Verbrauch zwischen 0,1 und 50 L/100km angeben.');
  }
  if (
    !Number.isFinite(input.tankAmount) ||
    input.tankAmount <= 0 ||
    input.tankAmount > 200
  ) {
    throw new Error('Bitte eine Tankmenge zwischen 1 und 200 Litern angeben.');
  }
  if (!['e5', 'e10', 'diesel'].includes(input.fuelType)) {
    throw new Error('Ungültige Kraftstoffsorte.');
  }
  return input;
}

function saveInputs() {
  const values = {};
  INPUT_IDS.forEach((id) => {
    values[id] = document.getElementById(id).value;
  });
  try {
    localStorage.setItem(INPUT_STORAGE_KEY, JSON.stringify(values));
  } catch (err) {
    console.warn('Eingaben konnten nicht gespeichert werden:', err);
  }
}

function restoreInputs() {
  let saved = null;
  try {
    saved = JSON.parse(localStorage.getItem(INPUT_STORAGE_KEY));
  } catch {
    saved = null;
  }
  if (!saved || typeof saved !== 'object') return;

  INPUT_IDS.forEach((id) => {
    const value = saved[id];
    if (typeof value !== 'string' || value === '') return;
    const el = document.getElementById(id);
    const previous = el.value;
    el.value = value;
    // Ungültige Werte (z.B. unbekannte <option>) verwerfen
    if (el.value !== value) el.value = previous;
  });
}

// --- HAUPTBERECHNUNG ---
async function startCalculation() {
  if (isSearching) return;

  let input;
  try {
    input = readInputs();
  } catch (err) {
    alert(err.message);
    return;
  }
  saveInputs();
  collapseFilter();

  setSearching(true);
  updatePriceRuleHint();
  setLoader(true, 'Frage Markttransparenzstelle ab...');
  document.getElementById('rawResultsList').innerHTML = '';
  document.getElementById('calcResultsList').innerHTML = '';
  currentRawStations = [];
  currentCalcStations = [];

  try {
    const coords = await geocodeLocation(
      input.street,
      input.number,
      input.zip,
      input.city
    );
    lastSearchCoords = coords;

    const stations = await fetchStations(
      coords.lat,
      coords.lng,
      input.radius,
      input.fuelType
    );
    currentRawStations = stations.filter(
      (s) => isValidPrice(s.price) && s.isOpen
    );

    if (currentRawStations.length === 0) {
      throw new Error('Keine geöffneten Tankstellen gefunden.');
    }

    // 1. REITER: Bester Preis vor Ort
    const topRaw = currentRawStations.slice(0, MAX_RAW_RESULTS);
    renderList(topRaw, 'rawResultsList', 'raw');

    // 3. REITER: Favoriten mit aktuellen Preisen (läuft parallel weiter)
    refreshFavoritePrices();

    // 2. REITER: Realer Preis inkl. Fahrt
    setLoader(true, 'Berechne echte Fahrstrecken...');

    // Alle Strecken mit EINEM Matrix-Aufruf statt 20 Einzelanfragen
    let distancesM = null;
    try {
      distancesM = await fetchRouteDistances(coords, topRaw);
    } catch (err) {
      console.warn('ORS Matrix fehlgeschlagen, nutze Luftlinien-Schätzung:', err);
    }

    const finalResults = topRaw.map((station, i) => {
      const meters = distancesM ? distancesM[i] : null;
      const hasRoute = Number.isFinite(meters);
      const routeDistKm = hasRoute ? meters / 1000 : station.dist * ROAD_FACTOR;

      const totalDriveKm = routeDistKm * 2; // Hin und Zurück
      const fuelCost = input.tankAmount * station.price;
      const driveCost =
        (input.consumption / 100) * totalDriveKm * station.price;

      return {
        ...station,
        routeDistKm,
        totalDriveKm,
        fuelCost,
        driveCost,
        trueTotal: fuelCost + driveCost,
        isFallback: !hasRoute,
      };
    });

    finalResults.sort((a, b) => a.trueTotal - b.trueTotal);
    currentCalcStations = finalResults.slice(0, MAX_CALC_RESULTS);

    renderList(currentCalcStations, 'calcResultsList', 'calc');
  } catch (error) {
    alert(error.message);
  } finally {
    setLoader(false);
    setSearching(false);
  }
}

// --- ROUTE (EXPERIMENTELL) ---
// Idee: Für jede Teilstrecke A -> B kostet ein Tankstopp bei S nur den Umweg
//   Umweg = Strecke(A, S) + Strecke(S, B) - Strecke(A, B)
// Eine Tankstelle direkt an einem Stopp hat damit (fast) 0 km Umweg.

function readRouteInputs() {
  const stops = routeStops
    .map((s) => ({ label: s.label.trim(), address: s.address.trim() }))
    .filter((s) => s.label || s.address);

  const missing = stops.find((s) => !s.address);
  if (missing) {
    throw new Error(`Bitte für '${missing.label}' eine Adresse angeben.`);
  }
  if (stops.length < 2) {
    throw new Error('Bitte mindestens zwei Stopps angeben.');
  }
  if (stops.length > MAX_ROUTE_STOPS) {
    throw new Error(`Maximal ${MAX_ROUTE_STOPS} Stopps möglich.`);
  }

  const radius = parseNumber(getInputValue('routeRadius'));
  if (!Number.isFinite(radius) || radius <= 0 || radius > MAX_ROUTE_RADIUS_KM) {
    throw new Error(
      `Bitte einen Suchradius zwischen 1 und ${MAX_ROUTE_RADIUS_KM} km angeben.`
    );
  }
  return { stops, radius };
}

function stopName(stop) {
  return stop.label || stop.address;
}

async function startRouteCalculation() {
  if (isSearching) return;

  let vehicle;
  let route;
  try {
    vehicle = readVehicleInputs();
    route = readRouteInputs();
  } catch (err) {
    alert(err.message);
    return;
  }
  saveInputs();
  saveRouteDraft();
  collapseFilter();

  setSearching(true);
  updatePriceRuleHint();
  document.getElementById('routeSummary').innerHTML = '';
  document.getElementById('routeResultsList').innerHTML = '';
  currentRouteStations = [];

  try {
    const { stops, radius } = route;

    // 1. Stopps in Koordinaten umwandeln (mit Cache)
    setLoader(true, 'Suche Adressen der Stopps...');
    const stopCoords = [];
    for (const stop of stops) {
      stopCoords.push(await geocodeCached(stop.address));
    }

    // Gleiche Orte (z.B. Start = Ziel "Zuhause") nur einmal abfragen
    const places = [];
    const stopPlace = stopCoords.map((c) => {
      let idx = places.findIndex((p) => haversineKm(p, c) < SAME_PLACE_KM);
      if (idx === -1) {
        places.push(c);
        idx = places.length - 1;
      }
      return idx;
    });

    const legs = [];
    for (let i = 0; i < stops.length - 1; i++) {
      if (stopPlace[i] === stopPlace[i + 1]) continue;
      legs.push({
        a: stopPlace[i],
        b: stopPlace[i + 1],
        label: `${stopName(stops[i])} → ${stopName(stops[i + 1])}`,
      });
    }
    if (legs.length === 0) {
      throw new Error(
        'Alle Stopps liegen am selben Ort. Bitte mindestens zwei verschiedene Orte angeben.'
      );
    }

    // 2. Tankstellen rund um jeden Ort (nacheinander, um Tankerkönig zu schonen)
    setLoader(true, 'Frage Markttransparenzstelle ab...');
    const byId = new Map();
    for (const place of places) {
      const stations = await fetchStations(
        place.lat,
        place.lng,
        radius,
        vehicle.fuelType
      );
      stations
        .filter((s) => isValidPrice(s.price) && s.isOpen)
        .slice(0, ROUTE_STATIONS_PER_PLACE)
        .forEach((s) => {
          if (!byId.has(s.id)) byId.set(s.id, s);
        });
    }
    const candidates = [...byId.values()];
    if (candidates.length === 0) {
      throw new Error('Keine geöffneten Tankstellen an der Route gefunden.');
    }

    // 3. Strecken: EIN Matrix-Aufruf von allen Punkten zu allen Orten.
    //    Strecke(A, S) wird dabei als Strecke(S, A) angenähert (Einbahnstraßen
    //    machen innerorts meist nur wenige hundert Meter aus).
    setLoader(true, 'Berechne Umwege...');
    const points = [...places, ...candidates];
    let matrix = null;
    try {
      matrix = await fetchDistancesToTargets(points, places.length);
    } catch (err) {
      console.warn('ORS Matrix fehlgeschlagen, nutze Luftlinien-Schätzung:', err);
    }

    const matrixKm = (from, to) => {
      const m = matrix ? matrix[from][to] : null;
      return Number.isFinite(m) ? m / 1000 : null;
    };
    const estimateKm = (p, q) => haversineKm(p, q) * ROAD_FACTOR;

    const results = candidates.map((station, k) => {
      const idx = places.length + k;
      let best = null;

      legs.forEach((leg) => {
        let viaA = matrixKm(idx, leg.a);
        let viaB = matrixKm(idx, leg.b);
        let direct = matrixKm(leg.a, leg.b);
        const isFallback = viaA === null || viaB === null || direct === null;
        if (isFallback) {
          viaA = estimateKm(station, places[leg.a]);
          viaB = estimateKm(station, places[leg.b]);
          direct = estimateKm(places[leg.a], places[leg.b]);
        }
        const detourKm = Math.max(0, viaA + viaB - direct);
        if (!best || detourKm < best.detourKm) {
          best = { detourKm, legLabel: leg.label, isFallback };
        }
      });

      const fuelCost = vehicle.tankAmount * station.price;
      const detourCost =
        (vehicle.consumption / 100) * best.detourKm * station.price;

      return {
        ...station,
        dist: null, // Entfernung zum Suchpunkt ist hier nicht aussagekräftig
        ...best,
        fuelCost,
        detourCost,
        trueTotal: fuelCost + detourCost,
      };
    });

    results.sort((a, b) => a.trueTotal - b.trueTotal);
    currentRouteStations = results.slice(0, MAX_CALC_RESULTS);
    const bestTotal = currentRouteStations[0].trueTotal;
    currentRouteStations.forEach((r) => {
      r.diffToBest = r.trueTotal - bestTotal;
    });

    renderRouteSummary(currentRouteStations, results);
    renderList(currentRouteStations, 'routeResultsList', 'route');
  } catch (error) {
    alert(error.message);
  } finally {
    setLoader(false);
    setSearching(false);
  }
}

function renderRouteSummary(top, all) {
  const container = document.getElementById('routeSummary');
  const best = top[0];
  const worst = all[all.length - 1];
  const brand = best.brand || best.name || 'Freie Tankstelle';

  let html = `
    <div class="card route-summary">
      <p><strong>Empfehlung:</strong> ${escapeHtml(brand)} auf der Strecke
        <strong>${escapeHtml(best.legLabel)}</strong>
        (Umweg ${best.detourKm.toFixed(1)} km).</p>`;
  if (worst !== best && worst.trueTotal - best.trueTotal >= 0.01) {
    html += `<p class="text-muted">Ersparnis gegenüber der teuersten Option an deiner Route:
        ${(worst.trueTotal - best.trueTotal).toFixed(2)} €</p>`;
  }
  html += `<p class="route-note">${escapeHtml(getRoutePriceNote())}</p></div>`;
  container.innerHTML = html;
}

// Stopp-Liste
function renderRouteStops() {
  const container = document.getElementById('routeStops');
  container.innerHTML = '';
  routeStops.forEach((stop, i) => {
    const row = document.createElement('div');
    row.className = 'stop-row';
    row.dataset.index = String(i);
    row.innerHTML = `
      <span class="stop-num" aria-hidden="true">${i + 1}</span>
      <input type="text" class="stop-label" data-field="label"
        placeholder="${i === 0 ? 'z.B. Zuhause' : 'z.B. Arbeit'}"
        aria-label="Bezeichnung Stopp ${i + 1}" value="${escapeHtml(stop.label)}">
      <input type="text" class="stop-address" data-field="address"
        placeholder="Straße Nr, PLZ Ort"
        aria-label="Adresse Stopp ${i + 1}" value="${escapeHtml(stop.address)}">
      <button type="button" class="icon-btn stop-remove"
        aria-label="Stopp ${i + 1} entfernen" ${routeStops.length <= 2 ? 'disabled' : ''}>✕</button>
    `;
    container.appendChild(row);
  });

  document.getElementById('addStopBtn').disabled =
    routeStops.length >= MAX_ROUTE_STOPS;
  document.getElementById('returnStopBtn').disabled =
    routeStops.length >= MAX_ROUTE_STOPS || !routeStops[0].address.trim();
}

function addRouteStop(stop = { label: '', address: '' }) {
  if (routeStops.length >= MAX_ROUTE_STOPS) return;
  routeStops.push({ ...stop });
  renderRouteStops();
  saveRouteDraft();
}

function emptyRoute() {
  return [
    { label: '', address: '' },
    { label: '', address: '' },
  ];
}

function sanitizeStops(stops) {
  if (!Array.isArray(stops)) return null;
  const clean = stops
    .filter((s) => s && typeof s === 'object')
    .map((s) => ({
      label: typeof s.label === 'string' ? s.label : '',
      address: typeof s.address === 'string' ? s.address : '',
    }))
    .slice(0, MAX_ROUTE_STOPS);
  while (clean.length < 2) clean.push({ label: '', address: '' });
  return clean;
}

function loadRouteDraft() {
  try {
    return (
      sanitizeStops(JSON.parse(localStorage.getItem(ROUTE_DRAFT_KEY))) ||
      emptyRoute()
    );
  } catch {
    return emptyRoute();
  }
}

function saveRouteDraft() {
  try {
    localStorage.setItem(ROUTE_DRAFT_KEY, JSON.stringify(routeStops));
  } catch (err) {
    console.warn('Route konnte nicht gespeichert werden:', err);
  }
}

// Gespeicherte Routen: [{ name, stops: [{ label, address }] }]
function loadSavedRoutes() {
  try {
    const parsed = JSON.parse(localStorage.getItem(SAVED_ROUTES_KEY));
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((r) => r && typeof r.name === 'string')
      .map((r) => ({ name: r.name, stops: sanitizeStops(r.stops) || emptyRoute() }));
  } catch {
    return [];
  }
}

function storeSavedRoutes(routes) {
  try {
    localStorage.setItem(SAVED_ROUTES_KEY, JSON.stringify(routes));
  } catch (err) {
    console.warn('Routen konnten nicht gespeichert werden:', err);
  }
}

function renderSavedRoutes(selectedName = '') {
  const select = document.getElementById('savedRoutes');
  const routes = loadSavedRoutes();
  select.innerHTML = '<option value="">Gespeicherte Route laden…</option>';
  routes.forEach((r) => {
    const option = document.createElement('option');
    option.value = r.name;
    option.textContent = r.name;
    select.appendChild(option);
  });
  select.value = selectedName;
  document.getElementById('deleteRouteBtn').disabled = !select.value;
}

function saveCurrentRoute() {
  const filled = routeStops.filter((s) => s.address.trim());
  if (filled.length < 2) {
    alert('Bitte zuerst mindestens zwei Stopps mit Adresse eingeben.');
    return;
  }
  const current = document.getElementById('savedRoutes').value;
  const name = (prompt('Name der Route:', current || 'Arbeitstag') || '').trim();
  if (!name) return;

  const routes = loadSavedRoutes().filter((r) => r.name !== name);
  routes.push({ name, stops: routeStops.map((s) => ({ ...s })) });
  storeSavedRoutes(routes);
  renderSavedRoutes(name);
}

function loadSelectedRoute() {
  const name = document.getElementById('savedRoutes').value;
  document.getElementById('deleteRouteBtn').disabled = !name;
  if (!name) return;
  const route = loadSavedRoutes().find((r) => r.name === name);
  if (!route) return;
  routeStops = route.stops.map((s) => ({ ...s }));
  renderRouteStops();
  saveRouteDraft();
}

function deleteSelectedRoute() {
  const name = document.getElementById('savedRoutes').value;
  if (!name || !confirm(`Route '${name}' löschen?`)) return;
  storeSavedRoutes(loadSavedRoutes().filter((r) => r.name !== name));
  renderSavedRoutes();
}

// --- PREISREGEL-HINWEIS ---
// Regel: Preiserhöhungen nur einmal täglich um 12 Uhr, danach bis zum
// nächsten Tag 12 Uhr nur noch Senkungen.
function getBerlinHour(date = new Date()) {
  try {
    const parts = new Intl.DateTimeFormat('de-DE', {
      hour: 'numeric',
      hourCycle: 'h23',
      timeZone: 'Europe/Berlin',
    }).formatToParts(date);
    const hour = Number(parts.find((p) => p.type === 'hour').value);
    if (Number.isFinite(hour)) return hour;
  } catch {
    // Fallback auf Gerätezeit
  }
  return date.getHours();
}

function getPriceRuleHint(hour = getBerlinHour()) {
  if (hour < 12) {
    return {
      level: 'good',
      text: '⏰ Preisregel: Vor 12 Uhr dürfen die Preise nicht steigen. Vormittags tanken ist meist günstig. Ab 12 Uhr ist eine Erhöhung möglich.',
    };
  }
  if (hour < 14) {
    return {
      level: 'warn',
      text: '⚠️ Preisregel: Um 12 Uhr dürfen die Preise erhöht werden, jetzt ist es meist am teuersten. Wenn möglich frühestens ab 14 Uhr tanken, besser ab 18–20 Uhr oder morgen Vormittag.',
    };
  }
  if (hour < 18) {
    return {
      level: 'info',
      text: 'ℹ️ Preisregel: Seit 12 Uhr dürfen die Preise nur noch sinken. Am günstigsten wird es meist ab 18–20 Uhr oder morgen Vormittag.',
    };
  }
  return {
    level: 'good',
    text: '✅ Preisregel: Seit 12 Uhr dürfen die Preise nur noch sinken. Jetzt (ab 18–20 Uhr) ist eine gute Zeit zum Tanken, ebenso morgen Vormittag vor 12 Uhr.',
  };
}

// Was die heute angezeigten Preise für eine Route bedeuten, die man erst später fährt
function getRoutePriceNote(hour = getBerlinHour()) {
  if (hour < 12) {
    return 'Die Preise sind der Stand von jetzt. Kommst du erst nach 12 Uhr an der Tankstelle vorbei, kann sie bis dahin teurer geworden sein.';
  }
  return 'Die Preise sind der Stand von jetzt. Bis morgen 12 Uhr dürfen sie nur noch sinken, die angezeigten Werte sind also eine Obergrenze.';
}

function updatePriceRuleHint() {
  const el = document.getElementById('priceRuleHint');
  const hint = getPriceRuleHint();
  el.className = `price-hint hint-${hint.level}`;
  el.textContent = hint.text;
}

// --- API FUNKTIONEN ---

// Gemeinsamer Fetch-Helfer: prüft Netzwerkfehler, HTTP-Status und JSON
async function fetchJson(url, options, serviceName) {
  let res;
  try {
    res = await fetch(url, options);
  } catch {
    throw new Error(
      `${serviceName} ist nicht erreichbar. Bitte Internetverbindung prüfen.`
    );
  }

  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }

  if (!res.ok) {
    if (res.status === 429) {
      throw new Error(
        `${serviceName}: Abfragelimit erreicht. Bitte später erneut versuchen.`
      );
    }
    let detail = '';
    if (data) {
      if (data.error && typeof data.error.message === 'string') {
        detail = data.error.message;
      } else if (typeof data.error === 'string') {
        detail = data.error;
      } else if (typeof data.message === 'string') {
        detail = data.message;
      }
    }
    throw new Error(
      `${serviceName}-Fehler (${res.status})${detail ? ': ' + detail : ''}`
    );
  }

  if (data === null) {
    throw new Error(`${serviceName} hat eine ungültige Antwort geliefert.`);
  }
  return data;
}

async function geocodeLocation(street, number, zip, city) {
  const queryParts = [];
  if (street) {
    queryParts.push(number ? `${street} ${number}` : street);
  }
  const cityPart = [zip, city].filter(Boolean).join(' ');
  if (cityPart) queryParts.push(cityPart);

  return geocodeText(queryParts.join(', '));
}

async function geocodeText(query) {
  const params = new URLSearchParams({
    api_key: ORS_API_KEY,
    text: query,
    'boundary.country': 'DE',
    size: '1',
  });
  const data = await fetchJson(
    `${ORS_GEOCODE_URL}?${params}`,
    undefined,
    'OpenRouteService'
  );

  if (!Array.isArray(data.features) || data.features.length === 0) {
    throw new Error(`Adresse '${query}' nicht gefunden.`);
  }
  const [lng, lat] = data.features[0].geometry.coordinates;
  return { lat, lng };
}

// Wie geocodeText, merkt sich aber Ergebnisse in localStorage. Feste Routen
// (Zuhause, Arbeit, ...) kosten so nach dem ersten Mal keine Geocoding-Abfrage mehr.
async function geocodeCached(query) {
  const key = query.toLowerCase().replace(/\s+/g, ' ').trim();
  let cache = {};
  try {
    const parsed = JSON.parse(localStorage.getItem(GEOCODE_CACHE_KEY));
    if (parsed && typeof parsed === 'object') cache = parsed;
  } catch {
    cache = {};
  }

  const hit = cache[key];
  if (hit && Number.isFinite(hit.lat) && Number.isFinite(hit.lng)) {
    return { lat: hit.lat, lng: hit.lng };
  }

  const coords = await geocodeText(query);
  cache[key] = coords;
  // Älteste Einträge verwerfen (Objekt-Schlüssel behalten die Einfügereihenfolge)
  const keys = Object.keys(cache);
  keys
    .slice(0, Math.max(0, keys.length - GEOCODE_CACHE_MAX))
    .forEach((k) => delete cache[k]);
  try {
    localStorage.setItem(GEOCODE_CACHE_KEY, JSON.stringify(cache));
  } catch (err) {
    console.warn('Geocoding-Cache konnte nicht gespeichert werden:', err);
  }
  return coords;
}

async function fetchStations(lat, lng, radius, type) {
  const params = new URLSearchParams({
    lat: String(lat),
    lng: String(lng),
    rad: String(radius),
    sort: 'price',
    type,
    apikey: TANKERKOENIG_API_KEY,
  });
  const data = await fetchJson(
    `${TANKERKOENIG_BASE}/list.php?${params}`,
    undefined,
    'Tankerkönig'
  );
  if (!data.ok) throw new Error(data.message || 'Tankerkönig-Fehler');
  return Array.isArray(data.stations) ? data.stations : [];
}

// Liefert die Fahrstrecken (in Metern) vom Start zu allen Stationen.
// Einträge können null sein, wenn keine Route gefunden wurde.
async function fetchRouteDistances(start, stations) {
  const locations = [
    [start.lng, start.lat],
    ...stations.map((s) => [s.lng, s.lat]),
  ];
  const data = await fetchJson(
    ORS_MATRIX_URL,
    {
      method: 'POST',
      headers: {
        Authorization: ORS_API_KEY,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        locations,
        sources: [0],
        destinations: stations.map((_, i) => i + 1),
        metrics: ['distance'],
        units: 'm',
      }),
    },
    'OpenRouteService'
  );

  const row = data.distances && data.distances[0];
  if (!Array.isArray(row) || row.length !== stations.length) {
    throw new Error('Unerwartete Antwort der Matrix-API');
  }
  return row;
}

// Fahrstrecken (Meter) von allen Punkten zu den ersten `targetCount` Punkten.
// Ergebnis: matrix[von][zu], Einträge können null sein.
async function fetchDistancesToTargets(points, targetCount) {
  const data = await fetchJson(
    ORS_MATRIX_URL,
    {
      method: 'POST',
      headers: {
        Authorization: ORS_API_KEY,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        locations: points.map((p) => [p.lng, p.lat]),
        destinations: Array.from({ length: targetCount }, (_, i) => i),
        metrics: ['distance'],
        units: 'm',
      }),
    },
    'OpenRouteService'
  );

  const matrix = data.distances;
  if (
    !Array.isArray(matrix) ||
    matrix.length !== points.length ||
    !matrix.every((row) => Array.isArray(row) && row.length === targetCount)
  ) {
    throw new Error('Unerwartete Antwort der Matrix-API');
  }
  return matrix;
}

// Aktuelle Preise der Favoriten von Tankerkönig holen
async function refreshFavoritePrices() {
  if (favorites.length === 0) {
    updateFavoritesTab();
    return;
  }

  const ids = favorites.map((f) => f.id);
  const result = {};
  try {
    for (let i = 0; i < ids.length; i += PRICES_IDS_PER_REQUEST) {
      const chunk = ids.slice(i, i + PRICES_IDS_PER_REQUEST);
      const params = new URLSearchParams({
        ids: chunk.join(','),
        apikey: TANKERKOENIG_API_KEY,
      });
      const data = await fetchJson(
        `${TANKERKOENIG_BASE}/prices.php?${params}`,
        undefined,
        'Tankerkönig'
      );
      if (!data.ok) throw new Error(data.message || 'Tankerkönig-Fehler');
      Object.assign(result, data.prices);
    }
    favoritePrices = { ...favoritePrices, ...result };
    favoritePricesFailed = false;
  } catch (err) {
    favoritePricesFailed = true;
    console.warn('Favoritenpreise konnten nicht geladen werden:', err);
  }
  updateFavoritesTab();
}

// --- FAVORITEN ---
function loadFavorites() {
  try {
    const parsed = JSON.parse(localStorage.getItem(FAV_STORAGE_KEY));
    if (!Array.isArray(parsed)) return [];
    // Alte/fehlerhafte Einträge (z.B. reine Strings) aussortieren
    return parsed
      .filter((f) => f && typeof f === 'object' && typeof f.id === 'string')
      .map(toFavorite);
  } catch {
    return [];
  }
}

// Nur die festen Stammdaten speichern – Preise werden immer live geladen
function toFavorite(station) {
  return {
    id: station.id,
    brand: station.brand || '',
    name: station.name || '',
    street: station.street || '',
    houseNumber: station.houseNumber || '',
    postCode: station.postCode || '',
    place: station.place || '',
    lat: station.lat,
    lng: station.lng,
  };
}

function saveFavorites() {
  try {
    localStorage.setItem(FAV_STORAGE_KEY, JSON.stringify(favorites));
  } catch (err) {
    console.warn('Favoriten konnten nicht gespeichert werden:', err);
  }
}

function updateFavoritesTab() {
  const fuelType = document.getElementById('fuelType').value;
  const list = favorites.map((fav) => {
    const prices = favoritePrices[fav.id];
    const hasCoords = Number.isFinite(fav.lat) && Number.isFinite(fav.lng);
    return {
      ...fav,
      price: prices && isValidPrice(prices[fuelType]) ? prices[fuelType] : null,
      status: prices ? prices.status : 'unknown',
      dist:
        lastSearchCoords && hasCoords
          ? haversineKm(lastSearchCoords, fav)
          : null,
    };
  });
  renderList(list, 'favResultsList', 'fav');
}

function toggleFavorite(id) {
  const index = favorites.findIndex((fav) => fav.id === id);

  if (index > -1) {
    favorites.splice(index, 1);
    delete favoritePrices[id];
  } else {
    const station =
      currentRawStations.find((s) => s.id === id) ||
      currentCalcStations.find((s) => s.id === id) ||
      currentRouteStations.find((s) => s.id === id);
    if (!station) return;
    favorites.push(toFavorite(station));
    // Bekannten Preis sofort anzeigen, alle Sorten kommen per Refresh nach
    const fuelType = document.getElementById('fuelType').value;
    favoritePrices[id] = { status: 'open', [fuelType]: station.price };
    refreshFavoritePrices();
  }

  saveFavorites();

  // Listen aktualisieren, ohne den Server neu anzufragen
  if (currentRawStations.length > 0) {
    renderList(
      currentRawStations.slice(0, MAX_RAW_RESULTS),
      'rawResultsList',
      'raw'
    );
  }
  if (currentCalcStations.length > 0) {
    renderList(currentCalcStations, 'calcResultsList', 'calc');
  }
  if (currentRouteStations.length > 0) {
    renderList(currentRouteStations, 'routeResultsList', 'route');
  }
  updateFavoritesTab();
}

// --- UI FUNKTIONEN ---
const EMPTY_TEXTS = {
  raw: 'Keine Daten verfügbar.',
  calc: 'Keine Daten verfügbar.',
  fav: 'Noch keine Favoriten gespeichert.',
  route: 'Keine Daten verfügbar.',
};

const STATUS_TEXTS = {
  closed: 'Geschlossen',
  'no prices': 'Keine Preise gemeldet',
  'no stations': 'Tankstelle nicht mehr gelistet',
};

function renderList(results, containerId, mode) {
  const container = document.getElementById(containerId);
  container.innerHTML = '';

  if (results.length === 0) {
    container.innerHTML = `<p class="text-center text-muted empty-hint">${escapeHtml(EMPTY_TEXTS[mode])}</p>`;
    return;
  }

  results.forEach((res) => {
    const isFav = favorites.some((fav) => fav.id === res.id);
    const card = document.createElement('div');
    card.className = `result-card${isFav ? ' is-favorite' : ''}`;

    const brand = res.brand || res.name || 'Freie Tankstelle';
    const streetLine = [res.street, res.houseNumber].filter(Boolean).join(' ');
    const placeLine = [res.postCode, res.place].filter(Boolean).join(' ');
    const address = [streetLine, placeLine].filter(Boolean).join(', ');

    const priceStr = isValidPrice(res.price) ? res.price.toFixed(3) : '?.???';
    const distStr = Number.isFinite(res.dist)
      ? `🚗 ${res.dist.toFixed(1)} km entfernt`
      : '';

    // 1. TEIL: Immer sichtbar (Name, Adresse, Preis, Entfernung)
    let contentHTML = `
      <div class="station-header">${escapeHtml(brand)}</div>
      <div class="station-address">📍 ${escapeHtml(address)}</div>
      <div class="price-row">
        <span class="price-neon">${priceStr} €/L</span>
        <span class="text-muted distance-info">${distStr}</span>
      </div>
    `;

    // Favoriten: Status anzeigen, falls nicht geöffnet / unbekannt
    if (mode === 'fav') {
      let statusText = STATUS_TEXTS[res.status] || '';
      if (res.status === 'unknown') {
        statusText = favoritePricesFailed
          ? 'Preis konnte nicht geladen werden'
          : 'Preis wird geladen…';
      }
      if (statusText) {
        contentHTML += `<span class="status-badge">${escapeHtml(statusText)}</span>`;
      }
    }

    // 2. TEIL: Nur im Reiter "Gesamtpreis" (Detail-Berechnung)
    if (mode === 'calc') {
      const warning = res.isFallback
        ? ' <span title="Schätzwert via Luftlinie (Routing nicht verfügbar)">⚠️</span>'
        : '';

      contentHTML += `
        <div class="total-price-highlight">
          <p class="cost-breakdown">
            ⛽ Reines Tanken: ${res.fuelCost.toFixed(2)} €<br>
            🛣️ Fahrt (${res.totalDriveKm.toFixed(1)} km Hin/Zurück): ${res.driveCost.toFixed(2)} €${warning}
          </p>
          <p class="total-line">Gesamtpreis: ${res.trueTotal.toFixed(2)} €</p>
        </div>
      `;
    }

    // Reiter "Route": Teilstrecke und Umweg statt Hin/Zurück
    if (mode === 'route') {
      const warning = res.isFallback
        ? ' <span title="Schätzwert via Luftlinie (Routing nicht verfügbar)">⚠️</span>'
        : '';
      const diff =
        res.diffToBest >= 0.01
          ? ` <span class="text-muted diff-to-best">(+${res.diffToBest.toFixed(2)} €)</span>`
          : '';

      contentHTML += `
        <div class="total-price-highlight">
          <p class="cost-breakdown">
            🧭 Unterwegs: ${escapeHtml(res.legLabel)}<br>
            ⛽ Reines Tanken: ${res.fuelCost.toFixed(2)} €<br>
            ↪️ Umweg (${res.detourKm.toFixed(1)} km): ${res.detourCost.toFixed(2)} €${warning}
          </p>
          <p class="total-line">Gesamtpreis: ${res.trueTotal.toFixed(2)} €${diff}</p>
        </div>
      `;
    }

    const favLabel = isFav ? 'Aus Favoriten entfernen' : 'Als Favorit speichern';
    contentHTML += `
      <label class="fav-checkbox">
        <input type="checkbox" class="fav-toggle" data-id="${escapeHtml(res.id)}" aria-label="${favLabel}" ${isFav ? 'checked' : ''}>
        <span class="star" aria-hidden="true">★</span>
      </label>
    `;

    card.innerHTML = contentHTML;
    container.appendChild(card);
  });
}

function setLoader(show, text = '') {
  document.getElementById('loader').classList.toggle('hidden', !show);
  if (text) document.getElementById('loader-text').textContent = text;
}

const SEARCH_BUTTON_TEXTS = {
  single: 'Preise abrufen',
  route: 'Route berechnen',
};

// Sperrt Such-Button und Modus-Umschalter, solange eine Suche läuft
function setSearching(active) {
  isSearching = active;
  const btn = document.getElementById('calcBtn');
  btn.disabled = active;
  btn.textContent = active ? 'Suche läuft…' : SEARCH_BUTTON_TEXTS[searchMode];
  document.querySelectorAll('.mode-btn').forEach((b) => {
    b.disabled = active;
  });
}

// --- HILFSFUNKTIONEN ---
function isValidPrice(price) {
  return typeof price === 'number' && Number.isFinite(price) && price > 0;
}

function escapeHtml(value) {
  return String(value ?? '').replace(
    /[&<>"']/g,
    (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        c
      ]
  );
}

// Luftlinie in km zwischen zwei Punkten {lat, lng}
function haversineKm(a, b) {
  const R = 6371;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

// --- START ---
// Steht bewusst am Dateiende: Erst hier sind alle const-Deklarationen
// (z.B. EMPTY_TEXTS, STATUS_TEXTS) initialisiert.
restoreInputs();
restoreMode();
updateFavoritesTab();
refreshFavoritePrices();
registerServiceWorker();
updatePriceRuleHint();
setInterval(updatePriceRuleHint, 60 * 1000);
renderRouteStops();
renderSavedRoutes();

document.getElementById('filterSection').addEventListener('submit', (e) => {
  e.preventDefault();
  if (searchMode === 'route') {
    startRouteCalculation();
  } else {
    startCalculation();
  }
});
document.querySelectorAll('.mode-btn').forEach((btn) => {
  btn.addEventListener('click', () => setMode(btn.dataset.mode));
});

// --- Route (experimentell) ---
document.getElementById('routeStops').addEventListener('input', (e) => {
  const field = e.target.dataset.field;
  const row = e.target.closest('.stop-row');
  if (!field || !row) return;
  routeStops[Number(row.dataset.index)][field] = e.target.value;
  saveRouteDraft();
  if (field === 'address' && row.dataset.index === '0') {
    document.getElementById('returnStopBtn').disabled =
      routeStops.length >= MAX_ROUTE_STOPS || !routeStops[0].address.trim();
  }
});
document.getElementById('routeStops').addEventListener('click', (e) => {
  const btn = e.target.closest('.stop-remove');
  if (!btn || routeStops.length <= 2) return;
  routeStops.splice(Number(btn.closest('.stop-row').dataset.index), 1);
  renderRouteStops();
  saveRouteDraft();
});
document
  .getElementById('addStopBtn')
  .addEventListener('click', () => addRouteStop());
document
  .getElementById('returnStopBtn')
  .addEventListener('click', () => addRouteStop(routeStops[0]));
document
  .getElementById('saveRouteBtn')
  .addEventListener('click', saveCurrentRoute);
document
  .getElementById('deleteRouteBtn')
  .addEventListener('click', deleteSelectedRoute);
document
  .getElementById('savedRoutes')
  .addEventListener('change', loadSelectedRoute);
document
  .getElementById('toggleFilterBtn')
  .addEventListener('click', toggleFilter);
document
  .getElementById('fuelType')
  .addEventListener('change', updateFavoritesTab);

// Favoriten-Sterne per Event-Delegation (statt Inline-onchange)
[
  'rawResultsList',
  'calcResultsList',
  'favResultsList',
  'routeResultsList',
].forEach((id) => {
  document.getElementById(id).addEventListener('change', (e) => {
    if (e.target.matches('input.fav-toggle')) {
      toggleFavorite(e.target.dataset.id);
    }
  });
});

// Tab Switching
document.querySelectorAll('.tab-btn').forEach((button) => {
  button.addEventListener('click', () => {
    document.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.classList.remove('active');
      btn.setAttribute('aria-selected', 'false');
    });
    document
      .querySelectorAll('.tab-content')
      .forEach((content) => content.classList.remove('active'));

    button.classList.add('active');
    button.setAttribute('aria-selected', 'true');
    document.getElementById(button.dataset.target).classList.add('active');
  });
});
