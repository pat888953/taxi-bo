const STORAGE_KEY = "taxiboStreetMapRoutesV2";
const REPORT_STORAGE_KEY = "taxiboStreetMapReportsV1";
const HK_CENTER = [114.1694, 22.3193];
const basemap = new NaviBasemap();
const CAMERA = {
  zoom: 19.3,
  pitch: 70,
  lookAheadProgress: 0.018,
  padding: { top: 142, right: 48, bottom: 245, left: 48 },
  duration: 150
};

const routeSelect = document.querySelector("#routeSelect");
const loadRouteButton = document.querySelector("#loadRoute");
const startNavButton = document.querySelector("#startNav");
const pauseNavButton = document.querySelector("#pauseNav");
const liveDriveButton = document.querySelector("#liveDrive");
const simulateGpsButton = document.querySelector("#simulateGps");
const saveDriveButton = document.querySelector("#saveDrive");
const recenterButton = document.querySelector("#recenterButton");
const reportTrafficButton = document.querySelector("#reportTraffic");
const nextDistance = document.querySelector("#nextDistance");
const nextInstruction = document.querySelector("#nextInstruction");
const routeStatus = document.querySelector("#routeStatus");
const guidanceToggle = document.querySelector("#guidanceToggle");
document.querySelector('#cruiseStrip')?.addEventListener('click', () => guidanceToggle.click());
guidanceToggle?.addEventListener("click", () => {
  const expanded = document.querySelector(".turn-card").classList.toggle("is-expanded");
  guidanceToggle.setAttribute("aria-expanded", String(expanded));
  guidanceToggle.textContent = expanded ? "Less" : "More";
  document.querySelector('#cruiseStrip')?.setAttribute('aria-expanded', String(expanded));
  if (activeLine.length && maneuvers.length) {
    const guidance = instructionForProgress(latestProgress, totalLineDistance(activeLine));
    nextDistance.textContent = guidance.distanceText;
    nextInstruction.textContent = guidance.text;
  }
});
const etaValue = document.querySelector("#etaValue");
const distanceValue = document.querySelector("#distanceValue");
const speedValue = document.querySelector("#speedValue");

let routes = [];
let reports = [];
let map = null;
let mapReady = false;
let activeRoute = null;
let activeLine = [];
let cumulative = [];
let rawLine = [];
let rawCumulative = [];
let maneuvers = [];
let junctionMarkers = [];
let junctionManeuvers = null;
let highlightedJunction = -2;
const signalTiles = new Map();
let signalRenderKey = '';
let signalRoute = null;
let animationId = null;
let liveWatchId = null;
let livePoints = [];
let startedAt = 0;
let pausedAt = 0;
let durationMs = 26000;
let playbackRate = 1;
let latestProgress = 0;
let vehicleMarker = null;
let offRouteReadings = 0;
let rerouteInFlight = false;
let lastRerouteAt = 0;
let followingVehicle = true;
let liveMotionFrame = null;
let displayedVehicle = null;
let lastFixTime = null;
let replayMotionState = null;
let guidanceApproach = { route: null, step: null };
let guidanceSpeed = null;
let liveSpeedCamera = null;
let liveCameraAuto = true;
let simulationTimer = null;
let simulationPoints = [];
let nightMode = false;
try { nightMode = localStorage.getItem('taxibomap-night') === 'true'; } catch {}
const nightButton = document.querySelector('#nightMode');

function applyNightMode() {
  document.body.classList.toggle('night-mode', nightMode);
  nightButton.textContent = nightMode ? 'Day' : 'Night';
  nightButton.setAttribute('aria-pressed', String(nightMode));
  document.querySelector('meta[name="theme-color"]').content = nightMode ? '#171b20' : '#102b27';
  if (mapReady) {
    basemap.apply(map,nightMode);
    map.setPaintProperty('activeRouteCasing', 'line-color', nightMode ? '#577268' : '#ffffff');
  }
}
nightButton.addEventListener('click', () => {
  nightMode = !nightMode;
  applyNightMode();
  try { localStorage.setItem('taxibomap-night', String(nightMode)); } catch {}
});
applyNightMode();

function followVehicle(point, bearing) {
  if (!followingVehicle) return;
  const height = map.getContainer().clientHeight;
  const guidanceBottom = document.querySelector('.turn-card').getBoundingClientRect().bottom;
  const panelBounds = document.querySelector('.journey-panel').getBoundingClientRect();
  const barBounds = document.querySelector('.mobile-drive-bar')?.getBoundingClientRect();
  const panelTop = panelBounds.height ? panelBounds.top : barBounds?.height ? barBounds.top : height;
  const liveView = liveWatchId !== null && simulationTimer === null && liveCameraAuto && liveSpeedCamera
    ? liveSpeedCamera.frame(performance.now()) : null;
  const anchorY = guidanceBottom + (panelTop - guidanceBottom) * (liveView?.anchor ?? 0.62);
  const offset = Math.max(-height + 1, Math.min(height - 1, 2 * anchorY - height));
  map.jumpTo({ center: [point.longitude, point.latitude], bearing,
    zoom: liveView?.zoom ?? CAMERA.zoom, pitch: liveView?.pitch ?? CAMERA.pitch,
    padding: { top: Math.max(0, offset), bottom: Math.max(0, -offset), left: 0, right: 0 } });
}

function routeBearing(progress, points = activeLine, distances = cumulative) {
  const total = distances.at(-1) || 1;
  const before = pointAtProgress(points, distances, Math.max(0, progress - 2 / total));
  const after = pointAtProgress(points, distances, Math.min(1, progress + 4 / total));
  return bearingBetween(before, after);
}

function animateLiveVehicle(target, bearing, progress = null, immediatePosition = false) {
  const now = performance.now();
  const gap = lastFixTime === null ? Infinity : now - lastFixTime;
  const line = activeLine;
  const distances = cumulative;
  const total = distances.at(-1) || 0;
  const onRoute = Number.isFinite(progress) && line.length > 1;
  const previous = displayedVehicle;
  const sameRoute = onRoute && previous?.line === line && Number.isFinite(previous.progress);
  // A reacquired GPS fix must not animate a fictitious drive through a long gap.
  const discontinuity = gap > 5000 || (previous && distanceMeters(previous, target) > 250)
    || (sameRoute && Math.abs(progress - previous.progress) * total > 250)
    || (previous && (onRoute ? !sameRoute : previous.line !== null));
  // Live fixes already describe where the receiver was when sampled. Animating
  // toward them over another GPS interval adds a full interval of road lag.
  const duration = discontinuity || immediatePosition ? 0 : Math.max(300, Math.min(1500, gap));
  lastFixTime = now;
  if (liveMotionFrame !== null) cancelAnimationFrame(liveMotionFrame);
  const from = duration ? previous : { ...target, bearing, progress };
  const turn = ((bearing - from.bearing + 540) % 360) - 180;
  let cameraBearing = discontinuity ? bearing : map.getBearing();
  let lastFrame = now;
  const frame = time => {
    const t = duration ? Math.max(0, Math.min(1, (time - now) / duration)) : 1;
    const currentProgress = onRoute ? from.progress + (progress - from.progress) * t : null;
    const point = onRoute ? pointAtProgress(line, distances, currentProgress) : {
      latitude: from.latitude + (target.latitude - from.latitude) * t,
      longitude: from.longitude + (target.longitude - from.longitude) * t
    };
    const targetHeading = onRoute ? routeBearing(currentProgress, line, distances) : from.bearing + turn * t;
    const previousHeading = displayedVehicle?.bearing ?? targetHeading;
    const headingTurn = ((targetHeading - previousHeading + 540) % 360) - 180;
    const elapsed = Math.max(0, time - lastFrame);
    const vehicleHeading = discontinuity ? targetHeading : previousHeading + headingTurn * (1 - Math.exp(-elapsed / 90));
    displayedVehicle = { ...point, progress: currentProgress, line: onRoute ? line : null, bearing: vehicleHeading };
    vehicleMarker?.setLngLat([displayedVehicle.longitude, displayedVehicle.latitude]).setRotation(displayedVehicle.bearing);
    const cameraTurn = ((displayedVehicle.bearing - cameraBearing + 540) % 360) - 180;
    cameraBearing += cameraTurn * (1 - Math.exp(-Math.max(0, time - lastFrame) / 180));
    lastFrame = time;
    followVehicle(displayedVehicle, cameraBearing);
    const cameraSettling = typeof liveSpeedCamera !== 'undefined' && liveSpeedCamera && liveCameraAuto && liveSpeedCamera.isSettling();
    liveMotionFrame = t < 1 || Math.abs(headingTurn) > 0.1 || (followingVehicle && (Math.abs(cameraTurn) > 0.1 || cameraSettling)) ? requestAnimationFrame(frame) : null;
  };
  // Apply live coordinates now; heading and camera can continue settling.
  if (immediatePosition) frame(now);
  else liveMotionFrame = requestAnimationFrame(frame);
}

initializeNavigation();

loadRouteButton.addEventListener("click", loadSelectedRoute);
startNavButton.addEventListener("click", () => startNavigation(1));
document.querySelector("#briefNav").addEventListener("click", () => startNavigation(10));
pauseNavButton.addEventListener("click", pauseNavigation);
liveDriveButton.addEventListener("click", toggleLiveDrive);
simulateGpsButton.addEventListener("click", toggleSimulatedGps);
saveDriveButton.addEventListener("click", saveLiveDrive);
recenterButton.addEventListener("click", () => {
  followingVehicle = true;
  if (displayedVehicle && (liveWatchId !== null || simulationTimer !== null)) followVehicle(displayedVehicle, displayedVehicle.bearing);
  else updateCamera(latestProgress, true);
});
reportTrafficButton.addEventListener("click", reportTraffic);
document.querySelectorAll("[data-voice-target]").forEach((button) => {
  button.addEventListener("click", () => captureVoiceLocation(button));
});

