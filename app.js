// 1. Создаём карту и подложку OSM (центр — Буздякский район)
const map = L.map('map').setView([54.57, 54.53], 10);

// Подложки (Шаг 15)
const BASE_MAPS = {
  osm: L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; OpenStreetMap contributors'
  }),
  satellite: L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
    maxZoom: 19,
    attribution: 'Tiles &copy; Esri'
  }),
  topo: L.tileLayer('https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png', {
    maxZoom: 17,
    attribution: '&copy; OpenTopoMap (CC-BY-SA)'
  })
};

let currentBaseLayer = BASE_MAPS.osm.addTo(map);
L.control.scale({ imperial: false, position: 'bottomright' }).addTo(map);

// Умный поиск файла: ищет в rasters/, рядом с index.html, в data/ и ../rasters/
async function fetchSmart(file) {
  const cleanName = file.replace(/^rasters\//, '');
  const candidates = [file, cleanName, `rasters/${cleanName}`, `data/${cleanName}`, `../rasters/${cleanName}`];
  const unique = [...new Set(candidates)];
  for (const url of unique) {
    try {
      const res = await fetch(encodeURI(url));
      if (res.ok) return res;
    } catch (_) {}
  }
  throw new Error(`Файл ${file} не найден`);
}

// 2. СПИСОК ОСНОВНЫХ СЛОЁВ
const MAIN_LAYERS = [
  { name: 'Граница', file: 'rasters/area.geojson', type: 'geojson' },
  {
    name: 'Геология',
    file: 'rasters/geology.geojson',
    type: 'geojson',
    categorized: true,
    legend: {
      title: 'Геология (P2u, P2kz, Q)',
      gradient: 'linear-gradient(90deg, #f3c694 0% 33%, #f7e6b5 33% 66%, #c6bf9e 66% 100%)',
      min: 'P2u / P2kz',
      max: 'Q (четвертич.)'
    }
  },
  { name: 'Sentinel-2', file: 'rasters/sentinal2.tif', type: 'tiff' },
  { name: 'Landsat', file: 'rasters/landsat.tif', type: 'tiff' },
  {
    name: 'SRTM (30 м)',
    file: 'rasters/srtm.tif',
    type: 'tiff',
    legend: {
      title: 'Рельеф SRTM (высота)',
      gradient: 'linear-gradient(90deg, #2b83ba, #abdda4, #ffffbf, #fdae61, #d7191c)',
      min: 'Низины / реки',
      max: 'Возвышенности'
    }
  },
  {
    name: 'NDVI',
    file: 'rasters/ndvi.tif',
    type: 'tiff',
    legend: {
      title: 'Индекс растительности NDVI',
      gradient: 'linear-gradient(90deg, #8c510a, #f6e8c3, #a6d96a, #1a9641)',
      min: 'Нет растит.',
      max: 'Густая растит.'
    }
  },
  {
    name: 'Umbra (SAR)',
    file: 'rasters/umbra.tif',
    type: 'tiff',
    mode: 'pseudocolor',
    legend: {
      title: 'Радар Umbra (SAR)',
      gradient: 'linear-gradient(90deg, #0000ff, #00ffff, #00ff00, #ffff00, #ff0000)',
      min: 'Слабый сигнал',
      max: 'Сильный отраж.'
    }
  },
  { name: 'Детальный', file: 'rasters/detail.tif', type: 'tiff' }
];

let currentMainLayer = null;
let currentRequestId = 0;
let currentOpacity = 0.9;
const cachedGeoJson = {};

const rasterContainer = document.getElementById('raster-buttons');
const activeFileEl = document.getElementById('active-file');
const opacitySlider = document.getElementById('opacity-slider');
const opacityValueEl = document.getElementById('opacity-value');
const coordsEl = document.getElementById('coords');
const legendEl = document.getElementById('legend');
const legendTitleEl = document.getElementById('legend-title');
const legendBarEl = document.getElementById('legend-bar');
const legendMinEl = document.getElementById('legend-min');
const legendMaxEl = document.getElementById('legend-max');

// Применение прозрачности к любому слою (TIFF, GeoJSON или группа)
function applyOpacity(layer, opacity) {
  if (!layer) return;
  if (typeof layer.setOpacity === 'function') {
    layer.setOpacity(opacity);
  } else if (typeof layer.setStyle === 'function') {
    layer.setStyle({
      opacity: opacity,
      fillOpacity: layer._isGeology ? opacity * 0.85 : opacity * 0.2
    });
  }
}

// Обновление легенды
function updateLegend(item) {
  if (item && item.legend) {
    legendTitleEl.textContent = item.legend.title;
    legendBarEl.style.background = item.legend.gradient;
    legendMinEl.textContent = item.legend.min;
    legendMaxEl.textContent = item.legend.max;
    legendEl.style.display = 'block';
  } else {
    legendEl.style.display = 'none';
  }
}

// Раскраска векторной геологии по атрибуту class (Шаг 18)
const GEOLOGY_COLORS = {
  P2U:  { color: '#f3c694', name: 'P2u — Уфимский ярус (верхняя пермь)' },
  P2KZ: { color: '#f7e6b5', name: 'P2kz — Казанский ярус (верхняя пермь)' },
  Q:    { color: '#c6bf9e', name: 'Q — Четвертичные отложения' }
};

function getGeologyInfo(feature) {
  const p = feature.properties || {};
  const raw = String(p.class || p.code || p.name || '').trim().toUpperCase();
  const key = raw.replace(/Р/g, 'P');
  return GEOLOGY_COLORS[key] || { color: '#f3c694', name: raw || 'P2u — Уфимский ярус' };
}

function geologyStyle(feature, opacity = currentOpacity) {
  const info = getGeologyInfo(feature);
  return {
    color: info.color,
    weight: 2,
    lineJoin: 'round',
    lineCap: 'round',
    opacity: opacity * 0.85,
    fillColor: info.color,
    fillOpacity: opacity * 0.85
  };
}

// Построение GeoTIFF слоя
function buildTiffLayer(georaster, item, opacity) {
  const isSingleBand = georaster.numberOfRasters === 1;
  const isPseudoColor = item.mode === 'pseudocolor' || item.file.includes('umbra');
  const isGrayscale = item.mode === 'grayscale' || (isSingleBand && !isPseudoColor);

  let pMin = georaster.mins[0];
  let pRange = georaster.ranges[0] || 1;

  if (isPseudoColor || isGrayscale) {
    const sample = [];
    const band0 = georaster.values[0];
    const stepY = Math.max(1, Math.floor(band0.length / 80));
    for (let y = 0; y < band0.length; y += stepY) {
      const row = band0[y];
      const stepX = Math.max(1, Math.floor(row.length / 80));
      for (let x = 0; x < row.length; x += stepX) {
        const v = row[x];
        if (v !== 0 && v !== georaster.noDataValue && !isNaN(v)) sample.push(v);
      }
    }
    sample.sort((a, b) => a - b);
    if (sample.length) {
      pMin = sample[Math.floor(sample.length * 0.02)];
      const pMax = sample[Math.floor(sample.length * 0.98)];
      pRange = (pMax - pMin) || 1;
    }
  }

  const { mins, ranges, noDataValue: noData } = georaster;

  return new GeoRasterLayer({
    georaster,
    opacity,
    resolution: 256,
    pixelValuesToColorFn: values => {
      if (!values || !values.length) return null;
      if (values.length >= 4 && values[3] === 0) return null;
      if (noData !== null && noData !== undefined && !isNaN(noData) && values[0] === noData) return null;
      if (values.every(v => v === 0 || v === noData || isNaN(v))) return null;

      if (isPseudoColor) {
        let t = Math.pow(Math.max(0, Math.min(1, (values[0] - pMin) / pRange)), 0.4);
        const r = Math.round(255 * Math.min(1, Math.max(0, 1.5 - Math.abs(4 * t - 3))));
        const g = Math.round(255 * Math.min(1, Math.max(0, 1.5 - Math.abs(4 * t - 2))));
        const b = Math.round(255 * Math.min(1, Math.max(0, 1.5 - Math.abs(4 * t - 1))));
        return `rgb(${r}, ${g}, ${b})`;
      }

      if (isGrayscale) {
        const gray = Math.round(Math.max(0, Math.min(1, (values[0] - pMin) / pRange)) * 255);
        return `rgb(${gray}, ${gray}, ${gray})`;
      }

      const scale = (val, i) => Math.max(0, Math.min(255, Math.round(((val - mins[i]) / (ranges[i] || 1)) * 255)));
      return `rgb(${scale(values[0], 0)}, ${scale(values[1], 1)}, ${scale(values[2], 2)})`;
    }
  });
}

// Загрузка выбранного основного слоя
function loadMainLayer(item, btnElement) {
  const requestId = ++currentRequestId;

  if (item.type === 'geojson') {
    if (cachedGeoJson[item.file]) {
      if (currentMainLayer) map.removeLayer(currentMainLayer);
      currentMainLayer = cachedGeoJson[item.file].addTo(map);
      applyOpacity(currentMainLayer, currentOpacity);
      map.fitBounds(currentMainLayer.getBounds());
      setActiveButton(btnElement, item.name);
      updateLegend(item);
      return;
    }

    activeFileEl.textContent = `Загрузка: ${item.name}...`;
    const loaders = item.categorized
      ? Promise.all([
          fetchSmart(item.file).then(r => r.json()),
          fetchSmart('rasters/area.geojson').then(r => r.json()).catch(() => null)
        ])
      : fetchSmart(item.file).then(r => r.json()).then(d => [d, null]);

    loaders
      .then(([data, borderData]) => {
        if (requestId !== currentRequestId) return;
        if (currentMainLayer) map.removeLayer(currentMainLayer);

        let layer;
        if (item.categorized) {
          const group = L.featureGroup();
          // Нижний слой по границе района — закрывает все пустоты цветом P2u
          if (borderData) {
            L.geoJSON(borderData, {
              style: {
                color: '#5d4037',
                weight: 2,
                opacity: currentOpacity,
                fillColor: '#f3c694',
                fillOpacity: currentOpacity * 0.85
              },
              interactive: false
            }).addTo(group);
          }
          // Поверх — оцифрованные полигоны геологии
          L.geoJSON(data, {
            style: feature => geologyStyle(feature, currentOpacity),
            onEachFeature: (feature, l) => {
              const info = getGeologyInfo(feature);
              l.bindPopup(`<b>Геология</b><br>${info.name}`);
              l.bindTooltip(info.name, { sticky: true });
            }
          }).addTo(group);

          layer = group.addTo(map);
        } else {
          layer = L.geoJSON(data, {
            style: { color: '#6a1b9a', fillColor: '#7b1fa2', fillOpacity: currentOpacity * 0.2, opacity: currentOpacity, weight: 2.5 }
          }).addTo(map);
        }

        layer._isGeology = !!item.categorized;
        cachedGeoJson[item.file] = layer;
        currentMainLayer = layer;
        map.fitBounds(layer.getBounds());
        setActiveButton(btnElement, item.name);
        updateLegend(item);
      })
      .catch(err => handleError(err, item));
    return;
  }

  activeFileEl.textContent = `Загрузка: ${item.name}...`;
  fetchSmart(item.file)
    .then(res => res.arrayBuffer())
    .then(buf => parseGeoraster(buf))
    .then(georaster => {
      if (requestId !== currentRequestId) return;
      if (currentMainLayer) {
        map.removeLayer(currentMainLayer);
        currentMainLayer = null;
      }

      const layer = buildTiffLayer(georaster, item, currentOpacity).addTo(map);
      currentMainLayer = layer;
      map.fitBounds(layer.getBounds());
      setActiveButton(btnElement, item.name);
      updateLegend(item);
    })
    .catch(err => handleError(err, item));
}

function setActiveButton(btnElement, name) {
  document.querySelectorAll('#raster-buttons .layer-btn').forEach(b => b.classList.remove('active'));
  btnElement.classList.add('active');
  activeFileEl.textContent = `Активный слой: ${name}`;
}

function handleError(err, item) {
  console.error(err);
  activeFileEl.textContent = `Ошибка: ${item.name}`;
  alert(`Не удалось загрузить ${item.file}. Проверь имя файла в папке rasters.`);
}

// Создаём кнопки для основных слоёв
MAIN_LAYERS.forEach((item, index) => {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'layer-btn';
  btn.textContent = item.name;
  btn.addEventListener('click', () => loadMainLayer(item, btn));
  rasterContainer.appendChild(btn);

  if (index === 0) {
    loadMainLayer(item, btn);
  }
});

// Ползунок прозрачности
opacitySlider.addEventListener('input', e => {
  const percent = Number(e.target.value);
  currentOpacity = percent / 100;
  opacityValueEl.textContent = `${percent}%`;
  applyOpacity(currentMainLayer, currentOpacity);
});

// Координаты курсора
map.on('mousemove', e => {
  coordsEl.textContent = `Ш: ${e.latlng.lat.toFixed(5)}°, Д: ${e.latlng.lng.toFixed(5)}°`;
});

// Полный экран
const fullscreenBtn = document.getElementById('fullscreen-btn');
if (fullscreenBtn) {
  fullscreenBtn.addEventListener('click', () => {
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen();
    } else {
      document.exitFullscreen();
    }
  });
}

