const form = document.querySelector('#discover-form');
const input = document.querySelector('#station-url');
const allowPrivateNetwork = document.querySelector('#allow-private-network');
const button = document.querySelector('#discover-button');
const result = document.querySelector('#result');

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function render(data) {
  result.replaceChildren();
  result.hidden = false;
  const card = element('div', 'result-card');
  const confirmed = data.status === 'confirmed';
  card.append(element('div', 'status' + (confirmed ? '' : ' warning'),
    confirmed ? 'AzuraCast server confirmed' : data.status === 'stream-found' ? 'Stream found · server unconfirmed' : 'No server found'));
  card.append(element('h2', '', confirmed ? 'Public server URL' : 'Discovery result'));

  if (confirmed) {
    const row = element('div', 'server-row');
    row.append(element('div', 'server-url', data.serverUrl));
    const copy = element('button', 'copy-button', 'Copy URL');
    copy.type = 'button';
    copy.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(data.serverUrl);
        copy.textContent = 'Copied';
      } catch {
        copy.textContent = 'Copy unavailable';
      }
    });
    row.append(copy);
    card.append(row);
    card.append(element('p', 'meta', `${data.stationCount} publicly discoverable station${data.stationCount === 1 ? '' : 's'} found.`));
    if (data.stations.length) {
      const list = element('ul', 'station-list');
      for (const station of data.stations) {
        const item = element('li');
        item.append(element('span', '', station.name));
        item.append(element('small', '', station.shortcode + (station.isOnline ? ' · online' : ' · offline')));
        list.append(item);
      }
      card.append(list);
    }
  } else {
    card.append(element('p', 'meta', data.summary));
  }

  if (data.evidence && data.evidence.length) {
    const details = document.createElement('details');
    details.append(element('summary', '', 'What was checked'));
    const list = element('ul', 'evidence');
    for (const item of data.evidence) list.append(element('li', '', item));
    details.append(list);
    card.append(details);
  }
  result.append(card);
}

form.addEventListener('submit', async event => {
  event.preventDefault();
  console.info('[AzuraCast discovery] Submit handler started');
  button.disabled = true;
  button.textContent = 'Checking…';
  result.hidden = true;
  result.replaceChildren();
  try {
    console.info('[AzuraCast discovery] Sending POST /api/discover');
    const response = await fetch('/api/discover', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: input.value.trim(), allowPrivateNetwork: allowPrivateNetwork.checked })
    });
    console.info('[AzuraCast discovery] Server response received', { status: response.status, ok: response.ok });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'The lookup could not be completed.');
    console.info('[AzuraCast discovery] Rendering result', data);
    render(data);
    if (data.status === 'confirmed' || data.status === 'stream-found') input.value = '';
  } catch (error) {
    console.error('[AzuraCast discovery] Lookup failed', error);
    const card = element('div', 'result-card');
    card.append(element('p', 'error', error.message));
    result.replaceChildren(card);
    result.hidden = false;
  } finally {
    button.disabled = false;
    button.textContent = 'Find server';
  }
});
