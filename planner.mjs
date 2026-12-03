export const DEPOT = 'Unit 1/12 Lyell St, Fyshwick ACT 2609';
export const CAPACITY = 70;
export const DEFAULT_STOP_MINUTES = 3;
export const MAX_DRIVERS = 11;
export const NORMAL_DRIVING_PACE = 100;
const requiredColumns = ['name', 'order', 'box', 'address', 'phone', 'email', 'instructions'];
const headers = {
  name: 'name', orderno: 'order', ordernumber: 'order',
  boxno: 'box', boxnumber: 'box', address: 'address',
  phoneno: 'phone', phonenumber: 'phone', phone: 'phone',
  email: 'email', deliveryinstructions: 'instructions', instructions: 'instructions',
  instructiongiventocustomer: 'instructions', instructionsgiventocustomer: 'instructions',
  latitude: 'lat', longitude: 'lon', lat: 'lat', lon: 'lon'
};
const limits = {name: 100, order: 60, box: 30, address: 220, phone: 40, email: 120, instructions: 300};
const uuid = () => globalThis.crypto.randomUUID();

export function addressKey(address) {
  return address.toLowerCase().replace(/[,.]/g, ' ').replace(/\s+/g, ' ').trim();
}

export function validPoint(point) {
  return point && Number.isFinite(point.lat) && Number.isFinite(point.lon)
    && point.lat >= -35.8 && point.lat <= -35 && point.lon >= 148.7 && point.lon <= 149.6;
}

export function parseRows(rows) {
  const columns = (rows[0] || []).map(cell => headers[String(cell).toLowerCase().replace(/[^a-z]/g, '')]);
  if (!requiredColumns.every(key => columns.includes(key))) {
    throw new Error('Use the Excel template headings. Name, Order No., Box No., Address, Phone No., Email and Delivery Instructions are required.');
  }
  const known = columns.filter(Boolean);
  if (new Set(known).size !== known.length) throw new Error('The Excel sheet has a duplicate heading.');
  const unique = new Set();
  const orderDetails = new Map();
  const boxes = [];
  for (const [index, row] of rows.slice(1).entries()) {
    const line = index + 2;
    if (!row.some(cell => String(cell ?? '').trim())) continue;
    const box = Object.fromEntries(known.map(key => [key, String(row[columns.indexOf(key)] ?? '').trim()]));
    if (['name', 'order', 'box', 'address', 'email'].some(key => !box[key])) {
      throw new Error(`Row ${line} needs a name, order number, box number, address and email.`);
    }
    if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(box.email)) {
      throw new Error(`Row ${line} has an invalid email address.`);
    }
    for (const [key, limit] of Object.entries(limits)) {
      if (box[key].length > limit) throw new Error(`Row ${line} has too much text in the ${key} field (maximum ${limit} characters).`);
    }
    const address = addressKey(box.address);
    const order = box.order.toLowerCase();
    const identity = JSON.stringify([address, box.email.toLowerCase()]);
    if (orderDetails.has(order) && orderDetails.get(order) !== identity) {
      throw new Error(`Row ${line} gives the same order number a different address or email.`);
    }
    orderDetails.set(order, identity);
    const key = JSON.stringify([order, box.box.toLowerCase()]);
    if (unique.has(key)) throw new Error(`Row ${line} repeats order ${box.order}, box ${box.box}.`);
    unique.add(key);
    const point = box.lat || box.lon ? {lat: Number(box.lat), lon: Number(box.lon)} : null;
    if (point && (!box.lat || !box.lon || !validPoint(point))) {
      throw new Error(`Row ${line} needs both a valid Canberra latitude and longitude.`);
    }
    delete box.lat;
    delete box.lon;
    boxes.push({...box, id: uuid(), point});
    if (boxes.length > 500) throw new Error('This version accepts up to 500 boxes per run.');
  }
  if (!boxes.length) throw new Error('No boxes were found in the first worksheet.');
  return boxes;
}

export function sampleBoxes() {
  const suburbs = ['Kingston', 'Griffith', 'Narrabundah', 'Barton', 'Curtin', 'Hughes',
    'Deakin', 'Yarralumla', 'Woden', 'Braddon', 'Dickson', 'Watson'];
  return Array.from({length: 120}, (_, i) =>
    Array.from({length: i < 80 ? 2 : 1}, (_, n) => ({
      id: uuid(), order: 'SAMPLE-' + (1001 + i), box: String(n + 1),
      address: 'Sample stop ' + (i + 1) + ', ' + suburbs[i % suburbs.length] + ' ACT',
      name: 'Sample customer ' + (i + 1), phone: '', email: 'sample@example.invalid', instructions: '',
      point: null
    }))).flat();
}