let activeRecognition = null;

function captureVoiceLocation(button) {
  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SpeechRecognition) {
    planStatus.textContent = "Voice input is not supported by this browser. Try Chrome on the phone.";
    return;
  }
  if (activeRecognition) {
    activeRecognition.stop();
    return;
  }

  const input = document.querySelector(`#${button.dataset.voiceTarget}`);
  const recognition = new SpeechRecognition();
  activeRecognition = recognition;
  recognition.lang = navigator.language || "en-HK";
  recognition.continuous = false;
  recognition.interimResults = false;
  recognition.maxAlternatives = 1;
  button.classList.add("listening");
  button.textContent = "●";
  document.querySelectorAll("[data-voice-target]").forEach((item) => { item.disabled = item !== button; });
  planStatus.textContent = `Listening for ${button.dataset.voiceTarget === "journeyStart" ? "start location" : "destination"}…`;

  recognition.addEventListener("result", (event) => {
    const transcript = event.results?.[0]?.[0]?.transcript?.trim();
    if (!transcript) return;
    input.value = transcript;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    planStatus.textContent = `Voice entered: ${transcript}. Check it, then press Go.`;
  });
  recognition.addEventListener("error", (event) => {
    const messages = {
      "not-allowed": "Allow microphone permission for NaviDrive, then try again.",
      "no-speech": "No speech heard. Tap the microphone and try again.",
      "audio-capture": "The phone microphone is unavailable."
    };
    planStatus.textContent = messages[event.error] || `Voice input failed: ${event.error}.`;
  });
  recognition.addEventListener("end", () => {
    activeRecognition = null;
    button.classList.remove("listening");
    button.textContent = "🎤";
    document.querySelectorAll("[data-voice-target]").forEach((item) => { item.disabled = false; });
  });
  recognition.start();
}

async function initializeNavigation() {
  nextDistance.textContent = "Loading";
  nextInstruction.textContent = "Loading saved routes";
  routeStatus.textContent = "Checking TaxiBoMap services...";

  routes = await loadRoutes();
  reports = await loadReports();
  renderRouteOptions();

  if (!window.maplibregl) {
    nextDistance.textContent = "Map unavailable";
    nextInstruction.textContent = "MapLibre did not load";
    routeStatus.textContent = "Check internet/CDN access, then refresh this page.";
    return;
  }

  const basemapStyle = await basemap.load();
  map = createNavigationMap(basemapStyle);
  const basemapTimeout = setTimeout(() => {
    if (!mapReady && basemap.mode === 'vector') {
      basemap.mode = 'classic';
      basemap.apply(map,nightMode);
    }
  },15000);
  map.on('dragstart', () => { followingVehicle = false; });
  map.on("error", (event) => {
    if (basemap.handleError(event,map,nightMode)) {
      routeStatus.textContent = 'Vector tiles unavailable. Switched to Classic map.';
      return;
    }
    const message = event?.error?.message || "Map tile/source error.";
    routeStatus.textContent = message.includes("tile") ? "Map tiles are not loading. Check internet access." : message;
  });
  map.on("load", async () => {
    clearTimeout(basemapTimeout);
    mapReady = true;
    addNavigationLayers();
    applyNightMode();
    nextDistance.textContent = 'Ready';
    nextInstruction.textContent = 'Enter a start and destination, then Go';
    routeStatus.textContent = 'Plan a Hong Kong journey.';
  });
}

function createNavigationMap(basemapStyle) {
  return new maplibregl.Map({
    container: "navMap",
    center: HK_CENTER,
    zoom: 12.5,
    pitch: 48,
    bearing: -18,
    maxZoom: 22,
    maxPitch: 80,
    attributionControl: true,
    style: basemapStyle
  });
}

async function loadRoutes() {
  try {
    const response = await fetch("/api/routes");
    if (!response.ok) throw new Error("API routes unavailable.");
    const apiRoutes = await response.json();
    return [...loadCueImports(), ...apiRoutes.map(normalizeRoute).filter((route) => route.points.length >= 2)];
  } catch {
    return [...loadCueImports(), ...loadLocalRoutes()];
  }
}

async function loadReports() {
  try {
    const response = await fetch("/api/reports");
    if (!response.ok) throw new Error("API reports unavailable.");
    const apiReports = await response.json();
    return apiReports.map(normalizeReport).filter(isInsideHongKong);
  } catch {
    return loadLocalReports();
  }
}

function loadLocalRoutes() {
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]");
    return Array.isArray(parsed) ? parsed.map(normalizeRoute).filter((route) => route.points.length >= 2) : [];
  } catch {
    return [];
  }
}

function loadLocalReports() {
  try {
    const parsed = JSON.parse(localStorage.getItem(REPORT_STORAGE_KEY) || "[]");
    return Array.isArray(parsed) ? parsed.map(normalizeReport).filter(isInsideHongKong) : [];
  } catch {
    return [];
  }
}

function renderRouteOptions() {
  routeSelect.innerHTML = "";
  if (!routes.length) {
    routeSelect.innerHTML = `<option>No saved routes</option>`;
    routeStatus.textContent = "Record or import a route first";
    return;
  }

  for (const route of routes) {
    const option = document.createElement("option");
    option.value = route.id;
    option.textContent = route.name;
    routeSelect.append(option);
  }
}

async function loadSelectedRoute() {
  const route = routes.find((item) => item.id === routeSelect.value);
  if (!route) return;
  if (!mapReady) {
    routeStatus.textContent = "Route is selected, but the map is not ready yet.";
    return;
  }

  pauseNavigation();
  stopLiveDrive();
  pausedAt = 0;
  activeRoute = route;
  document.querySelector("#journeyName").textContent = route.name;
  activeLine = route.matchedPoints.length ? route.matchedPoints : route.points;
  rawLine = route.matchedPoints.length ? route.points : [];
  cumulative = buildCumulativeDistances(activeLine);
  rawCumulative = buildCumulativeDistances(rawLine);
  maneuvers = buildFallbackManeuvers(activeLine);
  durationMs = Math.max(18000, Math.min(62000, totalLineDistance(activeLine) * 3.2));
  latestProgress = 0;

  map.getSource("activeRoute").setData(lineFeature(activeLine));
  map.getSource("rawRoute").setData(lineFeature(rawLine));
  vehicleMarker?.setLngLat([activeLine[0].longitude, activeLine[0].latitude]).setRotation(0);
  map.getSource("rawVehicle").setData(rawLine.length ? pointFeature(rawLine[0], 0) : emptyPointFeature());
  map.getSource("snapTether").setData(lineFeature([]));
  reports = await loadReports();
  renderReportOverlays();
  if (activeRoute.planned) {
    maneuvers = normalizeManeuvers(activeRoute.planned.maneuvers, totalLineDistance(activeLine));
    durationMs = Math.max(1000, activeRoute.planned.summary.durationSeconds * 1000);
    routeStatus.textContent = activeRoute.planned.engine + '. ' + activeRoute.planned.explanation;
  } else if (activeRoute.cuePackage) {
    durationMs = Math.max(18000, totalLineDistance(activeLine) / (30 / 3.6) * 1000);
    routeStatus.textContent = 'Imported Cue geometry preserved. Not road-validated.';
  } else { await enrichRouteFromValhalla(); }
  updateNavigationHud(0);
  updateCamera(0, true);
  setJourneyCollapsed(true);
}

async function enrichRouteFromValhalla() {
  if (!activeLine.length) return;
  routeStatus.textContent = "Loading Valhalla turns...";
  const first = activeLine[0];
  const last = activeLine.at(-1);

  try {
    const response = await fetch("/api/route", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        costing: "taxi",
        locations: [
          { latitude: first.latitude, longitude: first.longitude },
          { latitude: last.latitude, longitude: last.longitude }
        ]
      })
    });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error || "Valhalla route unavailable.");

    const valhallaLine = normalizePoints(payload.geometry);
    if (valhallaLine.length >= 2 && activeRoute?.matchStatus !== "matched") {
      activeLine = valhallaLine;
      cumulative = buildCumulativeDistances(activeLine);
      map.getSource("activeRoute").setData(lineFeature(activeLine));
      map.getSource("rawRoute").setData(lineFeature(rawLine));
      renderReportOverlays();
    }
    maneuvers = normalizeManeuvers(payload.maneuvers, totalLineDistance(activeLine));
    updateJunctionGuidance(latestProgress, totalLineDistance(activeLine));
    const minutes = Math.max(1, Math.round(Number(payload.summary?.durationSeconds || durationMs / 1000) / 60));
    durationMs = Math.max(18000, minutes * 60000);
    routeStatus.textContent = statusText(activeRoute, reportsNearRoute().length);
  } catch {
    routeStatus.textContent = `${statusText(activeRoute, reportsNearRoute().length)}. Basic turns only`;
  }
}

