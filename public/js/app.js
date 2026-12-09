const els = {
  form: document.getElementById('search-form'),
  input: document.getElementById('query'),
  status: document.getElementById('status-line'),
  results: document.getElementById('conteudo'),
  siteResults: document.getElementById('site-results'),
  imageResults: document.getElementById('image-results'),
  noResults: document.getElementById('no-results'),
  noResultsTitle: document.getElementById('empty-title'),
  noResultsBody: document.getElementById('empty-body'),
  pagination: document.getElementById('pagination'),
  prev: document.getElementById('prev-page'),
  next: document.getElementById('next-page'),
  pageIndicator: document.getElementById('page-indicator'),
  siteTemplate: document.getElementById('site-template'),
  imageTemplate: document.getElementById('image-template'),
  modeButtons: [...document.querySelectorAll('.mode-button')]
};

const state = {
  mode: 'sites',
  query: '',
  page: 1,
  limit: 10,
  loading: false
};

let controller = null;
let requestId = 0;

function limitForMode() {
  return state.mode === 'sites' ? 10 : 12;
}

function safeHttpUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.toString();
  } catch {
    return null;
  }
}

function setStatus(message, type = '') {
  els.status.textContent = message;
  els.status.classList.toggle('is-loading', type === 'loading');
  els.status.classList.toggle('is-error', type === 'error');
}

function setLoading(loading) {
  state.loading = loading;
  els.results.setAttribute('aria-busy', loading ? 'true' : 'false');
}

function updateModeButtons() {
  for (const button of els.modeButtons) {
    const active = button.dataset.mode === state.mode;
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-pressed', active ? 'true' : 'false');
  }
}

function setPage(hasQuery) {
  document.body.classList.toggle('home', !hasQuery);
  document.body.classList.toggle('results', hasQuery);
}

function updateTitle() {
  document.title = state.query ? `${state.query} — OnSearch` : 'OnSearch';
}

function makeSourceParts(urlValue) {
  const safe = safeHttpUrl(urlValue);
  if (!safe) return { domain: urlValue || '—', path: '' };
  const parsed = new URL(safe);
  return {
    domain: parsed.hostname,
    path: `${parsed.pathname}${parsed.search}` || '/'
  };
}

function renderSiteResults(data) {
  const fragment = document.createDocumentFragment();
  data.results.forEach((result) => {
    const node = els.siteTemplate.content.firstElementChild.cloneNode(true);
    const source = makeSourceParts(result.url);

    node.querySelector('.site-domain').textContent = result.domain || source.domain;
    node.querySelector('.site-path').textContent = source.path;

    const titleLink = node.querySelector('.site-title a');
    const safeUrl = safeHttpUrl(result.url);
    if (safeUrl) titleLink.href = safeUrl;
    titleLink.textContent = result.title || result.url;

    node.querySelector('.site-snippet').textContent = result.description || result.snippet || '';

    fragment.appendChild(node);
  });
  els.siteResults.replaceChildren(fragment);
}

function renderImageResults(data) {
  const fragment = document.createDocumentFragment();
  data.results.forEach((result) => {
    const node = els.imageTemplate.content.firstElementChild.cloneNode(true);
    const link = node.querySelector('.image-link');
    const img = node.querySelector('img');
    const fallback = node.querySelector('.image-fallback');
    const alt = result.alt || '';

    img.alt = alt;
    const directUrl = safeHttpUrl(result.imageUrl);
    if (directUrl) {
      img.addEventListener('error', () => {
        node.classList.add('is-broken');
        fallback.hidden = false;
      }, { once: true });
      img.src = directUrl;
    } else {
      node.classList.add('is-broken');
      fallback.hidden = false;
    }

    const pageUrl = safeHttpUrl(result.pageUrl);
    if (pageUrl) {
      link.href = pageUrl;
      link.setAttribute('aria-label', alt || `Abrir página de origem em ${result.domain || pageUrl}`);
    } else {
      link.removeAttribute('href');
    }

    const altNode = node.querySelector('.image-alt');
    if (alt) altNode.textContent = alt;
    else altNode.remove();

    node.querySelector('.image-domain').textContent = result.domain || '';

    fragment.appendChild(node);
  });
  els.imageResults.replaceChildren(fragment);
}

function syncUrl(mode = 'push') {
  if (mode === 'none') return;
  const url = new URL(window.location.href);
  if (state.query) url.searchParams.set('q', state.query);
  else url.searchParams.delete('q');
  if (state.mode === 'images') url.searchParams.set('tipo', 'imagens');
  else url.searchParams.delete('tipo');
  if (state.page > 1) url.searchParams.set('pagina', String(state.page));
  else url.searchParams.delete('pagina');
  const method = mode === 'replace' ? 'replaceState' : 'pushState';
  window.history[method]({ q: state.query, tipo: state.mode, pagina: state.page }, '', url);
}

function showHome() {
  setPage(false);
  updateTitle();
  els.results.hidden = true;
  els.noResults.hidden = true;
  els.pagination.hidden = true;
  els.siteResults.replaceChildren();
  els.imageResults.replaceChildren();
  setStatus('');
}

function showNoResults(query, mode) {
  setPage(true);
  els.siteResults.replaceChildren();
  els.imageResults.replaceChildren();
  els.results.hidden = false;
  els.noResults.hidden = false;
  els.noResultsTitle.textContent = `Nenhum resultado para “${query}”.`;
  els.noResultsBody.textContent = mode === 'images'
    ? 'A busca de imagens considera o texto alternativo, o domínio e a URL da página.'
    : 'Tente menos palavras, termos sem acento ou uma grafia diferente.';
  els.pagination.hidden = true;
  setStatus('');
}