// 3. ВЕКТОРНЫЕ СЛОИ (Точки, Линии, Полигоны)
const VECTOR_CONFIG = {
  points: { file: 'rasters/points.geojson', type: 'point' },
  lines: { file: 'rasters/lines.geojson', type: 'line' },
  polygons: { file: 'rasters/polygons.geojson', type: 'polygon' }
};

const activeVectorLayers = {};

function onEachFeature(feature, layer) {
  if (feature.properties) {
    const title = feature.properties.name || 'Объект';
    const desc = feature.properties.desc || '';
    layer.bindPopup(`<b>${title}</b><br>${desc}`);
    layer.bindTooltip(title, { sticky: true });
  }
}

document.querySelectorAll('[data-vector]').forEach(btn => {
  btn.addEventListener('click', () => {
    const key = btn.dataset.vector;

    if (activeVectorLayers[key]) {
      map.removeLayer(activeVectorLayers[key]);
      delete activeVectorLayers[key];
      btn.classList.remove('active');
      return;
    }

    const cfg = VECTOR_CONFIG[key];
    fetchSmart(cfg.file)
      .then(res => res.json())
      .then(data => {
        const layer = L.geoJSON(data, {
          style: cfg.type === 'polygon'
            ? { color: '#d9534f', fillColor: '#d9534f', fillOpacity: 0.25, weight: 2 }
            : { color: '#0275d8', weight: 3 },
          pointToLayer: (feature, latlng) => L.circleMarker(latlng, {
            radius: 7, fillColor: '#f0ad4e', color: '#222', weight: 1.5, fillOpacity: 0.9
          }),
          onEachFeature: onEachFeature
        }).addTo(map);

        activeVectorLayers[key] = layer;
        btn.classList.add('active');
      })
      .catch(err => {
        console.error(err);
        alert(`Не удалось загрузить ${cfg.file}`);
      });
  });
});