function groupBoxes(boxes) {
  const groups = new Map();
  for (const box of boxes) {
    const key = addressKey(box.address);
    const group = groups.get(key) || {address: box.address, point: box.point, boxes: []};
    if (box.point && group.point
        && (Math.abs(box.point.lat - group.point.lat) > 0.0001 || Math.abs(box.point.lon - group.point.lon) > 0.0001)) {
      throw new Error('Conflicting coordinates for ' + group.address + '.');
    }
    group.point ||= box.point;
    group.boxes.push(box);
    groups.set(key, group);
  }
  return [...groups.values()];
}

function endpoint(base, path) {
  const url = new URL(base);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('Routing endpoints must be plain HTTPS base URLs.');
  }
  return base.replace(/\/+$/, '') + path;
}

async function requestJson(url, service) {
  try {
    const response = await fetch(url, {signal: AbortSignal.timeout(20000), credentials: 'omit'});
    if (!response.ok) throw new Error('HTTP ' + response.status);
    return await response.json();
  } catch (error) {
    throw new Error(service + ' was unavailable (' + error.message + '). Check the endpoint and its browser access settings.');
  }
}

const blocks = function* (size) {
  for (let start = 0; start < size; start += 40) {
    yield Array.from({length: Math.min(40, size - start)}, (_, offset) => start + offset);
  }
};

async function roadTimes(points, router) {
  const matrix = points.map(() => Array(points.length).fill(null));
  for (const sources of blocks(points.length)) {
    for (const destinations of blocks(points.length)) {
      const indices = [...new Set([...sources, ...destinations])];
      const coordinates = indices.map(i => points[i].lon + ',' + points[i].lat).join(';');
      const query = 'sources=' + sources.map(i => indices.indexOf(i)).join(';')
        + '&destinations=' + destinations.map(i => indices.indexOf(i)).join(';') + '&annotations=duration';
      const response = await requestJson(endpoint(router, '/table/v1/driving/' + coordinates + '?' + query), 'Road routing');
      if (response.code !== 'Ok' || !Array.isArray(response.durations)) {
        throw new Error('The road routing service could not connect every stop.');
      }
      sources.forEach((source, i) => destinations.forEach((destination, j) => {
        matrix[source][destination] = response.durations[i]?.[j];
      }));
    }
  }
  if (matrix.some(row => row.some(value => !Number.isFinite(value) || value < 0))) {
    throw new Error('Some stops could not be reached by road. Check their addresses or coordinates.');
  }
  return matrix;
}

const FYSHWICK_PIN = {lat: -35.328240, lon: 149.174129};
const RELOAD_SECONDS = 600;
const priorityScores = {
  finish: ['longestSeconds', 'drivingSeconds', 'spreadSeconds'],
  driving: ['drivingSeconds', 'longestSeconds', 'spreadSeconds'],
  workload: ['spreadSeconds', 'longestSeconds', 'drivingSeconds'],
  stops: ['stopSpread', 'longestSeconds', 'drivingSeconds']
};
const estimatedMetres = (a, b) => 1250 * Math.hypot((a.lat - b.lat) * 111, (a.lon - b.lon) * 90.5);
const estimatedTimes = points => points.map(a => points.map(b => Math.round(estimatedMetres(a, b) / 35000 * 3600)));

