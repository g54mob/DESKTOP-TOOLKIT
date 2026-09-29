(function () {
    const themes = window.appTheme || {};
    const name = document.documentElement.dataset.theme || 'dark';
    const variables = themes[name] || themes.dark || {};
    for (const key of Object.keys(variables)) document.documentElement.style.setProperty(key, variables[key]);
})();
