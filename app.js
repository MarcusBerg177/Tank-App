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

const FAV_STORAGE_KEY = 'favStationsData';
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
];

// --- ZUSTAND ---
let favorites = loadFavorites();
let favoritePrices = {}; // id -> { status, e5, e10, diesel }
let favoritePricesFailed = false;
let currentRawStations = [];
let currentCalcStations = [];
let lastSearchCoords = null;
let isSearching = false;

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

// --- EINGABEN ---
function readInputs() {
  const get = (id) => document.getElementById(id).value.trim();

  const input = {
    street: get('street'),
    number: get('number'),
    zip: get('zip'),
    city: get('city'),
    consumption: parseFloat(get('consumption').replace(',', '.')),
    tankAmount: parseFloat(get('tankAmount').replace(',', '.')),
    fuelType: get('fuelType'),
    radius: parseFloat(get('radius').replace(',', '.')),
  };

  if (!input.zip && !input.city) {
    throw new Error('Bitte PLZ oder Ort angeben.');
  }
  if (input.zip && !/^\d{5}$/.test(input.zip)) {
    throw new Error('Die PLZ muss aus 5 Ziffern bestehen.');
  }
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
  if (
    !Number.isFinite(input.radius) ||
    input.radius <= 0 ||
    input.radius > MAX_RADIUS_KM
  ) {
    throw new Error(
      `Bitte einen Radius zwischen 1 und ${MAX_RADIUS_KM} km angeben.`
    );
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

  const filterSection = document.getElementById('filterSection');
  if (!filterSection.classList.contains('hidden')) {
    toggleFilter();
  }

  setSearching(true);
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

  const cleanQuery = queryParts.join(', ');
  const params = new URLSearchParams({
    api_key: ORS_API_KEY,
    text: cleanQuery,
    'boundary.country': 'DE',
    size: '1',
  });
  const data = await fetchJson(
    `${ORS_GEOCODE_URL}?${params}`,
    undefined,
    'OpenRouteService'
  );

  if (!Array.isArray(data.features) || data.features.length === 0) {
    throw new Error(`Adresse '${cleanQuery}' nicht gefunden.`);
  }
  const [lng, lat] = data.features[0].geometry.coordinates;
  return { lat, lng };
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
      currentCalcStations.find((s) => s.id === id);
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
  updateFavoritesTab();
}

// --- UI FUNKTIONEN ---
const EMPTY_TEXTS = {
  raw: 'Keine Daten verfügbar.',
  calc: 'Keine Daten verfügbar.',
  fav: 'Noch keine Favoriten gespeichert.',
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

function setSearching(active) {
  isSearching = active;
  const btn = document.getElementById('calcBtn');
  btn.disabled = active;
  btn.textContent = active ? 'Suche läuft…' : 'Preise abrufen';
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
updateFavoritesTab();
refreshFavoritePrices();
registerServiceWorker();

document.getElementById('filterSection').addEventListener('submit', (e) => {
  e.preventDefault();
  startCalculation();
});
document
  .getElementById('toggleFilterBtn')
  .addEventListener('click', toggleFilter);
document
  .getElementById('fuelType')
  .addEventListener('change', updateFavoritesTab);

// Favoriten-Sterne per Event-Delegation (statt Inline-onchange)
['rawResultsList', 'calcResultsList', 'favResultsList'].forEach((id) => {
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