// Кнопка «Очистить»
document.getElementById('clear-vectors').addEventListener('click', () => {
  Object.keys(activeVectorLayers).forEach(key => {
    map.removeLayer(activeVectorLayers[key]);
    delete activeVectorLayers[key];
  });
  document.querySelectorAll('[data-vector]').forEach(btn => btn.classList.remove('active'));
});

// 4. ПЕРЕКЛЮЧЕНИЕ ПОДЛОЖЕК (Шаг 15)
document.querySelectorAll('[data-base]').forEach(btn => {
  btn.addEventListener('click', () => {
    const key = btn.dataset.base;
    if (currentBaseLayer) map.removeLayer(currentBaseLayer);
    currentBaseLayer = BASE_MAPS[key].addTo(map);
    currentBaseLayer.bringToBack();
    document.querySelectorAll('[data-base]').forEach(b => b.classList.remove('on'));
    btn.classList.add('on');
  });
});

// 5. ФИЛЬТРЫ: ЯРКОСТЬ, КОНТРАСТ, СЕТКА КООРДИНАТ (Шаг 16)
const mapEl = document.getElementById('map');

document.getElementById('btn-bright').addEventListener('click', e => {
  const on = mapEl.classList.toggle('bright');
  e.target.classList.toggle('on', on);
});

