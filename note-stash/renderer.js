const api = window.notestash;

const sidebar = document.getElementById('sidebar');
const editorHeader = document.getElementById('editorHeader');
const placeholder = document.getElementById('placeholder');
const textEditor = document.getElementById('textEditor');
const imageView = document.getElementById('imageView');
const imagePreview = document.getElementById('imagePreview');
const imageEmpty = document.getElementById('imageEmpty');
const nameInput = document.getElementById('nameInput');
const typeTag = document.getElementById('typeTag');
const pathField = document.getElementById('pathField');
const noteCount = document.getElementById('noteCount');
const statusMsg = document.getElementById('statusMsg');

let notes = [];
let selected = null; // { name, type }
let saveTimer = null;
let pendingName = null; // note name captured at 'input' time
let saveInFlight = Promise.resolve();
let statusTimer = null;

// -- Status flash ---------------------------------------------------------
function flash(msg) {
  statusMsg.textContent = msg;
  clearTimeout(statusTimer);
  statusTimer = setTimeout(() => { statusMsg.textContent = ''; }, 2500);
}

// -- Save-state badge (title bar, top-right) --------------------------------
// saving -> pulsing SAVING... while a write is pending or in flight
// saved  -> steady SAVED for 2s after a successful write, then fades out
// failed -> red SAVE FAILED for 4s
const saveState = document.getElementById('saveState');
let saveStateTimer = null;
function setSaveState(state) {
  clearTimeout(saveStateTimer);
  saveState.className = 'save-state';
  if (!state) { saveState.textContent = ''; return; }
  saveState.classList.add('show');
  if (state === 'saving') {
    saveState.textContent = 'SAVING...';
    saveState.classList.add('busy');
  } else if (state === 'saved') {
    saveState.textContent = 'SAVED';
    saveStateTimer = setTimeout(() => setSaveState(null), 2000);
  } else {
    saveState.textContent = 'SAVE FAILED';
    saveState.classList.add('fail');
    saveStateTimer = setTimeout(() => setSaveState(null), 4000);
  }
}

// -- Toast: floating, auto-dismissing notification --------------------------
const toastEl = document.getElementById('toast');
let toastTimer = null;
function toast(msg) {
  toastEl.textContent = msg;
  toastEl.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.add('hidden'), 3200);
}

// -- Context menu: right-click copy for editor content -----------------------
// One custom popup (retro-bevelled, no native menu) shared by the image
// preview and the text editor. Dismissed by click-away, Escape, or the
// window losing focus.
const contextMenu = document.getElementById('contextMenu');

function hideContextMenu() {
  contextMenu.classList.add('hidden');
}

function showContextMenu(x, y, items) {
  contextMenu.innerHTML = '';
  for (const item of items) {
    const btn = document.createElement('button');
    btn.textContent = item.label;
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      hideContextMenu();
      await item.action();
    });
    contextMenu.appendChild(btn);
  }
  contextMenu.style.left = x + 'px';
  contextMenu.style.top = y + 'px';
  contextMenu.classList.remove('hidden');
  // Clamp inside the window once the real size is known.
  const rect = contextMenu.getBoundingClientRect();
  contextMenu.style.left = Math.max(0, Math.min(x, window.innerWidth - rect.width - 4)) + 'px';
  contextMenu.style.top = Math.max(0, Math.min(y, window.innerHeight - rect.height - 4)) + 'px';
}

document.addEventListener('click', hideContextMenu);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') hideContextMenu(); });
window.addEventListener('blur', hideContextMenu);

imagePreview.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  if (!selected || selected.type !== 'image' || imagePreview.classList.contains('hidden')) return;
  showContextMenu(e.clientX, e.clientY, [
    {
      label: 'COPY IMAGE',
      action: async () => {
        const res = await api.copyImage(selected.name);
        flash(res.ok ? 'Image copied to clipboard.' : (res.error || 'Copy failed.'));
      },
    },
    { label: 'COPY PATH', action: () => copyPath(selected.name) },
  ]);
});

textEditor.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  if (!selected || selected.type !== 'text') return;
  showContextMenu(e.clientX, e.clientY, [
    {
      label: 'COPY ALL TEXT',
      action: async () => {
        await flushSave(); // disk must hold the latest keystrokes
        const res = await api.copyText(selected.name);
        flash(res.ok ? 'Text copied to clipboard.' : (res.error || 'Copy failed.'));
      },
    },
    { label: 'COPY PATH', action: () => copyPath(selected.name) },
  ]);
});

