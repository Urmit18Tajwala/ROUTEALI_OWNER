import {firebaseConfig, routingConfig} from './config.js';
import {DEPOT, parseRows, planRun, sampleBoxes} from './planner.mjs';

const app = document.querySelector('#app');
const title = document.querySelector('#page-title');
const notice = document.querySelector('#notice');
const session = document.querySelector('#session');
const roles = {owner: 'Owner', manager: 'Route manager', driver: 'Driver'};
const portal = document.body.dataset.portal;
const portalLabel = roles[portal];
const templateUrl = new URL('./template.xlsx', import.meta.url).href;
const routeStates = {draft: 'Draft', released: 'Released', complete: 'Closed'};
const statuses = {delivered: 'Delivered', failed: 'Failed', done: 'Complete'};
const travelModes = {sample: 'Sample travel times', roads: 'Road travel times', estimate: 'Estimated travel times'};
const clock = new Intl.DateTimeFormat('en-AU', {timeZone: 'Australia/Sydney', dateStyle: 'medium', timeStyle: 'short'});
const time = date => date ? clock.format(date) : '';
const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
})[char]);
const status = (text, type = '') => '<span class="badge ' + esc(type) + '">' + esc(text) + '</span>';
const directions = address => 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(address);
const localText = (id, value) => { const node = document.getElementById(id); if (node) node.textContent = value; };
const list = snap => snap.docs.map(row => ({...row.data(), id: row.id}));

let authApi, dbApi, auth, db, currentUser, currentMember;
let stopMember, stopView = () => {};

function say(value = '', asError = false) {
  notice.textContent = value;
  notice.className = asError ? 'error' : '';
}

function errorMessage(error) {
  const known = {
    'permission-denied': 'Firebase denied that action. Check your role and the published Firestore rules.',
    'auth/invalid-credential': 'Check your email address and password.',
    'auth/too-many-requests': 'Too many attempts. Please try again later.',
    'auth/network-request-failed': 'Could not reach Firebase. Check your connection.',
    'unavailable': 'Firebase is unavailable. The change has not been confirmed.'
  };
  return known[error.code] || error.message || 'The operation could not be completed.';
}

function report(error) { say(errorMessage(error), true); }

async function act(button, task) {
  if (!button || button.disabled) return;
  button.disabled = true;
  say();
  try { await task(); } catch (error) { report(error); }
  finally { button.disabled = false; }
}

function watch(reference, success, failure = report) {
  return dbApi.onSnapshot(reference, success, failure);
}

const ref = (...segments) => dbApi.doc(db, ...segments);
const collection = (...segments) => dbApi.collection(db, ...segments);
const where = (name, value) => dbApi.where(name, '==', value);
const filter = (path, ...conditions) => dbApi.query(collection(path), ...conditions);
const serverTime = () => dbApi.serverTimestamp();

function renderSession() {
  session.innerHTML = currentUser
    ? '<span class="muted" id="session-name">' + esc(currentMember?.name || currentUser.email)
      + (currentMember ? ' · ' + esc(roles[currentMember.role]) : '') + '</span>'
      + '<button type="button" class="secondary" id="sign-out">Sign out</button>'
    : '';
  const button = document.getElementById('sign-out');
  if (button) button.onclick = () => act(button, () => authApi.signOut(auth));
}

function login() {
  title.textContent = portalLabel + ' sign-in';
  app.innerHTML = '<form id="login" class="card sign-in"><h2>' + esc(portalLabel) + ' account</h2>'
    + '<label>Email <input name="email" type="email" autocomplete="username" required></label>'
    + '<label>Password <input name="password" type="password" autocomplete="current-password" required></label>'
    + '<div class="row"><button type="submit">Sign in</button>'
    + '<button type="button" class="secondary" id="reset">Reset password</button></div></form>';
  const form = app.querySelector('form');
  form.onsubmit = event => {
    event.preventDefault();
    const values = new FormData(form);
    act(event.submitter, () => authApi.signInWithEmailAndPassword(auth,
      String(values.get('email')).trim(), values.get('password')));
  };
  const reset = document.querySelector('#reset');
  reset.onclick = () => act(reset, async () => {
    const input = form.elements.email;
    if (!input.value || !input.reportValidity()) throw new Error('Enter your email address first.');
    try { await authApi.sendPasswordResetEmail(auth, input.value.trim()); }
    catch (error) { if (error.code !== 'auth/user-not-found') throw error; }
    say('If the account exists, Firebase will send a password-reset email.');
  });
}