function addNavigationLayers() {
  map.addSource('trafficSignals', emptyFeatureCollectionSource());
  map.addSource("rawRoute", emptyLineSource());
  map.addSource("activeRoute", emptyLineSource());
  map.addSource("trafficSlow", emptyLineSource());
  map.addSource("trafficJam", emptyLineSource());
  map.addSource("snapTether", emptyLineSource());
  map.addSource("liveGpsTrail", emptyLineSource());
  map.addSource("reportMarkers", emptyFeatureCollectionSource());
  map.addSource("rawVehicle", pointSource(HK_CENTER));

  map.addLayer({
    id: "rawRoute",
    type: "line",
    source: "rawRoute",
    paint: {
      "line-color": "#d78a1f",
      "line-width": 3,
      "line-dasharray": [1.4, 1.8],
      "line-opacity": 0.42
    }
  });

  map.addLayer({
    id: "activeRouteCasing",
    type: "line",
    source: "activeRoute",
    paint: {
      "line-color": "#ffffff",
      "line-width": 17,
      "line-opacity": 0.96
    }
  });

  map.addLayer({
    id: "activeRoute",
    type: "line",
    source: "activeRoute",
    paint: {
      "line-color": "#23a455",
      "line-width": 10,
      "line-opacity": 0.92
    }
  });

  map.addLayer({
    id: "trafficSlow",
    type: "line",
    source: "trafficSlow",
    paint: {
      "line-color": "#e4ad22",
      "line-width": 12,
      "line-opacity": 0.96
    }
  });

  map.addLayer({
    id: "trafficJam",
    type: "line",
    source: "trafficJam",
    paint: {
      "line-color": "#cf2f2f",
      "line-width": 12,
      "line-opacity": 0.96
    }
  });

  map.addLayer({
    id: "reportMarkers",
    type: "circle",
    source: "reportMarkers",
    paint: {
      "circle-color": ["get", "color"],
      "circle-radius": 8,
      "circle-stroke-color": "#ffffff",
      "circle-stroke-width": 2,
      "circle-opacity": 0.9
    }
  });

  map.addLayer({
    id: "snapTether",
    type: "line",
    source: "snapTether",
    paint: {
      "line-color": "#1a75ff",
      "line-width": 3,
      "line-dasharray": [1, 1.4],
      "line-opacity": 0.72
    }
  });

  map.addLayer({
    id: "liveGpsTrail",
    type: "line",
    source: "liveGpsTrail",
    paint: {
      "line-color": "#1478ff",
      "line-width": 4,
      "line-dasharray": [1, 1.2],
      "line-opacity": 0.62
    }
  });

  map.addLayer({
    id: "rawVehicle",
    type: "circle",
    source: "rawVehicle",
    paint: {
      "circle-color": "#d78a1f",
      "circle-radius": 6,
      "circle-stroke-color": "#ffffff",
      "circle-stroke-width": 2,
      "circle-opacity": 0.86
    }
  });

  // Point right in image space; line placement rotates this into route order.
  const arrowCanvas = document.createElement('canvas');
  arrowCanvas.width = 32;
  arrowCanvas.height = 24;
  const arrowContext = arrowCanvas.getContext('2d');
  arrowContext.beginPath();
  arrowContext.moveTo(9, 4);
  arrowContext.lineTo(23, 12);
  arrowContext.lineTo(9, 20);
  arrowContext.lineJoin = 'round';
  arrowContext.lineCap = 'round';
  arrowContext.strokeStyle = '#14683a';
  arrowContext.lineWidth = 8;
  arrowContext.stroke();
  arrowContext.strokeStyle = '#ffffff';
  arrowContext.lineWidth = 5;
  arrowContext.stroke();
  map.addImage('route-direction', arrowContext.getImageData(0, 0, 32, 24), { pixelRatio: 2 });
  map.addLayer({
    id: 'routeDirections',
    type: 'symbol',
    source: 'activeRoute',
    minzoom: 13,
    layout: {
      'symbol-placement': 'line',
      'symbol-spacing': 75,
      'icon-image': 'route-direction',
      'icon-size': 1,
      'icon-rotation-alignment': 'map',
      'icon-pitch-alignment': 'map',
      'icon-keep-upright': false,
      'icon-allow-overlap': false,
      'icon-ignore-placement': true,
      'icon-padding': 4
    }
  });

  const signalCanvas = document.createElement('canvas');
  signalCanvas.width = 40; signalCanvas.height = 72;
  const signalContext = signalCanvas.getContext('2d');
  signalContext.fillStyle = '#fff'; signalContext.fillRect(2, 2, 36, 68);
  signalContext.fillStyle = '#24292c'; signalContext.fillRect(5, 5, 30, 62);
  ['#e17878', '#dbc66d', '#7fb38d'].forEach((color, index) => {
    signalContext.beginPath(); signalContext.arc(20, 17 + index * 19, 6, 0, Math.PI * 2);
    signalContext.fillStyle = color; signalContext.fill();
  });
  map.addImage('traffic-signal', signalContext.getImageData(0, 0, 40, 72), {pixelRatio: 2});
  map.addLayer({ id: 'trafficSignals', type: 'symbol', source: 'trafficSignals', minzoom: 14,
    layout: {'icon-image': 'traffic-signal', 'icon-anchor': 'bottom', 'icon-offset': [14, -8],
      'icon-allow-overlap': false, 'icon-pitch-alignment': 'viewport'} });
  map.on('moveend', refreshTrafficSignals);
  map.on('click', 'trafficSignals', event => {
    new maplibregl.Popup().setLngLat(event.lngLat)
      .setText('Mapped traffic light nearby. Not live signal status or confirmation of road level.').addTo(map);
  });

  const markerElement = document.createElement("div");
  markerElement.className = "navidrive-vehicle-marker";
  markerElement.setAttribute("aria-label", "Vehicle position");
  vehicleMarker = new maplibregl.Marker({
    element: markerElement,
    rotationAlignment: "map",
    pitchAlignment: "map"
  }).setLngLat(HK_CENTER).addTo(map);
}

function startNavigation(rate = 1) {
  if (!mapReady || !activeLine.length) return;
  followingVehicle = true;
  setJourneyCollapsed(true);
  pauseNavigation();
  stopLiveDrive();
  if (latestProgress >= 1) latestProgress = 0;
  playbackRate = rate;
  document.querySelector('#driveMode').textContent = rate === 10 ? 'Brief · 10× preview' : 'Route replay';
  startedAt = performance.now() - latestProgress * durationMs / playbackRate;
  pausedAt = 0;
  animationId = requestAnimationFrame(tick);
}

function pauseNavigation() {
  if (simulationTimer !== null) stopLiveDrive();
  if (animationId) {
    cancelAnimationFrame(animationId);
    animationId = null;
    latestProgress = Math.min(1, (performance.now() - startedAt) * playbackRate / durationMs);
  }
}

function toggleLiveDrive() {
  if (liveWatchId !== null) {
    stopLiveDrive();
    return;
  }
  startLiveDrive();
}

function startLiveDrive() {
  if (!mapReady) {
    routeStatus.textContent = "Map is not ready yet.";
    return;
  }
  if (!navigator.geolocation) {
    routeStatus.textContent = "This phone/browser does not support GPS.";
    return;
  }
  if (!window.isSecureContext) {
    routeStatus.textContent = "Phone GPS needs HTTPS or localhost. Use Chrome with site permission, or serve this page by HTTPS.";
    return;
  }

  pauseNavigation();
  stopLiveDrive(false);
  document.querySelector("#driveMode").textContent = "Live GPS";
  liveCameraAuto = true;
  document.querySelector('#cameraButton').textContent = 'View: Auto speed';
  followingVehicle = true;
  setJourneyCollapsed(true);
  livePoints = [];
  liveDriveButton.textContent = "Stop Live";
  liveDriveButton.classList.add("live");
  nextDistance.textContent = "Live";
  clearUpcomingGuidance();
  nextInstruction.textContent = "Waiting for phone GPS";
  routeStatus.textContent = "Allow location permission on the phone.";

  liveWatchId = navigator.geolocation.watchPosition(
    handleLivePosition,
    (error) => {
      routeStatus.textContent = error.message || "Could not read phone GPS.";
      stopLiveDrive(false);
    },
    {
      enableHighAccuracy: true,
      maximumAge: 0,
      timeout: 12000
    }
  );
}

function toggleSimulatedGps() {
  if (simulationTimer !== null) {
    stopLiveDrive();
    return;
  }
  if (!mapReady || activeLine.length < 2 || !(cumulative.at(-1) > 0)) {
    routeStatus.textContent = "Load or plan a route first.";
    return;
  }
  if (rerouteInFlight) {
    routeStatus.textContent = "Wait for the current reroute to finish.";
    return;
  }
  pauseNavigation();
  stopLiveDrive(false);
  followingVehicle = true;
  if (latestProgress >= 1) latestProgress = 0;
  setJourneyCollapsed(true);
  simulationPoints = [];
  const total = cumulative.at(-1);
  let progress = latestProgress;
  simulateGpsButton.textContent = "Stop Sim";
  simulateGpsButton.setAttribute("aria-pressed", "true");
  saveDriveButton.disabled = true;
  document.querySelector('#driveMode').textContent = "Simulated GPS";
  const sendFix = () => {
    const point = pointAtProgress(activeLine, cumulative, progress);
    handleLivePosition({ coords: { ...point, accuracy: 5, speed: progress < 1 ? 40 / 3.6 : 0,
      heading: routeBearing(progress) } });
  };
  // Feed discrete fixes through Live Drive; the renderer fills the gaps, not this timer.
  simulationTimer = setInterval(() => {
    if (progress >= 1) {
      stopLiveDrive(false);
      document.querySelector('#driveMode').textContent = "Simulation complete";
      routeStatus.textContent = "Simulated GPS reached the destination.";
      return;
    }
    progress = Math.min(1, progress + (40 / 3.6) / total);
    sendFix();
  }, 1000);
  sendFix();
}

