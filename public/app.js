const form = document.querySelector('#discover-form');
const input = document.querySelector('#station-url');
const allowPrivateNetwork = document.querySelector('#allow-private-network');
const button = document.querySelector('#discover-button');
const result = document.querySelector('#result');

const discoverTab = document.querySelector('#tab-discover');
const catalogTab = document.querySelector('#tab-catalog');
const discoverPanel = document.querySelector('#panel-discover');
const catalogPanel = document.querySelector('#panel-catalog');
const catalogSearch = document.querySelector('#catalog-search');
const catalogCategory = document.querySelector('#catalog-category');
const catalogRefresh = document.querySelector('#catalog-refresh');
const catalogMeta = document.querySelector('#catalog-meta');
const catalogResults = document.querySelector('#catalog-results');

let catalogData = null;
let catalogLoading = false;

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function activateTab(tab) {
  const showCatalog = tab === 'catalog';
  discoverTab.classList.toggle('active', !showCatalog);
  catalogTab.classList.toggle('active', showCatalog);
  discoverTab.setAttribute('aria-selected', String(!showCatalog));
  catalogTab.setAttribute('aria-selected', String(showCatalog));
  discoverPanel.hidden = showCatalog;
  catalogPanel.hidden = !showCatalog;
  if (showCatalog && !catalogData) loadCatalog();
}

discoverTab.addEventListener('click', () => activateTab('discover'));
catalogTab.addEventListener('click', () => activateTab('catalog'));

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
      const legacyCopy = () => {
        const textarea = document.createElement('textarea');
        textarea.value = data.serverUrl;
        textarea.setAttribute('readonly', '');
        textarea.style.position = 'fixed';
        textarea.style.left = '-9999px';
        textarea.style.top = '0';
        document.body.append(textarea);
        textarea.select();
        textarea.setSelectionRange(0, textarea.value.length);

        let copied = false;
        try {
          copied = document.execCommand('copy');
        } catch {
          copied = false;
        } finally {
          textarea.remove();
        }

        return copied;
      };

      let copied = false;
      if (navigator.clipboard?.writeText) {
        try {
          await navigator.clipboard.writeText(data.serverUrl);
          copied = true;
        } catch {
          // Fall back to the legacy copy method below.
        }
      }

      if (!copied) copied = legacyCopy();
      copy.textContent = copied ? 'Copied' : 'Copy unavailable';
    });    row.append(copy);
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

function catalogGroups() {
  if (!catalogData) return [];
  return [catalogData.featuredStations, ...catalogData.discoveryStations];
}

function updateCatalogCategories() {
  const allOption = element('option', '', 'All categories');
  allOption.value = '';
  catalogCategory.replaceChildren(allOption);
  catalogGroups().forEach((group, index) => {
    const option = document.createElement('option');
    option.value = String(index);
    option.textContent = group.title;
    catalogCategory.append(option);
  });
}

function renderCatalog() {
  if (!catalogData) return;
  const query = catalogSearch.value.trim().toLocaleLowerCase();
  const selectedCategory = catalogCategory.value;
  const groups = catalogGroups();
  catalogResults.replaceChildren();
  let shown = 0;

  groups.forEach((group, index) => {
    if (selectedCategory !== '' && selectedCategory !== String(index)) return;
    const stations = group.stations.filter(station => [
      station.friendlyName, station.shortCode, station.description, station.publicPlayerUrl
    ].join(' ').toLocaleLowerCase().includes(query));
    if (!stations.length) return;

    const section = element('section', 'catalog-group');
    const heading = element('div', 'catalog-group-heading');
    heading.append(element('h3', '', group.title));
    if (group.description) heading.append(element('p', '', group.description));
    section.append(heading);

    const cards = element('div', 'catalog-station-grid');
    for (const station of stations) {
      shown += 1;
      const card = element('article', 'catalog-station');
      card.append(element('h4', '', station.friendlyName));
      if (station.description) card.append(element('p', 'catalog-description', station.description));
      if (station.shortCode) card.append(element('p', 'catalog-shortcode', station.shortCode));
      card.append(element('div', 'catalog-url-label', 'Public player URL'));
      card.append(element('code', 'catalog-player-url', station.publicPlayerUrl));

      const verify = element('button', 'verify-button', 'Verify station');
      verify.type = 'button';
      verify.addEventListener('click', () => {
        // No station is contacted until this explicit user action.
        // Pass the original publicPlayerUrl unchanged into the existing analyzer.
        input.value = station.publicPlayerUrl;
        activateTab('discover');
        form.requestSubmit();
      });
      card.append(verify);
      cards.append(card);
    }
    section.append(cards);
    catalogResults.append(section);
  });

  if (!shown) {
    catalogResults.append(element('p', 'catalog-empty', 'No stations match that search.'));
  }
  catalogMeta.textContent = `${shown} station listing${shown === 1 ? '' : 's'} shown. Catalog entries are suggestions and have not been verified.`;
}

async function loadCatalog(force = false) {
  if (catalogLoading || (catalogData && !force)) return;
  catalogLoading = true;
  catalogRefresh.disabled = true;
  catalogRefresh.textContent = 'Loading…';
  catalogMeta.textContent = 'Loading the community station catalog…';
  try {
    const response = await fetch('/api/catalog', { cache: 'no-store' });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'The station catalog could not be loaded.');
    catalogData = data;
    updateCatalogCategories();
    renderCatalog();
    const fetched = data.fetchedAt ? new Date(data.fetchedAt).toLocaleString() : 'unknown';
    const staleNote = data.stale ? ' · showing cached data because the source is unavailable' : '';
    catalogMeta.textContent = `Source updated: ${data.lastUpdated || 'not specified'} · Retrieved: ${fetched}${staleNote}`;
  } catch (error) {
    catalogResults.replaceChildren(element('p', 'error', error.message));
    catalogMeta.textContent = 'The catalog could not be loaded.';
  } finally {
    catalogLoading = false;
    catalogRefresh.disabled = false;
    catalogRefresh.textContent = 'Refresh catalog';
  }
}

catalogSearch.addEventListener('input', renderCatalog);
catalogCategory.addEventListener('change', renderCatalog);
catalogRefresh.addEventListener('click', () => loadCatalog(true));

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