document.getElementById('btn-contrast').addEventListener('click', e => {
  const on = mapEl.classList.toggle('contrast');
  e.target.classList.toggle('on', on);
});

let gridOn = false;
let gridLayer = null;

function drawGrid() {
  if (gridLayer) map.removeLayer(gridLayer);
  if (!gridOn) return;
  const b = map.getBounds();
  const z = map.getZoom();
  const step = z >= 13 ? 0.02 : z >= 11 ? 0.05 : z >= 9 ? 0.2 : 1;
  gridLayer = L.layerGroup().addTo(map);
  const style = { color: '#4a148c', weight: 1, opacity: 0.45, dashArray: '4 4', interactive: false };
  for (let lat = Math.ceil(b.getSouth() / step) * step; lat < b.getNorth(); lat += step) {
    L.polyline([[lat, b.getWest()], [lat, b.getEast()]], style).addTo(gridLayer);
  }
  for (let lng = Math.ceil(b.getWest() / step) * step; lng < b.getEast(); lng += step) {
    L.polyline([[b.getSouth(), lng], [b.getNorth(), lng]], style).addTo(gridLayer);
  }
}

document.getElementById('btn-grid').addEventListener('click', e => {
  gridOn = !gridOn;
  e.target.classList.toggle('on', gridOn);
  drawGrid();
});