function blocked(text) {
  title.textContent = portalLabel + ' access';
  app.innerHTML = '<div class="card narrow"><h2>Access unavailable</h2><p>' + esc(text) + '</p></div>';
}

async function setup() {
  if (!Object.hasOwn(roles, portal)) throw new Error('Open a staff portal to sign in.');
  if (!firebaseConfig.apiKey || firebaseConfig.apiKey.startsWith('PASTE_') || firebaseConfig.projectId === 'PROJECT_ID') {
    blocked('Set up Firebase in the site’s config.js file, then reload the published website.');
    return;
  }
  const base = 'https://www.gstatic.com/firebasejs/13.3.0/';
  const [firebase, authModule, store] = await Promise.all([
    import(base + 'firebase-app.js'), import(base + 'firebase-auth.js'), import(base + 'firebase-firestore.js')
  ]);
  authApi = authModule;
  dbApi = store;
  const instance = firebase.initializeApp(firebaseConfig, 'fyshwick-' + portal);
  auth = authApi.getAuth(instance);
  db = dbApi.getFirestore(instance);
  await authApi.setPersistence(auth, authApi.browserSessionPersistence);
  authApi.onAuthStateChanged(auth, user => {
    stopMember?.();
    stopView();
    stopView = () => {};
    currentUser = user;
    currentMember = null;
    renderSession();
    say();
    if (!user) return login();
    app.innerHTML = '<p class="muted">Checking your staff role…</p>';
    stopMember = watch(ref('members', user.uid), snap => {
      if (snap.metadata.hasPendingWrites) return;
      const previous = currentMember?.role;
      currentMember = snap.exists() && Object.hasOwn(roles, snap.data().role) ? snap.data() : null;
      renderSession();
      if (currentMember && previous === currentMember.role) return;
      stopView();
      stopView = () => {};
      if (!currentMember) return blocked('Ask the owner to grant a role to your Firebase account.');
      if (currentMember.role !== portal) {
        return blocked('This website requires the ' + portalLabel.toLowerCase()
          + ' role. Sign out to switch accounts, or open the website for your assigned role.');
      }
      stopView = portal === 'driver' ? driverDesk(user.uid) : staffDesk(portal);
    }, error => {
      stopView();
      blocked('The staff role could not be loaded. Check that the Firestore rules have been published.');
      report(error);
    });
  });
}