function showQueryError(message) {
  setPage(true);
  els.results.hidden = false;
  els.noResults.hidden = false;
  els.noResultsTitle.textContent = 'Não foi possível consultar o índice.';
  els.noResultsBody.textContent = message || 'Verifique se o servidor do OnSearch está em execução e tente novamente.';
  els.pagination.hidden = true;
  setStatus('Falha na consulta', 'error');
}

function renderResults(data) {
  els.noResults.hidden = true;
  els.results.hidden = false;

  const totalPages = data.totalPages || 0;
  els.pagination.hidden = totalPages <= 1;
  els.prev.disabled = data.page <= 1;
  els.next.disabled = data.page >= totalPages;
  els.pageIndicator.textContent = `Página ${data.page} de ${totalPages}`;

  if (state.mode === 'sites') {
    renderSiteResults(data);
    els.siteResults.hidden = false;
    els.imageResults.hidden = true;
    els.imageResults.replaceChildren();
  } else {
    renderImageResults(data);
    els.siteResults.hidden = true;
    els.siteResults.replaceChildren();
    els.imageResults.hidden = false;
  }

  setStatus('');
}

async function runSearch({ history = 'push', scroll = true } = {}) {
  if (!state.query) {
    showHome();
    return;
  }

  const id = ++requestId;
  if (controller) controller.abort();
  controller = new AbortController();
  setLoading(true);
  setStatus('Consultando o índice', 'loading');
  setPage(true);
  updateTitle();
  syncUrl(history);
  if (scroll) window.scrollTo({ top: 0, behavior: 'auto' });

  const endpoint = state.mode === 'sites' ? '/api/search' : '/api/images';
  const params = new URLSearchParams({
    q: state.query,
    page: String(state.page),
    limit: String(limitForMode())
  });

  try {
    const response = await fetch(`${endpoint}?${params}`, {
      signal: controller.signal,
      headers: { Accept: 'application/json' }
    });
    const data = await response.json().catch(() => null);
    if (id !== requestId) return;
    if (!response.ok) {
      const message = data?.error?.message || `A API respondeu HTTP ${response.status}.`;
      throw new Error(message);
    }
    if (!data || !Array.isArray(data.results)) throw new Error('Resposta inválida da API.');
    state.page = data.page || state.page;
    state.limit = data.limit || limitForMode();
    if (data.total === 0) {
      showNoResults(state.query, state.mode);
      return;
    }
    renderResults(data);
  } catch (error) {
    if (error.name === 'AbortError' || id !== requestId) return;
    showQueryError(error.message);
  } finally {
    if (id === requestId) setLoading(false);
  }
}

function setMode(mode, { history = 'push', run = true } = {}) {
  if (mode !== 'sites' && mode !== 'images') return;
  state.mode = mode;
  state.limit = limitForMode();
  updateModeButtons();
  const currentQuery = els.input.value.trim();
  if (currentQuery && run) {
    state.query = currentQuery;
    state.page = 1;
    void runSearch({ history });
  } else if (!currentQuery) {
    showHome();
    syncUrl(history);
  }
}

function readLocation() {
  const params = new URLSearchParams(window.location.search);
  const mode = params.get('tipo') === 'imagens' ? 'images' : 'sites';
  const page = Math.max(1, Number.parseInt(params.get('pagina'), 10) || 1);
  return {
    q: (params.get('q') || '').trim(),
    mode,
    page
  };
}

function goToPage(page) {
  const totalPages = Number.parseInt(els.pageIndicator.textContent.match(/de (\d+)/)?.[1], 10) || 0;
  if (page < 1 || page > totalPages || page === state.page) return;
  state.page = page;
  void runSearch({ history: 'push' });
}

els.form.addEventListener('submit', (event) => {
  event.preventDefault();
  const query = els.input.value.trim();
  if (!query) {
    els.input.focus();
    return;
  }
  state.query = query;
  state.page = 1;
  void runSearch({ history: 'push' });
});

for (const button of els.modeButtons) {
  button.addEventListener('click', () => {
    if (button.dataset.mode === state.mode) return;
    setMode(button.dataset.mode);
  });
}

els.prev.addEventListener('click', () => goToPage(state.page - 1));
els.next.addEventListener('click', () => goToPage(state.page + 1));

window.addEventListener('popstate', () => {
  const location = readLocation();
  state.mode = location.mode;
  state.query = location.q;
  state.page = location.page;
  state.limit = limitForMode();
  els.input.value = location.q;
  updateModeButtons();
  if (location.q) void runSearch({ history: 'none', scroll: false });
  else showHome();
});

document.addEventListener('keydown', (event) => {
  const target = event.target;
  const isTyping = target instanceof HTMLElement
    && (target.matches('input, textarea, select') || target.isContentEditable);

  if (event.key === '/' && !isTyping && !event.ctrlKey && !event.metaKey && !event.altKey) {
    event.preventDefault();
    els.input.focus();
    els.input.select();
    return;
  }

  if (event.key === 'Escape' && target === els.input) {
    els.input.value = '';
    state.query = '';
    state.page = 1;
    syncUrl('replace');
    showHome();
    setLoading(false);
    if (controller) controller.abort();
  }
});

const location = readLocation();
state.mode = location.mode;
state.query = location.q;
state.page = location.page;
state.limit = limitForMode();
els.input.value = location.q;
updateModeButtons();

if (state.query) void runSearch({ history: 'none', scroll: false });
else showHome();