function stopLiveDrive(clearStatus = true) {
  clearUpcomingGuidance();
  guidanceSpeed = null;
  liveSpeedCamera = null;
  document.querySelector('#cameraButton').textContent = CAMERA.pitch === 70 ? 'View: Drive' : 'View: Urban';
  const wasSimulation = simulationTimer !== null;
  if (wasSimulation) {
    clearInterval(simulationTimer);
    simulationTimer = null;
    simulationPoints = [];
    simulateGpsButton.textContent = "Sim GPS";
    simulateGpsButton.setAttribute("aria-pressed", "false");
    saveDriveButton.disabled = false;
    map.getSource("liveGpsTrail").setData(lineFeature(livePoints));
    document.querySelector('#driveMode').textContent = "Simulation stopped";
  }
  if (liveMotionFrame !== null) cancelAnimationFrame(liveMotionFrame);
  liveMotionFrame = null;
  displayedVehicle = null;
  lastFixTime = null;
  if (liveWatchId !== null) {
    navigator.geolocation.clearWatch(liveWatchId);
    liveWatchId = null;
  }
  liveDriveButton.textContent = "Live Drive";
  liveDriveButton.classList.remove("live");
  offRouteReadings = 0;
  if (clearStatus && wasSimulation) {
    routeStatus.textContent = "Simulated GPS stopped. No simulated recording was saved.";
  } else if (clearStatus && livePoints.length) {
    routeStatus.textContent = `Live drive stopped. ${livePoints.length} GPS points captured.`;
  }
}

function handleLivePosition(position) {
  const point = {
    latitude: Number(position.coords.latitude),
    longitude: Number(position.coords.longitude),
    accuracy: Number(position.coords.accuracy || 0),
    speed: Number.isFinite(position.coords.speed) ? position.coords.speed : null,
    recordedAt: new Date().toISOString()
  };
  guidanceSpeed = point.accuracy <= 60 && Number.isFinite(point.speed) && point.speed >= 1 ? point.speed : null;

  if (!isInsideHongKong(point)) {
    clearUpcomingGuidance();
    routeStatus.textContent = "GPS point is outside Hong Kong test area.";
    return;
  }

  const points = simulationTimer !== null ? simulationPoints : livePoints;
  const previous = points.at(-1);
  if (!previous || distanceMeters(previous, point) >= 5) {
    points.push(point);
    map.getSource("liveGpsTrail").setData(lineFeature(points));
  }

  const snapped = activeLine.length ? nearestPointOnLine(point, activeLine, cumulative) : { point, progress: 0, distance: 0 };
  const driftText = formatMeters(snapped.distance);
  const onRoute = activeLine.length > 1 && snapped.distance <= Math.min(60, Math.max(35, point.accuracy * 2));
  const gpsBearing = Number.isFinite(position.coords.heading) ? position.coords.heading
    : previous && distanceMeters(previous, point) >= 5 ? bearingBetween(previous, point) : displayedVehicle?.bearing || 0;
  const bearing = onRoute ? routeBearing(snapped.progress) : gpsBearing;
  const reliableOffRoute = !onRoute && point.accuracy <= 60 && snapped.progress < 0.99;
  if (liveWatchId !== null && simulationTimer === null) {
    if (!liveSpeedCamera) {
      liveSpeedCamera = new SpeedAwareCamera({ pitch: map.getPitch(), zoom: map.getZoom(), anchor: .62 }, performance.now());
    }
    const meters = snapped.progress * (cumulative.at(-1) || 0);
    const nextJunction = onRoute ? maneuvers.find(step => junctionSymbol(step) && step.startMeters >= meters - 12) : null;
    liveSpeedCamera.update(point.speed, point.accuracy, nextJunction ? Math.max(0, nextJunction.startMeters - meters) : Infinity, performance.now());
  }

  offRouteReadings = reliableOffRoute ? offRouteReadings + 1 : 0;
  if (simulationTimer === null && offRouteReadings >= 3 && !rerouteInFlight && Date.now() - lastRerouteAt >= 20000) {
    void rerouteFromCurrentPosition(point);
  }

  latestProgress = snapped.progress;
  const target = onRoute ? snapped.point : point;
  const immediatePosition = simulationTimer === null;
  const stationary = !immediatePosition && point.speed !== null && point.speed < 0.8 && displayedVehicle && distanceMeters(displayedVehicle, target) < 5;
  animateLiveVehicle(stationary ? displayedVehicle : target, stationary ? displayedVehicle.bearing : bearing,
    stationary ? (displayedVehicle.line === activeLine ? displayedVehicle.progress : null) : onRoute ? snapped.progress : null, immediatePosition);
  map.getSource("rawVehicle").setData(pointFeature(point, bearing));
  map.getSource("snapTether").setData(snapped.distance > 8 ? lineFeature([point, snapped.point]) : lineFeature([]));

  const guidance = onRoute && activeLine.length ? instructionForProgress(snapped.progress, totalLineDistance(activeLine)) : null;
  if (!guidance) clearUpcomingGuidance();
  nextDistance.textContent = guidance ? guidance.distanceText : onRoute ? "Live" : "Off route";
  nextInstruction.textContent = guidance ? guidance.text : activeLine.length ? "Follow the road safely while checking your route" : "Recording live GPS";
  if (rerouteInFlight) {
    clearUpcomingGuidance();
    nextDistance.textContent = 'Rerouting';
    nextInstruction.textContent = '正在重新規劃路線';
  }
  speedValue.textContent = point.speed === null ? "0" : String(Math.max(0, Math.round(point.speed * 3.6)));
  distanceValue.textContent = activeLine.length ? (totalLineDistance(activeLine) * (1 - snapped.progress) / 1000).toFixed(1) : "--";
  etaValue.textContent = activeLine.length && point.speed > 0 ? String(Math.ceil(totalLineDistance(activeLine) * (1 - snapped.progress) / point.speed / 60)) : "--";
  if (!rerouteInFlight) {
    const rerouteNotice = reliableOffRoute ? ` Reroute check ${Math.min(offRouteReadings, 3)}/3.` : "";
    routeStatus.textContent = `${simulationTimer !== null ? 'Simulated GPS' : 'GPS'} drift ${driftText}. Accuracy ${Math.round(point.accuracy)} m. ${points.length} points.${rerouteNotice}`;
  }
}

async function rerouteFromCurrentPosition(point) {
  const destination = activeRoute?.planned?.destination || activeLine.at(-1);
  if (!destination || !isInsideHongKong(destination)) return;

  rerouteInFlight = true;
  lastRerouteAt = Date.now();
  offRouteReadings = 0;
  nextDistance.textContent = "Rerouting";
  clearUpcomingGuidance();
  nextInstruction.textContent = "Finding a new route";
  routeStatus.textContent = "Off route. Recalculating with Valhalla + HDE…";

  try {
    const response = await fetch("/api/navidrive/plan", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ start: point, destination }),
      signal: AbortSignal.timeout(120000)
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "Reroute failed.");

    const reroutedLine = normalizePoints(result.geometry);
    if (reroutedLine.length < 2) throw new Error("Valhalla returned an empty reroute.");

    activeRoute = {
      ...activeRoute,
      name: `${result.start.label || "Current location"} → ${result.destination.label || "Destination"}`,
      points: reroutedLine,
      matchedPoints: [],
      planned: result
    };
    activeLine = reroutedLine;
    rawLine = [];
    cumulative = buildCumulativeDistances(activeLine);
    rawCumulative = [];
    maneuvers = normalizeManeuvers(result.maneuvers, totalLineDistance(activeLine));
    durationMs = Math.max(1000, Number(result.summary?.durationSeconds || 0) * 1000);
    latestProgress = 0;
    map.getSource("activeRoute").setData(lineFeature(activeLine));
    map.getSource("rawRoute").setData(lineFeature([]));
    map.getSource("rawVehicle").setData(emptyPointFeature());
    map.getSource("snapTether").setData(lineFeature([]));
    renderReportOverlays();
    document.querySelector("#journeyName").textContent = activeRoute.name;
    const guidance = instructionForProgress(0, totalLineDistance(activeLine));
    nextDistance.textContent = guidance.distanceText;
    nextInstruction.textContent = guidance.text;
    routeStatus.textContent = `${result.engine}. Route recalculated from your current position.`;
  } catch (error) {
    nextDistance.textContent = "Off route";
    nextInstruction.textContent = "Continue safely while NaviDrive retries";
    routeStatus.textContent = `Reroute unavailable: ${error.message}`;
  } finally {
    rerouteInFlight = false;
  }
}

async function saveLiveDrive() {
  if (simulationTimer !== null) return;
  if (livePoints.length < 2) {
    routeStatus.textContent = "Drive first. At least 2 GPS points are needed.";
    return;
  }

  const now = new Date();
  const route = normalizeRoute({
    id: createNavigationId(),
    name: `Mobile live drive ${now.toLocaleString()}`,
    start: activeRoute?.name || "Phone GPS",
    destination: "Field test route",
    notes: "Recorded from Navigation Mode Live Drive",
    points: livePoints
  });

  try {
    const response = await fetch("/api/routes", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(route)
    });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error || "Could not save live drive.");
    const saved = normalizeRoute(payload);
    routes.unshift(saved);
    renderRouteOptions();
    routeSelect.value = saved.id;
    routeStatus.textContent = `Saved live drive with ${livePoints.length} GPS points.`;
  } catch (error) {
    localStorage.setItem(`taxiboLiveDrive-${Date.now()}`, JSON.stringify(route));
    routeStatus.textContent = `${error.message || "Could not save to PostGIS."} Saved local backup on this phone.`;
  }
}

