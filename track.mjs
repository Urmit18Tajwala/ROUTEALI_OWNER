import {trackingEndpoint} from './config.js';

const token = location.hash.slice(1);
const order = document.querySelector('#order');
const notice = document.querySelector('#tracking-notice');
const locations = document.querySelector('#locations');
const boxes = document.querySelector('#boxes');
const opened = new Map();
const labels = {pending: 'Awaiting delivery', delivered: 'Delivered', failed: 'Delivery unsuccessful'};
const clock = new Intl.DateTimeFormat('en-AU', {
  timeZone: 'Australia/Sydney', dateStyle: 'medium', timeStyle: 'short'
});

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

async function read(extra = {}) {
  const response = await fetch(trackingEndpoint, {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({token, ...extra}), cache: 'no-store', credentials: 'omit'
  });
  const data = await response.json();
  if (!response.ok) {
    const error = new Error(data.error || 'The tracking service is temporarily unavailable.');
    error.status = response.status;
    throw error;
  }
  return data;
}

async function showPhoto(id, button, row) {
  button.disabled = true;
  try {
    const {image} = await read({boxId: id});
    if (!/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(image)) throw new Error('Photo unavailable.');
    opened.set(id, image);
    const photo = element('img', '', 'proof');
    photo.alt = 'Proof of delivery';
    photo.src = image;
    row.append(photo);
    button.remove();
  } catch (error) {
    notice.textContent = error.message;
    button.disabled = false;
  }
}

function render(data) {
  order.textContent = 'Order ' + data.order;
  document.querySelector('#address').textContent = data.address;
  locations.replaceChildren();
  for (const position of data.locations) {
    const line = element('p');
    const link = element('a', 'Open latest driver location');
    link.href = 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(position.lat + ',' + position.lon);
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    line.append(link, ' · ', element('small', clock.format(position.at)));
    locations.append(line);
  }
  if (data.boxes.some(box => box.status === 'pending') && !data.locations.length) {
    locations.append(element('p', 'Waiting for a recent driver GPS update.', 'muted'));
  }
  boxes.replaceChildren(...data.boxes.map(box => {
    const row = element('div', '', 'stop');
    row.append(element('h3', 'Box ' + box.number), element('span', labels[box.status], 'badge ' + box.status));
    if (box.at) row.append(' ', element('small', clock.format(box.at)));
    if (box.status === 'delivered') {
      if (opened.has(box.id)) {
        const proof = element('img', '', 'proof');
        proof.alt = 'Proof of delivery';
        proof.src = opened.get(box.id);
        row.append(proof);
      } else {
        const action = element('div', '', 'row');
        const button = element('button', 'View delivery photo', 'secondary');
        button.type = 'button';
        button.onclick = () => showPhoto(box.id, button, row);
        action.append(button);
        row.append(action);
      }
    }
    return row;
  }));
}

async function refresh() {
  try {
    const data = await read();
    notice.textContent = '';
    render(data);
    return data.boxes.some(box => box.status === 'pending');
  } catch (error) {
    notice.textContent = error.message;
    if (error.status === 404) {
      order.textContent = 'Tracking unavailable';
      document.querySelector('#address').textContent = 'Canberra delivery';
      locations.replaceChildren();
      boxes.replaceChildren();
      opened.clear();
      return false;
    }
    locations.replaceChildren();
    return true;
  }
}

if (!trackingEndpoint || !/^[A-Za-z0-9_-]{43}$/.test(token)) {
  order.textContent = 'Tracking unavailable';
  notice.textContent = trackingEndpoint
    ? 'Open the complete tracking link from your delivery email.'
    : 'Online customer tracking has not been connected.';
} else {
  let keepChecking = true;
  async function poll() {
    if (!keepChecking) return;
    if (!document.hidden) keepChecking = await refresh();
    if (keepChecking) setTimeout(poll, 25000);
  }
  poll();
}
