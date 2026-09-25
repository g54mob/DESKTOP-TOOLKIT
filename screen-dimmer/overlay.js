const api = window.dimmer;

const dimmerEl = document.getElementById('dimmer');
const redTintEl = document.getElementById('redTint');

// Initial state comes from getState() at load; every later change arrives
// through the 'dimmer:state' broadcast, so a freshly created overlay can
// never disagree with the control window.
function render(state) {
  dimmerEl.style.backgroundColor = `rgba(0, 0, 0, ${state.opacity})`;
  redTintEl.style.backgroundColor = `rgba(255, 40, 0, ${state.redTint})`;
}

api.onState(render);
api.getState().then(render);