function tick(now) {
  latestProgress = Math.min(1, (now - startedAt) * playbackRate / durationMs);
  updateNavigationHud(latestProgress);
  updateCamera(latestProgress, false);

  if (latestProgress < 1) {
    animationId = requestAnimationFrame(tick);
  } else {
    animationId = null;
    pausedAt = 0;
    nextDistance.textContent = "Arrived";
    nextInstruction.textContent = "Destination reached";
    document.querySelector('#driveMode').textContent = 'Arrived';
  }
}

function updateCamera(progress, immediate) {
  if (!activeLine.length) return;
  const current = pointAtProgress(activeLine, cumulative, progress);
  const roadHeading = routeBearing(progress);
  const now = performance.now();
  const reset = immediate || !replayMotionState || replayMotionState.line !== activeLine
    || now - replayMotionState.time > 1000 || progress < replayMotionState.progress;
  const elapsed = reset ? 0 : Math.max(0, now - replayMotionState.time);
  const previousHeading = reset ? roadHeading : replayMotionState.heading;
  const headingTurn = ((roadHeading - previousHeading + 540) % 360) - 180;
  // Brief accelerates time; scale steering with it so the arrow keeps up with bends.
  const steeringTime = 90 / Math.max(1, playbackRate);
  const bearing = reset ? roadHeading : previousHeading + headingTurn * (1 - Math.exp(-elapsed / steeringTime));
  const previousCamera = reset ? bearing : replayMotionState.camera;
  const cameraTurn = ((bearing - previousCamera + 540) % 360) - 180;
  const cameraBearing = reset ? bearing : previousCamera + cameraTurn * (1 - Math.exp(-elapsed / 200));
  replayMotionState = { line: activeLine, progress, time: now, heading: bearing, camera: cameraBearing };
  const rawCurrent = rawLine.length ? pointAtProgress(rawLine, rawCumulative, progress) : null;
  const driftMeters = rawCurrent ? distanceMeters(rawCurrent, current) : 0;

  vehicleMarker?.setLngLat([current.longitude, current.latitude]).setRotation(bearing);
  map.getSource("rawVehicle").setData(rawCurrent ? pointFeature(rawCurrent, bearing) : emptyPointFeature());
  map.getSource("snapTether").setData(rawCurrent && driftMeters > 12 ? lineFeature([rawCurrent, current]) : lineFeature([]));
  followVehicle(current, cameraBearing);
}

function updateNavigationHud(progress) {
  const total = totalLineDistance(activeLine);
  const remaining = Math.max(0, total * (1 - progress));
  const speedKmh = Math.max(12, Math.round((total / durationMs) * 3600));
  const remainingMinutes = Math.max(1, Math.round((durationMs * (1 - progress)) / 60000));
  const instruction = instructionForProgress(progress, total);

  nextDistance.textContent = instruction.distanceText;
  nextInstruction.textContent = instruction.text;
  etaValue.textContent = String(remainingMinutes);
  distanceValue.textContent = (remaining / 1000).toFixed(1);
  speedValue.textContent = String(speedKmh);
}

async function reportTraffic() {
  if (!mapReady) return;
  const current = pointAtProgress(activeLine, cumulative, latestProgress);
  if (!current) return;
  try {
    const response = await fetch("/api/reports", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        reportType: "traffic",
        title: "Traffic slowdown",
        notes: "Navigation mode quick report",
        confidence: 70,
        latitude: current.latitude,
        longitude: current.longitude
      })
    });
    const payload = response.ok ? await response.json() : null;
    if (payload) {
      reports.unshift(normalizeReport(payload));
    } else {
      reports.unshift(normalizeReport({
        reportType: "traffic",
        title: "Traffic slowdown",
        notes: "Local navigation report",
        confidence: 70,
        latitude: current.latitude,
        longitude: current.longitude
      }));
    }
    renderReportOverlays();
    routeStatus.textContent = statusText(activeRoute, reportsNearRoute().length);
    flashReportButton("Reported");
  } catch {
    reports.unshift(normalizeReport({
      reportType: "traffic",
      title: "Traffic slowdown",
      notes: "Local navigation report",
      confidence: 70,
      latitude: current.latitude,
      longitude: current.longitude
    }));
    renderReportOverlays();
    flashReportButton("Local");
  }
}

function renderReportOverlays() {
  if (!activeLine.length) return;
  const nearbyReports = reportsNearRoute();
  const slowSegments = [];
  const jamSegments = [];

  for (const report of nearbyReports) {
    const nearest = nearestProgressOnLine(report, activeLine, cumulative);
    const width = report.reportType === "road_closure" || report.confidence >= 80 ? 0.035 : 0.025;
    const segment = sliceLine(activeLine, Math.max(0, nearest.progress - width), Math.min(1, nearest.progress + width));
    if (report.reportType === "accident" || report.reportType === "road_closure" || report.confidence >= 80) {
      jamSegments.push(...segment);
    } else {
      slowSegments.push(...segment);
    }
  }

  map.getSource("trafficSlow").setData(multiLineFeature(chunkSegments(slowSegments)));
  map.getSource("trafficJam").setData(multiLineFeature(chunkSegments(jamSegments)));
  map.getSource("reportMarkers").setData({
    type: "FeatureCollection",
    features: nearbyReports.map((report) => ({
      type: "Feature",
      geometry: { type: "Point", coordinates: [report.longitude, report.latitude] },
      properties: {
        title: report.title,
        color: reportColor(report.reportType, report.confidence)
      }
    }))
  });
}

function reportsNearRoute() {
  if (!activeLine.length) return [];
  return reports.filter((report) => {
    const nearest = nearestProgressOnLine(report, activeLine, cumulative);
    return nearest.distance <= 420;
  });
}

function clearUpcomingGuidance() {
  const card = document.querySelector('.turn-card');
  if (card) card.dataset.phase = 'notice';
  const original = document.querySelector('#instructionOriginal');
  if (original) original.textContent = '';
  guidanceApproach = { route: null, step: null };
  const upcoming = document.querySelector('#nextManeuver');
  if (upcoming) { upcoming.hidden = true; upcoming.textContent = ''; }
  renderRoadGuidance(null);
}

function instructionForProgress(progress, totalMeters) {
  updateJunctionGuidance(progress, totalMeters);
  const upcoming = document.querySelector('#nextManeuver');
  const direction = document.querySelector('.direction');
  const textFor = drivingInstruction;
  if (progress >= 1) {
    clearUpcomingGuidance();
    const card = document.querySelector('.turn-card');
    if (card) card.dataset.phase = 'arrived';
    if (direction) direction.textContent = '✓';
    return { text: '已到達目的地', distanceText: 'Arrived' };
  }
  const currentMeters = totalMeters * progress;
  const junctions = maneuvers.filter(step => junctionSymbol(step) && step.startMeters >= currentMeters - 12);
  const next = junctions[0];
  const distance = next ? Math.max(0, next.startMeters - currentMeters) : Infinity;
  const atJunction = distance <= 25;
  const currentStep = maneuvers.find(step => step.startMeters <= currentMeters && step.endMeters > currentMeters);
  const estimatedSpeed = currentStep?.durationSeconds > 0 ? (currentStep.endMeters - currentStep.startMeters) / currentStep.durationSeconds : null;
  const speed = guidanceSpeed ?? estimatedSpeed;
  const hasSpeed = Number.isFinite(speed) && speed >= 1;
  const seconds = hasSpeed ? distance / Math.min(40, speed) : Infinity;
  const complex = (next?.lanes?.length || 0) >= 4 || (junctions[1] && junctions[1].startMeters - next.startMeters <= 150);
  const revealDistance = hasSpeed ? Math.max(150, Math.min(1500, speed * (complex ? 90 : 60))) : complex ? 400 : 250;
  if (guidanceApproach.route !== maneuvers || guidanceApproach.step !== next) guidanceApproach = { route: maneuvers, step: next, visible: false };
  if (next && distance <= revealDistance) guidanceApproach.visible = true;
  const card = document.querySelector('.turn-card');
  const approaching = !!next && (guidanceApproach.visible || atJunction || card?.classList?.contains('is-expanded'));
  if (card) card.dataset.phase = atJunction ? 'turn' : approaching ? 'approach' : 'cruise';
  const strip = document.querySelector('#cruiseStrip');
  if (strip) strip.textContent = next ? `↑ 沿路前行 · NEXT ${formatMeters(distance)}` : '↑ 沿路前行 · 路線導航中';
  const following = atJunction ? junctions[1] : !approaching ? next : null;
  const showFollowing = following && (!atJunction || following.startMeters - currentMeters <= Math.max(150, hasSpeed ? speed * 30 : 150));
  if (upcoming) {
    upcoming.hidden = !showFollowing;
    upcoming.textContent = showFollowing ? `${atJunction ? 'NEXT · 隨後' : seconds <= 180 ? 'NEXT · 準備於' : 'NEXT · 前方'} ${formatMeters(Math.max(0, following.startMeters - currentMeters))} · ${textFor(following)}` : '';
  }
  renderRoadGuidance(approaching ? { ...next, guidancePhase: atJunction ? 'now' : 'next' } : null);
  if (direction) direction.textContent = approaching ? junctionSymbol(next).glyph : '↑';
  const original = document.querySelector('#instructionOriginal');
  if (original) original.textContent = next?.hdeGuidance?.verified === true ? next.hdeGuidance.instruction || next.instruction : next?.instruction || '';
  return { text: approaching ? textFor(next) : '沿目前道路繼續行駛', distanceText: atJunction ? 'NOW' : approaching ? `NEXT · ${formatMeters(distance)}` : 'NOW' };
}