async function timesFor(groups, options, useWarehouse) {
  const withWarehouseIndex = matrix => useWarehouse ? matrix :
    [Array(matrix.length + 1).fill(0), ...matrix.map(row => [0, ...row])];
  if (options.sample) {
    const points = groups.map((_, i) => ({
      lat: -35.332 + Math.cos(i * 2.4) * (i % 19 + 2) / 280,
      lon: 149.175 + Math.sin(i * 2.4) * (i % 19 + 2) / 250
    }));
    const depot = {lat: -35.332, lon: 149.175};
    if (useWarehouse) points.unshift(depot);
    return {matrix: withWarehouseIndex(estimatedTimes(points)), points: useWarehouse ? points : [depot, ...points], mode: 'sample'};
  }
  const depot = validPoint(options.depotCoordinates) ? options.depotCoordinates : FYSHWICK_PIN;
  const places = useWarehouse ? [{address: DEPOT, point: depot}, ...groups] : groups;
  const points = [];
  const missing = [];
  for (const place of places) {
    let point = place.point;
    if (!validPoint(point) && options.geocoderUrl) {
      const query = new URLSearchParams({
        q: place.address, format: 'jsonv2', countrycodes: 'au',
        viewbox: '148.7,-35,149.6,-35.8', bounded: '1', limit: '1'
      });
      const found = await requestJson(endpoint(options.geocoderUrl, '/search?' + query), 'Address lookup');
      if (found[0]) point = {lat: Number(found[0].lat), lon: Number(found[0].lon)};
    }
    if (!validPoint(point)) missing.push(place.address);
    points.push(point);
  }
  if (missing.length) {
    throw new Error(`Missing verified coordinates or address matches for ${missing.length} stop(s): ${missing.slice(0, 6).join(' · ')}. Configure address lookup or add Latitude and Longitude to Excel and configure the warehouse pin.`);
  }
  const routePoints = useWarehouse ? points : [depot, ...points];
  if (options.routerUrl) return {matrix: withWarehouseIndex(await roadTimes(points, options.routerUrl)), points: routePoints, mode: 'roads'};
  if (!options.useEstimates) throw new Error('Configure road routing or explicitly allow estimated travel times.');
  return {matrix: withWarehouseIndex(estimatedTimes(points)), points: routePoints, mode: 'estimate'};
}

export async function planRun(boxes, options) {
  if (!Number.isInteger(options.drivers) || options.drivers < 1 || options.drivers > MAX_DRIVERS) {
    throw new Error('Enter a driver count between 1 and ' + MAX_DRIVERS + '.');
  }
  if (options.priority !== undefined && !Object.hasOwn(priorityScores, options.priority)) {
    throw new Error('Choose a planning priority.');
  }
  const capacity = options.capacity ?? CAPACITY;
  const stopMinutes = options.stopMinutes ?? DEFAULT_STOP_MINUTES;
  if (!Number.isSafeInteger(capacity) || capacity < 1) {
    throw new Error('Enter a positive whole number of boxes per vehicle load.');
  }
  if (!Number.isSafeInteger(stopMinutes * Math.max(1, boxes.length) * 60)
      || !Number.isInteger(stopMinutes) || stopMinutes < 0) {
    throw new Error('Enter a whole number of minutes per stop.');
  }
  const {driverPaces} = options;
  if (driverPaces !== undefined && (!Array.isArray(driverPaces) || driverPaces.length !== options.drivers
      || Array.from(driverPaces).some(pace => !Number.isSafeInteger(pace) || pace < 1))) {
    throw new Error('Enter a positive whole-number speed percentage for each planned driver.');
  }
  const groups = groupBoxes(boxes);
  return planStops(groups, {...options, capacity, stopSeconds: stopMinutes * 60}, Boolean(options.returnDepot));
}

function shuffledStops(stops, seed) {
  const order = [...stops];
  for (let index = order.length - 1; index > 0; index--) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const other = Math.floor(seed / 4294967296 * (index + 1));
    [order[index], order[other]] = [order[other], order[index]];
  }
  return order;
}

async function planStops(groups, options, useWarehouse) {
  const {matrix, mode, points} = await timesFor(groups, options, useWarehouse);
  const stops = groups.flatMap((group, index) => {
    const loads = [];
    for (let start = 0; start < group.boxes.length; start += options.capacity) {
      loads.push({position: index + 1, address: group.address, boxes: group.boxes.slice(start, start + options.capacity)});
    }
    return loads;
  });
  const scoreOrder = priorityScores[options.priority];
  const attempts = scoreOrder && stops.length > 1 ? 41 : 1;
  let bestPlan;
  let remaining = Infinity;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const order = attempt === 0 ? [...stops] : shuffledStops(stops, attempt);
    const plan = assignStops(order, options, useWarehouse, matrix, points);
    if (!plan.routes) {
      remaining = Math.min(remaining, plan.remaining);
      continue;
    }
    if (!bestPlan) {
      bestPlan = plan;
      continue;
    }
    // Compare workloads across the same number of drivers.
    if ((options.priority === 'workload' || options.priority === 'stops')
        && plan.routes.length !== bestPlan.routes.length) continue;
    const metric = scoreOrder.find(key => plan.metrics[key] !== bestPlan.metrics[key]);
    if (metric && plan.metrics[metric] < bestPlan.metrics[metric]) bestPlan = plan;
  }
  if (!bestPlan) {
    // Resolve the warehouse only when a customer-only plan cannot fit the boxes.
    if (options.reload && !useWarehouse) return planStops(groups, options, true);
    throw new Error(`${remaining} boxes could not be assigned. Increase the driver count or enable reloads.`);
  }
  return {...bestPlan, mode, stopCount: groups.length,
    boxCount: groups.reduce((count, group) => count + group.boxes.length, 0)};
}