map.on('moveend zoomend', drawGrid);

// 6. ПАЛИТРА ЦВЕТА ПОЛИГОНОВ (Шаг 29)
document.getElementById('poly-color').addEventListener('input', e => {
  const color = e.target.value;
  if (currentMainLayer && !currentMainLayer._isGeology && typeof currentMainLayer.setStyle === 'function') {
    currentMainLayer.setStyle({ color: color, fillColor: color });
  }
  if (activeVectorLayers.polygons) {
    activeVectorLayers.polygons.setStyle({ color: color, fillColor: color });
  }
});

// 7. ОКНО SAGA GIS: НАЛОЖЕНИЕ НЕСКОЛЬКИХ СЛОЁВ (Шаг 31)
const SAGA_ITEMS = [
  { name: 'Геология',          file: 'rasters/geology.geojson',  type: 'geology', color: '#f3c694', opacity: 80 },
  { name: 'Sentinel-2',        file: 'rasters/sentinal2.tif',    type: 'tiff',    opacity: 85 },
  { name: 'Landsat',           file: 'rasters/landsat.tif',      type: 'tiff',    opacity: 80 },
  { name: 'SRTM (рельеф)',     file: 'rasters/srtm.tif',         type: 'tiff',    opacity: 75 },
  { name: 'NDVI',              file: 'rasters/ndvi.tif',         type: 'tiff',    opacity: 75 },
  { name: 'Umbra (SAR)',       file: 'rasters/umbra.tif',        type: 'tiff',    mode: 'pseudocolor', opacity: 80 },
  { name: 'Детальный',         file: 'rasters/detail.tif',       type: 'tiff',    opacity: 90 },
  { name: 'Граница района',    file: 'rasters/area.geojson',     type: 'geojson', color: '#6a1b9a', opacity: 100 },
  { name: 'Точки (поселения)', file: 'rasters/points.geojson',   type: 'point',   color: '#f0ad4e', opacity: 100 },
  { name: 'Линии (реки)',      file: 'rasters/lines.geojson',    type: 'line',    color: '#0275d8', opacity: 100 },
  { name: 'Полигоны',          file: 'rasters/polygons.geojson', type: 'polygon', color: '#d9534f', opacity: 80 }
];

const sagaLayers = {};
const sagaPanel = document.getElementById('saga-panel');
const sagaListEl = document.getElementById('saga-list');