function signLanguages(value) {
  const full = String(value || '').trim();
  const chinese = (full.match(/[\u3400-\u9fff\uf900-\ufaff]+/g) || []).join('、');
  const english = full.replace(/[\u3400-\u9fff\uf900-\ufaff]+/g, ' ').replace(/[、，（）]/g, ' ').replace(/\s+/g, ' ').trim();
  return { chinese, english, full };
}

function drivingInstruction(step) {
  if (!step) return '沿路線繼續行駛';
  // Verified local knowledge must retain its exact instructions and exceptions.
  if (step.hdeGuidance?.verified === true && step.hdeGuidance.instruction) return step.hdeGuidance.instruction;
  const type = String(step.type || '').replaceAll('_', ' ');
  const modifier = String(step.modifier || '').replaceAll('_', ' ');
  const side = modifier.includes('left') ? '左' : modifier.includes('right') ? '右' : '';
  const road = signLanguages(step.name).chinese;
  const onto = road ? `，駛入${road}` : '';
  if (modifier === 'uturn') return '在前方掉頭';
  if (type === 'arrive') return '到達目的地';
  if (type === 'roundabout' || type === 'rotary') return `駛入迴旋處${onto}`;
  if (type === 'exit roundabout' || type === 'exit rotary') return `駛出迴旋處${onto}`;
  if (type === 'off ramp') return `${side ? `靠${side}` : ''}駛出${step.exits ? `，走 ${step.exits} 號出口` : '出口'}${onto}`;
  if (type === 'on ramp') return `${side ? `靠${side}` : ''}駛入匝道${onto}`;
  if (type === 'merge') return `${side ? `向${side}` : ''}匯入車流${onto}`;
  if (type === 'fork') return `${side ? `靠${side}` : '繼續'}行駛${onto}`;
  if (side && ['turn','end of road','continue'].includes(type)) return `${modifier.includes('slight') ? '稍向' : modifier.includes('sharp') ? '急向' : '向'}${side}轉${onto}`;
  if (type === 'depart' || modifier === 'straight' || type === 'continue') return `繼續直行${onto}`;
  return /[\u3400-\u9fff]/.test(step.instruction || '') ? step.instruction : '沿路線繼續行駛';
}

function normalizeManeuvers(value, totalMeters) {
  if (!Array.isArray(value) || !value.length) return buildFallbackManeuvers(activeLine);
  let cursor = 0;
  const normalized = value.map((step, index) => {
    const distance = normalizeDistanceMeters(step.distance);
    const startMeters = Math.min(totalMeters, cursor);
    cursor += distance;
    return {
      type: step.type || step.maneuver?.type || '',
      name: step.name || '',
      modifier: step.modifier || step.maneuver?.modifier || '',
      instruction: cleanInstruction(step.instruction || describeClientStep(step, index)),
      durationSeconds: Number(step.duration) || 0,
      lanes: Array.isArray(step.lanes) ? step.lanes : [],
      destinations: typeof step.destinations === 'string' ? step.destinations : '',
      exits: typeof step.exits === 'string' ? step.exits : '',
      ref: typeof step.ref === 'string' ? step.ref : '',
      hdeGuidance: step.hdeGuidance?.verified === true ? step.hdeGuidance : null,
      startMeters,
      endMeters: Math.min(totalMeters, Math.max(cursor, startMeters + 1))
    };
  });
  if (normalized.length && normalized.at(-1).endMeters < totalMeters) {
    normalized.at(-1).endMeters = totalMeters;
  }
  return normalized;
}

function renderRoadGuidance(maneuver) {
  const panel = document.querySelector("#roadGuidance");
  if (!panel) return;
  const lanes = maneuver?.lanes || [];
  const signs = { exits: maneuver?.exits, ref: maneuver?.ref, destinations: maneuver?.destinations };
  const hasSigns = signs.exits || signs.destinations || signs.ref;
  const hde = maneuver?.hdeGuidance?.verified === true ? maneuver.hdeGuidance : null;
  const key = JSON.stringify([lanes, signs, hde, maneuver?.modifier, maneuver?.guidancePhase]);
  if (panel.dataset.guidance === key) return;
  panel.dataset.guidance = key;
  panel.replaceChildren();
  panel.hidden = !hde && !lanes.length && !hasSigns;
  const direction = document.querySelector(".direction");
  const arrows = { left: "←", "slight left": "↖", "sharp left": "↙", straight: "↑", right: "→", "slight right": "↗", "sharp right": "↘", uturn: "↶", none: "–" };
  if (panel.hidden) return;
  const add = (parent, tag, className, text) => {
    const element = document.createElement(tag);
    element.className = className;
    if (text) element.textContent = text;
    parent.append(element);
    return element;
  };
  const addDestination = (parent, value) => {
    const names = signLanguages(value);
    const block = add(parent, 'div', 'sign-names');
    add(block, 'strong', 'sign-destination', names.chinese || names.full);
    if (names.chinese && /[A-Za-z]/.test(names.english)) add(block, 'small', 'sign-english', names.english);
  };
  
  add(panel, "span", `guidance-source${hde ? " is-hde" : ""}`, hde ? "TaxiBo HDE · Priority guidance" : "Valhalla · Road guidance");
  if (hde) {
    if (typeof hde.lanes === 'string' && hde.lanes.trim()) {
      add(panel, 'strong', 'detail-label', '行車線指示');
      add(panel, 'p', 'hde-lane-guidance', hde.lanes);
    }
    if (typeof hde.signs === 'string' && hde.signs.trim()) {
      const sign = add(panel, 'div', 'guidance-sign');
      add(sign, 'span', 'sign-label', '留意前方路牌');
      addDestination(sign, hde.signs);
    }
    return;
  }
  if (lanes.length) {
    const section = add(panel, "div", "lane-section");
    const recommended = lanes.map((lane, index) => lane.active === true || (lane.active == null && lane.valid === true) ? index : -1).filter((index) => index >= 0);
    let label = "行車線選擇";
    if (recommended.length) {
      const side = recommended.every((index, i) => index === i) ? "left" : recommended.every((index, i) => index === lanes.length - recommended.length + i) ? "right" : "";
      label = side ? `使用${side === 'left' ? '左' : '右'}方${recommended.length === 1 ? '' : ` ${recommended.length} 條`}行車線` : '使用綠色標示的行車線';
    }
    add(section, "strong", "detail-label", label);
    const row = add(section, "div", "guidance-lanes");
    row.setAttribute("aria-label", "Lane choices from left to right");
    lanes.forEach((lane, index) => {
      const indications = Array.isArray(lane.indications) ? lane.indications : [];
      const selected = recommended.includes(index);
      const item = add(row, "span", `guidance-lane${selected ? " is-selected" : ""}`);
      item.setAttribute("aria-label", `Lane ${index + 1}: ${indications.join(", ") || "unspecified"}${selected ? ", recommended" : ""}`);
      add(item, "span", "lane-arrow", indications.map((value) => arrows[value.replaceAll("_", " ")] || "–").join(" ") || "–");
    });
  }
  if (hasSigns) {
    const sign = add(panel, "div", "guidance-sign");
    add(sign, "span", "sign-label", "留意前方路牌");
    if (signs.exits) add(sign, "strong", "exit-badge", `出口 ${signs.exits}`);
    if (signs.destinations) addDestination(sign, signs.destinations);
    if (signs.ref) add(sign, "span", "sign-reference", signs.ref);
  }
}


function junctionSymbol(step) {
  const type = String(step.type || '').toLowerCase();
  const modifier = String(step.modifier || '').toLowerCase();
  if (!['turn', 'fork', 'end of road', 'merge', 'on ramp', 'off ramp', 'continue', 'roundabout', 'rotary', 'exit roundabout', 'exit rotary'].includes(type)) return null;
  if (type === 'roundabout' || type === 'rotary') return { glyph: '\u21bb', label: 'Roundabout' };
  if (modifier === 'uturn') return { glyph: '\u21b6', label: 'U-turn' };
  const left = modifier.includes('left');
  const right = modifier.includes('right');
  if (left || right) {
    const branch = type === 'fork' || type === 'merge' || type.includes('ramp') || modifier.includes('slight');
    return { glyph: branch ? (left ? '\u2196' : '\u2197') : (left ? '\u21b0' : '\u21b1'),
      label: `${branch ? 'Keep' : 'Turn'} ${left ? 'left' : 'right'}` };
  }
  if (modifier === 'straight' && type !== 'continue') return { glyph: '\u2191', label: 'Straight ahead' };
  return null;
}

