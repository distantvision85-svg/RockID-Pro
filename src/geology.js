/**
 * Offline GPS & Regional Geology Prior lookup.
 * Browser Geolocation works without cell service using device GPS.
 */

export function lookupGeologicalBelts(lat, lon, geologyData) {
  if (!geologyData || !Array.isArray(geologyData.belts)) {
    return { inRegion: false, belts: [], label: 'General / Global Geology' };
  }

  const matched = geologyData.belts.filter((belt) => {
    const b = belt.bounds;
    return lat >= b.lat_min && lat <= b.lat_max && lon >= b.lon_min && lon <= b.lon_max;
  });

  if (matched.length === 0) {
    return {
      inRegion: false,
      belts: [],
      beltIds: ['glacial_drift'],
      label: `GPS ${lat.toFixed(3)}, ${lon.toFixed(3)} (Outside BC Belt Map)`,
    };
  }

  // Prefer the most specific (smallest bounding area) belt first
  matched.sort((a, b) => {
    const areaA = (a.bounds.lat_max - a.bounds.lat_min) * (a.bounds.lon_max - a.bounds.lon_min);
    const areaB = (b.bounds.lat_max - b.bounds.lat_min) * (b.bounds.lon_max - b.bounds.lon_min);
    return areaA - areaB;
  });

  return {
    inRegion: true,
    belts: matched,
    beltIds: [...matched.map((b) => b.id), 'glacial_drift'],
    primaryBelt: matched[0],
    label: matched[0].name,
    description: matched[0].description,
    lat,
    lon,
  };
}

export function captureOfflineGPS(geologyData, timeoutMs = 8000) {
  return new Promise((resolve) => {
    if (!('geolocation' in navigator)) {
      resolve({ available: false, error: 'Geolocation unavailable on this device' });
      return;
    }

    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const lat = pos.coords.latitude;
        const lon = pos.coords.longitude;
        const accuracy = Math.round(pos.coords.accuracy || 0);
        const geo = lookupGeologicalBelts(lat, lon, geologyData);
        resolve({ available: true, lat, lon, accuracy, ...geo });
      },
      (err) => {
        resolve({ available: false, error: err.message || 'Location permission denied' });
      },
      { enableHighAccuracy: false, timeout: timeoutMs, maximumAge: 300000 }
    );
  });
}
