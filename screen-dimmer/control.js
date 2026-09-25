const api = window.dimmer;

const opacitySlider = document.getElementById('opacitySlider');
const opacityText = document.getElementById('opacityText');
const redTintSlider = document.getElementById('redTintSlider');
const redTintText = document.getElementById('redTintText');
const toggleOverlay = document.getElementById('toggleOverlay');
const toggleTaskbar = document.getElementById('toggleTaskbar');
const quitBtn = document.getElementById('quitBtn');
const minimizeBtn = document.getElementById('minimizeBtn');
const closeBtn = document.getElementById('closeBtn');

// The state is owned by main; the page renders whatever it is given.
function applyState(state) {
  const opacityPct = Math.round(state.opacity * 100);
  opacitySlider.value = opacityPct;
  opacityText.textContent = opacityPct;
  const tintPct = Math.round(state.redTint * 100);
  redTintSlider.value = tintPct;
  redTintText.textContent = tintPct;
  toggleOverlay.checked = state.enabled;
  toggleTaskbar.checked = state.coverTaskbar;
}

function sendOpacity() {
  opacityText.textContent = opacitySlider.value;
  api.setState({ opacity: Number(opacitySlider.value) / 100 });
}

function sendRedTint() {
  redTintText.textContent = redTintSlider.value;
  api.setState({ redTint: Number(redTintSlider.value) / 100 });
}

opacitySlider.addEventListener('input', sendOpacity);
redTintSlider.addEventListener('input', sendRedTint);

toggleOverlay.addEventListener('change', () => {
  api.setState({ enabled: toggleOverlay.checked });
});

toggleTaskbar.addEventListener('change', () => {
  api.setState({ coverTaskbar: toggleTaskbar.checked });
});

quitBtn.addEventListener('click', () => {
  api.quit();
});

minimizeBtn.addEventListener('click', () => {
  api.minimize();
});

closeBtn.addEventListener('click', () => {
  api.quit();
});

api.onState(applyState);
api.getState().then(applyState);