function updateJunctionGuidance(progress, totalMeters) {
  if (!mapReady) return;
  refreshTrafficSignals();
  const meters = progress * totalMeters;
  const nextIndex = maneuvers.findIndex(step => junctionSymbol(step) && step.startMeters >= meters - 12);
  if (junctionManeuvers !== maneuvers) {
    junctionMarkers.forEach(entry => entry.marker.remove());
    junctionMarkers = [];
    junctionManeuvers = maneuvers;
    highlightedJunction = -2;
    maneuvers.forEach((step, index) => {
      const symbol = junctionSymbol(step);
      if (!symbol || !totalMeters || !activeLine.length) return;
      const point = pointAtProgress(activeLine, cumulative, step.startMeters / totalMeters);
      const element = document.createElement('div');
      element.className = 'junction-guide';
      element.textContent = symbol.glyph;
      element.title = step.instruction || symbol.label;
      element.setAttribute('role', 'img');
      element.setAttribute('aria-label', element.title);
      const marker = new maplibregl.Marker({ element, anchor: 'bottom', offset: [0, -12], pitchAlignment: 'viewport' })
        .setLngLat([point.longitude, point.latitude]).addTo(map);
      junctionMarkers.push({ marker, element, index });
    });
  }
  if (highlightedJunction === nextIndex) return;
  highlightedJunction = nextIndex;
  junctionMarkers.forEach(entry => {
    const ahead = nextIndex >= 0 && entry.index >= nextIndex;
    entry.element.hidden = !ahead;
    entry.element.classList.toggle('next-junction', entry.index === nextIndex);
  });
  const symbol = nextIndex >= 0 ? junctionSymbol(maneuvers[nextIndex]) : null;
  const direction = document.querySelector('.direction');
  direction.textContent = symbol?.glyph || '\u2191';
  direction.setAttribute('aria-label', symbol?.label || 'Follow route');
}

function refreshTrafficSignals() {
  if (!mapReady || !map.getSource('trafficSignals')) return;
  if (activeLine.length < 2 || map.getZoom() < 14) {
    if (signalRenderKey) map.getSource('trafficSignals').setData({type: 'FeatureCollection', features: []});
    signalRenderKey = ''; return;
  }
  const center = map.getCenter();
  const south = Math.floor(center.lat * 50) / 50;
  const west = Math.floor(center.lng * 50) / 50;
  const key = `${south},${west}`;
  let tile = signalTiles.get(key);
  if (!tile || tile.expires < Date.now()) {
    tile = { signals: [], expires: Infinity };
    if (signalTiles.size >= 24) signalTiles.delete(signalTiles.keys().next().value);
    signalTiles.set(key, tile);
    fetch(`/api/traffic-signals?south=${south}&west=${west}`, { signal: AbortSignal.timeout(18000) })
      .then(response => { if (!response.ok) throw new Error('Signals unavailable'); return response.json(); })
      .then(data => {
        tile.signals = data.available && Array.isArray(data.signals) ? data.signals : [];
        tile.expires = Date.now() + (data.available ? 3600000 : 60000);
      }).catch(() => { tile.expires = Date.now() + 60000; })
      .finally(() => { signalRenderKey = ''; refreshTrafficSignals(); });
  }
  if (signalRenderKey === key && signalRoute === activeLine) return;
  signalRenderKey = key; signalRoute = activeLine;
  const nearby = tile.signals.filter(point => Number.isFinite(point.latitude) && Number.isFinite(point.longitude)
    && nearestPointOnLine(point, activeLine, cumulative).distance <= 20);
  map.getSource('trafficSignals').setData({ type: 'FeatureCollection', features: nearby.map(point => ({
    type: 'Feature', geometry: {type: 'Point', coordinates: [point.longitude, point.latitude]}, properties: {id: point.id}
  })) });
}

function buildFallbackManeuvers(points) {
  const total = totalLineDistance(points);
  return [
    { instruction: "Start navigation", startMeters: 0, endMeters: total * 0.18 },
    { instruction: "Continue ahead", startMeters: total * 0.18, endMeters: total * 0.42 },
    { instruction: "Keep following the highlighted route", startMeters: total * 0.42, endMeters: total * 0.72 },
    { instruction: "Continue to destination", startMeters: total * 0.72, endMeters: total }
  ];
}

function normalizeRoute(route) {
  const points = normalizePoints(route.points);
  const matchedPoints = normalizePoints(route.matchedPoints || route.matchedGeometry);
  return {
    cuePackage: route.cuePackage,
    id: String(route.id || createNavigationId()),
    name: String(route.name || "Untitled route"),
    reviewStatus: String(route.reviewStatus || "draft"),
    trustScore: Number(route.trustScore || 0),
    matchStatus: String(route.matchStatus || "pending"),
    points,
    matchedPoints
  };
}

function normalizeReport(report) {
  return {
    id: String(report.id || createNavigationId()),
    reportType: String(report.reportType || "traffic"),
    title: String(report.title || "Live report"),
    notes: String(report.notes || ""),
    confidence: Math.max(0, Math.min(100, Number(report.confidence || 50))),
    latitude: Number(report.latitude),
    longitude: Number(report.longitude),
    reportedAt: String(report.reportedAt || new Date().toISOString())
  };
}

function normalizePoints(value) {
  if (Array.isArray(value)) {
    return value
      .map((point) => ({ latitude: Number(point.latitude), longitude: Number(point.longitude) }))
      .filter((point) => Number.isFinite(point.latitude) && Number.isFinite(point.longitude));
  }
  if (value?.type === "LineString" && Array.isArray(value.coordinates)) {
    return value.coordinates
      .map(([longitude, latitude]) => ({ latitude: Number(latitude), longitude: Number(longitude) }))
      .filter((point) => Number.isFinite(point.latitude) && Number.isFinite(point.longitude));
  }
  return [];
}

function sliceLine(points, start, end) {
  if (!points.length) return [];
  const distances = buildCumulativeDistances(points);
  const result = [];
  const steps = 22;
  for (let index = 0; index <= steps; index += 1) {
    result.push(pointAtProgress(points, distances, start + ((end - start) * index / steps)));
  }
  return result;
}

function chunkSegments(points) {
  if (points.length < 2) return [];
  const segments = [];
  for (let index = 0; index < points.length; index += 23) {
    const segment = points.slice(index, index + 23);
    if (segment.length >= 2) segments.push(segment);
  }
  return segments;
}

function buildCumulativeDistances(points) {
  const distances = [0];
  for (let index = 1; index < points.length; index += 1) {
    distances.push(distances[index - 1] + distanceMeters(points[index - 1], points[index]));
  }
  return distances;
}

function pointAtProgress(points, distances, progress) {
  if (!points.length) return null;
  const target = distances[distances.length - 1] * progress;
  for (let index = 1; index < distances.length; index += 1) {
    if (distances[index] >= target) {
      const segmentDistance = distances[index] - distances[index - 1] || 1;
      const local = (target - distances[index - 1]) / segmentDistance;
      return {
        latitude: points[index - 1].latitude + (points[index].latitude - points[index - 1].latitude) * local,
        longitude: points[index - 1].longitude + (points[index].longitude - points[index - 1].longitude) * local
      };
    }
  }
  return points[points.length - 1];
}

function nearestProgressOnLine(point, points, distances) {
  let nearest = { distance: Infinity, progress: 0 };
  const total = distances.at(-1) || 1;
  for (let index = 1; index < points.length; index += 1) {
    const start = points[index - 1];
    const end = points[index];
    const projection = projectPointToSegment(point, start, end);
    const segmentDistance = distanceMeters(start, end);
    const progressMeters = distances[index - 1] + segmentDistance * projection.t;
    if (projection.distance < nearest.distance) {
      nearest = { distance: projection.distance, progress: progressMeters / total };
    }
  }
  return nearest;
}

function nearestPointOnLine(point, points, distances) {
  let nearest = { distance: Infinity, progress: 0, point: points[0] };
  const total = distances.at(-1) || 1;
  for (let index = 1; index < points.length; index += 1) {
    const start = points[index - 1];
    const end = points[index];
    const projection = projectPointToSegment(point, start, end);
    const segmentDistance = distanceMeters(start, end);
    const progressMeters = distances[index - 1] + segmentDistance * projection.t;
    const projectedPoint = {
      latitude: start.latitude + (end.latitude - start.latitude) * projection.t,
      longitude: start.longitude + (end.longitude - start.longitude) * projection.t
    };
    if (projection.distance < nearest.distance) {
      nearest = { distance: projection.distance, progress: progressMeters / total, point: projectedPoint };
    }
  }
  return nearest;
}

function projectPointToSegment(point, start, end) {
  const metersPerDegreeLat = 111320;
  const metersPerDegreeLon = 111320 * Math.cos(start.latitude * Math.PI / 180);
  const px = (point.longitude - start.longitude) * metersPerDegreeLon;
  const py = (point.latitude - start.latitude) * metersPerDegreeLat;
  const vx = (end.longitude - start.longitude) * metersPerDegreeLon;
  const vy = (end.latitude - start.latitude) * metersPerDegreeLat;
  const lengthSquared = vx * vx + vy * vy || 1;
  const t = Math.max(0, Math.min(1, (px * vx + py * vy) / lengthSquared));
  const dx = px - vx * t;
  const dy = py - vy * t;
  return { distance: Math.sqrt(dx * dx + dy * dy), t };
}

function totalLineDistance(points) {
  return buildCumulativeDistances(points).at(-1) || 0;
}