function clearEditor() {
  editorHeader.classList.add('hidden');
  textEditor.classList.add('hidden');
  imageView.classList.add('hidden');
  placeholder.classList.remove('hidden');
}

// -- Profiles ----------------------------------------------------------------
const profileSelect = document.getElementById('profileSelect');

async function renderProfiles() {
  const { profiles, active } = await api.listProfiles();
  profileSelect.innerHTML = '';
  for (const p of profiles) {
    const opt = document.createElement('option');
    opt.value = p.id;
    opt.textContent = p.missing ? p.label + ' (missing)' : p.label;
    opt.title = p.path;
    if (p.id === active) opt.selected = true;
    profileSelect.appendChild(opt);
  }
}

async function onProfileChanged(msg) {
  selected = null;
  clearEditor();
  await renderProfiles();
  await refresh();
  if (notes.length) await selectNote(notes[0].name);
  if (msg) toast(msg);
}

profileSelect.addEventListener('change', async () => {
  await flushSave();
  const res = await api.switchProfile(profileSelect.value);
  if (!res.ok) {
    if (res.missing) {
      // The folder is gone -- offer to drop the dead entry from the list.
      if (window.confirm(res.error + '\nRemove this profile from the list?')) {
        await api.removeProfile(profileSelect.value);
      }
    } else {
      flash(res.error || 'Switch failed.');
    }
    await renderProfiles();
    return;
  }
  await onProfileChanged('Profile: ' + res.profile.path);
});

document.getElementById('addProfileBtn').addEventListener('click', async () => {
  await flushSave();
  const res = await api.addProfile();
  if (!res.ok) { if (!res.canceled) flash(res.error || 'Add failed.'); return; }
  await onProfileChanged(
    (res.alreadyHad ? 'Switched to existing profile: ' : 'Profile added: ') + res.profile.path
  );
});

document.getElementById('removeProfileBtn').addEventListener('click', async () => {
  const { profiles, active } = await api.listProfiles();
  const current = profiles.find((p) => p.id === active);
  if (!current) return;
  if (!window.confirm(
    'Remove profile "' + current.label + '" from the list?\n' +
    'Files in ' + current.path + ' stay on disk.'
  )) return;
  await flushSave();
  const res = await api.removeProfile(active);
  if (!res.ok) { flash(res.error || 'Remove failed.'); return; }
  await onProfileChanged('Profile removed (files kept on disk).');
});

// -- Sidebar ---------------------------------------------------------------
function renderSidebar() {
  sidebar.innerHTML = '';
  noteCount.textContent = notes.length + (notes.length === 1 ? ' note' : ' notes');
  if (!notes.length) {
    const empty = document.createElement('div');
    empty.className = 'sidebar-empty';
    empty.textContent = 'No notes yet.';
    sidebar.appendChild(empty);
    return;
  }
  for (const note of notes) {
    const item = document.createElement('div');
    item.className = 'note-item' + (selected && selected.name === note.name ? ' selected' : '');
    item.draggable = true;
    item.dataset.name = note.name;

    const glyph = document.createElement('span');
    glyph.className = 'note-glyph';
    glyph.textContent = note.type === 'image' ? 'IMG' : 'Aa';

    const label = document.createElement('span');
    label.className = 'note-name';
    label.textContent = note.name + note.ext;
    label.title = note.name + note.ext;

    const actions = document.createElement('span');
    actions.className = 'note-actions';

    const copyBtn = document.createElement('button');
    copyBtn.className = 'mini-btn';
    copyBtn.title = 'Copy file path';
    const copyImg = document.createElement('img');
    copyImg.className = 'mini-icon';
    copyImg.src = 'assets/glyph-copy.png';
    copyImg.alt = '';
    copyBtn.appendChild(copyImg);
    copyBtn.addEventListener('click', (e) => { e.stopPropagation(); copyPath(note.name); });

    const delBtn = document.createElement('button');
    delBtn.className = 'mini-btn danger';
    delBtn.textContent = 'X';
    delBtn.title = 'Delete note file';
    delBtn.addEventListener('click', (e) => { e.stopPropagation(); deleteNote(note.name); });

    actions.appendChild(copyBtn);
    actions.appendChild(delBtn);

    item.appendChild(glyph);
    item.appendChild(label);
    item.appendChild(actions);

    item.addEventListener('click', () => selectNote(note.name));

    // Right-click a sidebar item: copy its content or its path without
    // having to open it first.
    item.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const menuItems = [];
      if (note.type === 'image') {
        menuItems.push({
          label: 'COPY IMAGE',
          action: async () => {
            const res = await api.copyImage(note.name);
            flash(res.ok ? 'Image copied to clipboard.' : (res.error || 'Copy failed.'));
          },
        });
      } else {
        menuItems.push({
          label: 'COPY ALL TEXT',
          action: async () => {
            // If this note is open with pending keystrokes, flush first
            // so the clipboard gets the latest content.
            if (selected && selected.name === note.name) await flushSave();
            const res = await api.copyText(note.name);
            flash(res.ok ? 'Text copied to clipboard.' : (res.error || 'Copy failed.'));
          },
        });
      }
      menuItems.push({ label: 'COPY FILE PATH', action: () => copyPath(note.name) });
      showContextMenu(e.clientX, e.clientY, menuItems);
    });

    // Drag to reorder
    item.addEventListener('dragstart', (e) => {
      e.dataTransfer.setData('text/plain', note.name);
      e.dataTransfer.effectAllowed = 'move';
    });
    item.addEventListener('dragover', (e) => {
      e.preventDefault();
      item.classList.add('drag-over');
    });
    item.addEventListener('dragleave', () => item.classList.remove('drag-over'));
    item.addEventListener('drop', async (e) => {
      e.preventDefault();
      item.classList.remove('drag-over');
      const dragged = e.dataTransfer.getData('text/plain');
      if (!dragged || dragged === note.name) return;
      const names = notes.map((n) => n.name);
      const from = names.indexOf(dragged);
      const to = names.indexOf(note.name);
      if (from < 0 || to < 0) return;
      names.splice(to, 0, names.splice(from, 1)[0]);
      await api.reorder(names);
      await refresh();
    });

    sidebar.appendChild(item);
  }
}