function staffDesk(role) {
  const owner = role === 'owner';
  title.textContent = owner ? 'Owner dashboard' : 'Route management';
  app.innerHTML = '<div class="grid"><aside class="stack" id="staff-tools"></aside>'
    + '<section class="stack"><section class="card"><h2>Delivery runs</h2>'
    + '<label for="run-select">Select a run</label><select id="run-select"><option value="">Waiting for runs…</option></select>'
    + '<p id="run-summary" class="muted"></p></section><section class="card">'
    + '<h2>Live driver locations</h2><div id="driver-map" aria-label="Map of Canberra driver locations" hidden></div>'
    + '<div id="location-list" class="stack"><p class="muted">Select a run to see driver locations.</p></div>'
    + '</section><div id="route-list" class="stack"></div></section></div>';
  const runSelect = document.querySelector('#run-select');
  const routeList = document.querySelector('#route-list');
  const mapElement = document.querySelector('#driver-map');
  let activeRun = '', runs = [], routes = [], positions = {}, members = [];
  let active = true;
  let stopRun = [], stopEvents = [], events = {};
  let desiredRun = '';
  const opened = new Set();
  let map, pins;
  const refreshHandle = setInterval(renderLocations, 15000);
  document.querySelector('#staff-tools').innerHTML = owner ? ownerTools() :
    '<section class="card"><h2>Manage a run</h2><p>Assign drivers, release routes, and monitor live locations and delivery progress.</p></section>';

  const staffSubscriptions = [
    watch(owner ? collection('members') : filter('members', where('role', 'driver')), snap => {
      members = list(snap).sort((a, b) => a.name.localeCompare(b.name));
      renderRoutes();
      renderLocations();
      if (owner) renderMemberList(members);
    }),
    watch(collection('runs'), snap => {
      runs = list(snap).sort((a, b) => (b.createdAt?.toMillis() || 0) - (a.createdAt?.toMillis() || 0));
      runSelect.innerHTML = '<option value="">Select a run</option>' + runs.map(run =>
        '<option value="' + esc(run.id) + '">' + esc(run.name) + '</option>').join('');
      const next = runs.find(run => run.id === desiredRun)?.id || runs.find(run => run.id === activeRun)?.id || runs[0]?.id || '';
      if (next === desiredRun) desiredRun = '';
      runSelect.value = next;
      selectRun(next);
    })
  ];
  runSelect.onchange = () => selectRun(runSelect.value);

  if (owner) {
    const upload = document.querySelector('#create-run');
    const create = (button, sample) => act(button, async () => {
      if (!upload.reportValidity()) return;
      const values = new FormData(upload);
      let boxes;
      say(sample ? 'Preparing 200 sample boxes…' : 'Reading the workbook and planning routes…');
      if (sample) boxes = sampleBoxes();
      else {
        const file = values.get('workbook');
        if (!file?.size || !file.name.toLowerCase().endsWith('.xlsx')) throw new Error('Choose an Excel .xlsx file.');
        if (file.size > 5000000) throw new Error('Choose an Excel file under 5 MB.');
        const xlsx = await import('https://cdn.sheetjs.com/xlsx-0.20.3/package/xlsx.mjs');
        const book = xlsx.read(await file.arrayBuffer(), {type: 'array', sheetRows: 503, sheets: 0});
        const rows = xlsx.utils.sheet_to_json(book.Sheets[book.SheetNames[0]], {header: 1, raw: false, defval: ''});
        boxes = parseRows(rows);
      }
      const plan = await planRun(boxes, {
        ...routingConfig, sample, drivers: Number(values.get('drivers')),
        reload: values.has('reload'), returnDepot: values.has('return-depot'), useEstimates: values.has('estimates')
      });
      if (!active) return;
      const runRef = dbApi.doc(collection('runs'));
      const name = String(values.get('run-name')).trim() || (sample ? 'Sample run' : 'Delivery run') + ' · ' + time(new Date());
      const batch = dbApi.writeBatch(db);
      batch.set(runRef, {name, createdAt: serverTime(), mode: plan.mode,
        boxCount: plan.boxCount, stopCount: plan.stopCount});
      for (const {manifest, contacts, ...route} of plan.routes) {
        const routeRef = dbApi.doc(collection('routes'));
        batch.set(routeRef, {...route, runId: runRef.id, state: 'draft', driverUid: '', assignmentKey: ''});
        batch.set(ref('routes', routeRef.id, 'private', 'manifest'), manifest);
        batch.set(ref('routes', routeRef.id, 'private', 'contacts'), contacts);
      }
      desiredRun = runRef.id;
      await batch.commit();
      if (active) say('Run created. Assign drivers before releasing routes.');
    });
    upload.onsubmit = event => { event.preventDefault(); create(event.submitter, false); };
    document.querySelector('#make-sample').onclick = event => create(event.currentTarget, true);
    const memberForm = document.querySelector('#member-form');
    memberForm.onsubmit = event => {
      event.preventDefault();
      const data = new FormData(memberForm);
      act(event.submitter, async () => {
        const uid = String(data.get('uid')).trim();
        const name = String(data.get('name')).trim();
        if (!uid || uid.includes('/') || !name) throw new Error('Enter a Firebase Authentication UID and a name.');
        await dbApi.setDoc(ref('members', uid), {name, role: data.get('role')});
        memberForm.reset();
        say('Staff access saved.');
      });
    };
    document.querySelector('#members').onclick = event => {
      const button = event.target.closest('button[data-member]');
      if (!button) return;
      if (button.dataset.action === 'edit') {
        const item = members.find(member => member.id === button.dataset.member);
        if (!item) return;
        memberForm.elements.uid.value = item.id;
        memberForm.elements.name.value = item.name;
        memberForm.elements.role.value = item.role;
        memberForm.elements.name.focus();
      } else act(button, async () => {
        if (!confirm('Remove this member’s access to the website?')) return;
        await dbApi.deleteDoc(ref('members', button.dataset.member));
        say('Staff access removed.');
      });
    };
  }

  function selectRun(id) {
    const run = runs.find(run => run.id === id);
    localText('run-summary', run
      ? run.boxCount + ' boxes · ' + run.stopCount + ' addresses · ' + travelModes[run.mode] : '');
    if (activeRun === id) return;
    activeRun = id;
    stopRun.forEach(stop => stop());
    stopEvents.forEach(stop => stop());
    stopRun = [];
    stopEvents = [];
    routes = [];
    positions = {};
    events = {};
    opened.clear();
    routeList.innerHTML = '';
    renderLocations();
    if (!id) return;
    stopRun = [
      watch(filter('routes', where('runId', id)), snap => {
        const next = list(snap).sort((a, b) => a.number - b.number);
        if (next.map(route => route.id).join() !== routes.map(route => route.id).join()) {
          stopEvents.forEach(stop => stop());
          stopEvents = next.map(route => watch(collection('routes', route.id, 'events'), updates => {
            events[route.id] = Object.fromEntries(updates.docs.map(entry => [entry.id, entry.data()]));
            renderProgress();
          }));
        }
        routes = next;
        renderRoutes();
        renderLocations();
      }),
      watch(collection('runs', id, 'positions'), snap => {
        positions = Object.fromEntries(snap.docs.map(row => [row.id, row.data()]));
        renderLocations();
      })
    ];
  }

  function renderProgress() {
    for (const route of routes) {
      const boxesDone = Object.keys(events[route.id] || {}).filter(id => route.eventKinds[id] === 'box').length;
      localText('progress-' + route.id, boxesDone + '/' + route.boxCount + ' boxes processed');
      routeList.querySelectorAll('[data-route-event="' + route.id + '"]').forEach(node => {
        const outcome = events[route.id]?.[node.dataset.eventId];
        node.textContent = outcome ? statuses[outcome.status] : 'Pending';
        node.className = 'badge ' + (outcome?.status || '');
        const proof = node.parentElement.querySelector('[data-proof]');
        if (proof) proof.hidden = outcome?.status !== 'delivered';
      });
    }
  }

  function renderRoutes() {
    for (const node of routeList.querySelectorAll('details')) {
      if (node.open) opened.add(node.dataset.route);
      else opened.delete(node.dataset.route);
    }
    const driverOptions = members.filter(person => person.role === 'driver');
    routeList.innerHTML = routes.map(route => routeCard(route, driverOptions)).join('');
    renderProgress();
  }

  function routeCard(route, drivers) {
    const select = '<option value="">Unassigned</option>'
      + drivers.map(driver => '<option value="' + esc(driver.id) + '"' + (route.driverUid === driver.id ? ' selected' : '')
        + (routes.some(other => other.id !== route.id && other.state !== 'complete' && other.driverUid === driver.id) ? ' disabled' : '')
        + '>' + esc(driver.name) + '</option>').join('');
    const driverName = drivers.find(driver => driver.id === route.driverUid)?.name
      || (route.driverUid ? 'Driver access removed' : 'Unassigned');
    const buttons = route.state === 'complete' ? '<p>' + esc(driverName) + '</p>' :
      '<form data-assign="' + esc(route.id) + '"><label>Assigned driver <select name="driver">' + select
      + '</select></label><div class="row"><button type="submit" class="secondary">Save assignment</button>'
      + (route.driverUid && route.state === 'draft' ? '<button type="button" data-route-action="release">Release route</button>' : '')
      + (route.state === 'released' ? '<button type="button" class="secondary" data-route-action="close">Close route</button>' : '')
      + '</div></form>';
    const customerDetails = owner
      ? '<div class="row"><button type="button" class="secondary" data-route-action="contacts">View customer details</button></div>'
        + '<div data-contacts></div>' : '';
    const preview = route.stops.map(stop => {
      const label = stop.kind === 'reload' ? 'Warehouse reload' : stop.kind === 'return' ? 'Return to warehouse' : stop.address;
      const labels = (stop.boxes || [{id: stop.id}]).map(box => {
        const proof = owner && box.order
          ? ' <button type="button" class="secondary" hidden data-proof="' + esc(box.id) + '">View photo</button>' : '';
        return '<div class="row">' + (box.order ? esc(box.order) + ' · Box ' + esc(box.box) : '')
          + ' <span class="badge" data-route-event="' + esc(route.id) + '" data-event-id="' + esc(box.id) + '">Pending</span>' + proof + '</div>';
      }).join('');
      return '<li><strong>' + esc(label) + '</strong>' + labels + '</li>';
    }).join('');
    return '<details class="card route-card" data-route="' + esc(route.id) + '"' + (opened.has(route.id) ? ' open' : '')
      + '><summary>Route ' + route.number + ' · ' + esc(driverName) + ' · <span id="progress-' + esc(route.id) + '"></span> · '
      + Math.ceil(route.seconds / 60) + ' min ' + status(routeStates[route.state], route.state) + '</summary>'
      + buttons + customerDetails + '<ol class="route-stops">' + preview + '</ol></details>';
  }

  routeList.addEventListener('submit', event => {
    const form = event.target.closest('form[data-assign]');
    if (!form) return;
    event.preventDefault();
    act(event.submitter, async () => {
      const route = routes.find(route => route.id === form.dataset.assign);
      const next = form.elements.driver.value;
      if (!route || route.driverUid === next) return say('The assignment is already current.');
      if (route.state === 'released' && !next) throw new Error('Choose a replacement driver for a released route.');
      if (route.state === 'released' && !confirm('Reassign this released route? The previous driver will lose access.')) return;
      await changeRoute(route, 'assign', next);
      say('Driver assignment saved.');
    });
  });
  routeList.addEventListener('click', event => {
    const button = event.target.closest('button[data-route-action], button[data-proof]');
    if (!button) return;
    const route = routes.find(route => route.id === button.closest('[data-route]').dataset.route);
    if (!route) return;
    act(button, async () => {
      if (button.dataset.proof) return showProof(button, route.id, button.dataset.proof);
      const action = button.dataset.routeAction;
      if (action === 'contacts') {
        const panel = button.closest('[data-route]').querySelector('[data-contacts]');
        if (panel.hasChildNodes()) {
          panel.replaceChildren();
          button.textContent = 'View customer details';
          return;
        }
        const [manifest, privateContacts] = await Promise.all(
          ['manifest', 'contacts'].map(value => dbApi.getDoc(ref('routes', route.id, 'private', value))));
        const contacts = manifest.data()?.boxes || {};
        const emails = privateContacts.data()?.boxes || {};
        panel.innerHTML = route.stops.flatMap(stop => (stop.boxes || []).map(box => {
          const contact = contacts[box.id] || {};
          return '<p class="stop"><strong>' + esc(box.order) + ' · Box ' + esc(box.box) + '</strong><br>'
            + [contact.name, contact.phone, emails[box.id], contact.instructions].filter(Boolean).map(esc).join(' · ') + '</p>';
        })).join('');
        button.textContent = 'Hide customer details';
        return;
      }
      if (action === 'close' && !confirm('Close this route? The driver will lose access and GPS updates will stop.')) return;
      await changeRoute(route, action);
      say(action === 'release' ? 'Route released to the driver.' : 'Route closed.');
    });
  });

  function renderLocations() {
    const now = Date.now();
    const updates = routes.filter(route => route.state === 'released').map(route => {
      const point = positions[route.id];
      const last = point?.at?.toMillis();
      const fresh = point && last && now - last < 120000 && point.driverUid === route.driverUid
        && point.assignmentKey === route.assignmentKey;
      return {route, point: fresh ? point : null};
    });
    const fresh = updates.filter(entry => entry.point);
    if (!map && fresh.length && window.L && routingConfig.mapTiles) {
      mapElement.hidden = false;
      map = window.L.map(mapElement).setView([-35.32, 149.13], 11);
      window.L.tileLayer(routingConfig.mapTiles, {attribution: routingConfig.mapAttribution, maxZoom: 19}).addTo(map);
      pins = window.L.layerGroup().addTo(map);
      if (fresh.length === 1) map.setView([fresh[0].point.lat, fresh[0].point.lon], 13);
      else map.fitBounds(fresh.map(({point}) => [point.lat, point.lon]), {padding: [28, 28], maxZoom: 14});
    }
    if (pins) {
      pins.clearLayers();
      for (const {route, point} of fresh) {
        const label = document.createElement('span');
        label.textContent = driverLabel(route);
        window.L.circleMarker([point.lat, point.lon], {
          radius: 9, color: '#ffffff', weight: 2, fillColor: '#145341', fillOpacity: 1
        }).bindTooltip(label).addTo(pins);
      }
    }
    const list = document.querySelector('#location-list');
    list.innerHTML = updates.length ? updates.map(({route, point}) => '<div>'
      + '<strong>' + esc(driverLabel(route)) + '</strong> · '
      + (point ? '<a target="_blank" rel="noopener noreferrer" href="' + esc(directions(point.lat + ',' + point.lon))
        + '">Open GPS position</a> <small>' + esc(time(point.at.toDate())) + '</small>'
        : '<span class="muted">Waiting for a recent GPS signal</span>') + '</div>').join('')
      : '<p class="muted">Locations appear after a driver opens a released route and starts sharing.</p>';
  }

  function driverLabel(route) {
    return (members.find(member => member.id === route.driverUid)?.name || 'Driver') + ' · Route ' + route.number;
  }

  return () => {
    active = false;
    clearInterval(refreshHandle);
    [...staffSubscriptions, ...stopRun, ...stopEvents].forEach(stop => stop());
    map?.remove();
  };
}

