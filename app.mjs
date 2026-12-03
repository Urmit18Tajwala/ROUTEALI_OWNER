import {firebaseConfig, routingConfig} from './config.js';
import {CAPACITY, DEFAULT_STOP_MINUTES, DEPOT, MAX_DRIVERS, NORMAL_DRIVING_PACE,
  parseRows, planRun, validPoint} from './planner.mjs?v=driver-pace-17';

const app = document.querySelector('#app');
const title = document.querySelector('#page-title');
const notice = document.querySelector('#notice');
const session = document.querySelector('#session');
const roles = {owner: 'Owner', manager: 'Route manager', driver: 'Driver'};
const portal = document.body.dataset.portal;
const portalLabel = roles[portal];
const templateUrl = new URL('./template.xlsx', import.meta.url).href;
const routeStates = {draft: 'Draft', released: 'Released', complete: 'Closed'};
const MAX_PROOF_PHOTOS = 4;
const statuses = {delivered: 'Delivered', failed: 'Failed', done: 'Complete'};
const travelModes = {sample: 'Sample travel times', roads: 'Road travel times', estimate: 'Estimated travel times'};
const planningPriorities = {
  finish: {label: 'Finish all routes sooner', help: 'Prioritise the time when the last driver finishes.'},
  driving: {label: 'Reduce total driving', help: 'Choose the plan with the least combined driving time.'},
  workload: {label: 'Balance driver workloads', help: 'Aim for similar route durations, including time at stops.'},
  stops: {label: 'Balance the number of stops', help: 'Aim for a similar number of customer stops per driver.'}
};
const clock = new Intl.DateTimeFormat('en-AU', {timeZone: 'Australia/Sydney', dateStyle: 'medium', timeStyle: 'short'});
const time = date => date ? clock.format(date) : '';
const duration = seconds => {
  const minutes = Math.ceil(seconds / 60);
  return Math.floor(minutes / 60) + ':' + String(minutes % 60).padStart(2, '0');
};
const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
})[char]);
const stopComplete = (stop, events) => stop.kind === 'delivery'
  ? stop.boxes.every(box => Object.hasOwn(events, box.id)) : Object.hasOwn(events, stop.id);