// -- Selection / editor -----------------------------------------------------
async function selectNote(name) {
  await flushSave();
  const note = notes.find((n) => n.name === name);
  if (!note) return;
  selected = note;
  renderSidebar();

  editorHeader.classList.remove('hidden');
  nameInput.value = note.name;
  typeTag.textContent = note.ext.replace('.', '').toUpperCase();

  placeholder.classList.add('hidden');
  textEditor.classList.toggle('hidden', note.type !== 'text');
  imageView.classList.toggle('hidden', note.type !== 'image');

  if (note.type === 'text') {
    const res = await api.readText(note.name);
    textEditor.value = res.ok ? res.content : '';
    updatePathField();
  } else {
    const res = await api.readImage(note.name);
    const hasImage = res.ok && res.dataUrl && res.dataUrl.length > 'data:image/png;base64,'.length;
    imagePreview.classList.toggle('hidden', !hasImage);
    imageEmpty.classList.toggle('hidden', hasImage);
    if (hasImage) imagePreview.src = res.dataUrl;
    updatePathField();
  }
}

async function updatePathField() {
  if (!selected) return;
  const res = await api.pathFor(selected.name);
  if (res.ok) pathField.value = res.path;
}

// -- Clipboard path copy ----------------------------------------------------
async function copyPath(name) {
  const res = await api.copyPath(name);
  if (res.ok) flash('Path copied: ' + res.path);
  else flash(res.error || 'Copy failed.');
}

document.getElementById('copyPathBtn').addEventListener('click', () => {
  if (selected) copyPath(selected.name);
});

document.getElementById('revealBtn').addEventListener('click', () => {
  if (selected) api.reveal(selected.name);
});

// -- Create ------------------------------------------------------------------
async function createNote(type) {
  await flushSave();
  const res = await api.createNote(type);
  if (!res.ok) { flash(res.error || 'Create failed.'); return; }
  await refresh();
  await selectNote(res.name);
  nameInput.focus();
  nameInput.select();
  if (type === 'text') textEditor.focus();
  flash('Created ' + res.path);
}

document.getElementById('newTextBtn').addEventListener('click', () => createNote('text'));
document.getElementById('newImageBtn').addEventListener('click', () => createNote('image'));

// -- Rename --------------------------------------------------------------------
// `renaming` blocks the blur handler while an Enter-triggered rename is in
// flight -- the blur that Enter causes would otherwise fire a second rename.
let renaming = false;
async function applyRename() {
  if (!selected || renaming) return;
  const newName = nameInput.value.trim();
  if (!newName || newName === selected.name) { nameInput.value = selected.name; return; }
  renaming = true;
  try {
    await flushSave(); // pending keystrokes land on the file before it moves
    const res = await api.renameNote(selected.name, newName);
    if (!res.ok) {
      flash(res.error || 'Rename failed.');
      nameInput.value = selected.name;
      return;
    }
    flash('Renamed to ' + res.path);
    await refresh();
    await selectNote(res.name);
  } finally {
    renaming = false;
  }
}

nameInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); applyRename(); }
  if (e.key === 'Escape') { nameInput.value = selected ? selected.name : ''; nameInput.blur(); }
});
nameInput.addEventListener('blur', applyRename);

// -- Delete --------------------------------------------------------------------
async function deleteNote(name) {
  if (!window.confirm('Delete "' + name + '"? The file on disk goes with it.')) return;
  await flushSave();
  const res = await api.deleteNote(name);
  if (!res.ok) { flash(res.error || 'Delete failed.'); return; }
  if (selected && selected.name === name) {
    selected = null;
    clearEditor();
  }
  toast('Deleted "' + name + '" -- Ctrl+Z to undo.');
  await refresh();
}

// -- Text editing: debounced auto-save ------------------------------------------
// pendingName records WHICH note the pending text belongs to, captured when
// the 'input' event fires. The debounce (and every flush) writes to that name
// -- never to `selected`, which may have moved on by the time a timer fires.
function writeNow(name) {
  const content = textEditor.value; // captured synchronously, before any await
  setSaveState('saving');
  saveInFlight = saveInFlight
    .then(() => api.writeText(name, content))
    .then((res) => {
      if (res && res.ok) { flash('Saved.'); setSaveState('saved'); }
      else { flash((res && res.error) || 'Save failed.'); setSaveState('failed'); }
    })
    .catch(() => setSaveState('failed'));
  return saveInFlight;
}

// Returns the in-flight write's promise so callers (rename, delete, close,
// copy, ...) can wait for the flush before touching the file from main.
function flushSave() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (pendingName) {
    const name = pendingName;
    pendingName = null;
    writeNow(name);
  }
  return saveInFlight;
}

textEditor.addEventListener('input', () => {
  if (!selected || selected.type !== 'text') return;
  pendingName = selected.name;
  setSaveState('saving'); // pending debounce counts as saving
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    const name = pendingName;
    pendingName = null;
    if (name) writeNow(name);
  }, 400);
});

// -- Image paste ------------------------------------------------------------------
// Ctrl+V anywhere: an image on the clipboard goes to the selected image
// note, or spawns a fresh image note when a text note (or nothing) is up.
//
// The synchronous part of the handler decides EVERYTHING: whether to leave
// the paste alone (text into a text field, or text with no image) or claim
// it with preventDefault. A preventDefault after an await is a no-op, and a
// clipboard holding text AND an image (Word, Excel) would otherwise paste
// the text into the textarea AND create an image note.
document.addEventListener('paste', (e) => {
  const items = e.clipboardData ? [...e.clipboardData.items] : [];
  const imageItem = items.find(
    (item) => item.kind === 'file' && item.type && item.type.startsWith('image/')
  ) || null;
  const hasText = items.some((item) => item.type === 'text/plain');

  const el = e.target;
  const tag = (el && el.tagName || '').toLowerCase();
  const inTextField = tag === 'textarea' || (tag === 'input' && !el.readOnly);

  // Text into a text field is an ordinary paste -- stay out of its way,
  // even when the clipboard ALSO carries an image.
  if (hasText && inTextField) return;
  // Pure text outside a field: nothing for the image path to do.
  if (!imageItem && hasText) return;

  e.preventDefault();
  handleImagePaste(imageItem, hasText);
});

// Two read paths: the web ClipboardEvent first (keeps the original bytes),
// then the main process's native clipboard reader -- apps like PowerPoint
// only expose pictures in native formats Chromium never lists.
async function handleImagePaste(imageItem, hasText) {
  let dataUrl = null;
  if (imageItem) {
    const blob = imageItem.getAsFile();
    if (blob) {
      dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(blob);
      });
    }
  }

  if (!dataUrl) {
    const native = await api.readClipboardImage();
    if (!native.ok) {
      if (imageItem || !hasText) {
        flash('Clipboard image not readable (copied app may use a vector-only format).');
      }
      return;
    }
    dataUrl = native.dataUrl;
  }

  await flushSave(); // pending keystrokes land before the image write runs

  let target = selected && selected.type === 'image' ? selected.name : null;
  if (!target) {
    const res = await api.createNote('image');
    if (!res.ok) { flash(res.error || 'Create failed.'); return; }
    target = res.name;
  }

  setSaveState('saving');
  const write = await api.writeImage(target, dataUrl);
  if (!write.ok) {
    flash(write.error || 'Image save failed.');
    setSaveState('failed');
    return;
  }
  setSaveState('saved');
  if (write.replaced) {
    toast('Previous image in "' + target + '" was discarded -- Ctrl+Z to undo.');
  }
  await refresh();
  await selectNote(target);
  if (!write.replaced) flash('Image saved.');
}