sagaListEl.innerHTML = SAGA_ITEMS.map((item, i) => `
  <div class="saga-row">
    <label>
      <input type="checkbox" id="saga-check-${i}">
      ${item.color ? `<i class="swatch-mini" style="background:${item.color}"></i>` : ''}${item.name}
    </label>
    <input type="range" id="saga-op-${i}" min="0" max="100" value="${item.opacity}">
    <span id="saga-val-${i}">${item.opacity}%</span>
  </div>
`).join('');

SAGA_ITEMS.forEach((item, i) => {
  const slider = document.getElementById(`saga-op-${i}`);
  slider.addEventListener('input', () => {
    document.getElementById(`saga-val-${i}`).textContent = `${slider.value}%`;
    if (sagaLayers[i]) applyOpacity(sagaLayers[i], slider.value / 100);
  });
});

async function createSagaLayer(item, opacity) {
  const res = await fetchSmart(item.file);

  if (item.type !== 'tiff') {
    const data = await res.json();
    const layer = L.geoJSON(data, {
      style: item.type === 'geology'
        ? feature => geologyStyle(feature, opacity)
        : item.type === 'line'
          ? { color: item.color, weight: 3, opacity }
          : { color: item.color, fillColor: item.color, fillOpacity: opacity * 0.25, opacity, weight: 2 },
      pointToLayer: (feature, latlng) => L.circleMarker(latlng, {
        radius: 6, fillColor: item.color, color: '#222', weight: 1.5, fillOpacity: opacity, opacity
      }),
      onEachFeature: item.type === 'geology'
        ? (feature, l) => {
            const info = getGeologyInfo(feature);
            l.bindPopup(`<b>Геология</b><br>${info.name}`);
            l.bindTooltip(info.name, { sticky: true });
          }
        : onEachFeature
    });
    layer._isGeology = item.type === 'geology';
    return layer;
  }

  const buf = await res.arrayBuffer();
  const georaster = await parseGeoraster(buf);
  return buildTiffLayer(georaster, item, opacity);
}

async function applySaga() {
  activeFileEl.textContent = 'SAGA GIS: загрузка слоёв...';
  let firstBounds = null;
  let count = 0;

  for (let i = 0; i < SAGA_ITEMS.length; i++) {
    const item = SAGA_ITEMS[i];
    const checked = document.getElementById(`saga-check-${i}`).checked;
    const opacity = document.getElementById(`saga-op-${i}`).value / 100;

    if (checked) {
      try {
        if (!sagaLayers[i]) {
          sagaLayers[i] = await createSagaLayer(item, opacity);
        }
        applyOpacity(sagaLayers[i], opacity);
        if (!map.hasLayer(sagaLayers[i])) {
          sagaLayers[i].addTo(map);
        }
        if (item.type !== 'tiff' && sagaLayers[i].bringToFront) {
          sagaLayers[i].bringToFront();
        }
        if (!firstBounds && sagaLayers[i].getBounds) {
          firstBounds = sagaLayers[i].getBounds();
        }
        count++;
      } catch (err) {
        console.error(err);
        alert(`Не удалось загрузить ${item.file}`);
      }
    } else if (sagaLayers[i] && map.hasLayer(sagaLayers[i])) {
      map.removeLayer(sagaLayers[i]);
    }
  }

  if (firstBounds) map.fitBounds(firstBounds);
  activeFileEl.textContent = count ? `SAGA GIS: слоёв на карте — ${count}` : 'Файл: не выбран';
  sagaPanel.classList.add('hidden');
}

function clearSaga() {
  SAGA_ITEMS.forEach((_, i) => {
    document.getElementById(`saga-check-${i}`).checked = false;
    if (sagaLayers[i] && map.hasLayer(sagaLayers[i])) {
      map.removeLayer(sagaLayers[i]);
    }
  });
  activeFileEl.textContent = 'SAGA GIS: слои убраны';
  sagaPanel.classList.add('hidden');
}

document.getElementById('saga-btn').addEventListener('click', () => sagaPanel.classList.toggle('hidden'));
document.getElementById('saga-close').addEventListener('click', () => sagaPanel.classList.add('hidden'));
document.getElementById('saga-apply').addEventListener('click', applySaga);
document.getElementById('saga-clear').addEventListener('click', clearSaga);