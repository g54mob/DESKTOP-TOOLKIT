// theme-bootstrap.js -- runs in <head> before the <style> block, so the first
// paint already has every theme.json token as a CSS custom property. The
// palette comes from main through the preload's synchronous get-theme call,
// which re-reads theme.json on every launch (edit, relaunch, done).
(function applyTheme() {
  const palette = (window.ccon && window.ccon.getTheme()) || {};
  const root = document.documentElement;
  for (const name of Object.keys(palette)) {
    if (name.startsWith("--") && typeof palette[name] === "string") root.style.setProperty(name, palette[name]);
  }
})();