function ownerTools() {
  return '<form class="card" id="create-run"><h2>Plan a delivery run</h2>'
    + '<label>Run name <input name="run-name" maxlength="100" placeholder="Optional"></label>'
    + '<label>Excel workbook <input name="workbook" type="file" accept=".xlsx"></label>'
    + '<p><a href="' + esc(templateUrl) + '" download>Download Excel template</a></p>'
    + '<label>Available drivers <input name="drivers" type="number" min="1" max="11" value="10" required></label>'
    + '<label><input type="checkbox" name="reload" checked>Allow Fyshwick reloads</label>'
    + '<label><input type="checkbox" name="return-depot">Finish at the warehouse</label>'
    + '<label><input type="checkbox" name="estimates">Allow estimated travel times</label>'
    + '<div class="row"><button type="submit">Upload and plan</button>'
    + '<button type="button" class="secondary" id="make-sample">Plan 200 sample boxes</button></div></form>'
    + '<section class="card"><h2>Staff access</h2><p class="muted">Create an email/password user in Firebase Authentication, then paste their UID.</p>'
    + '<form id="member-form"><label>Firebase user UID <input name="uid" maxlength="128" required></label>'
    + '<label>Display name <input name="name" maxlength="100" required></label><label>Role <select name="role">'
    + '<option value="driver">Driver</option><option value="manager">Route manager</option><option value="owner">Owner</option>'
    + '</select></label><button>Save staff role</button></form><div id="members"></div></section>';
}

