'use strict';

/*
 * Settings panel. Reads a list of variables (schema.json) and their values
 * (values.json) from a private repository through api.github.com, shows a form
 * and writes values.json back. The key stays in this tab (or, when the owner
 * asks, in this device's local storage) and goes only to api.github.com.
 * A preview mode opens the two files from the device, without network or key.
 */
(function () {
  var API = 'https://api.github.com';
  var API_VERSION = '2026-03-10';
  var SCHEMA_FILE = 'schema.json';
  var VALUES_FILE = 'values.json';
  var FORMAT = 1;
  var STORE_REPO = 'panel.repo';
  var STORE_KEY = 'panel.key';
  var EXPERIMENT_GROUP = 'Experimental';
  var UNIT_PREFIX = 'units.';
  // Saved by older versions of the page; shown only where a file still has them.
  var OLD_DECISIONS = { A: 'zostaje A (stary zapis)', B: 'zostaje B (stary zapis)', reject: 'odrzucam (stary zapis)' };
  var REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

  var state = {
    mode: null,          // 'api' or 'preview'
    repo: null,
    key: null,
    schema: null,
    fields: {},          // key -> field (with .group, .unitId, .unitName, .fieldKey)
    order: [],           // keys in schema order
    current: {},         // key -> number (every key, default when not in the file)
    loaded: {},          // key -> number, as loaded (for "not saved yet")
    invalid: {},         // key -> error text (the input holds a bad value)
    experiments: {},     // key -> { decision, notes }
    presets: {},         // name -> { key: number }
    loadedExtras: '',    // experiments and presets as loaded (JSON text)
    savedAt: null,       // Date of the loaded or last saved file
    sha: null,
    unknown: [],         // keys of the loaded file that the list does not know
    fileErrors: [],      // values of the loaded file that break the rules
    saving: false        // a write to the repository is under way
  };

  var el = {};

  document.addEventListener('DOMContentLoaded', init);

  function init() {
    ['badge', 'connect', 'connectLine', 'connectText', 'connectChange',
      'repo', 'key', 'remember', 'load', 'forget', 'schemaFile', 'valuesFile', 'preview',
      'message', 'toasts', 'editor', 'search', 'onlyChanged', 'dirty', 'save', 'saveText', 'notes', 'groups', 'units', 'presets']
      .forEach(function (id) { el[id] = document.getElementById(id); });

    el.repo.value = readStore(STORE_REPO) || '';
    var storedKey = readStore(STORE_KEY);
    if (storedKey) {
      el.key.value = storedKey;
      el.remember.checked = true;
    }

    el.load.addEventListener('click', loadFromApi);
    el.forget.addEventListener('click', forgetKey);
    el.remember.addEventListener('change', function () {
      if (!el.remember.checked) removeStore(STORE_KEY);
      else if (el.key.value.trim()) writeStore(STORE_KEY, el.key.value.trim());
    });
    el.connectChange.addEventListener('click', function () { showConnect(true); });
    el.preview.addEventListener('click', openPreview);
    el.search.addEventListener('input', applyFilter);
    el.onlyChanged.addEventListener('change', applyFilter);
    el.save.addEventListener('click', save);
    window.addEventListener('beforeunload', function (event) {
      if (state.schema && countUnsaved() > 0) {
        event.preventDefault();
        event.returnValue = '';
      }
    });
  }

  // ------------------------------------------------------------------
  // Storage (repository name always; the key only when asked)
  // ------------------------------------------------------------------

  function readStore(name) {
    try { return window.localStorage.getItem(name); } catch (e) { return null; }
  }

  function writeStore(name, value) {
    try { window.localStorage.setItem(name, value); } catch (e) { /* storage off: tab memory only */ }
  }

  function removeStore(name) {
    try { window.localStorage.removeItem(name); } catch (e) { /* nothing stored */ }
  }

  function forgetKey() {
    state.key = null;
    el.key.value = '';
    el.remember.checked = false;
    removeStore(STORE_KEY);
    showMessage('Klucz zapomniany na tym urządzeniu.', 'ok');
  }

  // ------------------------------------------------------------------
  // Loading
  // ------------------------------------------------------------------

  function loadFromApi() {
    var repo = el.repo.value.trim();
    var key = el.key.value.trim();
    if (!REPO_PATTERN.test(repo)) {
      showMessage('Wpisz repozytorium jako właściciel/nazwa.', 'error');
      return;
    }
    if (!key) {
      showMessage('Wklej klucz dostępu.', 'error');
      return;
    }
    if (!confirmDiscard()) return;
    writeStore(STORE_REPO, repo);
    if (el.remember.checked) writeStore(STORE_KEY, key);
    else removeStore(STORE_KEY);
    state.repo = repo;
    state.key = key;
    showMessage('Wczytywanie…', 'info');
    el.load.disabled = true;

    Promise.all([getFile(SCHEMA_FILE, false), getFile(VALUES_FILE, true)])
      .then(function (files) {
        var schemaText = files[0].text;
        var values = files[1];
        start('api', parseJson(schemaText, SCHEMA_FILE), values.text === null ? null : parseJson(values.text, VALUES_FILE), values.sha);
      })
      .catch(function (error) { showMessage(error.message, 'error'); })
      .then(function () { el.load.disabled = false; });
  }

  function openPreview() {
    var schemaFile = el.schemaFile.files[0];
    var valuesFile = el.valuesFile.files[0];
    if (!schemaFile) {
      showMessage('Wybierz plik listy (schema.json).', 'error');
      return;
    }
    if (!confirmDiscard()) return;
    Promise.all([readLocal(schemaFile), valuesFile ? readLocal(valuesFile) : Promise.resolve(null)])
      .then(function (texts) {
        var values = texts[1] === null || texts[1].trim() === '' ? null : parseJson(texts[1], VALUES_FILE);
        start('preview', parseJson(texts[0], SCHEMA_FILE), values, null);
      })
      .catch(function (error) { showMessage(error.message, 'error'); });
  }

  function readLocal(file) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () { resolve(String(reader.result)); };
      reader.onerror = function () { reject(new Error('Nie da się odczytać pliku ' + file.name + '.')); };
      reader.readAsText(file, 'utf-8');
    });
  }

  function parseJson(text, name) {
    try {
      return JSON.parse(text);
    } catch (e) {
      throw new Error('Plik ' + name + ' jest zepsuty (to nie jest poprawny JSON).');
    }
  }

  function apiHeaders() {
    return {
      'Accept': 'application/vnd.github+json',
      'Authorization': 'Bearer ' + state.key,
      'X-GitHub-Api-Version': API_VERSION
    };
  }

  function contentsUrl(file) {
    return API + '/repos/' + state.repo + '/contents/' + file;
  }

  /** Reads one file: { text, sha }; a missing optional file gives text null. */
  function getFile(file, optional) {
    return fetch(contentsUrl(file), {
      method: 'GET',
      headers: apiHeaders(),
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      credentials: 'omit'
    }).then(function (response) {
      if (response.status === 404 && optional) return { text: null, sha: null };
      if (!response.ok) throw new Error(httpProblem(response.status, file));
      return response.json().then(function (body) {
        if (typeof body.content !== 'string') throw new Error('Plik ' + file + ' jest za duży albo to nie plik.');
        return { text: decodeBase64(body.content), sha: body.sha };
      });
    }, function () {
      throw new Error('Brak połączenia z api.github.com.');
    });
  }

  function httpProblem(status, file) {
    if (status === 401) return 'Zły albo wygasły klucz (401).';
    if (status === 403) return 'Klucz nie ma dostępu albo skończył się limit zapytań (403).';
    if (status === 404) return 'Nie ma pliku ' + file + ' albo klucz nie widzi repozytorium (404).';
    if (status === 409) return 'Ktoś zapisał w międzyczasie (409).';
    if (status === 422) return 'GitHub odrzucił zapis (422).';
    if (status === 429) return 'Limit zapytań (429). Spróbuj za chwilę.';
    return 'Błąd GitHuba (' + status + ').';
  }

  function decodeBase64(text) {
    var binary = atob(text.replace(/\s/g, ''));
    var bytes = new Uint8Array(binary.length);
    for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new TextDecoder('utf-8').decode(bytes);
  }

  function encodeBase64(text) {
    var bytes = new TextEncoder().encode(text);
    var binary = '';
    var chunk = 0x8000;
    for (var i = 0; i < bytes.length; i += chunk)
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    return btoa(binary);
  }

  /** After a load the connection card folds to one line, so the form starts right under the badge. */
  function showConnect(open) {
    el.connect.hidden = !open;
    el.connectLine.hidden = open || !state.schema;
  }

  function confirmDiscard() {
    if (!state.schema || countUnsaved() === 0) return true;
    return window.confirm('Masz niezapisane zmiany. Wczytać mimo to?');
  }

  // ------------------------------------------------------------------
  // Model
  // ------------------------------------------------------------------

  function start(mode, schema, valuesFile, sha) {
    if (!schema || schema.format !== FORMAT || !Array.isArray(schema.groups))
      throw new Error('Plik listy ma inny format niż ta strona (oczekiwany ' + FORMAT + ').');
    state.mode = mode;
    state.schema = schema;
    state.sha = sha;
    indexSchema(schema);
    readValues(valuesFile || {});
    render();
    el.editor.hidden = false;
    el.connectText.textContent = mode === 'preview' ? 'Podgląd z plików' : 'Połączono: ' + state.repo;
    showConnect(false);
    var parts = [mode === 'preview'
      ? 'Podgląd z plików: nic nie zostanie wysłane.'
      : 'Wczytano z repozytorium.'];
    if (state.unknown.length) parts.push('W pliku: ' + count(state.unknown.length, 'klucz', 'klucze', 'kluczy') + ' spoza listy; przy zapisie zostaną usunięte.');
    if (state.fileErrors.length) parts.push('W pliku: ' + count(state.fileErrors.length, 'zła wartość', 'złe wartości', 'złych wartości') + ' (gra odrzuca taki plik); popraw pola na czerwono.');
    showMessage(parts.join(' '), state.fileErrors.length ? 'error' : 'ok');
  }

  function indexSchema(schema) {
    state.fields = {};
    state.order = [];
    schema.groups.forEach(function (group) {
      (group.fields || []).forEach(function (field) {
        field.group = group.id;
        addField(field.key, field);
      });
    });
    var units = schema.units;
    if (units && Array.isArray(units.fields) && Array.isArray(units.rows)) {
      units.rows.forEach(function (row) {
        units.fields.forEach(function (unitField) {
          var key = UNIT_PREFIX + row.id + '.' + unitField.key;
          addField(key, {
            key: key,
            type: unitField.type,
            min: unitField.min,
            max: unitField.max,
            'default': row.defaults ? row.defaults[unitField.key] : undefined,
            description: unitField.description,
            unitId: row.id,
            unitName: row.name,
            fieldKey: unitField.key
          });
        });
      });
    }
  }

  function addField(key, field) {
    if (typeof field['default'] !== 'number') field['default'] = field.min;
    state.fields[key] = field;
    state.order.push(key);
  }

  function readValues(file) {
    state.current = {};
    state.invalid = {};
    state.unknown = [];
    state.fileErrors = [];
    state.order.forEach(function (key) { state.current[key] = state.fields[key]['default']; });

    var values = file.values && typeof file.values === 'object' ? file.values : {};
    Object.keys(values).forEach(function (key) {
      var field = state.fields[key];
      if (!field) {
        state.unknown.push(key);
        return;
      }
      var raw = values[key];
      var number = typeof raw === 'boolean' ? (raw ? 1 : 0) : raw;
      var problem = check(field, number);
      if (problem) {
        state.fileErrors.push(key + ': ' + problem);
        state.invalid[key] = problem;
        state.current[key] = typeof number === 'number' ? number : field['default'];
        return;
      }
      state.current[key] = number;
    });

    state.experiments = {};
    var experiments = file.experiments && typeof file.experiments === 'object' ? file.experiments : {};
    Object.keys(experiments).forEach(function (key) {
      var entry = experiments[key] || {};
      state.experiments[key] = {
        decision: decisionsFor(state.fields[key], entry.decision).some(function (d) { return d[0] === entry.decision; }) ? entry.decision : 'none',
        notes: typeof entry.notes === 'string' ? entry.notes : ''
      };
    });
    state.presets = file.presets && typeof file.presets === 'object' ? JSON.parse(JSON.stringify(file.presets)) : {};
    state.savedAt = typeof file.savedAt === 'string' && !isNaN(Date.parse(file.savedAt)) ? new Date(file.savedAt) : null;
    markLoaded();
  }

  function markLoaded() {
    state.loaded = {};
    state.order.forEach(function (key) { state.loaded[key] = state.current[key]; });
    state.loadedExtras = extrasText();
  }

  function extrasText() {
    return JSON.stringify({ e: cleanExperiments(), p: state.presets });
  }

  /** Same rules as the game: a number, whole for "int", 0 or 1 for "bool", inside min..max. */
  function check(field, value) {
    if (typeof value !== 'number' || !isFinite(value)) return 'nie jest liczbą';
    if ((field.type === 'int' || field.type === 'bool') && Math.floor(value) !== value) return 'musi być liczbą całkowitą';
    if (value < field.min || value > field.max) return 'jest poza zakresem ' + formatNumber(field.min) + '…' + formatNumber(field.max);
    return null;
  }

  function isChanged(key) {
    return state.current[key] !== state.fields[key]['default'];
  }

  function isUnsaved(key) {
    return state.current[key] !== state.loaded[key] || Object.prototype.hasOwnProperty.call(state.invalid, key);
  }

  function countUnsaved() {
    var count = 0;
    state.order.forEach(function (key) { if (isUnsaved(key)) count++; });
    if (extrasText() !== state.loadedExtras) count++;
    return count;
  }

  /**
   * The decisions an experiment can get: a switch stays on, a numbered one stays
   * with one of its variants (0 is the state without it, so "usuwamy" covers it).
   */
  function decisionsFor(field, saved) {
    var list = [['none', 'bez decyzji']];
    if (field && field.type === 'int') {
      for (var i = Math.max(1, field.min); i <= field.max; i++) list.push(['variant' + i, 'zostaje wariant ' + i]);
    } else {
      list.push(['keep', 'zostaje włączone']);
    }
    list.push(['fix', 'do poprawki'], ['remove', 'usuwamy']);
    if (Object.prototype.hasOwnProperty.call(OLD_DECISIONS, saved)) list.push([saved, OLD_DECISIONS[saved]]);
    return list;
  }

  function cleanExperiments() {
    var result = {};
    Object.keys(state.experiments).sort().forEach(function (key) {
      var entry = state.experiments[key];
      if (!state.fields[key] || state.fields[key].group !== EXPERIMENT_GROUP) return;
      if (entry.decision === 'none' && !entry.notes) return;
      result[key] = { decision: entry.decision, notes: entry.notes };
    });
    return result;
  }

  // ------------------------------------------------------------------
  // Form
  // ------------------------------------------------------------------

  function render() {
    renderBadge();
    clear(el.groups);
    state.schema.groups.forEach(function (group) { el.groups.appendChild(renderGroup(group)); });
    renderUnits();
    renderPresets();
    refreshAll();
  }

  function renderGroup(group) {
    var details = make('details', 'group');
    details.dataset.group = group.id;
    if (group.id === EXPERIMENT_GROUP) details.open = true;
    var summary = make('summary', 'group-title');
    summary.appendChild(make('span', 'group-name', group.title || group.id));
    var count = make('span', 'group-count');
    count.dataset.countFor = group.id;
    summary.appendChild(count);
    details.appendChild(summary);

    var reset = make('button', 'link', 'przywróć domyślne w tej grupie');
    reset.type = 'button';
    reset.addEventListener('click', function () {
      (group.fields || []).forEach(function (field) { setValue(field.key, field['default']); });
      refreshAll();
    });
    if (group.id === EXPERIMENT_GROUP) {
      var tools = make('div', 'group-tools');
      tools.appendChild(reset);
      [['zwiń wszystkie', false], ['rozwiń wszystkie', true]].forEach(function (pair) {
        var button = make('button', 'link', pair[0]);
        button.type = 'button';
        button.addEventListener('click', function () { setAllExperiments(pair[1]); });
        tools.appendChild(button);
      });
      details.appendChild(tools);
    } else {
      details.appendChild(reset);
    }

    var placed = {};
    (Array.isArray(group.sections) ? group.sections : []).forEach(function (section) {
      var box = renderSection(group, section, placed);
      if (box) details.appendChild(box);
    });
    // Fields that no section names still show, after the sections.
    (group.fields || []).forEach(function (field) {
      if (!placed[field.key]) details.appendChild(renderGroupItem(group, field));
    });
    return details;
  }

  function renderGroupItem(group, field) {
    return group.id === EXPERIMENT_GROUP && field.experiment ? renderExperiment(field) : renderFieldRow(field.key);
  }

  /**
   * A folding section inside a group, described by the schema:
   * { title, note, open, parts: [{ title, keys }] }. Keys the group does not
   * have are skipped; each field shows only once.
   */
  function renderSection(group, section, placed) {
    var box = make('details', 'section');
    box.open = section.open === true;
    var summary = make('summary', 'group-title');
    summary.appendChild(make('span', 'group-name', section.title || ''));
    summary.appendChild(make('span', 'group-count'));
    box.appendChild(summary);
    if (section.note) box.appendChild(make('p', 'hint', section.note));

    var shown = 0;
    (section.parts || []).forEach(function (part) {
      var fields = (part.keys || []).map(function (key) { return state.fields[key]; })
        .filter(function (field) { return field && field.group === group.id && !placed[field.key]; });
      if (!fields.length) return;
      var partBox = make('div', 'section-part');
      if (part.title) partBox.appendChild(make('h3', 'section-part-title', part.title));
      fields.forEach(function (field) {
        placed[field.key] = true;
        partBox.appendChild(renderGroupItem(group, field));
        shown++;
      });
      box.appendChild(partBox);
    });
    return shown ? box : null;
  }

  /** The cards and rows of a group or section, without the numbers inside the cards. */
  function itemsOf(box) {
    return Array.prototype.filter.call(box.querySelectorAll('.experiment, .field'), function (item) {
      return item.classList.contains('experiment') || !item.closest('.experiment');
    });
  }

  function itemKey(item) {
    return item.classList.contains('experiment') ? item.dataset.experiment : item.dataset.key;
  }

  function renderFieldRow(key) {
    var field = state.fields[key];
    var row = make('div', 'field');
    row.dataset.key = key;
    row.dataset.search = (key + ' ' + (field.description || '')).toLowerCase();

    var text = make('div', 'field-text');
    text.appendChild(make('code', 'field-key', key));
    if (field.description) text.appendChild(make('p', 'field-desc', field.description));
    text.appendChild(make('p', 'field-range', rangeText(field)));
    row.appendChild(text);

    var control = make('div', 'field-control');
    var reset = make('button', 'reset', '↺');
    reset.type = 'button';
    reset.title = 'przywróć domyślne';
    reset.setAttribute('aria-label', 'przywróć domyślne: ' + key);
    reset.addEventListener('click', function () {
      setValue(key, field['default']);
      refreshKey(key);
    });
    control.appendChild(reset);
    control.appendChild(makeInput(key));
    row.appendChild(control);
    row.appendChild(make('p', 'field-error'));
    return row;
  }

  /**
   * An experiment card: the header (name, short text, switch, chosen decision,
   * a mark when its values changed) always shows; description, decision, notes
   * and its numbers open with "szczegóły". Cards with changes start open.
   */
  function renderExperiment(field) {
    var box = make('div', 'experiment');
    box.dataset.experiment = field.key;
    box.dataset.search = (field.key + ' ' + (field.description || '') + ' ' + (field.experiment.compare || '')).toLowerCase();
    var related = (field.experiment.related || []).filter(function (key) { return state.fields[key]; });
    box.dataset.related = related.join(' ');

    var head = renderFieldRow(field.key);
    head.classList.add('experiment-head');
    var text = head.querySelector('.field-text');
    var status = make('p', 'experiment-status');
    status.appendChild(make('span', 'decision-chip'));
    status.appendChild(make('span', 'change-chip'));
    text.appendChild(status);
    var toggle = make('button', 'link experiment-toggle');
    toggle.type = 'button';
    toggle.setAttribute('aria-label', 'szczegóły: ' + field.key);
    toggle.addEventListener('click', function () { setExperimentOpen(box, body.hidden); });
    text.appendChild(toggle);
    box.appendChild(head);

    var body = make('div', 'experiment-body');
    box.appendChild(body);

    var info = make('dl', 'experiment-info');
    [['Co porównujemy', field.experiment.compare], ['Warianty', field.experiment.variants], ['Na co patrzeć', field.experiment.watch]]
      .forEach(function (pair) {
        if (!pair[1]) return;
        info.appendChild(make('dt', null, pair[0]));
        info.appendChild(make('dd', null, pair[1]));
      });
    body.appendChild(info);

    var proposed = field.experiment.proposed;
    if (proposed && proposed.values && typeof proposed.values === 'object' && Object.keys(proposed.values).length) {
      var proposal = make('div', 'proposal');
      if (proposed.note) proposal.appendChild(make('p', 'hint', 'Propozycja: ' + proposed.note));
      var apply = make('button', null, 'ustaw proponowane liczby');
      apply.type = 'button';
      apply.addEventListener('click', function () { applyProposal(field.key, proposed.values); });
      proposal.appendChild(apply);
      body.appendChild(proposal);
    }

    var entry = state.experiments[field.key] || { decision: 'none', notes: '' };
    state.experiments[field.key] = entry;
    var decisionRow = make('div', 'decision');
    var label = make('label', null, 'Decyzja ');
    var select = make('select');
    decisionsFor(field, entry.decision).forEach(function (d) {
      var option = make('option', null, d[1]);
      option.value = d[0];
      select.appendChild(option);
    });
    select.value = entry.decision;
    select.addEventListener('change', function () {
      entry.decision = select.value;
      refreshExperiment(box);
      refreshDirty();
    });
    label.appendChild(select);
    decisionRow.appendChild(label);
    body.appendChild(decisionRow);

    var notes = make('textarea', 'notes-input');
    notes.rows = 2;
    notes.placeholder = 'Notatki';
    notes.setAttribute('aria-label', 'Notatki: ' + field.key);
    notes.value = entry.notes;
    notes.addEventListener('input', function () {
      entry.notes = notes.value;
      refreshDirty();
    });
    body.appendChild(notes);

    if (related.length) {
      var list = make('details', 'related');
      list.appendChild(make('summary', 'related-title', 'Liczby tego eksperymentu (' + related.length + ')'));
      list.appendChild(make('p', 'hint', 'Te same pola co w swoich grupach: zmiana tu zmienia też tam.'));
      related.forEach(function (key) {
        var row = renderFieldRow(key);
        row.classList.add('related-field');
        list.appendChild(row);
      });
      body.appendChild(list);
    }

    var changed = experimentChanges(box);
    setExperimentOpen(box, changed.changed > 0 || changed.unsaved > 0);
    var relatedList = box.querySelector('.related');
    if (relatedList && related.some(function (k) { return isChanged(k) || isUnsaved(k); })) relatedList.open = true;
    return box;
  }

  function setExperimentOpen(box, open) {
    box.querySelector('.experiment-body').hidden = !open;
    box.classList.toggle('open', open);
    var toggle = box.querySelector('.experiment-toggle');
    toggle.textContent = open ? 'zwiń ▴' : 'szczegóły ▾';
    toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
  }

  /** How many of the experiment's values (switch and its numbers) differ from default / from the file. */
  function experimentChanges(box) {
    var keys = [box.dataset.experiment].concat(box.dataset.related ? box.dataset.related.split(' ') : []);
    var result = { changed: 0, unsaved: 0 };
    keys.forEach(function (key) {
      if (isChanged(key)) result.changed++;
      if (isUnsaved(key)) result.unsaved++;
    });
    return result;
  }

  function refreshExperiment(box) {
    var entry = state.experiments[box.dataset.experiment] || { decision: 'none' };
    var options = decisionsFor(state.fields[box.dataset.experiment], entry.decision);
    var decision = options.filter(function (d) { return d[0] === entry.decision; })[0] || options[0];
    var chip = box.querySelector('.decision-chip');
    chip.textContent = 'Decyzja: ' + decision[1];
    chip.classList.toggle('decided', entry.decision !== 'none');
    var changes = experimentChanges(box);
    var parts = [];
    if (changes.changed) parts.push('zmienione: ' + changes.changed);
    if (changes.unsaved) parts.push('niezapisane: ' + changes.unsaved);
    box.querySelector('.change-chip').textContent = parts.join(' · ');
    box.classList.toggle('has-changes', changes.changed > 0);
    box.classList.toggle('has-unsaved', changes.unsaved > 0);
  }

  function refreshExperiments() {
    el.groups.querySelectorAll('.experiment').forEach(refreshExperiment);
  }

  function setAllExperiments(open) {
    if (open) el.groups.querySelectorAll('.section').forEach(function (box) { box.open = true; });
    el.groups.querySelectorAll('.experiment').forEach(function (box) { setExperimentOpen(box, open); });
  }

  function makeInput(key) {
    var field = state.fields[key];
    var input = make('input', 'value-input');
    input.dataset.input = key;
    input.setAttribute('aria-label', key);
    if (field.type === 'bool') {
      // A switch with its state written next to it ("włączone" / "wyłączone").
      input.type = 'checkbox';
      input.className = 'value-input switch-input';
      input.setAttribute('role', 'switch');
      input.addEventListener('change', function () {
        setValue(key, input.checked ? 1 : 0);
        refreshKey(key);
      });
      var wrap = make('label', 'switch');
      wrap.appendChild(input);
      wrap.appendChild(make('span', 'switch-track'));
      wrap.appendChild(make('span', 'switch-state'));
      return wrap;
    } else {
      input.type = 'text';
      input.inputMode = field.type === 'int' && field.min >= 0 ? 'numeric' : 'decimal';
      input.autocomplete = 'off';
      input.addEventListener('input', function () {
        onTyped(key, input.value);
        refreshKey(key, input);
      });
    }
    return input;
  }

  function onTyped(key, text) {
    var field = state.fields[key];
    var cleaned = text.trim().replace(',', '.');
    var number = cleaned === '' ? NaN : Number(cleaned);
    var problem = check(field, number);
    if (problem) {
      state.invalid[key] = problem;
      return;
    }
    delete state.invalid[key];
    state.current[key] = number;
  }

  function setValue(key, value) {
    delete state.invalid[key];
    state.current[key] = value;
  }

  // ------------------------------------------------------------------
  // Units table
  // ------------------------------------------------------------------

  function renderUnits() {
    clear(el.units);
    var units = state.schema.units;
    if (!units || !Array.isArray(units.rows) || !units.rows.length) {
      el.units.hidden = true;
      return;
    }
    el.units.hidden = false;
    el.units.appendChild(make('h2', null, units.title || 'Tabela'));
    el.units.appendChild(make('p', 'hint', 'Przewiń tabelę w bok. Opis kolumny pokazuje się po najechaniu albo przytrzymaniu nazwy.'));
    var wrap = make('div', 'table-wrap');
    var table = make('table', 'units-table');
    var head = make('tr');
    head.appendChild(make('th', 'sticky', ''));
    units.fields.forEach(function (unitField) {
      var th = make('th', null, unitField.key);
      th.title = (unitField.description || '') + ' (' + formatNumber(unitField.min) + '…' + formatNumber(unitField.max) + ')';
      th.dataset.column = unitField.key;
      th.dataset.search = (unitField.key + ' ' + (unitField.description || '')).toLowerCase();
      head.appendChild(th);
    });
    var thead = make('thead');
    thead.appendChild(head);
    table.appendChild(thead);
    var body = make('tbody');
    units.rows.forEach(function (row) {
      var tr = make('tr');
      tr.dataset.unit = row.id;
      tr.dataset.search = (row.name + ' ' + row.id).toLowerCase();
      var name = make('th', 'sticky');
      name.appendChild(make('span', null, row.name));
      var reset = make('button', 'reset', '↺');
      reset.type = 'button';
      reset.title = 'przywróć domyślne w tym wierszu';
      reset.setAttribute('aria-label', 'przywróć domyślne: ' + row.name);
      reset.addEventListener('click', function () {
        units.fields.forEach(function (unitField) {
          var key = UNIT_PREFIX + row.id + '.' + unitField.key;
          setValue(key, state.fields[key]['default']);
        });
        refreshAll();
      });
      name.appendChild(reset);
      tr.appendChild(name);
      units.fields.forEach(function (unitField) {
        var key = UNIT_PREFIX + row.id + '.' + unitField.key;
        var td = make('td', 'cell');
        td.dataset.key = key;
        td.dataset.column = unitField.key;
        td.appendChild(makeInput(key));
        tr.appendChild(td);
      });
      body.appendChild(tr);
    });
    table.appendChild(body);
    wrap.appendChild(table);
    el.units.appendChild(wrap);
  }

  // ------------------------------------------------------------------
  // Presets (saved sets of values, kept in values.json)
  // ------------------------------------------------------------------

  function renderPresets() {
    clear(el.presets);
    el.presets.appendChild(make('h2', null, 'Zestawy'));
    el.presets.appendChild(make('p', 'hint', 'Zestaw zapamiętuje wszystkie zmienione wartości. Wczytanie zestawu ustawia resztę na domyślne. Zestawy trafiają do pliku przy „Zapisz”.'));
    var row = make('div', 'buttons end');
    var name = make('input');
    name.type = 'text';
    name.placeholder = 'nazwa zestawu';
    name.setAttribute('aria-label', 'nazwa zestawu');
    var add = make('button', null, 'Zapisz zestaw');
    add.type = 'button';
    add.addEventListener('click', function () {
      var title = name.value.trim();
      if (!title) {
        showMessage('Wpisz nazwę zestawu.', 'error');
        return;
      }
      if (Object.keys(state.invalid).length) {
        showMessage('Najpierw popraw pola na czerwono.', 'error');
        return;
      }
      if (state.presets[title] && !window.confirm('Zestaw „' + title + '” już jest. Nadpisać?')) return;
      state.presets[title] = changedValues();
      renderPresets();
      refreshDirty();
    });
    row.appendChild(name);
    row.appendChild(add);
    el.presets.appendChild(row);

    var names = Object.keys(state.presets).sort();
    if (!names.length) {
      el.presets.appendChild(make('p', 'hint', 'Brak zestawów.'));
      return;
    }
    var list = make('ul', 'preset-list');
    names.forEach(function (title) {
      var item = make('li');
      var values = state.presets[title] || {};
      item.appendChild(make('span', 'preset-name', title));
      item.appendChild(make('span', 'preset-size', count(Object.keys(values).length, 'zmiana', 'zmiany', 'zmian')));
      var load = make('button', null, 'Wczytaj');
      load.type = 'button';
      load.addEventListener('click', function () { loadPreset(title); });
      var remove = make('button', null, 'Usuń');
      remove.type = 'button';
      remove.addEventListener('click', function () {
        if (!window.confirm('Usunąć zestaw „' + title + '”?')) return;
        delete state.presets[title];
        renderPresets();
        refreshDirty();
      });
      item.appendChild(remove);
      item.appendChild(load);
      list.appendChild(item);
    });
    el.presets.appendChild(list);
  }

  function loadPreset(title) {
    var values = state.presets[title] || {};
    var skipped = 0;
    state.order.forEach(function (key) { setValue(key, state.fields[key]['default']); });
    Object.keys(values).forEach(function (key) {
      var field = state.fields[key];
      var number = typeof values[key] === 'boolean' ? (values[key] ? 1 : 0) : values[key];
      if (!field || check(field, number)) {
        skipped++;
        return;
      }
      state.current[key] = number;
    });
    refreshAll();
    showMessage('Wczytano zestaw „' + title + '”' + (skipped ? ' (pominięto: ' + count(skipped, 'wartość', 'wartości', 'wartości') + ' spoza listy albo zakresu)' : '') + '. Zapisz, żeby gra go dostała.', 'ok');
  }

  // Fills the form with an experiment's proposed values from the schema; the game
  // gets them only after the usual "Zapisz".
  function applyProposal(experimentKey, values) {
    var skipped = 0;
    var set = 0;
    Object.keys(values).forEach(function (key) {
      var field = state.fields[key];
      var number = typeof values[key] === 'boolean' ? (values[key] ? 1 : 0) : values[key];
      if (!field || typeof number !== 'number' || check(field, number)) {
        skipped++;
        return;
      }
      state.current[key] = number;
      delete state.invalid[key];
      set++;
    });
    refreshAll();
    showMessage('Ustawiono proponowane liczby: ' + count(set, 'wartość', 'wartości', 'wartości') +
      (skipped ? ' (pominięto: ' + count(skipped, 'wartość', 'wartości', 'wartości') + ' spoza listy albo zakresu)' : '') +
      ' przy „' + experimentKey + '”. Zapisz, żeby gra je dostała.', skipped ? 'error' : 'ok');
  }

  function changedValues() {
    var result = {};
    state.order.forEach(function (key) {
      if (isChanged(key)) result[key] = fileValue(key);
    });
    return result;
  }

  function fileValue(key) {
    return state.fields[key].type === 'bool' ? state.current[key] !== 0 : state.current[key];
  }

  // ------------------------------------------------------------------
  // View refresh
  // ------------------------------------------------------------------

  function refreshAll() {
    state.order.forEach(function (key) { refreshKey(key, null, true); });
    refreshCounts();
    refreshDirty();
    applyFilter();
  }

  /** Updates every place that shows this key (a field can show twice: its group and an experiment). */
  function refreshKey(key, source, quiet) {
    var field = state.fields[key];
    var problem = state.invalid[key] || null;
    document.querySelectorAll('[data-input="' + cssEscape(key) + '"]').forEach(function (input) {
      // The box being typed in keeps its text; the other copies show the last good value.
      if (input === source || (problem && input === document.activeElement)) return;
      if (field.type === 'bool') {
        input.checked = state.current[key] !== 0;
        var stateText = input.parentNode.querySelector('.switch-state');
        if (stateText) stateText.textContent = input.checked ? 'włączone' : 'wyłączone';
      } else {
        input.value = formatNumber(state.current[key]);
      }
    });
    document.querySelectorAll('[data-key="' + cssEscape(key) + '"]').forEach(function (holder) {
      holder.classList.toggle('changed', isChanged(key));
      holder.classList.toggle('unsaved', isUnsaved(key));
      holder.classList.toggle('invalid', !!problem);
      var error = holder.querySelector('.field-error');
      if (error) error.textContent = problem ? 'Wartość ' + problem + '.' : '';
      if (holder.classList.contains('cell')) holder.title = problem ? 'Wartość ' + problem + '.' : field.description + ' (domyślnie ' + formatNumber(field['default']) + ')';
    });
    if (!quiet) {
      refreshCounts();
      refreshDirty();
      if (el.onlyChanged.checked) applyFilter();
    }
  }

  function refreshCounts() {
    state.schema.groups.forEach(function (group) {
      var changed = 0;
      (group.fields || []).forEach(function (field) { if (isChanged(field.key)) changed++; });
      var label = el.groups.querySelector('[data-count-for="' + cssEscape(group.id) + '"]');
      if (label) label.textContent = changed ? 'zmienione: ' + changed : '';
    });
    el.groups.querySelectorAll('.section').forEach(function (box) {
      var changed = itemsOf(box).filter(function (item) { return isChanged(itemKey(item)); }).length;
      box.querySelector('.group-count').textContent = changed ? 'zmienione: ' + changed : '';
    });
    refreshExperiments();
  }

  function refreshDirty() {
    var unsaved = countUnsaved();
    var invalid = Object.keys(state.invalid).length;
    var parts = [];
    if (unsaved) parts.push('Niezapisane zmiany: ' + unsaved);
    if (invalid) parts.push('Złe wartości: ' + invalid);
    // The count sits on the save button; the full text is its tooltip.
    el.dirty.textContent = unsaved && !state.saving ? String(unsaved) : '';
    el.dirty.classList.toggle('warn', invalid > 0);
    el.saveText.textContent = state.saving ? 'Zapisywanie…' : 'Zapisz';
    el.save.classList.toggle('busy', state.saving);
    el.save.disabled = state.saving || unsaved === 0;
    el.save.title = state.saving ? 'Zapisywanie…'
      : (parts.length ? parts.join(' · ') : 'Brak niezapisanych zmian') +
        (state.mode === 'preview' ? ' (podgląd: zapis pobiera plik values.json)' : '');
  }

  function applyFilter() {
    if (!state.schema) return;
    var term = el.search.value.trim().toLowerCase();
    var onlyChanged = el.onlyChanged.checked;

    el.groups.querySelectorAll('.group').forEach(function (group) {
      var visible = 0;
      itemsOf(group).forEach(function (item) {
        var key = item.classList.contains('experiment') ? item.querySelector('.field').dataset.key : item.dataset.key;
        var related = item.classList.contains('experiment') ? Array.prototype.map.call(item.querySelectorAll('.related-field'), function (r) { return r.dataset.key; }) : [];
        var ownMatch = !term || item.dataset.search.indexOf(term) >= 0;
        var relatedMatch = !!term && related.some(function (k) { return k.toLowerCase().indexOf(term) >= 0; });
        var changed = !onlyChanged || isChanged(key) || related.some(isChanged);
        var show = (ownMatch || relatedMatch) && changed;
        item.hidden = !show;
        if (show && relatedMatch && !ownMatch) {
          // Found by one of its numbers: open the card and the list so the number is visible.
          setExperimentOpen(item, true);
          item.querySelector('.related').open = true;
        }
        if (show) visible++;
      });
      group.hidden = visible === 0;
      if ((term || onlyChanged) && visible) group.open = true;
      group.querySelectorAll('.section-part, .section').forEach(function (box) {
        var any = itemsOf(box).some(function (item) { return !item.hidden; });
        box.hidden = !any;
        if ((term || onlyChanged) && any && box.classList.contains('section')) box.open = true;
      });
    });

    var table = el.units.querySelector('table');
    if (!table) return;
    var rows = table.querySelectorAll('tbody tr');
    var heads = table.querySelectorAll('thead th[data-column]');
    var rowMatch = term && Array.prototype.some.call(rows, function (r) { return r.dataset.search.indexOf(term) >= 0; });
    var columnsShown = {};
    heads.forEach(function (th) {
      var column = th.dataset.column;
      var byTerm = !term || rowMatch || th.dataset.search.indexOf(term) >= 0;
      var byChange = !onlyChanged || Array.prototype.some.call(rows, function (r) {
        return isChanged(UNIT_PREFIX + r.dataset.unit + '.' + column);
      });
      columnsShown[column] = byTerm && byChange;
      th.hidden = !columnsShown[column];
    });
    var anyRow = false;
    rows.forEach(function (r) {
      var byTerm = !term || !rowMatch || r.dataset.search.indexOf(term) >= 0;
      var byChange = !onlyChanged || Array.prototype.some.call(r.querySelectorAll('td'), function (td) { return isChanged(td.dataset.key); });
      r.hidden = !(byTerm && byChange);
      if (!r.hidden) anyRow = true;
      r.querySelectorAll('td').forEach(function (td) { td.hidden = !columnsShown[td.dataset.column]; });
    });
    var anyColumn = Object.keys(columnsShown).some(function (c) { return columnsShown[c]; });
    el.units.hidden = !(anyRow && anyColumn);
  }

  // ------------------------------------------------------------------
  // Saving
  // ------------------------------------------------------------------

  function save() {
    var invalid = Object.keys(state.invalid);
    if (invalid.length) {
      showMessage('Nie zapisano: ' + count(invalid.length, 'zła wartość', 'złe wartości', 'złych wartości') + ' (pola na czerwono), np. ' + invalid[0] + ' ' + state.invalid[invalid[0]] + '.', 'error');
      return;
    }
    var removedPresetKeys = 0;
    var presets = {};
    Object.keys(state.presets).sort().forEach(function (title) {
      var values = state.presets[title] || {};
      presets[title] = {};
      Object.keys(values).forEach(function (key) {
        if (state.fields[key]) presets[title][key] = values[key];
        else removedPresetKeys++;
      });
    });
    var removed = state.unknown.length + removedPresetKeys;
    var savedAt = new Date();
    var file = {
      format: FORMAT,
      savedAt: savedAt.toISOString().replace(/\.\d{3}Z$/, 'Z'),
      values: changedValues(),
      experiments: cleanExperiments(),
      presets: presets
    };
    var text = JSON.stringify(file, null, 2) + '\n';
    var removedText = removed ? ' Usunięto spoza listy: ' + count(removed, 'klucz', 'klucze', 'kluczy') + '.' : '';

    if (state.mode === 'preview') {
      download(text);
      afterSave(savedAt, presets);
      if (removedText) showMessage(removedText.trim(), 'info');
      return;
    }

    state.saving = true;
    refreshDirty();
    var body = { message: 'Ustawienia z panelu ' + file.savedAt, content: encodeBase64(text) };
    if (state.sha) body.sha = state.sha;
    fetch(contentsUrl(VALUES_FILE), {
      method: 'PUT',
      headers: apiHeaders(),
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      credentials: 'omit',
      body: JSON.stringify(body)
    }).then(function (response) {
      if (response.status === 409 || response.status === 422) {
        throw new Error('Ktoś zapisał plik w międzyczasie. Twoje zmiany są jeszcze na stronie: zapisz je jako zestaw, wczytaj od nowa i wczytaj zestaw.');
      }
      if (!response.ok) throw new Error('Nie zapisano. ' + httpProblem(response.status, VALUES_FILE));
      return response.json();
    }, function () {
      throw new Error('Nie zapisano: brak połączenia z api.github.com.');
    }).then(function (result) {
      state.sha = result && result.content ? result.content.sha : state.sha;
      state.saving = false;
      afterSave(savedAt, presets);
      if (removedText) showMessage(removedText.trim(), 'info');
    }).catch(function (error) {
      showMessage(error.message, 'error');
    }).then(function () {
      state.saving = false;
      refreshDirty();
    });
  }

  function afterSave(savedAt, presets) {
    el.message.hidden = true;   // no "saved" message: the grey button and the badge time say it
    state.presets = presets;
    state.savedAt = savedAt;
    state.unknown = [];
    state.fileErrors = [];
    markLoaded();
    renderBadge();
    renderPresets();
    refreshAll();
  }

  function download(text) {
    var blob = new Blob([text], { type: 'application/json' });
    var link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = VALUES_FILE;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(function () { URL.revokeObjectURL(link.href); }, 1000);
  }

  // ------------------------------------------------------------------
  // Badge, messages, helpers
  // ------------------------------------------------------------------

  function renderBadge() {
    if (!state.savedAt) {
      el.badge.textContent = 'Zapisano: jeszcze nigdy';
    } else {
      el.badge.textContent = 'Zapisano: ' + polishTime(state.savedAt);
    }
    if (state.mode === 'preview') el.badge.textContent += ' (podgląd)';
    el.badge.hidden = false;
  }

  /** "2026-12-09 22:14:03" in Polish time (Europe/Warsaw), to the second. */
  function polishTime(date) {
    var parts = {};
    new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Europe/Warsaw',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
      hourCycle: 'h23'
    }).formatToParts(date).forEach(function (p) { parts[p.type] = p.value; });
    return parts.year + '-' + parts.month + '-' + parts.day + ' ' + parts.hour + ':' + parts.minute + ':' + parts.second;
  }

  /** Errors go to the top stack (they stay until X); other notes to the line under the connection. */
  function showMessage(text, kind) {
    if (kind === 'error') {
      el.message.hidden = true;
      showError(text);
      return;
    }
    el.message.textContent = text;
    el.message.className = 'message ' + (kind || 'info');
    el.message.hidden = false;
  }

  function showError(text) {
    var same = Array.prototype.some.call(el.toasts.querySelectorAll('.toast-text'), function (node) { return node.textContent === text; });
    if (same) return;
    var toast = make('div', 'toast');
    toast.appendChild(make('span', 'toast-text', text));
    var close = make('button', 'toast-close', '×');
    close.type = 'button';
    close.title = 'zamknij';
    close.setAttribute('aria-label', 'zamknij komunikat');
    close.addEventListener('click', function () { toast.remove(); });
    toast.appendChild(close);
    el.toasts.appendChild(toast);
  }

  function rangeText(field) {
    if (field.type === 'bool') return 'przełącznik · domyślnie ' + (field['default'] ? 'włączone' : 'wyłączone');
    return (field.type === 'int' ? 'liczba całkowita' : 'liczba') + ' ' + formatNumber(field.min) + '…' + formatNumber(field.max) +
      ' · domyślnie ' + formatNumber(field['default']);
  }

  /** "1 klucz", "3 klucze", "5 kluczy": the Polish form for the number. */
  function count(n, one, few, many) {
    var tens = n % 100;
    var form = n === 1 ? one : (n % 10 >= 2 && n % 10 <= 4 && (tens < 12 || tens > 14)) ? few : many;
    return n + ' ' + form;
  }

  function formatNumber(value) {
    if (typeof value !== 'number' || !isFinite(value)) return String(value);
    return String(Math.round(value * 1e6) / 1e6);
  }

  function cssEscape(text) {
    return window.CSS && CSS.escape ? CSS.escape(text) : String(text).replace(/["\\\[\]]/g, '\\$&');
  }

  function make(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }
})();