function assignStops(stops, options, useWarehouse, matrix, points) {
  const drafts = Array.from({length: options.drivers}, (_, index) => ({
    number: index + 1, current: 0, spare: options.capacity, deliveries: 0, seconds: 0, drivingSeconds: 0,
    travelMultiplier: NORMAL_DRIVING_PACE / (options.driverPaces?.[index] ?? NORMAL_DRIVING_PACE),
    metres: 0, stops: [], boxes: {}, emails: {}, eventKinds: {}
  }));
  while (stops.length) {
    let best;
    for (const route of drafts) {
      for (const [index, stop] of stops.entries()) {
        const reload = stop.boxes.length > route.spare;
        if (reload && (!options.reload || !useWarehouse)) continue;
        const firstDelivery = route.current === 0;
        const driving = route.travelMultiplier * (reload ? matrix[route.current][0] + matrix[0][stop.position]
          : firstDelivery ? 0 : matrix[route.current][stop.position]);
        const travel = driving + (reload ? RELOAD_SECONDS : 0);
        const returnDrive = options.returnDepot ? matrix[stop.position][0] * route.travelMultiplier : 0;
        const finish = route.seconds + travel + options.stopSeconds + returnDrive;
        const stopRank = options.priority === 'stops' ? route.deliveries : 0;
        if (!best || stopRank < best.stopRank || (stopRank === best.stopRank
            && (finish < best.finish || (finish === best.finish && travel < best.travel)))) {
          best = {route, index, reload, travel, driving, finish, stopRank};
        }
      }
    }
    if (!best) {
      return {remaining: stops.reduce((count, stop) => count + stop.boxes.length, 0)};
    }
    const {route, index, reload, travel, driving} = best;
    const [stop] = stops.splice(index, 1);
    if (reload) {
      addDepot(route, 'reload', points[0]);
      route.spare = options.capacity;
    }
    route.spare -= stop.boxes.length;
    route.metres += reload
      ? estimatedMetres(points[route.current], points[0]) + estimatedMetres(points[0], points[stop.position])
      : estimatedMetres(points[route.current], points[stop.position]);
    route.current = stop.position;
    route.deliveries++;
    route.seconds += travel + options.stopSeconds;
    route.drivingSeconds += driving;
    for (const box of stop.boxes) {
      route.eventKinds[box.id] = 'box';
      route.boxes[box.id] = {name: box.name, phone: box.phone, instructions: box.instructions};
      route.emails[box.id] = box.email;
    }
    route.stops.push({kind: 'delivery', address: stop.address, point: points[stop.position],
      boxes: stop.boxes.map(({id, order, box}) => ({id, order, box}))});
  }
  const active = drafts.filter(route => route.stops.length);
  const routes = active.map(route => {
    if (options.returnDepot) {
      const driving = matrix[route.current][0] * route.travelMultiplier;
      route.seconds += driving;
      route.drivingSeconds += driving;
      addDepot(route, 'return', points[0]);
    }
    return {
      manifest: {boxes: route.boxes}, contacts: {boxes: route.emails},
      number: route.number, seconds: Math.round(route.seconds), stops: route.stops,
      warehouseMeters: Math.round(route.metres + estimatedMetres(points[route.current], points[0])),
      eventKinds: route.eventKinds, boxCount: Object.keys(route.boxes).length
    };
  });
  const durations = routes.map(route => route.seconds);
  const deliveryCounts = active.map(route => route.deliveries);
  const longestSeconds = Math.max(0, ...durations);
  const mostStops = Math.max(0, ...deliveryCounts);
  return {routes, metrics: {longestSeconds, spreadSeconds: longestSeconds - Math.min(longestSeconds, ...durations),
    drivingSeconds: active.reduce((total, route) => total + route.drivingSeconds, 0),
    stopSpread: mostStops - Math.min(mostStops, ...deliveryCounts)}};
}

function addDepot(route, kind, point) {
  const id = uuid();
  route.eventKinds[id] = 'depot';
  route.stops.push({id, kind, address: DEPOT, point});
}