function renderMemberList(members) {
  document.querySelector('#members').innerHTML = members.map(member => '<div class="member-entry row"><span>'
    + esc(member.name) + ' · ' + esc(roles[member.role]) + '</span>'
    + ' <button type="button" class="secondary" data-action="edit" data-member="' + esc(member.id) + '">Edit</button>'
    + (member.id === currentUser.uid ? '' : ' <button type="button" class="secondary" data-action="remove" data-member="'
      + esc(member.id) + '">Remove access</button>') + '</div>').join('');
}

async function changeRoute(expected, action, next = '') {
  const routeRef = ref('routes', expected.id);
  const claimRef = uid => ref('runs', expected.runId, 'assignments', uid);
  await dbApi.runTransaction(db, async transaction => {
    const route = (await transaction.get(routeRef)).data();
    if (!route || route.driverUid !== expected.driverUid || route.state !== expected.state) {
      throw new Error('The route has changed. Review the latest assignment and try again.');
    }
    if (action === 'assign') {
      if (next && (await transaction.get(claimRef(next))).exists()) {
        throw new Error('That driver already has an active route in this run.');
      }
      transaction.update(routeRef, {driverUid: next, assignmentKey: crypto.randomUUID()});
      if (route.driverUid) transaction.delete(claimRef(route.driverUid));
      if (next) transaction.set(claimRef(next), {routeId: expected.id});
    } else if (action === 'release') transaction.update(routeRef, {state: 'released'});
    else {
      transaction.update(routeRef, {state: 'complete'});
      if (route.driverUid) transaction.delete(claimRef(route.driverUid));
    }
  });
}