// -- Undo / redo ------------------------------------------------------------------
// App-level (file) undo only fires when no text field has focus, so the
// textarea keeps its own native Ctrl+Z for typing.
document.addEventListener('keydown', async (e) => {
  if (!(e.ctrlKey || e.metaKey)) return;
  const tag = (e.target && e.target.tagName || '').toLowerCase();
  if (tag === 'textarea' || tag === 'input' || tag === 'select') return;
  const k = e.key.toLowerCase();
  const isUndo = k === 'z' && !e.shiftKey;
  const isRedo = (k === 'z' && e.shiftKey) || k === 'y';
  if (!isUndo && !isRedo) return;
  e.preventDefault();
  await flushSave();
  const res = isUndo ? await api.undo() : await api.redo();
  if (!res.ok) { flash(res.error || (isUndo ? 'Nothing to undo.' : 'Nothing to redo.')); return; }
  toast(res.message);
  await refresh();
  if (res.name && notes.some((n) => n.name === res.name)) await selectNote(res.name);
});

// -- Refresh ------------------------------------------------------------------------
async function refresh() {
  try {
    notes = await api.listNotes();
  } catch (err) {
    notes = [];
    flash('Cannot read profile folder: ' + ((err && err.message) || err));
  }
  renderSidebar();
  if (selected && !notes.some((n) => n.name === selected.name)) {
    selected = null;
    clearEditor();
  }
}

// -- Sidebar splitter: drag to resize ----------------------------------------------------
const splitter = document.getElementById('splitter');
splitter.addEventListener('mousedown', (e) => {
  e.preventDefault();
  splitter.classList.add('active');
  const startX = e.clientX;
  const startWidth = sidebar.getBoundingClientRect().width;
  function onMove(ev) {
    const maxW = Math.floor(window.innerWidth * 0.6);
    const w = Math.max(120, Math.min(maxW, startWidth + ev.clientX - startX));
    sidebar.style.width = w + 'px';
  }
  function onUp() {
    splitter.classList.remove('active');
    document.removeEventListener('mousemove', onMove);
    document.removeEventListener('mouseup', onUp);
  }
  document.addEventListener('mousemove', onMove);
  document.addEventListener('mouseup', onUp);
});

// -- Window controls --------------------------------------------------------------------
// Right-click the title bar (not the buttons) for the always-on-top toggle.
const titleBar = document.querySelector('.title-bar');
titleBar.addEventListener('contextmenu', async (e) => {
  if (e.target.closest('.title-bar-buttons')) return;
  e.preventDefault();
  const state = await api.isAlwaysOnTop();
  showContextMenu(e.clientX, e.clientY, [
    {
      label: (state.onTop ? '[x] ' : '[ ] ') + 'ALWAYS ON TOP',
      action: async () => {
        const res = await api.toggleAlwaysOnTop();
        if (res.ok) flash(res.onTop ? 'Always on top: ON' : 'Always on top: OFF');
      },
    },
  ]);
});

document.getElementById('minimizeBtn').addEventListener('click', () => api.minimize());
document.getElementById('maximizeBtn').addEventListener('click', () => api.toggleMaximize());
// The button asks MAIN to close the window (win:request-close -> win.close())
// so it takes the same vetoed path as an OS close -- 'close' ->
// app:before-close -> flush -> api.close(). A renderer-side window.close()
// bypasses the 'close' event entirely and would drop pending saves.
document.getElementById('closeBtn').addEventListener('click', () => api.requestClose());

// Main vetoes the first 'close' and asks us to flush: write whatever is
// pending, then send the close that gets allowed through.
api.onBeforeClose(async () => {
  await flushSave();
  api.close();
});

// -- Boot ----------------------------------------------------------------------------------
(async () => {
  try {
    await renderProfiles();
    await refresh();
    if (notes.length) await selectNote(notes[0].name);
  } catch (err) {
    flash('Cannot read profile folder: ' + ((err && err.message) || err));
  }
})();