function distanceMeters(first, second) {
  const earthRadius = 6371000;
  const lat1 = first.latitude * Math.PI / 180;
  const lat2 = second.latitude * Math.PI / 180;
  const deltaLat = (second.latitude - first.latitude) * Math.PI / 180;
  const deltaLng = (second.longitude - first.longitude) * Math.PI / 180;
  const a = Math.sin(deltaLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(deltaLng / 2) ** 2;
  return earthRadius * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function bearingBetween(first, second) {
  const lat1 = first.latitude * Math.PI / 180;
  const lat2 = second.latitude * Math.PI / 180;
  const deltaLng = (second.longitude - first.longitude) * Math.PI / 180;
  const y = Math.sin(deltaLng) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) -
    Math.sin(lat1) * Math.cos(lat2) * Math.cos(deltaLng);
  return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
}

function lineFeature(points) {
  return {
    type: "Feature",
    geometry: { type: "LineString", coordinates: points.map((point) => [point.longitude, point.latitude]) },
    properties: {}
  };
}

function multiLineFeature(segments) {
  return {
    type: "Feature",
    geometry: {
      type: "MultiLineString",
      coordinates: segments.map((segment) => segment.map((point) => [point.longitude, point.latitude]))
    },
    properties: {}
  };
}

function pointFeature(point, bearing) {
  return {
    type: "Feature",
    geometry: { type: "Point", coordinates: [point.longitude, point.latitude] },
    properties: { bearing }
  };
}

function emptyPointFeature() {
  return {
    type: "Feature",
    geometry: { type: "Point", coordinates: [0, 0] },
    properties: { bearing: 0 }
  };
}

function emptyLineSource() {
  return { type: "geojson", data: lineFeature([]) };
}

function emptyFeatureCollectionSource() {
  return { type: "geojson", data: { type: "FeatureCollection", features: [] } };
}

function pointSource(coordinates) {
  return {
    type: "geojson",
    data: {
      type: "Feature",
      geometry: { type: "Point", coordinates },
      properties: { bearing: 0 }
    }
  };
}

function normalizeDistanceMeters(distance) {
  return Number(distance || 0);
}

function formatMeters(meters) {
  if (meters >= 1000) return `${(meters / 1000).toFixed(1)} km`;
  return `${Math.max(30, Math.round(meters / 10) * 10)} m`;
}

function cleanInstruction(value) {
  return String(value || "Continue").replace(/\s+/g, " ").trim();
}

function describeClientStep(step, index) {
  const road = step.name ? ` onto ${step.name}` : "";
  const direction = step.modifier ? ` ${step.modifier}` : "";
  if (index === 0 || step.type === "depart") return step.name ? `Start on ${step.name}` : "Start navigation";
  if (step.type === "arrive") return "Arrive at destination";
  if (step.type === "turn") return `Turn${direction}${road}`;
  if (step.type === "fork") return `Keep${direction}${road}`;
  if (step.type === "off ramp") return `Take the exit${direction}${road}`;
  if (step.type === "on ramp") return `Take the ramp${direction}${road}`;
  if (step.type === "merge") return `Merge${direction}${road}`;
  return step.name ? `Continue on ${step.name}` : "Continue";
}

function reportColor(type, confidence) {
  if (type === "accident" || type === "road_closure" || confidence >= 80) return "#cf2f2f";
  if (type === "tunnel_delay" || type === "traffic") return "#e4ad22";
  return "#1478ff";
}

function statusText(route, reportCount) {
  const routePart = route
    ? `${route.reviewStatus || "draft"} route, trust ${Math.round(route.trustScore || 0)}, ${route.matchStatus || "pending"}`
    : "No route";
  const reportPart = reportCount === 1 ? "1 live report nearby" : `${reportCount} live reports nearby`;
  return `${routePart}. ${reportPart}`;
}

function flashReportButton(label) {
  reportTrafficButton.textContent = label;
  reportTrafficButton.classList.add("report-pulse");
  setTimeout(() => {
    reportTrafficButton.textContent = "Traffic";
    reportTrafficButton.classList.remove("report-pulse");
  }, 1400);
}

function isInsideHongKong(point) {
  return point.latitude >= 22.13 &&
    point.latitude <= 22.58 &&
    point.longitude >= 113.80 &&
    point.longitude <= 114.45;
}

document.querySelector('#overviewButton').addEventListener('click', () => {
 followingVehicle = false;
 pauseNavigation();
 if (!mapReady || !activeLine.length) return;
 const bounds = new maplibregl.LngLatBounds();
 activeLine.forEach(p => bounds.extend([p.longitude, p.latitude]));
 map.fitBounds(bounds, {padding: 100, pitch: 0, bearing: 0});
});
document.querySelector('#cameraButton').addEventListener('click', event => {
 if (liveWatchId !== null && simulationTimer === null) {
   liveCameraAuto = !liveCameraAuto;
   event.currentTarget.textContent = liveCameraAuto ? 'View: Auto speed' : 'View: Fixed';
   if (displayedVehicle) followVehicle(displayedVehicle, displayedVehicle.bearing);
   return;
 }
 const close = CAMERA.pitch !== 70;
 CAMERA.pitch = close ? 70 : 45;
 CAMERA.zoom = close ? 19.3 : 17.5;
 event.currentTarget.textContent = close ? 'View: Drive' : 'View: Urban';
 updateCamera(latestProgress, true);
});
document.querySelector('#basemapButton').addEventListener('click',()=>{
  if(mapReady) basemap.toggle(map,nightMode);
});
window.addEventListener('pagehide', () => { pauseNavigation(); stopLiveDrive(); });

function loadCueImports() {
  try {
    const saved = JSON.parse(localStorage.getItem('taxiboCueImportsV1') || '[]');
    let changed = false;
    for (const route of saved) {
      if (route.cuePackage?.route && 'photos' in route.cuePackage.route) {
        delete route.cuePackage.route.photos;
        changed = true;
      }
    }
    if (changed) { try { localStorage.setItem('taxiboCueImportsV1', JSON.stringify(saved)); } catch {} }
    return saved.map(normalizeRoute);
  } catch { return []; }
}
document.querySelector('#importCueFile').addEventListener('change', async event => {
  const file = event.target.files[0];
  if (!file) return;
  try {
    if (file.size > 40 * 1024 * 1024) throw new Error('Package exceeds 40 MB.');
    const {parseCuePackage} = await import('./cue-package.js');
    const imported = parseCuePackage(JSON.parse(await file.text()));
    const saved = loadCueImports().filter(r => r.id !== imported.id);
    let persisted = true;
    try { localStorage.setItem('taxiboCueImportsV1', JSON.stringify([imported, ...saved])); } catch { persisted = false; }
    routes = [imported, ...routes.filter(r => r.id !== imported.id)];
    renderRouteOptions(); routeSelect.value = imported.id;
    await loadSelectedRoute();
    document.querySelector('#importResult').textContent = persisted ? 'Imported and saved in this browser.' : 'Imported for this session only: browser storage is full. Keep your JSON file.';
  } catch(error) { document.querySelector('#importResult').textContent = error.message; }
  event.target.value = '';
});

let gpsStart = null;
const planStatus = document.querySelector('#planStatus');
const startInput = document.querySelector('#journeyStart');
startInput.addEventListener('input',()=>{gpsStart=null;});
document.querySelector('#useMyLocation').addEventListener('click',()=>{
 if(!window.isSecureContext || !navigator.geolocation) {planStatus.textContent='Location requires HTTPS or localhost. You can type your start instead.';return;}
 planStatus.textContent='Waiting for location permission...';
 navigator.geolocation.getCurrentPosition(position=>{
  gpsStart={latitude:position.coords.latitude,longitude:position.coords.longitude,label:'Current location'};
  if(!isInsideHongKong(gpsStart)){gpsStart=null;planStatus.textContent='Your location is outside Hong Kong. Type a Hong Kong start.';return;}
  startInput.value='Current location';planStatus.textContent='Start location set.';
 },error=>{planStatus.textContent=error.message;},{enableHighAccuracy:true,timeout:12000});
});
document.querySelector('#planJourney').addEventListener('submit',async event=>{
 event.preventDefault();
 if(!mapReady){planStatus.textContent='Wait for the map to finish loading.';return;}
 const button=document.querySelector('#planGo');button.disabled=true;
 pauseNavigation();stopLiveDrive();
 planStatus.textContent='Finding locations and planning with Valhalla + HDE...';
 try {
  const response=await fetch('/api/navidrive/plan',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({start:gpsStart || startInput.value,destination:document.querySelector('#journeyDestination').value}),signal:AbortSignal.timeout(120000)});
  const result=await response.json();if(!response.ok) throw Error(result.error || 'Route planning failed.');
  const route={id:createNavigationId(),name:(result.start.label || startInput.value)+' → '+(result.destination.label || document.querySelector('#journeyDestination').value),points:result.geometry,matchedPoints:[],planned:result};
  routes.unshift(route);renderRouteOptions();routeSelect.value=route.id;await loadSelectedRoute();
  planStatus.textContent=result.engine+': '+result.explanation+' Check the resolved locations above, then Replay or Live Drive.';
 }catch(error){planStatus.textContent=error.message;}
 finally{button.disabled=false;}
});

// getRandomValues is available on LAN HTTP, where randomUUID may be absent.
function createNavigationId() {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  return [hex.slice(0,8), hex.slice(8,12), hex.slice(12,16), hex.slice(16,20), hex.slice(20)].join('-');
}

function setJourneyCollapsed(collapsed) {
 document.body.classList.toggle('journey-collapsed', collapsed);
 const toggle=document.querySelector('#toggleJourney');
 toggle.textContent=collapsed ? 'Edit route ↑' : 'Hide planner ↓';
 toggle.setAttribute('aria-expanded', String(!collapsed));
 // Leave the vehicle in the unobscured map area above the driving controls.
 CAMERA.padding.bottom=collapsed ? 88 : 245;
 CAMERA.lookAheadProgress=collapsed ? 0.008 : 0.018;
 if(mapReady && activeLine.length) updateCamera(latestProgress,true);
}
document.querySelector('#toggleJourney').addEventListener('click',()=>{
 const collapsed=document.body.classList.contains('journey-collapsed');
 setJourneyCollapsed(!collapsed);
 if(collapsed) document.querySelector('#journeyStart').focus({preventScroll:true});
});