const status = (text, type = '') => '<span class="badge ' + esc(type) + '">' + esc(text) + '</span>';
const directions = address => 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(address);
const drivingDirections = address => 'https://www.google.com/maps/dir/?api=1&destination='
  + encodeURIComponent(address) + '&travelmode=driving&dir_action=navigate';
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
  const pages = owner ? {
    routing: 'Routing', allocation: 'Run allocation', live: 'Live tracking', pod: 'Proof of delivery'
  } : {allocation: 'Run allocation', live: 'Live tracking'};
  const defaultPage = owner ? 'routing' : 'allocation';
  app.innerHTML = '<nav class="staff-navigation" aria-label="Dispatch pages">' + Object.entries(pages).map(([key, label]) =>
    '<a href="#' + key + '" data-staff-page="' + key + '">' + label + '</a>').join('') + '</nav>'
    + '<div class="stack staff-workspace">'
    + '<section class="card"><label for="run-select">Delivery run</label>'
    + '<select id="run-select"><option value="">Waiting for runs…</option></select>'
    + '<p id="run-summary" class="muted"></p>'
    + (owner ? '<div id="edit-plan-tools" hidden><button type="button" class="secondary" id="edit-plan">Edit route plan</button>'
      + '<p id="edit-plan-help" class="muted"></p></div>' : '') + '</section>'
    + (owner ? '<div id="routing-tools" hidden>' + routingTools() + '</div>' : '')
    + '<section class="card" id="live-panel" hidden><h2>Live driver locations</h2>'
    + '<p id="live-progress" class="muted" aria-live="polite"></p>'
    + '<div id="driver-map" aria-label="Map of Canberra driver locations" hidden></div>'
    + '<div id="location-list" class="stack"><p class="muted">Select a run to see driver locations.</p></div>'
    + '</section><div id="route-list" class="stack"></div>'
    + (owner ? '<div id="allocation-access" hidden>' + staffTools() + '</div>' : '') + '</div>'
    + (owner ? '<dialog id="owner-proof-dialog" class="proof-dialog" aria-labelledby="owner-proof-title">'
      + '<div class="row proof-dialog-header"><h2 id="owner-proof-title">Proof photos</h2>'
      + '<form method="dialog"><button class="secondary">Close</button></form></div>'
      + '<div id="owner-proof-content" aria-live="polite"></div></dialog>' : '');
  const runSelect = document.querySelector('#run-select');
  const routeList = document.querySelector('#route-list');
  const mapElement = document.querySelector('#driver-map');
  const livePanel = document.querySelector('#live-panel');
  const routingToolsPanel = document.querySelector('#routing-tools');
  const planningForm = document.querySelector('#create-run');
  const pacePanel = planningForm?.querySelector('#driver-paces');
  const paceFields = planningForm ? [...planningForm.querySelectorAll('[name="driver-pace"]')] : [];
  const editTools = document.querySelector('#edit-plan-tools');
  const editPlan = document.querySelector('#edit-plan');
  const accessPanel = document.querySelector('#allocation-access');
  const pageLinks = [...app.querySelectorAll('[data-staff-page]')];
  const runKey = 'fyshwick-staff-run-' + currentUser.uid;
  let page;
  let activeRun = '', runs = [], routes = [], positions = {}, members = [];
  let active = true;
  let stopRun = [], stopEvents = [], events = {}, starts = {};
  let desiredRun = '';
  let editingRun;
  const opened = new Set();
  let map, pins;
  const refreshHandle = setInterval(renderLocations, 15000);
  showPage();
  window.addEventListener('hashchange', showPage);

  function showPage() {
    const requested = location.hash.slice(1);
    const next = Object.hasOwn(pages, requested) ? requested : defaultPage;
    if (page === next) return;
    page = next;
    title.textContent = pages[page];
    for (const link of pageLinks) {
      if (link.dataset.staffPage === page) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    }
    if (routingToolsPanel) routingToolsPanel.hidden = page !== 'routing';
    updateEditPlan();
    if (accessPanel) accessPanel.hidden = page !== 'allocation';
    livePanel.hidden = page !== 'live';
    renderRoutes();
    if (page === 'live') {
      map?.invalidateSize();
      renderLocations();
    }
  }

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
      const preferred = activeRun || sessionStorage.getItem(runKey);
      const next = runs.find(run => run.id === desiredRun)?.id || runs.find(run => run.id === preferred)?.id || runs[0]?.id || '';
      if (next === desiredRun) desiredRun = '';
      runSelect.value = next;
      selectRun(next);
    })
  ];
  runSelect.onchange = () => selectRun(runSelect.value);

  if (owner) {
    const upload = planningForm;
    const updatePriorityHelp = () => localText('priority-help', planningPriorities[upload.elements.priority.value].help);
    upload.elements.priority.onchange = updatePriorityHelp;
    upload.elements.drivers.addEventListener('input', updatePaceFields);
    for (const field of paceFields) field.addEventListener('invalid', () => { pacePanel.open = true; });
    updatePaceFields();
    editPlan.onclick = () => {
      const run = runs.find(candidate => candidate.id === activeRun);
      if (!run || !routes.length || routes.some(route => route.state !== 'draft')) return;
      editingRun = run;
      upload.reset();
      const settings = run.planningSettings || {
        drivers: routes.length, capacity: CAPACITY, stopMinutes: DEFAULT_STOP_MINUTES, priority: 'finish',
        reload: routes.some(route => route.stops.some(stop => stop.kind === 'reload')),
        returnDepot: routes.some(route => route.stops.some(stop => stop.kind === 'return')),
        useEstimates: run.mode !== 'roads'
      };
      for (const [name, value] of Object.entries({drivers: settings.drivers, capacity: settings.capacity,
        'stop-minutes': settings.stopMinutes, priority: settings.priority})) upload.elements[name].value = value;
      upload.elements.reload.checked = settings.reload;
      upload.elements['return-depot'].checked = settings.returnDepot;
      upload.elements.estimates.checked = settings.useEstimates;
      for (const [index, field] of paceFields.entries()) {
        field.value = settings.driverPaces?.[index] ?? NORMAL_DRIVING_PACE;
      }
      pacePanel.open = Boolean(settings.driverPaces);
      updatePaceFields();
      updatePriorityHelp();
      updateEditPlan();
      upload.elements.drivers.focus();
    };
    document.querySelector('#cancel-edit-plan').onclick = () => {
      resetPlanEditor();
      updateEditPlan();
      editPlan.focus();
    };
    const create = button => act(button, async () => {
      if (!upload.reportValidity()) return;
      const values = new FormData(upload);
      const settings = {
        drivers: Number(values.get('drivers')), priority: String(values.get('priority')),
        capacity: Number(values.get('capacity')), stopMinutes: Number(values.get('stop-minutes')),
        reload: values.has('reload'),
        returnDepot: values.has('return-depot'), useEstimates: values.has('estimates')
      };
      const driverPaces = values.getAll('driver-pace').map(Number);
      if (driverPaces.some(pace => pace !== NORMAL_DRIVING_PACE)) settings.driverPaces = driverPaces;
      const target = editingRun;
      say(target ? 'Reading saved orders and replanning routes…' : 'Reading the workbook and planning routes…');
      const saved = target ? await loadDraftOrders(target.id, target.planRevision || 0) : null;
      const boxes = saved ? saved.boxes : await readWorkbook(values.get('workbook'));
      const plan = await planRun(boxes, {...routingConfig, ...settings});
      if (!active) return;
      if (saved) {
        if (editingRun !== target) return;
        await replaceDraftPlan(saved, plan, settings);
        if (active && editingRun === target) {
          resetPlanEditor();
          updateEditPlan();
        }
      } else {
        const runRef = dbApi.doc(collection('runs'));
        const name = String(values.get('run-name')).trim() || 'Delivery run' + ' · ' + time(new Date());
        const batch = dbApi.writeBatch(db);
        batch.set(runRef, {name, createdAt: serverTime(), mode: plan.mode,
          boxCount: plan.boxCount, stopCount: plan.stopCount, planningSettings: settings});
        writeDraftRoutes(batch, runRef.id, plan.routes);
        desiredRun = runRef.id;
        await batch.commit();
      }
      if (active) {
        const {longestSeconds, drivingSeconds, spreadSeconds, stopSpread} = plan.metrics;
        const balance = settings.priority === 'stops' ? 'Stop count gap ' + stopSpread
          : 'Route duration gap ' + duration(spreadSeconds);
        say((saved ? 'Route plan updated. ' : 'Run created. ') + planningPriorities[settings.priority].label + ' · '
          + 'Longest route ' + duration(longestSeconds) + ' · '
          + 'Total driving ' + duration(drivingSeconds) + ' · '
          + balance + (saved ? '. Review driver assignments in Run allocation.' : '. Assign drivers in Run allocation.'));
      }
    });
    upload.onsubmit = event => { event.preventDefault(); create(event.submitter); };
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

  function updatePaceFields() {
    const count = planningForm.elements.drivers.valueAsNumber;
    for (const [index, field] of paceFields.entries()) {
      field.disabled = !(index < count);
      field.parentElement.hidden = field.disabled;
    }
  }

  function resetPlanEditor() {
    if (!editingRun) return;
    editingRun = undefined;
    planningForm.reset();
    pacePanel.open = false;
    updatePaceFields();
    localText('priority-help', planningPriorities.finish.help);
  }

  function updateEditPlan() {
    if (!owner) return;
    const canEdit = routes.length > 0 && routes.every(route => route.state === 'draft');
    editTools.hidden = page !== 'routing' || !activeRun;
    editPlan.disabled = !canEdit || Boolean(editingRun);
    localText('edit-plan-help', routes.length && !canEdit ? 'You can edit a plan before any route is released.' : '');
    planningForm.querySelector('#new-run-fields').hidden = Boolean(editingRun);
    planningForm.querySelector('#cancel-edit-plan').hidden = !editingRun;
    localText('planning-title', editingRun ? 'Edit route plan' : 'Plan a delivery run');
    localText('planning-edit-help', editingRun
      ? 'Uses saved orders. Review driver assignments after saving. Assignments on removed routes are cleared.' : '');
    localText('save-plan', editingRun ? 'Save updated plan' : 'Upload and plan');
  }

  function selectRun(id) {
    const run = runs.find(run => run.id === id);
    localText('run-summary', run
      ? run.boxCount + (run.boxCount === 1 ? ' box · ' : ' boxes · ')
        + run.stopCount + (run.stopCount === 1 ? ' address · ' : ' addresses · ') + travelModes[run.mode] : '');
    if (activeRun === id) {
      renderRoutePaces(run?.planningSettings?.driverPaces);
      return;
    }
    activeRun = id;
    resetPlanEditor();
    if (id) sessionStorage.setItem(runKey, id);
    else sessionStorage.removeItem(runKey);
    stopRun.forEach(stop => stop());
    stopEvents.forEach(stop => stop());
    stopRun = [];
    stopEvents = [];
    routes = [];
    positions = {};
    events = {};
    starts = {};
    opened.clear();
    routeList.replaceChildren();
    map?.remove();
    map = pins = undefined;
    mapElement.hidden = true;
    renderRoutes();
    updateEditPlan();
    renderLocations();
    if (!id) return;
    stopRun = [
      watch(filter('routes', where('runId', id)), snap => {
        const next = list(snap).sort((a, b) => a.number - b.number);
        if (next.map(route => route.id).join() !== routes.map(route => route.id).join()) {
          stopEvents.forEach(stop => stop());
          stopEvents = next.flatMap(route => [
            watch(collection('routes', route.id, 'events'), updates => {
              events[route.id] = Object.fromEntries(updates.docs.map(entry => [entry.id, entry.data()]));
              renderProgress();
              renderLocations();
            }),
            watch(collection('routes', route.id, 'starts'), updates => {
              starts[route.id] = Object.fromEntries(updates.docs.map(entry => [entry.id, entry.data()]));
              renderProgress();
              renderLocations();
            })
          ]);
        }
        routes = next;
        updateEditPlan();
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
    if (page === 'live') {
      const count = routes.reduce((total, route) => {
        const delivered = Object.entries(events[route.id] || {}).filter(([id, event]) =>
          route.eventKinds[id] === 'box' && event.status === 'delivered').length;
        const failed = Object.entries(events[route.id] || {}).filter(([id, event]) =>
          route.eventKinds[id] === 'box' && event.status === 'failed').length;
        return {delivered: total.delivered + delivered, failed: total.failed + failed, boxes: total.boxes + route.boxCount};
      }, {delivered: 0, failed: 0, boxes: 0});
      localText('live-progress', count.boxes ? count.delivered + ' delivered · ' + count.failed
        + ' failed · ' + (count.boxes - count.delivered - count.failed) + ' pending' : '');
    }
    if (page !== 'live' && page !== 'pod') return;
    for (const route of routes) {
      const boxesDone = Object.keys(events[route.id] || {}).filter(id => route.eventKinds[id] === 'box').length;
      localText('progress-' + route.id, boxesDone + '/' + route.boxCount + ' boxes processed');
      const start = starts[route.id]?.[route.assignmentKey];
      const ended = start?.state === 'ended' && route.stops.every(stop => stopComplete(stop, events[route.id] || {}));
      localText('readiness-' + route.id, ended ? 'Driver ended route' : start?.state === 'delayed' ? 'Driver not ready' :
        start?.state === 'ready' || start?.state === 'ended' ? 'Driver started'
          : route.state === 'released' ? 'Awaiting driver start' : '');
      localText('delay-' + route.id, start?.state === 'delayed' ? 'Driver reason: ' + start.reason : '');
      if (page === 'pod') renderProofIndex(route);
      routeList.querySelectorAll('[data-route-event="' + route.id + '"]').forEach(node => {
        const outcome = events[route.id]?.[node.dataset.eventId];
        node.textContent = outcome ? statuses[outcome.status] : 'Pending';
        node.className = 'badge ' + (outcome?.status || '');
        const proof = node.parentElement.querySelector('[data-proof]');
        if (proof) proof.hidden = outcome?.status !== 'delivered';
        const note = node.parentElement.querySelector('[data-delivery-note]');
        if (note) note.textContent = outcome?.reason ? 'Delivery notes: ' + outcome.reason : '';
      });
    }
  }

  function renderProofIndex(route) {
    const panel = document.getElementById('proof-index-' + route.id);
    if (!panel) return;
    const outcomes = events[route.id] || {};
    const boxes = route.stops.flatMap(stop => (stop.boxes || []).filter(box => outcomes[box.id]?.status === 'delivered')
      .map(box => ({...box, address: stop.address})));
    localText('proof-count-' + route.id, String(boxes.length));
    const signature = boxes.map(box => box.id).join(',');
    if (panel.dataset.signature === signature) return;
    panel.dataset.signature = signature;
    panel.innerHTML = boxes.length ? '<ul class="proof-index-list">' + boxes.map(box =>
      '<li><div><strong>' + esc(box.order) + ' · Box ' + esc(box.box) + '</strong>'
      + '<p class="muted">' + esc(box.address) + '</p></div>'
      + '<button class="secondary" type="button" data-proof="' + esc(box.id) + '">View proof photos</button></li>').join('') + '</ul>'
      : '<p class="muted">Photos appear here after a driver saves a delivered box.</p>';
  }

  function renderRoutes() {
    for (const node of routeList.querySelectorAll('details[data-route]')) {
      if (node.open) opened.add(node.dataset.route);
      else opened.delete(node.dataset.route);
    }
    const driverOptions = members.filter(person => person.role === 'driver');
    routeList.innerHTML = routes.length ? routes.map(route => routeCard(route, driverOptions)).join('') :
      '<section class="card"><p class="muted">' + (activeRun ? 'Waiting for routes in this run…'
        : page === 'routing' ? 'Upload a workbook to see planned routes here.' : 'Select a delivery run to get started.') + '</p></section>';
    renderRoutePaces(runs.find(run => run.id === activeRun)?.planningSettings?.driverPaces);
    renderProgress();
  }

  function renderRoutePaces(paces) {
    for (const node of routeList.querySelectorAll('[data-pace-route]')) {
      const pace = paces?.[Number(node.dataset.paceRoute) - 1];
      node.textContent = Number.isInteger(pace) && pace !== NORMAL_DRIVING_PACE ? ' · ' + pace + '% driving pace' : '';
    }
  }

  function routeCard(route, drivers) {
    const select = '<option value="">Unassigned</option>'
      + drivers.map(driver => '<option value="' + esc(driver.id) + '"' + (route.driverUid === driver.id ? ' selected' : '')
        + (routes.some(other => other.id !== route.id && other.state !== 'complete' && other.driverUid === driver.id) ? ' disabled' : '')
        + '>' + esc(driver.name) + '</option>').join('');
    const driverName = drivers.find(driver => driver.id === route.driverUid)?.name
      || (route.driverUid ? 'Driver access removed' : 'Unassigned');
    const buttons = page !== 'allocation' || route.state === 'complete' ? '' :
      '<form data-assign="' + esc(route.id) + '"><label>Assigned driver <select name="driver">' + select
      + '</select></label><div class="row"><button type="submit" class="secondary">Save assignment</button>'
      + (route.driverUid && route.state === 'draft' ? '<button type="button" data-route-action="release">Release route</button>' : '')
      + (route.state === 'released' ? '<button type="button" class="secondary" data-route-action="close">Close route</button>' : '')
      + '</div></form>';
    const customerDetails = page === 'pod'
      ? '<div class="row"><button type="button" class="secondary" data-route-action="contacts">View customer details</button></div>'
        + '<div data-contacts></div>'
        + '<details class="proof-index"><summary>Proof photos (<span id="proof-count-' + esc(route.id) + '">0</span>)</summary>'
        + '<div id="proof-index-' + esc(route.id) + '"></div></details>' : '';
    const deliveryCount = route.stops.filter(stop => stop.kind === 'delivery').length;
    const preview = page === 'allocation' ? '' : '<ol class="route-stops">' + route.stops.map(stop => {
      const label = stop.kind === 'reload' ? 'Warehouse reload' : stop.kind === 'return' ? 'Return to warehouse' : stop.address;
      if (page === 'routing') {
        const boxCount = stop.boxes?.length || 0;
        return '<li><strong>' + esc(label) + '</strong>'
          + (boxCount ? ' <span class="muted">· ' + boxCount + (boxCount === 1 ? ' box' : ' boxes') + '</span>' : '') + '</li>';
      }
      const labels = (stop.boxes || [{id: stop.id}]).map(box => {
        const proof = page === 'pod' && box.order
          ? ' <button type="button" class="secondary" hidden data-proof="' + esc(box.id) + '">View proof photos</button>' : '';
        return '<div class="row">' + (box.order ? esc(box.order) + ' · Box ' + esc(box.box) : '')
          + ' <span class="badge" data-route-event="' + esc(route.id) + '" data-event-id="' + esc(box.id) + '">Pending</span>'
          + proof + (page === 'pod' && box.order ? '<small data-delivery-note></small>' : '') + '</div>';
      }).join('');
      return '<li><strong>' + esc(label) + '</strong>' + labels + '</li>';
    }).join('') + '</ol>';
    const overview = page === 'live' || page === 'pod'
      ? '<span id="progress-' + esc(route.id) + '"></span>'
      : route.boxCount + (route.boxCount === 1 ? ' box · ' : ' boxes · ')
        + deliveryCount + (deliveryCount === 1 ? ' address' : ' addresses');
    const readiness = page === 'live'
      ? '<p class="muted" id="readiness-' + esc(route.id) + '"></p><p id="delay-' + esc(route.id) + '"></p>' : '';
    const next = page === 'routing' ? '<p><a href="#allocation">Go to run allocation</a></p>' : '';
    const allocationStops = page === 'allocation' ? '<p class="muted">'
      + esc(route.stops[0]?.address || '') + '</p>' : '';
    const pace = page === 'routing' || page === 'allocation' ? '<span data-pace-route="' + esc(route.number) + '"></span>' : '';
    return '<details class="card route-card" data-route="' + esc(route.id) + '"' + (opened.has(route.id) ? ' open' : '')
      + '><summary>Route ' + route.number + (page === 'routing' ? '' : ' · ' + esc(driverName)) + ' · ' + overview + ' · '
      + duration(route.seconds) + ' (h:mm)' + pace + ' ' + status(routeStates[route.state], route.state) + '</summary>'
      + readiness + allocationStops + buttons + customerDetails + preview + next + '</details>';
  }

  routeList.addEventListener('submit', event => {
    const form = event.target.closest('form[data-assign]');
    if (!form || page !== 'allocation') return;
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
      if (button.dataset.proof && page === 'pod') {
        const box = route.stops.flatMap(stop => stop.boxes || []).find(item => item.id === button.dataset.proof);
        if (box) return showProof(route.id, box);
        return;
      }
      const action = button.dataset.routeAction;
      if (action === 'contacts' && page === 'pod') {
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
      if (page !== 'allocation') return;
      if (action === 'close' && !confirm('Close this route? The driver will lose access and GPS updates will stop.')) return;
      await changeRoute(route, action);
      say(action === 'release' ? 'Route released to the driver.' : 'Route closed.');
    });
  });

  function renderLocations() {
    if (page !== 'live') return;
    const now = Date.now();
    const updates = routes.filter(route => route.state === 'released').map(route => {
      const outcomes = events[route.id] || {};
      const finished = route.stops.every(stop => stopComplete(stop, outcomes));
      const point = finished ? null : positions[route.id];
      const last = point?.at?.toMillis();
      const fresh = point && last && now - last < 120000 && point.driverUid === route.driverUid
        && point.assignmentKey === route.assignmentKey;
      return {route, point: fresh ? point : null, finished};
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
    list.innerHTML = updates.length ? updates.map(({route, point, finished}) => '<div>'
      + '<strong>' + esc(driverLabel(route)) + '</strong> · '
      + (point ? '<a target="_blank" rel="noopener noreferrer" href="' + esc(directions(point.lat + ',' + point.lon))
        + '">Open GPS position</a> <small>' + esc(time(point.at.toDate())) + '</small>'
        : finished ? '<span class="muted">Route complete · live location ended</span>'
          : starts[route.id]?.[route.assignmentKey]?.state === 'delayed'
          ? '<span class="muted">Driver not ready: ' + esc(starts[route.id][route.assignmentKey].reason) + '</span>'
          : '<span class="muted">Waiting for a recent GPS signal</span>') + '</div>').join('')
      : '<p class="muted">Locations appear after a driver opens a released route and starts sharing.</p>';
  }

  function driverLabel(route) {
    return (members.find(member => member.id === route.driverUid)?.name || 'Driver') + ' · Route ' + route.number;
  }

  return () => {
    active = false;
    clearInterval(refreshHandle);
    window.removeEventListener('hashchange', showPage);
    [...staffSubscriptions, ...stopRun, ...stopEvents].forEach(stop => stop());
    map?.remove();
  };
}

function routingTools() {
  return '<form class="card" id="create-run"><h2 id="planning-title">Plan a delivery run</h2>'
    + '<p id="planning-edit-help" class="muted"></p>'
    + '<div id="new-run-fields"><label>Run name <input name="run-name" maxlength="100" placeholder="Optional"></label>'
    + '<label>Excel workbook <input name="workbook" type="file" accept=".xlsx"></label>'
    + '<p><a href="' + esc(templateUrl) + '" download>Download Excel template</a></p></div>'
    + '<label>Available drivers <input name="drivers" type="number" min="1" max="' + MAX_DRIVERS + '" value="10" required></label>'
    + '<label>Vehicle capacity (boxes per load) <input name="capacity" type="number" min="1" step="1" value="'
    + CAPACITY + '" required></label>'
    + '<label>Minutes per stop <input name="stop-minutes" type="number" min="0" step="1" value="'
    + DEFAULT_STOP_MINUTES + '" required></label>'
    + '<label>Planning priority <select name="priority" aria-describedby="priority-help">'
    + Object.entries(planningPriorities).map(([value, option]) =>
      '<option value="' + value + '">' + esc(option.label) + '</option>').join('') + '</select></label>'
    + '<p id="priority-help" class="muted">' + esc(planningPriorities.finish.help) + '</p>'
    + '<details id="driver-paces" class="driver-paces"><summary>Driver speed adjustments</summary>'
    + '<p class="muted">100% uses the usual driving estimate. At 80%, a 40-minute drive is planned as 50 minutes. '
    + 'Match drivers to these route numbers in Run allocation.</p><div class="driver-pace-fields">'
    + Array.from({length: MAX_DRIVERS}, (_, index) => '<label>Route ' + (index + 1) + ' driving speed (%)'
      + '<input name="driver-pace" type="number" min="1" step="1" value="' + NORMAL_DRIVING_PACE + '" required></label>').join('')
    + '</div></details>'
    + '<label><input type="checkbox" name="reload">Allow Fyshwick reloads</label>'
    + '<label><input type="checkbox" name="return-depot">Finish at the warehouse</label>'
    + '<label><input type="checkbox" name="estimates">Allow estimated travel times</label>'
    + '<div class="row"><button type="submit" id="save-plan">Upload and plan</button>'
    + '<button type="button" class="secondary" id="cancel-edit-plan" hidden>Cancel</button></div></form>';
}

async function readWorkbook(file) {
  if (!file?.size || !file.name.toLowerCase().endsWith('.xlsx')) throw new Error('Choose an Excel .xlsx file.');
  if (file.size > 5000000) throw new Error('Choose an Excel file under 5 MB.');
  const xlsx = await import('https://cdn.sheetjs.com/xlsx-0.20.3/package/xlsx.mjs');
  const book = xlsx.read(await file.arrayBuffer(), {type: 'array', sheetRows: 503, sheets: 0});
  const rows = xlsx.utils.sheet_to_json(book.Sheets[book.SheetNames[0]], {header: 1, raw: false, defval: ''});
  return parseRows(rows);
}

async function loadDraftOrders(id, revision) {
  const runRef = ref('runs', id);
  const run = (await dbApi.getDocFromServer(runRef)).data();
  if (!run || (run.planRevision || 0) !== revision) throw new Error('The plan changed. Reopen the editor and try again.');
  const routes = list(await dbApi.getDocsFromServer(filter('routes', where('runId', id))))
    .sort((a, b) => a.number - b.number);
  if (!routes.length || routes.some(route => route.state !== 'draft')) {
    throw new Error('You can edit a plan before any route is released.');
  }
  const byRoute = await Promise.all(routes.map(async route => {
    const [manifest, contacts] = await Promise.all(['manifest', 'contacts'].map(name =>
      dbApi.getDocFromServer(ref('routes', route.id, 'private', name))));
    const details = manifest.data()?.boxes || {};
    const emails = contacts.data()?.boxes || {};
    return route.stops.filter(stop => stop.kind === 'delivery').flatMap(stop => stop.boxes.map(box => {
      const contact = details[box.id];
      const email = emails[box.id];
      if (!contact?.name || !email) throw new Error('Some saved orders are missing customer details.');
      return {...box, address: stop.address, point: stop.point || null, name: contact.name, email,
        phone: contact.phone || '', instructions: contact.instructions || ''};
    }));
  }));
  const boxes = byRoute.flat();
  if (boxes.length !== run.boxCount || new Set(boxes.map(box => box.id)).size !== boxes.length) {
    throw new Error('The saved order count has changed. Reopen the editor and try again.');
  }
  return {runRef, revision, boxes, routes};
}

function writeDraftRoutes(write, runId, routes, previous = new Map()) {
  for (const {manifest, contacts, number, ...route} of routes) {
    const existing = previous.get(number);
    const routeRef = existing ? ref('routes', existing.id) : dbApi.doc(collection('routes'));
    if (existing) write.update(routeRef, route);
    else write.set(routeRef, {...route, number, runId, state: 'draft', driverUid: '', assignmentKey: ''});
    write.set(ref('routes', routeRef.id, 'private', 'manifest'), manifest);
    write.set(ref('routes', routeRef.id, 'private', 'contacts'), contacts);
  }
}

async function replaceDraftPlan(saved, plan, settings) {
  const {runRef, revision, routes} = saved;
  const previous = new Map(routes.map(route => [route.number, route]));
  const keptNumbers = new Set(plan.routes.map(route => route.number));
  const removed = routes.filter(route => !keptNumbers.has(route.number));
  await dbApi.runTransaction(db, async transaction => {
    const [runSnap, ...routeSnaps] = await Promise.all([
      transaction.get(runRef), ...routes.map(route => transaction.get(ref('routes', route.id)))
    ]);
    if (!runSnap.exists() || (runSnap.data().planRevision || 0) !== revision) {
      throw new Error('The plan changed. Reopen the editor and try again.');
    }
    for (const [index, snap] of routeSnaps.entries()) {
      const route = snap.data();
      if (!route || route.state !== 'draft' || route.driverUid !== routes[index].driverUid
          || route.assignmentKey !== routes[index].assignmentKey) {
        throw new Error('A route or assignment changed. Review the run and try again.');
      }
    }
    const claims = await Promise.all(removed.filter(route => route.driverUid).map(async route => {
      const claim = await transaction.get(ref('runs', runRef.id, 'assignments', route.driverUid));
      return claim.data()?.routeId === route.id ? claim.ref : null;
    }));
    transaction.update(runRef, {mode: plan.mode, planningSettings: settings, planRevision: revision + 1});
    writeDraftRoutes(transaction, runRef.id, plan.routes, previous);
    for (const route of removed) {
      transaction.delete(ref('routes', route.id, 'private', 'manifest'));
      transaction.delete(ref('routes', route.id, 'private', 'contacts'));
      transaction.delete(ref('routes', route.id));
    }
    for (const claim of claims.filter(Boolean)) transaction.delete(claim);
  });
}

function staffTools() {
  return '<section class="card"><h2>Staff access</h2><p class="muted">Create an email/password user in Firebase Authentication, then paste their UID.</p>'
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

async function showProof(routeId, box) {
  const dialog = document.querySelector('#owner-proof-dialog');
  const title = dialog.querySelector('#owner-proof-title');
  const content = dialog.querySelector('#owner-proof-content');
  title.textContent = box.order + ' · Box ' + box.box;
  const loading = document.createElement('p');
  loading.textContent = 'Loading proof photos…';
  content.replaceChildren(loading);
  if (!dialog.open) dialog.showModal();

  try {
    const proof = (await dbApi.getDoc(ref('routes', routeId, 'proofs', box.id))).data();
    if (loading.parentElement !== content || !dialog.open) return;
    const sources = (Array.isArray(proof?.images) ? proof.images : [proof?.image])
      .filter(source => typeof source === 'string' && /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(source));
    if (!sources.length) {
      loading.textContent = 'No proof photos were saved for this box.';
      return;
    }
    const gallery = document.createElement('div');
    gallery.className = 'proof-gallery';
    for (const [index, source] of sources.entries()) {
      const image = document.createElement('img');
      image.className = 'proof';
      image.alt = 'Proof of delivery photo ' + (index + 1);
      image.addEventListener('error', () => {
        const error = document.createElement('p');
        error.textContent = 'Photo ' + (index + 1) + ' could not be displayed.';
        image.replaceWith(error);
      }, {once: true});
      image.src = source;
      gallery.append(image);
    }
    content.replaceChildren(gallery);
  } catch (error) {
    if (loading.parentElement !== content || !dialog.open) return;
    loading.textContent = error.code === 'permission-denied'
      ? 'Firebase denied access to this proof. Check the owner account and the published Firestore rules.'
      : 'The proof photos could not be loaded. Close this window and try again.';
  }
}

function driverDesk(uid) {
  title.textContent = 'My delivery routes';
  app.innerHTML = '<section class="stack narrow"><div class="card" id="released-routes"><h2>Released routes</h2>'
    + '<label>Route <select id="my-route"><option value="">Waiting for assignments…</option></select></label></div>'
    + '<div id="driver-details" class="stack"></div></section>';
  const select = document.querySelector('#my-route');
  const releasedRoutes = document.querySelector('#released-routes');
  const details = document.querySelector('#driver-details');
  const capturedPhotos = new Map();
  const deliveryDrafts = new Map();
  const abortReasons = new Map();
  let deliveryReview = null;
  let abortBoxId;
  const trackingKey = 'fyshwick-active-route-' + uid;
  let camera, stopMap;
  let gpsTimer, gpsGeneration = 0, clearedCompletedRoute = false;
  let overview = '', eventsLoaded = false;
  let routes = [], activeRoute, assignment, events = {}, manifest = {};
  let watchId, stopEvents, stopStart, loadVersion = 0;
  let startResponse = null, startLoaded = false, prompt = '';
  let gpsState = '';
  let active = true;

  const stopRoutes = watch(filter('routes', where('driverUid', uid), where('state', 'released')), snap => {
    routes = list(snap).sort((a, b) => a.number - b.number);
    select.innerHTML = routes.length ? routes.map(route => '<option value="' + esc(route.id) + '">Route '
      + route.number + ' · ' + route.boxCount + ' boxes</option>').join('') : '<option value="">No released routes</option>';
    const remembered = sessionStorage.getItem(trackingKey);
    const next = routes.find(route => route.id === activeRoute?.id)
      || routes.find(route => route.id === remembered) || routes[0];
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
    closeCamera();
    closeStopMap();
    stopEvents?.();
    stopStart?.();
    startResponse = null;
    startLoaded = false;
    eventsLoaded = false;
    clearedCompletedRoute = false;
    overview = '';
    prompt = '';
    activeRoute = route;
    assignment = route?.assignmentKey;
    const version = ++loadVersion;
    capturedPhotos.clear();
    deliveryDrafts.clear();
    abortReasons.clear();
    deliveryReview = null;
    abortBoxId = undefined;
    events = {};
    manifest = {};
    select.disabled = false;
    releasedRoutes.hidden = false;
    if (!route) {
      details.innerHTML = '<p class="muted">Your routes appear here after dispatch releases them.</p>';
      return;
    }
    details.innerHTML = '<p class="muted">Loading route stops…</p>';
    try {
      const loaded = await dbApi.getDoc(ref('routes', route.id, 'private', 'manifest'));
      if (!active || loadVersion !== version) return;
      manifest = loaded.data()?.boxes || {};
      stopStart = watch(ref('routes', route.id, 'starts', route.assignmentKey), snap => {
        if (!active || loadVersion !== version || snap.metadata.hasPendingWrites) return;
        const wasReady = startResponse?.state === 'ready';
        startResponse = snap.data() || null;
        if (!wasReady && startResponse?.state === 'ready') overview = '';
        startLoaded = true;
        prompt = '';
        renderDriver();
      });
      stopEvents = dbApi.onSnapshot(collection('routes', route.id, 'events'), {includeMetadataChanges: true}, snap => {
        if (!active || loadVersion !== version || (!eventsLoaded && snap.metadata.fromCache)) return;
        const confirmed = snap.docs.filter(row => !row.metadata.hasPendingWrites);
        const updated = Object.fromEntries(confirmed.map(row => [row.id, row.data()]));
        const ids = Object.keys(updated);
        if (eventsLoaded && ids.length === Object.keys(events).length && ids.every(id => Object.hasOwn(events, id))) return;
        const previousStop = eventsLoaded ? currentStopIndex() : null;
        events = updated;
        eventsLoaded = true;
        if (previousStop !== null && previousStop !== currentStopIndex()) overview = '';
        renderDriver();
      }, report);
    } catch (error) {
      if (active && loadVersion === version) report(error);
    }
  }

  function renderDriver() {
    if (!activeRoute) return;
    closeCamera();
    closeStopMap();
    const route = activeRoute;
    const processed = Object.keys(events).filter(id => route.eventKinds[id] === 'box').length;
    const deliveries = route.stops.filter(stop => stop.kind === 'delivery').length;
    const ended = startResponse?.state === 'ended';
    const started = startResponse?.state === 'ready' || ended;
    const complete = eventsLoaded && currentStopIndex() < 0;
    select.disabled = ended || (started && !complete);
    releasedRoutes.hidden = select.disabled;
    if (started && eventsLoaded) {
      if (!complete) sessionStorage.setItem(trackingKey, route.id);
      else if (!clearedCompletedRoute) {
        clearedCompletedRoute = true;
        if (sessionStorage.getItem(trackingKey) === route.id) sessionStorage.removeItem(trackingKey);
        haltGps(true);
      }
    }
    if (ended && complete) {
      details.innerHTML = '<section class="card"><h2 tabindex="-1" id="route-complete-title">Today’s route is complete</h2>'
        + '<button type="button" data-route-logout>Log out</button></section>';
      return;
    }
    const distance = Number.isInteger(route.warehouseMeters)
      ? (route.warehouseMeters / 1000).toLocaleString('en-AU', {maximumFractionDigits: 1}) + ' km estimated'
      : 'Available on newly planned routes';
    details.innerHTML = '<section class="card route-controls"><details class="route-summary"' + (started ? '' : ' open') + '>'
      + '<summary class="button secondary">Route details</summary>'
      + '<h2>Route ' + route.number + '</h2>'
      + '<dl class="route-overview"><div><dt>Stops</dt><dd>' + route.stops.length + '</dd>'
      + (deliveries < route.stops.length ? '<small>' + deliveries + ' customer stops</small>' : '') + '</div>'
      + '<div><dt>Boxes</dt><dd>' + route.boxCount + '</dd></div>'
      + '<div><dt>Warehouse-to-warehouse distance</dt><dd>' + esc(distance) + '</dd></div></dl>'
      + (started ? '<p>' + processed + '/' + route.boxCount + ' boxes processed</p>'
        + '<p class="muted gps-text" id="gps-text" aria-live="polite">' + esc(complete ? 'Route complete. Live location sharing has ended.'
          : gpsState || 'Keep this page open to share live location until the route is complete.') + '</p>'
        : '')
      + '<div class="row route-overview-actions"><button type="button" class="secondary" data-overview="list" aria-expanded="'
      + (overview === 'list') + '" aria-controls="stop-overview">All stops</button>'
      + '<button type="button" class="secondary" data-overview="map" aria-expanded="'
      + (overview === 'map') + '" aria-controls="stop-overview">Route map</button></div></details>'
      + (started ? '' : startPanel()) + '</section>'
      + (overview ? renderStopOverview(route) : '<div id="stop-overview" hidden></div>' + (started ? renderCurrentStop() : ''));
    if (overview === 'map') showStopMap(route);
    if (started && eventsLoaded && !complete) startGps();
  }

  function stopIsComplete(stop) {
    return stopComplete(stop, events);
  }

  function currentStopIndex() {
    return activeRoute?.stops.findIndex(stop => !stopIsComplete(stop)) ?? -1;
  }

  function stopLabel(stop) {
    return stop.kind === 'reload' ? 'Warehouse reload'
      : stop.kind === 'return' ? 'Return to warehouse' : stop.address;
  }

  function renderCurrentStop() {
    if (!eventsLoaded) return '<section class="card"><p>Checking delivery progress…</p></section>';
    const index = currentStopIndex();
    if (index < 0) return renderRouteFinish();
    const stop = activeRoute.stops[index];
    const box = nextDeliveryBox();
    const pending = box && deliveryReview?.id === box.id ? renderDeliveryReview(box)
      : box && abortBoxId === box.id ? renderAbortDelivery(box) : box ? driverBox(box) : '';
    return '<section class="card"><p class="muted">Current stop ' + (index + 1) + ' of ' + activeRoute.stops.length + '</p>'
      + '<h2>' + esc(stopLabel(stop)) + '</h2>'
      + '<a target="_blank" rel="noopener noreferrer" href="' + esc(drivingDirections(stop.address)) + '">Start driving directions</a>'
      + (stop.kind === 'delivery' ? pending : '<div class="stop">'
        + '<button type="button" data-depot="' + esc(stop.id) + '">Mark depot stop complete</button></div>') + '</section>';
  }

  function renderRouteFinish() {
    return '<section class="card"><h2>All stops complete</h2>'
      + '<p><strong>Fyshwick warehouse</strong><br>' + esc(DEPOT) + '</p>'
      + '<div class="row"><a class="button secondary" target="_blank" rel="noopener noreferrer" href="'
      + esc(drivingDirections(DEPOT)) + '">Back to warehouse</a>'
      + '<button type="button" data-end-route>End route</button>'
      + '</div></section>';
  }

  function renderStopOverview(route) {
    const back = '<button type="button" class="secondary" data-overview-back>'
      + (startResponse?.state === 'ready' ? 'Back to current stop' : 'Back to route summary') + '</button>';
    if (overview === 'map') return '<section class="card" id="stop-overview"><h2 tabindex="-1">Route map</h2>'
      + '<div id="stop-map" class="stop-map" aria-label="Map of all stops on your route" hidden></div>'
      + '<p id="stop-map-message" class="muted"></p>' + back + '</section>';
    const current = eventsLoaded && startResponse?.state === 'ready' ? currentStopIndex() : -1;
    return '<section class="card" id="stop-overview"><h2 tabindex="-1">All stops</h2><ol class="route-stops">'
      + route.stops.map((stop, index) => {
        const state = eventsLoaded && stopIsComplete(stop) ? 'Complete' : index === current ? 'Current stop' : 'Upcoming';
        return '<li><strong>' + esc(stopLabel(stop)) + '</strong> ' + status(state) + '</li>';
      }).join('') + '</ol>' + back + '</section>';
  }

  function closeStopMap() {
    stopMap?.remove();
    stopMap = undefined;
  }

  function showStopMap(route) {
    const element = details.querySelector('#stop-map');
    const message = details.querySelector('#stop-map-message');
    const leaflet = window.L;
    const pins = route.stops.flatMap((stop, index) => validPoint(stop.point)
      ? [{coordinates: [stop.point.lat, stop.point.lon], number: index + 1, label: stopLabel(stop)}] : []);
    const withoutPin = route.stops.length - pins.length;
    if (!pins.length) {
      message.textContent = 'No map pins were saved for this route. Ask the owner to generate a new route.';
      return;
    }
    if (!leaflet || !routingConfig.mapTiles) {
      message.textContent = 'The map is unavailable. Use All stops to see the route list.';
      return;
    }
    element.hidden = false;
    const current = startResponse?.state === 'ready' && eventsLoaded ? currentStopIndex() + 1 : 0;
    const map = leaflet.map(element, {scrollWheelZoom: false});
    stopMap = map;
    leaflet.tileLayer(routingConfig.mapTiles, {attribution: routingConfig.mapAttribution, maxZoom: 19}).addTo(map);
    for (const pin of pins) {
      const icon = leaflet.divIcon({
        className: 'route-pin' + (pin.number === current ? ' current-pin' : ''),
        html: String(pin.number), iconSize: [36, 34], iconAnchor: [18, 34]
      });
      const popup = document.createElement('div');
      popup.textContent = 'Stop ' + pin.number + ' · ' + pin.label;
      pin.marker = leaflet.marker(pin.coordinates, {
        icon, title: 'Stop ' + pin.number, zIndexOffset: pin.number === current ? 1000 : 0
      }).bindPopup(popup).addTo(map);
    }
    const bounds = pins.map(pin => pin.coordinates);
    if (bounds.length === 1) map.setView(bounds[0], 16);
    else map.fitBounds(bounds, {padding: [48, 48], maxZoom: 16});
    const priority = pins.findIndex(pin => pin.number === current);
    if (priority > 0) pins.unshift(...pins.splice(priority, 1));
    const layout = () => positionStopPins(map, leaflet, pins);
    layout();
    map.on('moveend resize', layout);
    message.textContent = pins.length + ' of ' + route.stops.length + ' stops on the map.'
      + (withoutPin ? ' See All stops for addresses without saved pins.' : '');
  }

  function positionStopPins(map, leaflet, pins) {
    const bounds = map.getSize();
    const placed = new Map();
    const width = 40;
    const height = 38;
    const cell = point => [Math.floor(point.x / width), Math.floor(point.y / height)];
    function hasSpace(point) {
      if (point.x < 20 || point.x > bounds.x - 20 || point.y < 36 || point.y > bounds.y - 10) return false;
      const [column, row] = cell(point);
      for (let x = column - 1; x <= column + 1; x++) {
        for (let y = row - 1; y <= row + 1; y++) {
          if (placed.get(x + ',' + y)?.some(other =>
            Math.abs(point.x - other.x) < width && Math.abs(point.y - other.y) < height)) return false;
        }
      }
      return true;
    }

    function positionFor(anchor) {
      if (hasSpace(anchor)) return anchor;
      for (let ring = 1; ring <= 5; ring++) {
        for (let y = -ring; y <= ring; y++) {
          for (let x = -ring; x <= ring; x++) {
            if (Math.max(Math.abs(x), Math.abs(y)) !== ring) continue;
            const candidate = leaflet.point(anchor.x + x * width, anchor.y + y * height);
            if (hasSpace(candidate)) return candidate;
          }
        }
      }
      return anchor;
    }

    for (const pin of pins) {
      const anchor = map.latLngToContainerPoint(pin.coordinates);
      const inside = anchor.x >= 0 && anchor.x <= bounds.x && anchor.y >= 0 && anchor.y <= bounds.y;
      const display = inside ? positionFor(anchor) : anchor;
      if (inside) {
        const key = cell(display).join(',');
        if (!placed.has(key)) placed.set(key, []);
        placed.get(key).push(display);
      }
      const moved = display.x !== anchor.x || display.y !== anchor.y;
      const destination = moved ? map.containerPointToLatLng(display) : pin.coordinates;
      pin.marker.setLatLng(destination);
      if (moved && !pin.connector) {
        pin.connector = leaflet.polyline([], {color: '#31634c', weight: 1.5, opacity: 0.85, interactive: false}).addTo(map);
      }
      pin.connector?.setLatLngs(moved ? [pin.coordinates, destination] : []);
    }
  }

  function startPanel() {
    if (!startLoaded) return '<p>Checking route status…</p>';
    if (prompt === 'confirm') return '<div class="start-panel" role="group" aria-label="Confirm route start">'
      + '<h3>Are you ready to start this route?</h3><p>Select Yes to share your live location with dispatch.</p>'
      + '<div class="row"><button type="button" data-start-yes>Yes</button>'
      + '<button type="button" class="secondary" data-start-no>No</button></div></div>';
    if (prompt === 'reason') return '<form class="start-panel" data-delay-form>'
      + '<label>Why are you unable to start? <input name="reason" maxlength="300" required></label>'
      + '<div class="row"><button type="submit">Send reason to owner</button>'
      + '<button type="button" class="secondary" data-start-cancel>Cancel</button></div></form>';
    return (startResponse?.state === 'delayed' ? '<p>Reason sent to dispatch: ' + esc(startResponse.reason) + '</p>' : '')
      + '<button type="button" data-start-route>Start route</button>';
  }

  const startRef = route => ref('routes', route.id, 'starts', route.assignmentKey);
  const locationRef = route => ref('runs', route.runId, 'positions', route.id);
  const locationData = (route, position) => ({
    lat: position.coords.latitude, lon: position.coords.longitude,
    at: serverTime(), driverUid: uid, assignmentKey: route.assignmentKey
  });

  async function confirmStart() {
    if (!navigator.geolocation) throw new Error('Live location requires HTTPS and location permission.');
    if (!eventsLoaded) throw new Error('Wait for the route progress to load.');
    const route = activeRoute;
    if (currentStopIndex() < 0) {
      await dbApi.setDoc(startRef(route), {state: 'ready', reason: '', at: serverTime(), driverUid: uid});
      return;
    }
    const version = loadVersion;
    const position = await new Promise((resolve, reject) => navigator.geolocation.getCurrentPosition(resolve,
      () => reject(new Error('Allow location access and try starting the route again.')),
      {enableHighAccuracy: true, timeout: 15000, maximumAge: 0}));
    if (!active || loadVersion !== version || prompt !== 'confirm') return;
    const batch = dbApi.writeBatch(db);
    batch.set(startRef(route), {state: 'ready', reason: '', at: serverTime(), driverUid: uid});
    batch.set(locationRef(route), locationData(route, position));
    await batch.commit();
    if (!active || loadVersion !== version) return;
    startResponse = {state: 'ready'};
    prompt = '';
    overview = '';
    renderDriver();
  }

  function nextDeliveryBox() {
    if (!eventsLoaded) return undefined;
    return activeRoute?.stops[currentStopIndex()]?.boxes?.find(box => !Object.hasOwn(events, box.id));
  }

  function deliveryHeading(box) {
    const contact = manifest[box.id] || {};
    const phone = String(contact.phone || '').replace(/[^\d+]/g, '');
    return '<h3>' + esc(contact.name || box.order) + ' · Box ' + esc(box.box) + '</h3>'
      + '<p>' + esc(box.order) + (phone ? ' · <a href="tel:' + esc(phone) + '">Call customer</a>' : '') + '</p>';
  }

  function driverBox(box) {
    const contact = manifest[box.id] || {};
    const notes = deliveryDrafts.get(box.id) || '';
    return '<div class="stop">' + deliveryHeading(box)
      + (contact.instructions ? '<p>' + esc(contact.instructions) + '</p>' : '')
      + '<form data-delivery="' + esc(box.id) + '"><fieldset class="proof-picker"><legend>Delivery proof</legend>'
      + '<button type="button" data-open-camera'
      + ((capturedPhotos.get(box.id)?.length || 0) >= MAX_PROOF_PHOTOS ? ' disabled' : '') + '>Open camera</button>'
      + '<div data-camera-preview hidden><video class="proof-camera" autoplay muted playsinline aria-label="Camera preview"></video>'
      + '<div class="row"><button type="button" data-capture-photo disabled>Take photo</button>'
      + '<button type="button" class="secondary" data-close-camera>Close camera</button></div></div>'
      + '<p data-photo-count aria-live="polite">' + photoCount(capturedPhotos.get(box.id)?.length || 0) + '</p>'
      + '<button type="button" class="secondary" data-clear-photos'
      + (capturedPhotos.has(box.id) ? '' : ' hidden') + '>Clear photos</button></fieldset>'
      + '<label>Delivery notes <input name="notes" maxlength="300" value="' + esc(notes) + '"></label><div class="row">'
      + '<button type="submit">Complete delivery</button>'
      + '<button type="button" class="secondary" data-abort-delivery>Abort delivery</button></div></form></div>';
  }

  function renderAbortDelivery(box) {
    return '<section class="stop" aria-labelledby="abort-title"><h3 id="abort-title">Abort delivery</h3>'
      + deliveryHeading(box) + '<form data-abort-form="' + esc(box.id) + '">'
      + '<label>Reason for aborting <input name="abortReason" maxlength="300" required value="'
      + esc(abortReasons.get(box.id) || '') + '"></label><div class="row">'
      + '<button type="submit">Review abort</button>'
      + '<button type="button" class="secondary" data-cancel-abort>Back to delivery</button>'
      + '</div></form></section>';
  }

  function renderDeliveryReview(box) {
    const {outcome, notes, images} = deliveryReview;
    return '<section class="stop" aria-labelledby="review-title"><h3 id="review-title" tabindex="-1">Review delivery</h3>'
      + deliveryHeading(box)
      + '<p><strong>Outcome</strong> ' + esc(outcome === 'failed' ? 'Could not deliver' : 'Delivered') + '</p>'
      + '<p><strong>' + (outcome === 'failed' ? 'Abort reason' : 'Delivery notes')
      + '</strong> ' + esc(notes || 'None') + '</p>'
      + (images.length ? '<div class="proof-gallery">' + images.map((image, i) =>
        '<img class="proof" alt="Proof photo ' + (i + 1) + '" src="' + esc(image) + '">').join('') + '</div>'
        : '<p class="muted">No proof photos will be saved.</p>')
      + '<div class="row delivery-review-actions"><button class="secondary" type="button" data-update-delivery>Update details</button>'
      + '<button type="button" data-next-delivery>Next delivery</button></div></section>';
  }

  const textFrom = (form, field) => String(new FormData(form).get(field) || '');

  function photoCount(count) {
    return count + ' of ' + MAX_PROOF_PHOTOS + ' photos taken';
  }

  function updatePhotoCount(form, count) {
    form.querySelector('[data-photo-count]').textContent = photoCount(count);
    form.querySelector('[data-clear-photos]').hidden = !count;
    form.querySelector('[data-open-camera]').disabled = count >= MAX_PROOF_PHOTOS;
  }

  function closeCamera() {
    const open = camera;
    if (!open) return;
    camera = undefined;
    open.stream?.getTracks().forEach(track => track.stop());
    open.video.srcObject = null;
    open.preview.hidden = true;
    open.take.disabled = true;
    const count = capturedPhotos.get(open.form.dataset.delivery)?.length || 0;
    updatePhotoCount(open.form, count);
  }

  async function openCamera(form) {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('Camera access requires an HTTPS page and a supported browser.');
    }
    closeCamera();
    const preview = form.querySelector('[data-camera-preview]');
    const current = {form, preview, video: preview.querySelector('video'),
      take: preview.querySelector('[data-capture-photo]')};
    camera = current;
    preview.hidden = false;
    form.querySelector('[data-open-camera]').disabled = true;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({audio: false,
        video: {facingMode: {ideal: 'environment'}}});
      if (camera !== current) {
        stream.getTracks().forEach(track => track.stop());
        return;
      }
      current.stream = stream;
      current.video.srcObject = stream;
      await current.video.play();
      if (camera === current) current.take.disabled = false;
    } catch (error) {
      if (camera !== current) return;
      closeCamera();
      if (error.name === 'NotAllowedError') {
        throw new Error('Allow camera access in your browser to take delivery photos.');
      }
      throw new Error('The camera could not start. Check that it is available and try again.');
    }
  }

  window.addEventListener('pagehide', closeCamera);

  details.addEventListener('submit', event => {
    const delayForm = event.target.closest('form[data-delay-form]');
    if (delayForm && activeRoute) {
      event.preventDefault();
      const route = activeRoute;
      const reason = new FormData(delayForm).get('reason').trim();
      act(event.submitter, async () => {
        if (!reason) throw new Error('Enter a reason for the owner.');
        await dbApi.setDoc(startRef(route), {state: 'delayed', reason, at: serverTime(), driverUid: uid});
        say('Your reason was sent to the owner.');
      });
      return;
    }
    const abortForm = event.target.closest('form[data-abort-form]');
    const deliveryForm = event.target.closest('form[data-delivery]');
    const form = abortForm || deliveryForm;
    if (!form || !activeRoute || startResponse?.state !== 'ready') return;
    event.preventDefault();
    const id = abortForm ? form.dataset.abortForm : form.dataset.delivery;
    if (nextDeliveryBox()?.id !== id) return;
    act(event.submitter, async () => {
      const outcome = abortForm ? 'failed' : 'delivered';
      const input = textFrom(form, abortForm ? 'abortReason' : 'notes');
      (abortForm ? abortReasons : deliveryDrafts).set(id, input);
      const notes = input.trim();
      const images = abortForm ? [] : capturedPhotos.get(id) || [];
      if (abortForm && !notes) throw new Error('Enter a reason for aborting this delivery.');
      if (!abortForm && !images.length) throw new Error('Take at least one proof photo.');
      deliveryReview = {id, outcome, notes, images};
      renderDriver();
      details.querySelector('#review-title')?.focus();
    });
  });

  details.addEventListener('input', event => {
    const form = event.target.closest('form[data-delivery]');
    if (form) deliveryDrafts.set(form.dataset.delivery, textFrom(form, 'notes'));
    const abortForm = event.target.closest('form[data-abort-form]');
    if (abortForm) abortReasons.set(abortForm.dataset.abortForm, textFrom(abortForm, 'abortReason'));
  });
  details.addEventListener('click', event => {
    const button = event.target.closest('button');
    if (!button || !activeRoute) return;
    const form = button.closest('[data-delivery]');
    if (button.hasAttribute('data-route-logout')) {
      act(button, () => authApi.signOut(auth));
    } else if (button.hasAttribute('data-end-route')) {
      act(button, async () => {
        if (startResponse?.state !== 'ready' || !eventsLoaded || currentStopIndex() >= 0) return;
        const version = loadVersion;
        try {
          await dbApi.updateDoc(startRef(activeRoute), {state: 'ended', endedAt: serverTime()});
        } catch (error) {
          if (error.code === 'permission-denied') {
            throw new Error('End route could not be saved. Ask the owner to check the published End route rules and try again.');
          }
          throw error;
        }
        if (!active || version !== loadVersion) return;
        startResponse = {...startResponse, state: 'ended'};
        overview = '';
        renderDriver();
        details.querySelector('#route-complete-title')?.focus();
      });
    } else if (button.hasAttribute('data-abort-delivery')) {
      const box = nextDeliveryBox();
      if (!box) return;
      abortBoxId = box.id;
      renderDriver();
      details.querySelector('[name="abortReason"]')?.focus();
    } else if (button.hasAttribute('data-cancel-abort')) {
      abortBoxId = undefined;
      renderDriver();
      details.querySelector('[data-abort-delivery]')?.focus();
    } else if (button.hasAttribute('data-update-delivery')) {
      abortBoxId = deliveryReview?.outcome === 'failed' ? deliveryReview.id : undefined;
      deliveryReview = null;
      renderDriver();
      details.querySelector(abortBoxId ? '[name="abortReason"]' : '[name="notes"]')?.focus();
    } else if (button.hasAttribute('data-next-delivery')) {
      act(button, async () => {
        const review = deliveryReview;
        if (!review || nextDeliveryBox()?.id !== review.id || startResponse?.state !== 'ready') return;
        const version = loadVersion;
        await saveEvent(activeRoute.id, review.id, review.outcome, review.notes, review.images);
        if (!active || version !== loadVersion) return;
        deliveryDrafts.delete(review.id);
        abortReasons.delete(review.id);
        if (abortBoxId === review.id) abortBoxId = undefined;
        capturedPhotos.delete(review.id);
        if (deliveryReview === review) deliveryReview = null;
        say('Delivery details saved.');
      });
    } else if (button.hasAttribute('data-overview') || button.hasAttribute('data-overview-back')) {
      const next = button.dataset.overview || overview;
      overview = overview === next ? '' : next;
      renderDriver();
      details.querySelector(overview ? '#stop-overview h2' : '[data-overview="' + next + '"]')?.focus();
    } else if (button.hasAttribute('data-start-route') || button.hasAttribute('data-start-no') || button.hasAttribute('data-start-cancel')) {
      prompt = button.hasAttribute('data-start-route') ? 'confirm' : button.hasAttribute('data-start-no') ? 'reason' : '';
      renderDriver();
      details.querySelector(prompt === 'confirm' ? '[data-start-yes]' : prompt === 'reason' ? '[data-delay-form] input' : '[data-start-route]')?.focus();
    } else if (button.hasAttribute('data-start-yes')) {
      act(button, confirmStart);
    } else if (button.hasAttribute('data-open-camera')) {
      say();
      openCamera(form).catch(report);
    } else if (button.hasAttribute('data-capture-photo') && camera?.form === form) {
      try {
        const id = form.dataset.delivery;
        const photos = capturedPhotos.get(id) || [];
        if (photos.length >= MAX_PROOF_PHOTOS) return;
        const selection = photos.concat(takeProofPhoto(camera.video));
        capturedPhotos.set(id, selection);
        updatePhotoCount(form, selection.length);
        if (selection.length === MAX_PROOF_PHOTOS) closeCamera();
        else form.querySelector('[data-open-camera]').disabled = true;
        say();
      } catch (error) { report(error); }
    } else if (button.hasAttribute('data-close-camera')) {
      closeCamera();
    } else if (button.hasAttribute('data-clear-photos')) {
      capturedPhotos.delete(form.dataset.delivery);
      updatePhotoCount(form, 0);
      if (camera?.form === form) form.querySelector('[data-open-camera]').disabled = true;
      say();
    } else if (button.hasAttribute('data-depot') && startResponse?.state === 'ready'
        && activeRoute.stops[currentStopIndex()]?.id === button.dataset.depot) {
      act(button, async () => {
        await saveEvent(activeRoute.id, button.dataset.depot, 'done', '');
        say('Warehouse stop complete.');
      });
    }
  });

  async function saveEvent(routeId, id, outcome, reason, images = []) {
    const batch = dbApi.writeBatch(db);
    batch.set(ref('routes', routeId, 'events', id), {status: outcome, reason, at: serverTime(), driverUid: uid});
    if (images.length) batch.set(ref('routes', routeId, 'proofs', id), {images});
    await batch.commit();
  }

  function setGpsText(text) {
    gpsState = text;
    localText('gps-text', text);
  }

  function startGps() {
    if (watchId !== undefined || startResponse?.state !== 'ready' || !eventsLoaded || currentStopIndex() < 0) return;
    if (!navigator.geolocation || !activeRoute) return setGpsText('Location sharing requires HTTPS and GPS permission.');
    const route = activeRoute;
    const reference = locationRef(route);
    const generation = ++gpsGeneration;
    const options = {enableHighAccuracy: true, maximumAge: 8000, timeout: 15000};
    let latest = 0;
    let writing = false;
    const reportPosition = async position => {
      if (generation !== gpsGeneration || writing || Date.now() - latest < 20000) return;
      latest = Date.now();
      writing = true;
      try {
        await dbApi.setDoc(reference, locationData(route, position));
        if (generation === gpsGeneration) setGpsText('Live location shared · ' + time(new Date()));
      } catch (error) {
        if (generation === gpsGeneration) setGpsText(errorMessage(error));
      } finally { writing = false; }
    };
    const reportFailure = error => {
      if (generation === gpsGeneration) setGpsText(error.message);
    };
    watchId = navigator.geolocation.watchPosition(reportPosition, reportFailure, options);
    gpsTimer = window.setInterval(() => {
      if (Date.now() - latest >= 30000 && !writing) {
        navigator.geolocation.getCurrentPosition(reportPosition, reportFailure, options);
      }
    }, 30000);
    setGpsText('Waiting for a GPS reading…');
  }

  function haltGps(clearRemote) {
    ++gpsGeneration;
    window.clearInterval(gpsTimer);
    gpsTimer = undefined;
    if (watchId !== undefined) navigator.geolocation.clearWatch(watchId);
    watchId = undefined;
    if (clearRemote && activeRoute) {
      dbApi.deleteDoc(locationRef(activeRoute)).catch(() => {});
    }
    setGpsText('');
  }

  function pauseLocation() { haltGps(false); }
  function resumeLocation() {
    if (active && activeRoute && startResponse?.state === 'ready') renderDriver();
  }
  window.addEventListener('pagehide', pauseLocation);
  window.addEventListener('pageshow', resumeLocation);

  return () => {
    active = false;
    haltGps(false);
    closeCamera();
    closeStopMap();
    window.removeEventListener('pagehide', closeCamera);
    window.removeEventListener('pagehide', pauseLocation);
    window.removeEventListener('pageshow', resumeLocation);
    stopEvents?.();
    stopStart?.();
    stopRoutes();
  };
}

function takeProofPhoto(video) {
  if (!video.videoWidth || !video.videoHeight) throw new Error('Wait for the camera preview before taking a photo.');
  const canvas = document.createElement('canvas');
  for (const size of [1000, 750, 500, 350]) {
    const ratio = Math.min(1, size / Math.max(video.videoWidth, video.videoHeight));
    canvas.width = Math.max(1, Math.round(video.videoWidth * ratio));
    canvas.height = Math.max(1, Math.round(video.videoHeight * ratio));
    canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
    const photo = canvas.toDataURL('image/jpeg', .7);
    if (photo.startsWith('data:image/jpeg;base64,') && photo.length <= 175000) return photo;
  }
  throw new Error('This photo is too large. Try taking it again.');
}

setup().catch(error => {
  blocked('Firebase could not be started. Check your connection and website configuration.');
  report(error);
});