async function showProof(button, routeId, id) {
  const existing = button.parentElement.querySelector('img.proof');
  if (existing) { existing.remove(); button.textContent = 'View photo'; return; }
  const proof = await dbApi.getDoc(ref('routes', routeId, 'proofs', id));
  const source = proof.data()?.image;
  if (typeof source !== 'string' || !/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(source)) {
    throw new Error('The photo is unavailable.');
  }
  const image = document.createElement('img');
  image.className = 'proof';
  image.src = source;
  image.alt = 'Proof of delivery';
  button.parentElement.append(image);
  button.textContent = 'Hide photo';
}

function driverDesk(uid) {
  title.textContent = 'My delivery routes';
  app.innerHTML = '<section class="stack narrow"><div class="card"><h2>Released routes</h2>'
    + '<label>Route <select id="my-route"><option value="">Waiting for assignments…</option></select></label></div>'
    + '<div id="driver-details" class="stack"></div></section>';
  const select = document.querySelector('#my-route');
  const details = document.querySelector('#driver-details');
  let routes = [], activeRoute, assignment, events = {}, manifest = {};
  let watchId, stopEvents, loadVersion = 0;
  let gpsState = '';
  let active = true;

  const stopRoutes = watch(filter('routes', where('driverUid', uid), where('state', 'released')), snap => {
    routes = list(snap).sort((a, b) => a.number - b.number);
    select.innerHTML = routes.length ? routes.map(route => '<option value="' + esc(route.id) + '">Route '
      + route.number + ' · ' + route.boxCount + ' boxes</option>').join('') : '<option value="">No released routes</option>';
    const next = routes.find(route => route.id === activeRoute?.id) || routes[0];
    select.value = next?.id || '';
    openRoute(next);
  });
  select.onchange = () => openRoute(routes.find(route => route.id === select.value));

  async function openRoute(route) {
    if (assignment === route?.assignmentKey && activeRoute?.id === route?.id) {
      if (!route) details.innerHTML = '<p class="muted">Your routes appear here after dispatch releases them.</p>';
      return;
    }
    haltGps(true);
    stopEvents?.();
    activeRoute = route;
    assignment = route?.assignmentKey;
    const version = ++loadVersion;
    events = {};
    manifest = {};
    if (!route) {
      details.innerHTML = '<p class="muted">Your routes appear here after dispatch releases them.</p>';
      return;
    }
    details.innerHTML = '<p class="muted">Loading route stops…</p>';
    try {
      const loaded = await dbApi.getDoc(ref('routes', route.id, 'private', 'manifest'));
      if (!active || loadVersion !== version) return;
      manifest = loaded.data()?.boxes || {};
      stopEvents = watch(collection('routes', route.id, 'events'), snap => {
        if (!active || loadVersion !== version) return;
        events = Object.fromEntries(snap.docs.map(row => [row.id, row.data()]));
        renderDriver();
      });
    } catch (error) {
      if (active && loadVersion === version) report(error);
    }
  }

  function renderDriver() {
    if (!activeRoute) return;
    const route = activeRoute;
    const processed = Object.keys(events).filter(id => route.eventKinds[id] === 'box').length;
    details.innerHTML = '<section class="card"><h2>Route ' + route.number + '</h2><p>' + processed + '/' + route.boxCount
      + ' boxes processed · Depart from ' + esc(DEPOT) + '</p>'
      + '<button type="button" id="toggle-gps">' + (watchId === undefined ? 'Start live GPS' : 'Stop live GPS') + '</button>'
      + '<p class="muted gps-text" id="gps-text">' + esc(gpsState || 'Keep this page open on your phone during the run.') + '</p></section>'
      + route.stops.map((stop, index) => {
        const label = stop.kind === 'reload' ? 'Warehouse reload' : stop.kind === 'return' ? 'Return to warehouse' : stop.address;
        return '<section class="card"><h2>' + (index + 1) + '. ' + esc(label) + '</h2>'
          + '<a target="_blank" rel="noopener noreferrer" href="' + esc(directions(stop.address)) + '">Open in Maps</a>'
          + (stop.boxes ? stop.boxes.map(driverBox).join('') : '<div class="stop">'
            + (events[stop.id] ? status('Complete') : '<button type="button" data-depot="' + esc(stop.id)
              + '">Mark depot stop complete</button>') + '</div>') + '</section>';
      }).join('');
    document.querySelector('#toggle-gps').onclick = () => {
      if (watchId === undefined) startGps();
      else haltGps(true);
      const button = document.querySelector('#toggle-gps');
      if (button) button.textContent = watchId === undefined ? 'Start live GPS' : 'Stop live GPS';
    };
  }

  function driverBox(box) {
    const contact = manifest[box.id] || {};
    const result = events[box.id];
    const phone = String(contact.phone || '').replace(/[^\d+]/g, '');
    return '<div class="stop"><h3>' + esc(contact.name || box.order) + ' · Box ' + esc(box.box) + '</h3>'
      + '<p>' + esc(box.order) + (phone ? ' · <a href="tel:' + esc(phone) + '">Call customer</a>' : '') + '</p>'
      + (contact.instructions ? '<p>' + esc(contact.instructions) + '</p>' : '')
      + (result ? status(statuses[result.status], result.status) + ' <small>'
        + esc(time(result.at?.toDate()) + (result.reason ? ' · ' + result.reason : '')) + '</small>'
        : '<form data-delivery="' + esc(box.id) + '"><label>Delivery photo <input type="file" name="photo" accept="image/*" capture="environment"></label>'
          + '<label>Reason if delivery fails <input name="reason" maxlength="300"></label><div class="row">'
          + '<button type="submit" value="delivered">Mark delivered</button>'
          + '<button type="submit" class="secondary" value="failed">Record failure</button></div></form>') + '</div>';
  }

  details.addEventListener('submit', event => {
    const form = event.target.closest('form[data-delivery]');
    if (!form || !activeRoute) return;
    event.preventDefault();
    const button = event.submitter;
    const routeId = activeRoute.id;
    const formData = new FormData(form);
    act(button, async () => {
      const outcome = button.value;
      const reason = outcome === 'failed' ? formData.get('reason').trim() : '';
      if (outcome === 'failed' && !reason) throw new Error('Enter a failure reason.');
      const image = outcome === 'delivered' ? await photoData(formData.get('photo')) : '';
      if (activeRoute?.id !== routeId) throw new Error('The active route changed. Open the correct route and try again.');
      await saveEvent(routeId, form.dataset.delivery, outcome, reason, image);
      say('Box status saved.');
    });
  });
  details.addEventListener('click', event => {
    const button = event.target.closest('[data-depot]');
    if (!button || !activeRoute) return;
    act(button, () => saveEvent(activeRoute.id, button.dataset.depot, 'done', '', ''));
  });

  async function saveEvent(routeId, id, outcome, reason, image) {
    const batch = dbApi.writeBatch(db);
    batch.set(ref('routes', routeId, 'events', id), {status: outcome, reason, at: serverTime(), driverUid: uid});
    if (image) batch.set(ref('routes', routeId, 'proofs', id), {image});
    await batch.commit();
  }

  function setGpsText(text) {
    gpsState = text;
    localText('gps-text', text);
  }

  function startGps() {
    if (!navigator.geolocation || !activeRoute) return setGpsText('Location sharing requires HTTPS and GPS permission.');
    const route = activeRoute;
    const reference = ref('runs', route.runId, 'positions', route.id);
    let latest = 0;
    let writing = false;
    watchId = navigator.geolocation.watchPosition(async position => {
      if (watchId === undefined || route.id !== activeRoute?.id || writing || Date.now() - latest < 20000) return;
      latest = Date.now();
      writing = true;
      try {
        await dbApi.setDoc(reference, {lat: position.coords.latitude, lon: position.coords.longitude,
          at: serverTime(), driverUid: uid, assignmentKey: route.assignmentKey});
        if (watchId !== undefined && route.id === activeRoute?.id) setGpsText('Last GPS update ' + time(new Date()));
      } catch (error) {
        if (watchId !== undefined && route.id === activeRoute?.id) setGpsText(errorMessage(error));
      } finally { writing = false; }
    }, error => setGpsText(error.message), {enableHighAccuracy: true, maximumAge: 8000, timeout: 15000});
    setGpsText('Waiting for a GPS reading…');
  }

  function haltGps(clearRemote) {
    const sharing = watchId !== undefined;
    if (sharing) navigator.geolocation.clearWatch(watchId);
    watchId = undefined;
    if (sharing && clearRemote && activeRoute) {
      dbApi.deleteDoc(ref('runs', activeRoute.runId, 'positions', activeRoute.id)).catch(() => {});
    }
    setGpsText(sharing ? 'Location sharing stopped.' : '');
  }

  return () => { active = false; haltGps(false); stopEvents?.(); stopRoutes(); };
}

async function photoData(file) {
  if (!file?.size) throw new Error('Take or upload a delivery photo first.');
  if (!file.type.startsWith('image/') || file.size > 15000000) throw new Error('Choose an image under 15 MB.');
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    for (const size of [1000, 750, 500, 350]) {
      const ratio = Math.min(1, size / Math.max(image.width, image.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(image.width * ratio));
      canvas.height = Math.max(1, Math.round(image.height * ratio));
      canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
      const photo = canvas.toDataURL('image/jpeg', .7);
      if (photo.length <= 175000) return photo;
    }
    throw new Error('That photo could not be compressed. Try a smaller image.');
  } finally { URL.revokeObjectURL(url); }
}

setup().catch(error => {
  blocked('Firebase could not be started. Check your connection and website configuration.');
  report(error);
});
